/**
 * sandbox-backend.ts
 *
 * 本机隔离执行后端：用 bubblewrap 在**同一份文件系统视图**上限制读取与写入能力，
 * 而不是换一套文件系统或转到远端主机。
 *
 * 语义目标（与设计目标对齐）：
 * - 路径不变：沙箱内看到的绝对路径与宿主完全一致，`/home/.../project/src/a.ts`
 *   在沙箱内外指向同一个文件；不做路径映射，避免审批、采集与 FS Oracle 的
 *   判定对象和实际执行对象错位。
 * - 读取范围收敛（A1 白名单）：从空根构造只读视图，仅挂载最小系统运行目录、
 *   关键系统跨根软链目标、自动发现的只读工具链根、安全偏好白名单、工作区、
 *   显式 `readableRoots` 与会话内批准路径；未授权区外路径处于 L1（条目不可见）。
 * - 工作区敏感遮蔽（L3）：命中敏感规则的工作区文件用 `chmod 000` 只读空占位覆盖，
 *   文件存在可见但内核直接返回 EACCES。
 * - 能力受限：除显式可写根之外只读；默认不共享网络命名空间。
 * - 失败关闭：后端不可用时由调用方拒绝执行，并提示改用宿主执行申请。
 *
 * 注意：`/tmp` 与 `/run` 在沙箱内是私有 tmpfs（不共享宿主内容），这是刻意保留的
 * 临时空间，不参与“同一视图”承诺。
 */

import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
	BashOperations,
	EditOperations,
	FindOperations,
	LsOperations,
	ReadOperations,
	WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { isProtectedPath } from "./heuristic-guard.ts";
import { isBubblewrapAvailable } from "./readonly-sandbox.ts";
import { filterSandboxEnv } from "./sandbox-presets.ts";

export interface SandboxPolicy {
	/** 工作目录；workspace-write 下作为默认可写根，read-only 下只读。 */
	cwd: string;
	/** 只读模式：不开放任何宿主可写根（/tmp、/run 仍为沙箱内私有 tmpfs）。 */
	readOnly?: boolean;
	/** 额外可写根（绝对路径）。 */
	writableRoots?: string[];
	/** 额外只读根（绝对路径，长期放行且不覆盖敏感遮蔽）。 */
	readableRoots?: string[];
	/** 会话内动态批准的只读路径（file 或 dir）。 */
	dynamicReadPaths?: string[];
	/** 会话内动态批准的可写路径（file 或 dir）。 */
	dynamicWritePaths?: string[];
	/** 会话内显式点名批准解封的 L3 敏感文件绝对路径。 */
	unmaskedSensitivePaths?: string[];
	/** 是否共享宿主网络命名空间，默认 false。 */
	network?: boolean;
	/** 额外透传到沙箱的环境变量名或前缀通配（如 `MY_*`）。 */
	envAllow?: string[];
	/** 用于测试注入的路径环境与宿主家目录；省略时读取 process.env.PATH 与 homedir()。 */
	pathEnv?: string;
	homeDir?: string;
	/** 控制面审计/采集目录等绝对不可暴露路径（永不挂载、永不扩权）。 */
	excludedPaths?: string[];
}

export interface SandboxExecResult {
	code: number;
	stdout: Buffer;
	stderr: Buffer;
}

export interface SandboxExecOptions {
	stdin?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	onData?: (chunk: Buffer) => void;
	/** 显式环境变量；缺省继承宿主环境。bash 工具经此保留 PI_* 会话变量。 */
	env?: NodeJS.ProcessEnv;
}

export type SandboxRunner = (argv: string[], options?: SandboxExecOptions) => Promise<SandboxExecResult>;

export interface SandboxMountDiagnostics {
	systemRoots: string[];
	systemSymlinkTargets: string[];
	toolchainRoots: string[];
	preferenceFiles: string[];
	readableRoots: string[];
	writableRoots: string[];
	maskedSensitiveFiles: string[];
}

export interface SandboxCapabilities {
	available: boolean;
	reason?: string;
	filesystem: "same-view-read-only" | "same-view-readonly-except-writable-roots" | "none";
	network: "unshared" | "shared" | "unknown";
	writableRoots: string[];
	readableRoots: string[];
	mounts?: SandboxMountDiagnostics;
}

/** 沙箱外宿主执行申请的固定工具名。 */
export const HOST_EXEC_TOOL_NAME = "host_exec";

/** 沙箱内动态扩权申请的固定工具名。 */
export const REQUEST_ACCESS_TOOL_NAME = "request_access";

/** 标准系统只读根白名单（按 A1 基线仅挂载存在项）。 */
const SYSTEM_RO_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/etc", "/nix", "/var/cache/fontconfig"];

/** 关键系统跨根软链：仅追踪这些特定条目，不放开整个 /var 或 /run。 */
const KEY_SYSTEM_SYMLINKS = ["/etc/resolv.conf", "/etc/ssl/certs", "/etc/localtime", "/etc/alternatives"];

/** 版本管理器标记名：PATH 命中其子目录时提升到工具链根（只读）。 */
const VERSION_MANAGER_MARKERS = new Set([
	"mise",
	".mise",
	"nvm",
	".nvm",
	"rustup",
	".rustup",
	"pyenv",
	".pyenv",
	"linuxbrew",
	".linuxbrew",
	"cargo",
	".cargo",
	"fnm",
	".fnm",
	"volta",
	".volta",
]);

/** 绝不默认暴露的含凭据路径片段。 */
const FORBIDDEN_PREFERENCE_NAMES = new Set([
	".ssh",
	".aws",
	".gnupg",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
]);

let cachedL3StubPath: string | null = null;

function ensureL3StubFile(): string | null {
	if (cachedL3StubPath && existsSync(cachedL3StubPath)) return cachedL3StubPath;
	try {
		const dir = join(tmpdir(), "pi-approval-sandbox");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, "l3-masked-stub");
		if (!existsSync(file)) {
			const fd = openSync(file, "w", 0o000);
			closeSync(fd);
		}
		chmodSync(file, 0o000);
		cachedL3StubPath = file;
		return file;
	} catch {
		return null;
	}
}

function isSubOrEqual(candidate: string, parent: string): boolean {
	if (parent === "/") return true;
	return candidate === parent || candidate.startsWith(`${parent}/`);
}

function isExcludedPath(target: string, excluded: readonly string[]): boolean {
	const abs = resolve(target);
	for (const ex of excluded) {
		if (!ex) continue;
		const normEx = resolve(ex);
		if (isSubOrEqual(abs, normEx)) return true;
	}
	return false;
}

function resolveExistingDir(target: string): string | null {
	try {
		const abs = resolve(target);
		if (statSync(abs).isDirectory()) return abs;
	} catch {
		// ignore
	}
	return null;
}

function isOverbroadRoot(candidate: string, home: string): boolean {
	const abs = resolve(candidate);
	if (abs === "/" || abs === "/usr" || abs === "/opt" || abs === "/home" || abs === "/mnt") return true;
	if (home && (abs === resolve(home) || abs === resolve(home, ".local") || abs === resolve(home, ".local", "share"))) {
		return true;
	}
	return false;
}

/**
 * 识别单个 PATH 条目对应的最小只读工具链根。
 * - `/opt/<pkg>/bin` -> `/opt/<pkg>`
 * - 版本管理器路径（`mise`、`nvm`、`rustup`、`pyenv`、`linuxbrew`、`cargo` 等）-> 对应工具链根
 * - 拒绝提升过宽根目录（`/`、`/usr`、`$HOME`、`$HOME/.local`）
 */
function inferToolchainRoot(entry: string, home: string): string | null {
	let abs: string;
	try {
		abs = realpathSync(resolve(entry));
		if (!statSync(abs).isDirectory()) return null;
	} catch {
		return null;
	}
	if (SYSTEM_RO_DIRS.some((sys) => isSubOrEqual(abs, sys))) return null;
	// WSL 下 /mnt/c 等外挂盘不作为自动工具链放行，需显式授权或走 host_exec
	if (abs.startsWith("/mnt/")) return null;

	const parts = abs.split("/").filter(Boolean);
	// /opt/<pkg>/... -> /opt/<pkg>
	if (parts[0] === "opt" && parts.length >= 2) {
		const pkgRoot = `/${parts[0]}/${parts[1]}`;
		return isOverbroadRoot(pkgRoot, home) ? null : pkgRoot;
	}
	// 版本管理器：取到标志目录的根（mise 下取到 mise 根；cargo 下取到 .cargo）
	for (let i = 0; i < parts.length; i++) {
		const seg = parts[i];
		if (VERSION_MANAGER_MARKERS.has(seg)) {
			const mgrRoot = "/" + parts.slice(0, i + 1).join("/");
			if (!isOverbroadRoot(mgrRoot, home)) return mgrRoot;
		}
	}
	// 其他合法用户级 bin 目录（如 ~/.local/bin）只挂自身，不向上提升
	if (isOverbroadRoot(abs, home)) return null;
	return abs;
}

/** 从 PATH 自动发现需要只读挂载的工具链根（去重并剔除过宽/敏感目录）。 */
export function discoverToolchainRoots(
	pathEnv: string = process.env.PATH ?? "",
	home: string = homedir(),
	excluded: readonly string[] = [],
): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	for (const raw of pathEnv.split(":")) {
		const trimmed = raw.trim();
		if (!trimmed || !isAbsolute(trimmed)) continue;
		const root = inferToolchainRoot(trimmed, home);
		if (!root) continue;
		if (isExcludedPath(root, excluded)) continue;
		const segs = root.split("/");
		if (segs.some((s) => FORBIDDEN_PREFERENCE_NAMES.has(s))) continue;
		if (seen.has(root)) continue;
		seen.add(root);
		found.push(root);
	}
	return dedupeNestedPaths(found);
}

function dedupeNestedPaths(paths: readonly string[]): string[] {
	const unique = [...new Set(paths.map((p) => resolve(p)))].sort((a, b) => a.length - b.length);
	const result: string[] = [];
	for (const candidate of unique) {
		if (result.some((parent) => isSubOrEqual(candidate, parent))) continue;
		result.push(candidate);
	}
	return result;
}

/** 解析可写根：workspace-write 下 cwd 始终在列；额外根必须存在、去重且排除不可暴露路径。 */
export function resolveWritableRoots(policy: SandboxPolicy): string[] {
	if (policy.readOnly) return [];
	const excluded = policy.excludedPaths ?? [];
	const candidates = [policy.cwd, ...(policy.writableRoots ?? []), ...(policy.dynamicWritePaths ?? [])]
		.filter((value): value is string => typeof value === "string" && value.length > 0 && isAbsolute(value))
		.map((value) => resolve(value))
		.filter((value) => !isExcludedPath(value, excluded));
	const existingDirs = candidates.filter((value) => resolveExistingDir(value) !== null);
	return dedupeNestedPaths(existingDirs);
}

/** 解析长期只读根（仅接受存在的绝对路径，去重并剔除不可暴露路径）。 */
export function resolveReadableRoots(policy: SandboxPolicy): string[] {
	const excluded = policy.excludedPaths ?? [];
	const candidates = (policy.readableRoots ?? [])
		.filter((value): value is string => typeof value === "string" && value.length > 0 && isAbsolute(value))
		.map((value) => resolve(value))
		.filter((value) => !isExcludedPath(value, excluded))
		.filter((value) => {
			try {
				return existsSync(value);
			} catch {
				return false;
			}
		});
	return [...new Set(candidates)].sort((a, b) => a.length - b.length);
}

/** 扫描工作区内已存在的命中敏感规则文件（用于 L3 存在可见但内容 EACCES 遮蔽）。 */
export function collectWorkspaceSensitiveFiles(
	cwd: string,
	unmasked: readonly string[] = [],
	maxScan = 4000,
): string[] {
	const absCwd = resolve(cwd);
	if (!resolveExistingDir(absCwd)) return [];
	const unmaskedSet = new Set(unmasked.map((p) => resolve(p)));
	const results: string[] = [];
	const queue: string[] = [absCwd];
	const skipDirs = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".cache"]);
	let scanned = 0;

	while (queue.length > 0 && scanned < maxScan) {
		const current = queue.shift()!;
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (scanned >= maxScan) break;
			scanned++;
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				if (skipDirs.has(entry.name)) continue;
				queue.push(full);
				continue;
			}
			if (entry.isFile() && isProtectedPath(full) && !unmaskedSet.has(resolve(full))) {
				results.push(full);
			}
		}
	}
	return results;
}

/** 解析无密钥个人偏好文件（仅 ~/.gitconfig 与全局 gitignore）。 */
function resolveSafePreferenceFiles(home: string, excluded: readonly string[]): string[] {
	if (!home) return [];
	const candidates = [join(home, ".gitconfig"), join(home, ".gitignore"), join(home, ".gitignore_global")];
	const out: string[] = [];
	for (const p of candidates) {
		const abs = resolve(p);
		if (isExcludedPath(abs, excluded)) continue;
		try {
			if (statSync(abs).isFile()) out.push(abs);
		} catch {
			// ignore
		}
	}
	return out;
}

/** 追踪关键系统软链真实目标（如 WSL 下 /etc/resolv.conf -> /mnt/wsl/resolv.conf）。 */
function resolveKeySystemSymlinkTargets(): string[] {
	const targets: string[] = [];
	const seen = new Set<string>();
	for (const linkPath of KEY_SYSTEM_SYMLINKS) {
		try {
			const real = realpathSync(linkPath);
			if (SYSTEM_RO_DIRS.some((sys) => isSubOrEqual(real, sys))) continue;
			if (existsSync(real) && !seen.has(real)) {
				seen.add(real);
				targets.push(real);
			}
		} catch {
			// 软链损坏或宿主不存在时不放宽到父目录
		}
	}
	return targets;
}

function ensureParentSkeletonArgs(targetPath: string, createdDirs: Set<string>): string[] {
	const args: string[] = [];
	const parts = resolve(targetPath).split("/").filter(Boolean);
	let acc = "";
	// 为除最后一级外的所有祖先建空骨架（最后一个节点由 --ro-bind / --bind 负责）
	for (let i = 0; i < parts.length - 1; i++) {
		acc += `/${parts[i]}`;
		if (SYSTEM_RO_DIRS.includes(acc)) continue;
		if (acc === "/tmp" || acc === "/run" || acc === "/dev" || acc === "/proc") continue;
		if (!createdDirs.has(acc)) {
			createdDirs.add(acc);
			args.push("--dir", acc);
		}
	}
	return args;
}

/** 汇总当前策略下沙箱实际挂载清单（用于状态诊断与构造 bwrap argv）。 */
export function resolveSandboxMounts(policy: SandboxPolicy): SandboxMountDiagnostics {
	const excluded = policy.excludedPaths ?? [];
	const home = policy.homeDir ?? homedir();
	const pathEnv = policy.pathEnv ?? process.env.PATH ?? "";
	const absCwd = resolve(policy.cwd);

	const systemRoots = SYSTEM_RO_DIRS.filter((dir) => {
		try {
			const st = lstatSync(dir);
			return st.isDirectory() || st.isSymbolicLink();
		} catch {
			return false;
		}
	});
	const systemSymlinkTargets = resolveKeySystemSymlinkTargets();
	const toolchainRoots = discoverToolchainRoots(pathEnv, home, excluded);
	const preferenceFiles = resolveSafePreferenceFiles(home, excluded);
	const readableRoots = resolveReadableRoots(policy);
	const writableRoots = resolveWritableRoots(policy);
	const maskedSensitiveFiles = isExcludedPath(absCwd, excluded)
		? []
		: collectWorkspaceSensitiveFiles(absCwd, policy.unmaskedSensitivePaths ?? []);

	return {
		systemRoots,
		systemSymlinkTargets,
		toolchainRoots,
		preferenceFiles,
		readableRoots,
		writableRoots,
		maskedSensitiveFiles,
	};
}

/**
 * 构造 bwrap 参数：A1 最小白名单只读视图 + 父目录空骨架 + 可写根覆盖 + L3 敏感遮蔽 + 网络隔离。
 *
 * 参数以数组形式传递，不经过 shell 拼接，避免路径/命令注入。
 */
export function buildSandboxArgv(policy: SandboxPolicy, argv: string[]): string[] {
	const excluded = policy.excludedPaths ?? [];
	const mounts = resolveSandboxMounts(policy);
	const absCwd = resolve(policy.cwd);
	const args: string[] = [];
	const createdDirs = new Set<string>();

	// 1. 最小系统只读白名单（保持 /bin -> usr/bin 等宿主的顶层符号链接）
	for (const sysPath of mounts.systemRoots) {
		try {
			const st = lstatSync(sysPath);
			if (st.isSymbolicLink()) {
				args.push("--symlink", readlinkSync(sysPath), sysPath);
			} else if (st.isDirectory()) {
				args.push(...ensureParentSkeletonArgs(sysPath, createdDirs));
				args.push("--ro-bind", sysPath, sysPath);
			}
		} catch {
			// skip missing
		}
	}

	args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run");

	// 2. 关键系统软链真实目标（如 /etc/resolv.conf -> /mnt/wsl/resolv.conf）
	for (const target of mounts.systemSymlinkTargets) {
		args.push(...ensureParentSkeletonArgs(target, createdDirs));
		args.push("--ro-bind", target, target);
	}

	// 3. 自动发现的只读工具链根
	for (const tc of mounts.toolchainRoots) {
		args.push(...ensureParentSkeletonArgs(tc, createdDirs));
		args.push("--ro-bind", tc, tc);
	}

	// 4. 无密钥开发偏好文件（仅 ~/.gitconfig 与全局 gitignore）
	for (const pref of mounts.preferenceFiles) {
		args.push(...ensureParentSkeletonArgs(pref, createdDirs));
		args.push("--ro-bind", pref, pref);
	}

	// 5. 工作区与显式只读根、会话内动态只读授权
	const roPaths = new Set<string>([
		...mounts.readableRoots,
		...(policy.readOnly && resolveExistingDir(absCwd) ? [absCwd] : []),
		...(policy.dynamicReadPaths ?? [])
			.filter((p) => typeof p === "string" && isAbsolute(p) && existsSync(p) && !isExcludedPath(p, excluded))
			.map((p) => resolve(p)),
	]);
	for (const ro of roPaths) {
		args.push(...ensureParentSkeletonArgs(ro, createdDirs));
		args.push("--ro-bind", ro, ro);
	}

	// 6. 可写根（位于 /tmp tmpfs 与只读挂载之后，使工作区或 /tmp 下可写根生效）
	for (const rw of mounts.writableRoots) {
		args.push(...ensureParentSkeletonArgs(rw, createdDirs));
		args.push("--bind", rw, rw);
	}

	// 7. 动态批准的单个可写文件（非目录）
	for (const rwFile of policy.dynamicWritePaths ?? []) {
		if (!rwFile || !isAbsolute(rwFile) || isExcludedPath(rwFile, excluded)) continue;
		const abs = resolve(rwFile);
		try {
			if (statSync(abs).isFile()) {
				args.push(...ensureParentSkeletonArgs(abs, createdDirs));
				args.push("--bind", abs, abs);
			}
		} catch {
			// skip
		}
	}

	// 8. L3 敏感文件遮蔽：放在所有可写/只读挂载之后，确保目录挂载不会解除内部敏感文件的 EACCES 遮蔽
	if (mounts.maskedSensitiveFiles.length > 0) {
		const stub = ensureL3StubFile();
		if (stub) {
			for (const secretFile of mounts.maskedSensitiveFiles) {
				args.push("--ro-bind", stub, secretFile);
			}
		}
	}

	args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session");
	if (!policy.network) args.push("--unshare-net");
	args.push("--chdir", absCwd, "--", ...argv);
	return args;
}

export type SandboxProbeFn = (policy: SandboxPolicy) => { ok: boolean; reason?: string };

/**
 * 真实探测：按当前策略实际建立一次 bwrap 命名空间执行空命令（`true`），
 * 而不只是查 `bwrap --version`（后者在 AppArmor/userns 受限环境下会误报可用）。
 */
export function probeBubblewrapSandbox(policy: SandboxPolicy): { ok: boolean; reason?: string } {
	const result = spawnSync("bwrap", buildSandboxArgv(policy, ["true"]), {
		stdio: ["ignore", "ignore", "pipe"],
		encoding: "utf8",
		timeout: 3000,
		env: filterSandboxEnv(process.env, policy.envAllow),
	});
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return { ok: false, reason: "未检测到 bubblewrap (bwrap)，无法建立本机隔离执行边界" };
		}
		return { ok: false, reason: `bubblewrap (bwrap) 启动失败：${result.error.message}` };
	}
	if (result.status !== 0) {
		const stderr = (result.stderr ?? "").trim();
		const detail = stderr ? `：${stderr.split(/\r?\n/)[0]}` : `（退出码 ${result.status ?? "unknown"}）`;
		return { ok: false, reason: `bubblewrap (bwrap) 无法按当前策略建立命名空间${detail}` };
	}
	return { ok: true };
}

/** 探测当前环境能否提供本机沙箱。 */
export function detectSandboxCapabilities(
	policy: SandboxPolicy,
	bwrapAvailable?: boolean,
	platform: NodeJS.Platform = process.platform,
	probe?: SandboxProbeFn,
): SandboxCapabilities {
	const mounts = resolveSandboxMounts(policy);
	if (platform !== "linux") {
		return {
			available: false,
			reason: `本机沙箱后端当前只支持 Linux + bubblewrap（当前平台 ${platform}）`,
			filesystem: "none",
			network: "unknown",
			writableRoots: mounts.writableRoots,
			readableRoots: mounts.readableRoots,
			mounts,
		};
	}
	if (bwrapAvailable === false) {
		return {
			available: false,
			reason: "未检测到 bubblewrap (bwrap)，无法建立本机隔离执行边界",
			filesystem: "none",
			network: "unknown",
			writableRoots: mounts.writableRoots,
			readableRoots: mounts.readableRoots,
			mounts,
		};
	}
	if (bwrapAvailable === undefined) {
		if (!isBubblewrapAvailable()) {
			return {
				available: false,
				reason: "未检测到 bubblewrap (bwrap)，无法建立本机隔离执行边界",
				filesystem: "none",
				network: "unknown",
				writableRoots: mounts.writableRoots,
				readableRoots: mounts.readableRoots,
				mounts,
			};
		}
		const check = (probe ?? probeBubblewrapSandbox)(policy);
		if (!check.ok) {
			return {
				available: false,
				reason: check.reason ?? "bubblewrap (bwrap) 无法按当前策略建立命名空间",
				filesystem: "none",
				network: "unknown",
				writableRoots: mounts.writableRoots,
				readableRoots: mounts.readableRoots,
				mounts,
			};
		}
	}
	return {
		available: true,
		filesystem: policy.readOnly ? "same-view-read-only" : "same-view-readonly-except-writable-roots",
		network: policy.network ? "shared" : "unshared",
		writableRoots: mounts.writableRoots,
		readableRoots: mounts.readableRoots,
		mounts,
	};
}

/** 默认 runner：直接 spawn bwrap，参数不经 shell。 */
export const runBubblewrap: SandboxRunner = (argv, options = {}) =>
	new Promise<SandboxExecResult>((resolvePromise, rejectPromise) => {
		const child = spawn("bwrap", argv, {
			stdio: ["pipe", "pipe", "pipe"],
			env: options.env ?? process.env,
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => {
			child.kill("SIGKILL");
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		if (options.timeoutMs && options.timeoutMs > 0) {
			timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
		}
		child.stdout.on("data", (chunk: Buffer) => {
			stdout.push(chunk);
			options.onData?.(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (err) => {
			finish(() => rejectPromise(err));
		});
		child.on("close", (code) => {
			finish(() =>
				resolvePromise({
					code: typeof code === "number" ? code : 1,
					stdout: Buffer.concat(stdout),
					stderr: Buffer.concat(stderr),
				}),
			);
		});
		if (typeof options.stdin === "string") child.stdin.end(options.stdin);
		else child.stdin.end();
	});

/**
 * 统一沙箱失败报错：
 * - L1（未授权/不存在）严禁泄露宿主路径是否真实存在，只提示可调用 request_access；
 * - L3（存在可见但内容 EACCES）同样引导调用 request_access 申请权限。
 */
function formatSandboxExecError(cmd: string, targetPath: string | undefined, detail: string): string {
	if (/Permission denied|EACCES/i.test(detail)) {
		return `[sandbox] ${cmd} 执行失败: Permission denied（受保护文件不可读；如需访问，可调用 ${REQUEST_ACCESS_TOOL_NAME} 申请权限）`;
	}
	if (/No such file or directory|ENOENT/i.test(detail) || (cmd === "test" && detail.startsWith("exit "))) {
		const hint = targetPath ? `路径 '${targetPath}' 不存在或未在沙箱中授权` : "目标路径不存在或未在沙箱中授权";
		return `[sandbox] ${cmd} 执行失败: ${hint}（如需访问工作区外路径，可调用 ${REQUEST_ACCESS_TOOL_NAME} 申请权限）`;
	}
	return `[sandbox] ${cmd} 执行失败: ${detail}`;
}

/** 以沙箱 argv 执行并返回 stdout；非零退出统一抛错，避免把失败当空结果。 */
async function execText(
	policy: SandboxPolicy,
	runner: SandboxRunner,
	argv: string[],
	options: SandboxExecOptions = {},
	targetPath?: string,
): Promise<Buffer> {
	const result = await runner(buildSandboxArgv(policy, argv), {
		...options,
		env: options.env ?? filterSandboxEnv(process.env, policy.envAllow),
	});
	if (result.code !== 0) {
		const detail = result.stderr.toString("utf8").trim() || `exit ${result.code}`;
		throw new Error(formatSandboxExecError(argv[0], targetPath, detail));
	}
	return result.stdout;
}

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface SandboxOperations {
	read: ReadOperations;
	write: WriteOperations;
	edit: EditOperations;
	bash: BashOperations;
	ls: LsOperations;
	find: FindOperations;
	grepRun: (args: string[], cwd?: string, signal?: AbortSignal) => Promise<SandboxExecResult>;
}

export function createSandboxOperations(
	policy: SandboxPolicy,
	runner: SandboxRunner = runBubblewrap,
): SandboxOperations {
	const readFile = async (absolutePath: string): Promise<Buffer> =>
		execText(policy, runner, ["cat", "--", absolutePath], {}, absolutePath);

	const access = async (absolutePath: string): Promise<void> => {
		await execText(
			policy,
			runner,
			[
				"sh",
				"-c",
				'if [ ! -e "$1" ]; then echo "ENOENT: no such file" >&2; exit 2; fi; if [ ! -r "$1" ]; then echo "EACCES: Permission denied" >&2; exit 13; fi',
				"sh",
				absolutePath,
			],
			{},
			absolutePath,
		);
	};

	const read: ReadOperations = {
		readFile,
		access,
		async detectImageMimeType(absolutePath: string): Promise<string | null> {
			const ext = absolutePath.toLowerCase().slice(absolutePath.lastIndexOf("."));
			if (ext === ".png") return "image/png";
			if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
			if (ext === ".gif") return "image/gif";
			if (ext === ".webp") return "image/webp";
			return null;
		},
		createReadStream: async function* (absolutePath: string, options: { signal?: AbortSignal }) {
			const { spawn: spawnChild } = await import("node:child_process");
			const child = spawnChild("bwrap", buildSandboxArgv(policy, ["cat", "--", absolutePath]), {
				stdio: ["ignore", "pipe", "pipe"],
				env: filterSandboxEnv(process.env, policy.envAllow),
			});
			options.signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
			try {
				for await (const chunk of child.stdout) {
					yield chunk as Uint8Array;
				}
			} finally {
				if (child.exitCode === null) child.kill("SIGKILL");
			}
		},
	};

	const write: WriteOperations = {
		async writeFile(absolutePath: string, content: string): Promise<void> {
			await execText(
				policy,
				runner,
				["sh", "-c", 'cat > "$1"', "sh", absolutePath],
				{ stdin: content },
				absolutePath,
			);
		},
		async mkdir(dir: string): Promise<void> {
			await execText(policy, runner, ["mkdir", "-p", "--", dir], {}, dir);
		},
	};

	const edit: EditOperations = {
		readFile,
		writeFile: write.writeFile,
		access,
	};

	const bash: BashOperations = {
		async exec(command, cwd, options) {
			const scopedPolicy: SandboxPolicy = { ...policy, cwd };
			const result = await runner(buildSandboxArgv(scopedPolicy, ["sh", "-c", command]), {
				signal: options.signal,
				timeoutMs: options.timeout,
				onData: options.onData,
				env: filterSandboxEnv({ ...process.env, ...options.env }, policy.envAllow),
			});
			if (result.stderr.length > 0) options.onData?.(result.stderr);
			return { exitCode: result.code };
		},
	};

	const ls: LsOperations = {
		async exists(absolutePath: string): Promise<boolean> {
			const res = await runner(buildSandboxArgv(policy, ["test", "-e", absolutePath]), {
				env: filterSandboxEnv(process.env, policy.envAllow),
			});
			return res.code === 0;
		},
		async stat(absolutePath: string): Promise<{ isDirectory: () => boolean }> {
			const out = await execText(policy, runner, ["sh", "-c", 'if [ -d "$1" ]; then echo d; elif [ -e "$1" ]; then echo f; else exit 1; fi', "sh", absolutePath], {}, absolutePath);
			const isDir = out.toString("utf8").trim() === "d";
			return { isDirectory: () => isDir };
		},
		async readdir(absolutePath: string): Promise<string[]> {
			const out = await execText(policy, runner, ["ls", "-1A", "--", absolutePath], {}, absolutePath);
			return out
				.toString("utf8")
				.split(/\r?\n/)
				.filter((name) => name.length > 0);
		},
	};

	const find: FindOperations = {
		exists: ls.exists,
		async glob(pattern: string, searchCwd: string, options: { ignore: string[]; limit: number }): Promise<string[]> {
			const scopedPolicy: SandboxPolicy = { ...policy, cwd: searchCwd };
			const rgArgs = ["rg", "--files", "--no-config", "--hidden", "--glob", pattern];
			for (const ig of options.ignore) rgArgs.push("--glob", `!${ig}`);
			rgArgs.push("--", ".");
			const result = await runner(buildSandboxArgv(scopedPolicy, rgArgs), {
				env: filterSandboxEnv(process.env, policy.envAllow),
			});
			// rg --files 找不到任何文件时退出码 1（无匹配并非异常），仅 >1 为真错误
			if (result.code !== 0 && result.code !== 1) {
				const detail = result.stderr.toString("utf8").trim() || `exit ${result.code}`;
				throw new Error(formatSandboxExecError("rg", searchCwd, detail));
			}
			const lines = result.stdout
				.toString("utf8")
				.split(/\r?\n/)
				.map((l) => l.replace(/^\.\//, ""))
				.filter((l) => l.length > 0);
			return lines.slice(0, Math.max(1, options.limit));
		},
	};

	const grepRun = (args: string[], searchCwd?: string, signal?: AbortSignal): Promise<SandboxExecResult> => {
		const scopedPolicy: SandboxPolicy = searchCwd ? { ...policy, cwd: searchCwd } : policy;
		return runner(buildSandboxArgv(scopedPolicy, ["rg", ...args]), {
			signal,
			env: filterSandboxEnv(process.env, policy.envAllow),
		});
	};

	return { read, write, edit, bash, ls, find, grepRun };
}

/** 供工具层复用的失败文案：明确“未隔离”与可申请的宿主执行路径。 */
export function formatSandboxUnavailable(reason: string): string {
	return [
		`[sandbox] 本机隔离后端不可用：${reason}`,
		`文件与命令不会在未隔离的宿主环境静默执行。`,
		`如确需宿主执行，请通过 ${HOST_EXEC_TOOL_NAME} 工具提交单条命令与理由，由人工确认后执行。`,
	].join("\n");
}

/** 写入被只读根拒绝时的文案（驱动模型改用可写根或申请宿主执行）。 */
export function formatSandboxReadOnly(target: string, writableRoots: string[]): string {
	return [
		`[sandbox] EROFS: '${target}' 不在可写根内。`,
		`当前可写根：${writableRoots.join(", ") || "（无）"}`,
		`如需在宿主其他位置执行，请通过 ${HOST_EXEC_TOOL_NAME} 工具申请人工确认，或通过 ${REQUEST_ACCESS_TOOL_NAME} 申请目录权限。`,
	].join("\n");
}

/** 沙箱内目标路径是否落在可写根内（用于前置解释，不替代内核拒绝）。 */
export function isInsideWritableRoots(target: string, writableRoots: string[]): boolean {
	const absolute = resolve(target);
	return writableRoots.some((root) => absolute === root || absolute.startsWith(`${root}/`));
}

/** 格式化挂载诊断摘要（仅路径元数据，不回显内容或凭据）。 */
export function formatSandboxDiagnostics(caps: SandboxCapabilities): string {
	const m = caps.mounts;
	if (!m) return `available=${caps.available}, writableRoots=${caps.writableRoots.join(", ") || "(none)"}`;
	return [
		`systemRoots: ${m.systemRoots.join(", ") || "(none)"}`,
		`systemSymlinkTargets: ${m.systemSymlinkTargets.join(", ") || "(none)"}`,
		`toolchainRoots: ${m.toolchainRoots.join(", ") || "(none)"}`,
		`preferenceFiles: ${m.preferenceFiles.join(", ") || "(none)"}`,
		`readableRoots: ${m.readableRoots.join(", ") || "(none)"}`,
		`writableRoots: ${m.writableRoots.join(", ") || "(none)"}`,
		`maskedSensitiveFiles: ${m.maskedSensitiveFiles.length} (${m.maskedSensitiveFiles.join(", ") || "none"})`,
	].join("\n");
}

/** 后端的可用性快照，供状态展示与测试断言。 */
export function sandboxStatus(policy: SandboxPolicy): SandboxCapabilities & { bwrapInstalled: boolean } {
	return { ...detectSandboxCapabilities(policy), bwrapInstalled: existsSync("/usr/bin/bwrap") || isBubblewrapAvailable() };
}

export { shQuote };

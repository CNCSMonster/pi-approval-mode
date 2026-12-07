/**
 * sandbox-tools.ts
 *
 * 用同名工具覆盖内建 `read`/`write`/`edit`/`bash`，把实际 I/O 委托给本机沙箱后端。
 *
 * 关键边界：
 * - 覆盖只替换“执行入口”，参数校验、截断、行号、渲染与 `details` 形状仍复用内建实现；
 * - 审批仍由 `tool_call` 钩子负责，本层不重复弹窗、不改变裁决；
 * - 后端不可用时**失败关闭**，不静默回退宿主执行；
 * - 需要宿主执行时由模型调用 `host_exec` 工具申请，人工确认后执行。
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createSandboxOperations,
	detectSandboxCapabilities,
	formatSandboxUnavailable,
	HOST_EXEC_TOOL_NAME,
	REQUEST_ACCESS_TOOL_NAME,
	type SandboxCapabilities,
	type SandboxOperations,
	type SandboxPolicy,
	type SandboxProbeFn,
} from "./sandbox-backend.ts";
import { expandPresetRoots, presetIds } from "./sandbox-presets.ts";
import type { DynamicSandboxGrants } from "./sandbox-grants.ts";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export const SANDBOX_MODES: SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];

export function isSandboxMode(value: unknown): value is SandboxMode {
	return typeof value === "string" && (SANDBOX_MODES as string[]).includes(value);
}

export interface SandboxRuntime {
	/** true = 沙箱生效（mode 不是 danger-full-access）。 */
	enabled: boolean;
	/** 实际生效的沙箱模式。 */
	mode: SandboxMode;
	/** 配置请求的模式；与 mode 不同表示发生了降级。 */
	requestedMode: SandboxMode;
	/** 请求的模式无法建立，已按降级策略落到 danger-full-access。 */
	degraded: boolean;
	policy: SandboxPolicy;
	capabilities: SandboxCapabilities;
	/** 配置或能力层面的提示（未知预设、预设需要网络、降级原因等）。 */
	warnings: string[];
	/** 是否由默认值决定（未显式写 sandbox.mode / sandbox.enabled）。 */
	defaulted: boolean;
}

export type SandboxRuntimeProvider = () => SandboxRuntime | null;

export interface SandboxRuntimeConfig {
	/** 兼容旧配置：true = workspace-write，false = danger-full-access。 */
	enabled?: boolean;
	mode?: SandboxMode;
	/** 请求的模式无法建立时：degrade（默认）或 block（失败关闭）。 */
	onUnavailable?: "degrade" | "block";
	presets?: string[];
	writableRoots?: string[];
	readableRoots?: string[];
	network?: boolean;
	envAllow?: string[];
}

export interface SandboxResolveOptions {
	platform?: NodeJS.Platform;
	home?: string;
	probe?: SandboxProbeFn;
	excludedPaths?: string[];
}

function resolveRequestedMode(
	raw: SandboxRuntimeConfig | undefined,
): { mode: SandboxMode; defaulted: boolean; warnings: string[] } {
	if (raw?.mode !== undefined) {
		if (isSandboxMode(raw.mode)) return { mode: raw.mode, defaulted: false, warnings: [] };
		return {
			mode: "workspace-write",
			defaulted: true,
			warnings: [`未知 sandbox.mode ${JSON.stringify(raw.mode)}，已回退默认值；可用值：${SANDBOX_MODES.join(", ")}`],
		};
	}
	if (raw?.enabled === true) return { mode: "workspace-write", defaulted: false, warnings: [] };
	if (raw?.enabled === false) return { mode: "danger-full-access", defaulted: false, warnings: [] };
	return { mode: "workspace-write", defaulted: true, warnings: [] };
}

/**
 * 从配置解析运行时。
 *
 * 默认请求 `workspace-write`：有可用后端的平台（当前 Linux）直接隔离执行；没有后端的
 * 平台（当前 macOS/Windows）按 onUnavailable 处理，默认降级为 danger-full-access 并
 * 明确告警。请求 read-only / workspace-write 但后端不可用时同样默认降级；
 * `onUnavailable: "block"` 则保持请求模式并失败关闭。
 */
export function resolveSandboxRuntime(
	raw: SandboxRuntimeConfig | undefined,
	cwd: string,
	options: SandboxResolveOptions = {},
): SandboxRuntime {
	const platform = options.platform ?? process.platform;
	const requested = resolveRequestedMode(raw);
	const home = options.home ?? homedir();
	const network = raw?.network === true;
	const presetExpansion = expandPresetRoots(raw?.presets, home, network);
	const extraRoots = Array.isArray(raw?.writableRoots)
		? raw.writableRoots.filter((value): value is string => typeof value === "string" && value.length > 0)
		: [];
	const readableRoots = Array.isArray(raw?.readableRoots)
		? raw.readableRoots.filter((value): value is string => typeof value === "string" && value.length > 0)
		: [];
	const policy: SandboxPolicy = {
		cwd,
		readOnly: requested.mode === "read-only",
		writableRoots: requested.mode === "read-only" ? undefined : [...presetExpansion.roots, ...extraRoots],
		readableRoots,
		network,
		envAllow: Array.isArray(raw?.envAllow)
			? raw.envAllow.filter((value): value is string => typeof value === "string" && value.length > 0)
			: undefined,
		excludedPaths: options.excludedPaths,
	};
	const capabilities = detectSandboxCapabilities(policy, undefined, platform, options.probe);
	const warnings = [
		...requested.warnings,
		...presetExpansion.unknown.map(
			(id) => `未知沙箱预设 "${id}"，可用预设：${presetIds().join(", ")}`,
		),
		...presetExpansion.networkHints.map(
			(id) => `预设 "${id}" 首次安装依赖通常需要网络，当前 sandbox.network=false`,
		),
	];
	const shouldRun = requested.mode !== "danger-full-access";
	let mode = requested.mode;
	let degraded = false;
	if (shouldRun && !capabilities.available && raw?.onUnavailable !== "block") {
		mode = "danger-full-access";
		degraded = true;
		warnings.push(
			`请求的沙箱模式 ${JSON.stringify(requested.mode)} 不可用（${capabilities.reason ?? "未知原因"}），已降级为 danger-full-access（未隔离）。`,
		);
	}
	return {
		enabled: mode !== "danger-full-access",
		mode,
		requestedMode: requested.mode,
		degraded,
		policy,
		capabilities,
		warnings,
		defaulted: requested.defaulted,
	};
}

export interface SandboxedTools {
	read: ReturnType<typeof createReadTool>;
	write: ReturnType<typeof createWriteTool>;
	edit: ReturnType<typeof createEditTool>;
	bash: ReturnType<typeof createBashTool>;
	ls: ReturnType<typeof createLsTool>;
	find: ReturnType<typeof createFindTool>;
	grep: ReturnType<typeof createGrepTool>;
}

export type SandboxOperationsFactory = (policy: SandboxPolicy) => SandboxOperations;

const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_CHARS = 500;

function decodeRgJsonText(data: any): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

/**
 * 沙箱版 grep：复用 createGrepTool 的 schema/label/渲染元数据，只把 execute()
 * 中的 rg 执行路由到沙箱后端（因 Pi 的 GrepOperations 不接管 rg 子进程），
 * 并保持相同的行数/字节截断与 details 形状。
 */
function createSandboxedGrepTool(cwd: string, operations: SandboxOperations): ReturnType<typeof createGrepTool> {
	const base = createGrepTool(cwd);
	return {
		...base,
		async execute(_id: string, params: any, signal?: AbortSignal) {
			if (signal?.aborted) throw new Error("Operation aborted");
			const searchPath = resolve(cwd, params?.path || ".");
			if (!(await operations.ls.exists(searchPath))) {
				throw new Error(`Path not found: ${searchPath}`);
			}
			const isDir = (await operations.ls.stat(searchPath)).isDirectory();
			const contextValue =
				params?.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
			const effectiveLimit = Math.max(1, Math.floor(params?.limit ?? GREP_DEFAULT_LIMIT));

			const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
			if (params?.ignoreCase) args.push("--ignore-case");
			if (params?.literal) args.push("--fixed-strings");
			if (params?.glob) args.push("--glob", String(params.glob).replace(/^(!?)(?:\.\/)+/, "$1"));
			if (contextValue > 0) args.push("--context", String(contextValue));
			args.push("--", String(params?.pattern ?? ""), isDir ? "." : searchPath);

			const res = await operations.grepRun(args, isDir ? searchPath : cwd, signal);
			if (signal?.aborted) throw new Error("Operation aborted");
			// 目录搜索时，工作区内 L3 遮蔽文件（如 .env）会触发 rg 退出码 2（部分文件 EACCES），
			// 但其余合法文件的匹配仍正常输出在 stdout；仅当非目录或无输出且真错误时抛错。
			const stdoutText = res.stdout.toString("utf8");
			const stderrText = res.stderr.toString("utf8").trim();
			const partialAccessDenied = isDir && res.code === 2 && /Permission denied/i.test(stderrText);
			if (res.code !== 0 && res.code !== 1 && !partialAccessDenied) {
				const errMsg = stderrText || `ripgrep exited with code ${res.code}`;
				throw new Error(errMsg);
			}

			const formatPath = (filePath: string) => {
				if (isDir) {
					const rel = relative(searchPath, resolve(searchPath, filePath));
					if (rel && !rel.startsWith("..")) return rel.replace(/\\/g, "/");
				}
				return filePath.split("/").pop() ?? filePath;
			};

			let matchCount = 0;
			let matchLimitReached = false;
			let linesTruncated = false;
			let outputBytes = 0;
			let outputLineCount = 0;
			let lastFile: string | undefined;
			let limitHit = false;
			let trailingContextEnd = 0;
			const outputLines: string[] = [];

			const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
				lastFile = filePath;
				const relPath = formatPath(filePath);
				const sanitized = lineText.replace(/\r?\n?$/, "");
				const { text: truncatedText, wasTruncated } = truncateLine(sanitized, GREP_MAX_LINE_CHARS);
				if (wasTruncated) linesTruncated = true;
				const line = isMatch ? `${relPath}:${lineNumber}: ${truncatedText}` : `${relPath}-${lineNumber}- ${truncatedText}`;
				if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
				outputBytes += Buffer.byteLength(line, "utf-8") + 1;
				outputLineCount++;
			};

			for (const rawLine of stdoutText.split(/\r?\n/)) {
				if (!rawLine.trim()) continue;
				let event: any;
				try {
					event = JSON.parse(rawLine);
				} catch {
					continue;
				}
				const isMatch = event.type === "match";
				if (!isMatch && event.type !== "context") continue;
				const filePath = decodeRgJsonText(event.data?.path);
				const lineNumber = event.data?.line_number;
				if (!filePath || typeof lineNumber !== "number") continue;
				const lineText = decodeRgJsonText(event.data?.lines);
				if (!limitHit) {
					pushLine(filePath, lineNumber, lineText, isMatch);
					if (!isMatch) continue;
					matchCount++;
					if (matchCount >= effectiveLimit) {
						limitHit = true;
						trailingContextEnd = lineNumber + contextValue;
					}
					continue;
				}
				const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
				if (inWindow) pushLine(filePath, lineNumber, lineText, false);
				if (isMatch) matchLimitReached = true;
				if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) break;
			}

			if (matchCount === 0) {
				return { content: [{ type: "text", text: "No matches found" }], details: undefined };
			}

			const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			truncation.totalLines = outputLineCount;
			truncation.totalBytes = outputBytes - 1;
			let output = truncation.content;
			const details: Record<string, any> = {};
			const notices: string[] = [];
			if (matchLimitReached) {
				notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
				details.matchLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (linesTruncated) {
				notices.push(`Some lines truncated to ${GREP_MAX_LINE_CHARS} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}
			if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
			return {
				content: [{ type: "text", text: output }],
				details: Object.keys(details).length > 0 ? details : undefined,
			} as any;
		},
	};
}

/** 构造沙箱版内建工具；operations 可注入，便于测试路由而不启动真实沙箱。 */
export function createSandboxedTools(
	cwd: string,
	policy: SandboxPolicy,
	factory: SandboxOperationsFactory = (value) => createSandboxOperations(value),
): SandboxedTools {
	const operations = factory(policy);
	return {
		read: createReadTool(cwd, { operations: operations.read }),
		write: createWriteTool(cwd, { operations: operations.write }),
		edit: createEditTool(cwd, { operations: operations.edit }),
		bash: createBashTool(cwd, { operations: operations.bash }),
		ls: createLsTool(cwd, { operations: operations.ls }),
		find: createFindTool(cwd, { operations: operations.find }),
		grep: createSandboxedGrepTool(cwd, operations),
	};
}

function assertAvailable(runtime: SandboxRuntime): void {
	if (!runtime.capabilities.available) {
		throw new Error(formatSandboxUnavailable(runtime.capabilities.reason ?? "未知原因"));
	}
}

/**
 * 在宿主上执行单条命令（`host_exec` 的实现）。
 * 审批由 `tool_call` 钩子强制走人工确认；此处只负责真实执行与输出回传。
 */
export function runHostCommand(
	command: string,
	cwd: string,
	options: { signal?: AbortSignal; onData?: (chunk: Buffer) => void } = {},
): Promise<{ exitCode: number; output: string }> {
	return new Promise((resolvePromise) => {
		const child = spawn("sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		options.signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			options.onData?.(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", (err) => resolvePromise({ exitCode: 1, output: String(err) }));
		child.on("close", (code) =>
			resolvePromise({
				exitCode: typeof code === "number" ? code : 1,
				output: Buffer.concat(chunks).toString("utf8"),
			}),
		);
	});
}

const TOOL_LABELS: Record<keyof SandboxedTools, string> = {
	read: "read (sandboxed)",
	write: "write (sandboxed)",
	edit: "edit (sandboxed)",
	bash: "bash (sandboxed)",
	ls: "ls (sandboxed)",
	find: "find (sandboxed)",
	grep: "grep (sandboxed)",
};

export interface SandboxRegistrationResult {
	/** 本次由本插件接管的工具名。 */
	registered: string[];
	/** 已被其他扩展或 SDK 占用、因而拒绝覆盖的工具名。 */
	conflicts: string[];
}

// 同一 pi 实例只接管一次；session_start 可能因切换会话再次触发，重复检测会把自己的工具误判为冲突。
const registrationState = new WeakMap<object, Set<string>>();

/**
 * 注册同名覆盖工具与宿主执行申请工具。
 *
 * 只在沙箱启用时由 session_start 调用，未启用时不占用任何内建工具名，
 * 避免与其它注册同名工具的扩展互相顶掉。跨扩展同名注册是“先注册者生效”，
 * 因此一旦发现某个名字已被非内建来源占用，就放弃覆盖并报告冲突，而不是静默抢占。
 */
export function registerSandboxTools(
	pi: ExtensionAPI,
	getRuntime: SandboxRuntimeProvider,
	factory?: SandboxOperationsFactory,
	grants?: DynamicSandboxGrants,
): SandboxRegistrationResult {
	if (typeof (pi as any).registerTool !== "function") return { registered: [], conflicts: [] };
	const state = registrationState.get(pi as object) ?? new Set<string>();
	registrationState.set(pi as object, state);
	const conflicts: string[] = [];
	const infos = typeof (pi as any).getAllTools === "function" ? ((pi as any).getAllTools() as Array<any>) : null;
	for (const name of ["read", "write", "edit", "bash", "ls", "find", "grep"]) {
		if (state.has(name) || !infos) continue;
		const info = infos.find((tool) => tool?.name === name);
		if (info && info.sourceInfo?.source !== "builtin") conflicts.push(name);
	}
	const canRegister = (name: string): boolean => !conflicts.includes(name) && !state.has(name);
	const cache = new Map<string, SandboxedTools>();
	const buildEffectivePolicy = (cwd: string, runtime: SandboxRuntime): SandboxPolicy => {
		const overlay = grants?.toPolicyOverlay();
		if (!overlay) return { ...runtime.policy, cwd };
		return {
			...runtime.policy,
			cwd,
			dynamicReadPaths: overlay.dynamicReadPaths,
			dynamicWritePaths: overlay.dynamicWritePaths,
			unmaskedSensitivePaths: overlay.unmaskedSensitivePaths,
		};
	};
	const toolsFor = (cwd: string, runtime: SandboxRuntime): SandboxedTools => {
		const eff = buildEffectivePolicy(cwd, runtime);
		const key = [
			cwd,
			eff.readOnly ? 1 : 0,
			eff.writableRoots?.join("|") ?? "",
			eff.readableRoots?.join("|") ?? "",
			eff.dynamicReadPaths?.join("|") ?? "",
			eff.dynamicWritePaths?.join("|") ?? "",
			eff.unmaskedSensitivePaths?.join("|") ?? "",
			eff.network ? 1 : 0,
			eff.envAllow?.join("|") ?? "",
		].join("::");
		let tools = cache.get(key);
		if (!tools) {
			tools = createSandboxedTools(cwd, eff, factory);
			cache.set(key, tools);
		}
		return tools;
	};

	const delegate = (name: keyof SandboxedTools, hostFactory: (cwd: string) => any) =>
		async function execute(this: unknown, id: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx?: any) {
			const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
			const runtime = getRuntime();
			if (!runtime?.enabled) return hostFactory(cwd).execute(id, params, signal, onUpdate);
			assertAvailable(runtime);
			return toolsFor(cwd, runtime)[name].execute(id, params, signal, onUpdate);
		};

	const registered: string[] = [];
	// 展开内建工具定义而不是只挑 name/parameters/execute：promptSnippet、promptGuidelines、
	// outputSchema、constrainedSampling 与 prepareArguments 都影响模型提示和结果处理，丢掉会改变行为。
	if (canRegister("read")) {
		pi.registerTool({
			...createReadTool(process.cwd()),
			label: TOOL_LABELS.read,
			execute: delegate("read", (cwd) => createReadTool(cwd)),
		} as any);
		state.add("read");
		registered.push("read");
	}
	if (canRegister("write")) {
		pi.registerTool({
			...createWriteTool(process.cwd()),
			label: TOOL_LABELS.write,
			execute: delegate("write", (cwd) => createWriteTool(cwd)),
		} as any);
		state.add("write");
		registered.push("write");
	}
	if (canRegister("edit")) {
		pi.registerTool({
			...createEditTool(process.cwd()),
			label: TOOL_LABELS.edit,
			execute: delegate("edit", (cwd) => createEditTool(cwd)),
		} as any);
		state.add("edit");
		registered.push("edit");
	}
	if (canRegister("bash")) {
		pi.registerTool({
			...createBashTool(process.cwd()),
			label: TOOL_LABELS.bash,
			execute: delegate("bash", (cwd) => createBashTool(cwd)),
		} as any);
		state.add("bash");
		registered.push("bash");
	}
	if (canRegister("ls")) {
		pi.registerTool({
			...createLsTool(process.cwd()),
			label: TOOL_LABELS.ls,
			execute: delegate("ls", (cwd) => createLsTool(cwd)),
		} as any);
		state.add("ls");
		registered.push("ls");
	}
	if (canRegister("find")) {
		pi.registerTool({
			...createFindTool(process.cwd()),
			label: TOOL_LABELS.find,
			execute: delegate("find", (cwd) => createFindTool(cwd)),
		} as any);
		state.add("find");
		registered.push("find");
	}
	if (canRegister("grep")) {
		pi.registerTool({
			...createGrepTool(process.cwd()),
			label: TOOL_LABELS.grep,
			execute: delegate("grep", (cwd) => createGrepTool(cwd)),
		} as any);
		state.add("grep");
		registered.push("grep");
	}

	if (!state.has(HOST_EXEC_TOOL_NAME)) {
		pi.registerTool({
			name: HOST_EXEC_TOOL_NAME,
			label: "host_exec (requires human approval)",
			description:
				"Request one shell command to run on the host outside the sandbox. Every call requires explicit human approval and is denied in headless sessions.",
			parameters: Type.Object({
				command: Type.String({ description: "Single shell command to run on the host" }),
				reason: Type.String({ description: "Why the sandbox cannot satisfy this request" }),
			}),
			async execute(id: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx?: any) {
				const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
				if (typeof params?.command !== "string" || params.command.trim() === "") {
					throw new Error(`${HOST_EXEC_TOOL_NAME} requires a non-empty command string`);
				}
				const result = await runHostCommand(params.command, cwd, {
					signal,
					onData: undefined,
				});
				const text = result.output.length > 0 ? result.output : `(no output, exit ${result.exitCode})`;
				onUpdate?.({ content: [{ type: "text", text }] });
				return {
					content: [{ type: "text", text }],
					details: { exitCode: result.exitCode, reason: params.reason },
				};
			},
		} as any);
	}
	state.add(HOST_EXEC_TOOL_NAME);

	if (!state.has(REQUEST_ACCESS_TOOL_NAME)) {
		pi.registerTool({
			name: REQUEST_ACCESS_TOOL_NAME,
			label: "request_access (sandbox boundary grant)",
			description:
				"Request sandbox read or write access for paths blocked by sandbox isolation (L1 missing/unauthorized or L3 protected sensitive files) before running tools.",
			parameters: Type.Object({
				paths: Type.Array(Type.String({ description: "Absolute or workspace-relative file/directory paths" }), {
					minItems: 1,
				}),
				access: Type.Union([Type.Literal("read"), Type.Literal("write")]),
				scope: Type.Union([Type.Literal("temporary"), Type.Literal("session"), Type.Literal("workspace")]),
				reason: Type.String({ description: "Why access to these paths is required" }),
			}),
			async execute(_id: string, params: any) {
				// 实际审批、授予时效与持久化均在 tool_call 钩子裁决后记录；此处返回最终生效摘要。
				const active = grants?.listActive() ?? [];
				const latest = active.at(-1);
				const summary = latest
					? `已授予 ${latest.access} 权限（范围：${latest.scope}${latest.expiresAt ? `，有效期至 ${new Date(latest.expiresAt).toISOString()}` : ""}）：${latest.paths.join(", ")}`
					: `已受理访问请求：${Array.isArray(params?.paths) ? params.paths.join(", ") : ""}`;
				return {
					content: [{ type: "text", text: summary }],
					details: latest ?? { paths: params?.paths, access: params?.access, scope: params?.scope },
				};
			},
		} as any);
	}
	state.add(REQUEST_ACCESS_TOOL_NAME);
	return { registered, conflicts };
}

/**
 * sandbox-grants.ts
 *
 * 会话内动态沙箱扩权与参数校验（request_access）：
 * - 校验并规范化申请路径（拒绝空路径、非法/不可解析或落入不可暴露审计目录的路径）；
 * - 识别路径是否命中敏感规则（isProtectedPath / 真实路径解析）；
 * - 维护当前轮次（turn）、定时租约（TTL）与本会话（session）的动态只读/可写及显式解封清单；
 * - 过期自动失效，并支持撤销与写入已受信项目配置（.pi/approval-config.json）。
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isProtectedPath } from "./heuristic-guard.ts";

export type RequestAccessKind = "read" | "write";
export type RequestAccessScope = "temporary" | "session" | "workspace";
export type GrantedAccessScope = "turn" | "ttl" | "session" | "workspace";

export interface RequestAccessParams {
	paths: string[];
	access: RequestAccessKind;
	scope: RequestAccessScope;
	reason: string;
}

export interface DynamicGrantEntry {
	id: string;
	paths: string[];
	access: RequestAccessKind;
	scope: GrantedAccessScope;
	sensitive: boolean;
	reason: string;
	grantedBy: "human" | "classifier";
	createdAt: number;
	expiresAt?: number;
}

export interface RequestAccessValidationResult {
	ok: boolean;
	error?: string;
	normalizedPaths: string[];
	access: RequestAccessKind;
	requestedScope: RequestAccessScope;
	reason: string;
	sensitive: boolean;
	sensitivePaths: string[];
}

function isSubOrEqual(candidate: string, parent: string): boolean {
	if (parent === "/") return true;
	return candidate === parent || candidate.startsWith(`${parent}/`);
}

function normalizeCandidatePath(raw: string, cwd: string): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
	try {
		if (existsSync(abs)) return realpathSync(abs);
	} catch {
		return null;
	}
	return abs;
}

/** 校验 request_access 参数，并判定是否涉及敏感路径或不可暴露的审计目录。 */
export function validateRequestAccessInput(
	input: Record<string, unknown>,
	cwd: string,
	excludedPaths: readonly string[] = [],
): RequestAccessValidationResult {
	const accessRaw = input.access;
	if (accessRaw !== "read" && accessRaw !== "write") {
		return {
			ok: false,
			error: "request_access 的 access 仅允许 'read' 或 'write'",
			normalizedPaths: [],
			access: "read",
			requestedScope: "temporary",
			reason: "",
			sensitive: false,
			sensitivePaths: [],
		};
	}

	const scopeRaw = input.scope;
	if (scopeRaw !== "temporary" && scopeRaw !== "session" && scopeRaw !== "workspace") {
		return {
			ok: false,
			error: "request_access 的 scope 仅允许 'temporary'、'session' 或 'workspace'",
			normalizedPaths: [],
			access: accessRaw,
			requestedScope: "temporary",
			reason: "",
			sensitive: false,
			sensitivePaths: [],
		};
	}

	const reason = typeof input.reason === "string" ? input.reason.trim() : "";
	if (!reason) {
		return {
			ok: false,
			error: "request_access 必须填写非空 reason",
			normalizedPaths: [],
			access: accessRaw,
			requestedScope: scopeRaw,
			reason: "",
			sensitive: false,
			sensitivePaths: [],
		};
	}

	const rawPaths = Array.isArray(input.paths) ? input.paths : [];
	if (rawPaths.length === 0) {
		return {
			ok: false,
			error: "request_access 的 paths 不能为空数组",
			normalizedPaths: [],
			access: accessRaw,
			requestedScope: scopeRaw,
			reason,
			sensitive: false,
			sensitivePaths: [],
		};
	}

	const normalizedSet = new Set<string>();
	for (const item of rawPaths) {
		if (typeof item !== "string") {
			return {
				ok: false,
				error: "request_access 包含非字符串路径",
				normalizedPaths: [],
				access: accessRaw,
				requestedScope: scopeRaw,
				reason,
				sensitive: false,
				sensitivePaths: [],
			};
		}
		const norm = normalizeCandidatePath(item, cwd);
		if (!norm) {
			return {
				ok: false,
				error: `request_access 存在非法路径：${JSON.stringify(item)}`,
				normalizedPaths: [],
				access: accessRaw,
				requestedScope: scopeRaw,
				reason,
				sensitive: false,
				sensitivePaths: [],
			};
		}
		for (const ex of excludedPaths) {
			if (!ex) continue;
			const absEx = resolve(ex);
			if (isSubOrEqual(norm, absEx) || isSubOrEqual(absEx, norm)) {
				return {
					ok: false,
					error: `审计或采集受控目录禁止通过 request_access 放行：${norm}`,
					normalizedPaths: [],
					access: accessRaw,
					requestedScope: scopeRaw,
					reason,
					sensitive: true,
					sensitivePaths: [norm],
				};
			}
		}
		normalizedSet.add(norm);
	}

	const normalizedPaths = [...normalizedSet];
	const sensitivePaths = normalizedPaths.filter((p) => isProtectedPath(p));
	return {
		ok: true,
		normalizedPaths,
		access: accessRaw,
		requestedScope: scopeRaw,
		reason,
		sensitive: sensitivePaths.length > 0,
		sensitivePaths,
	};
}

/** 会话内动态沙箱扩权台账（负责挂载注入、TTL 过期、轮次收回与撤销）。 */
export class DynamicSandboxGrants {
	private entries: DynamicGrantEntry[] = [];
	private seq = 0;

	addGrant(params: {
		paths: string[];
		access: RequestAccessKind;
		scope: GrantedAccessScope;
		sensitive: boolean;
		reason: string;
		grantedBy: "human" | "classifier";
		durationMinutes?: number;
		now?: number;
	}): DynamicGrantEntry {
		const now = params.now ?? Date.now();
		const expiresAt =
			params.scope === "ttl" && params.durationMinutes && params.durationMinutes > 0
				? now + Math.round(params.durationMinutes * 60_000)
				: undefined;
		const entry: DynamicGrantEntry = {
			id: `grant-${++this.seq}`,
			paths: [...params.paths],
			access: params.access,
			scope: params.scope,
			sensitive: params.sensitive,
			reason: params.reason,
			grantedBy: params.grantedBy,
			createdAt: now,
			expiresAt,
		};
		this.entries.push(entry);
		return entry;
	}

	/** 清理已到期的 TTL 授权，返回本次过期撤销的条目。 */
	pruneExpired(now: number = Date.now()): DynamicGrantEntry[] {
		const expired: DynamicGrantEntry[] = [];
		const kept: DynamicGrantEntry[] = [];
		for (const entry of this.entries) {
			if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
				expired.push(entry);
			} else {
				kept.push(entry);
			}
		}
		this.entries = kept;
		return expired;
	}

	/** 轮次结束或新轮次开始时收回所有 turn 级临时授权。 */
	clearTurnGrants(): DynamicGrantEntry[] {
		const removed = this.entries.filter((e) => e.scope === "turn");
		this.entries = this.entries.filter((e) => e.scope !== "turn");
		return removed;
	}

	/** 按 ID 撤销或清空全部会话内动态授权。 */
	revoke(id?: string): DynamicGrantEntry[] {
		if (!id) {
			const all = [...this.entries];
			this.entries = [];
			return all;
		}
		const removed = this.entries.filter((e) => e.id === id);
		this.entries = this.entries.filter((e) => e.id !== id);
		return removed;
	}

	listActive(now: number = Date.now()): DynamicGrantEntry[] {
		this.pruneExpired(now);
		return [...this.entries];
	}

	/** 投影为当前可注入沙箱策略的动态只读/可写路径及显式解封的敏感文件列表。 */
	toPolicyOverlay(now: number = Date.now()): {
		dynamicReadPaths: string[];
		dynamicWritePaths: string[];
		unmaskedSensitivePaths: string[];
	} {
		const active = this.listActive(now);
		const readSet = new Set<string>();
		const writeSet = new Set<string>();
		const unmaskedSet = new Set<string>();
		for (const entry of active) {
			for (const p of entry.paths) {
				if (entry.access === "write") {
					writeSet.add(p);
					readSet.add(p);
				} else {
					readSet.add(p);
				}
				// 仅显式点名批准敏感文件本身（isProtectedPath(p) 且为文件）时解封 L3 遮蔽；
				// 批准父目录不顺带解封内部敏感文件。
				if (isProtectedPath(p)) {
					try {
						if (statSync(p).isFile()) unmaskedSet.add(p);
					} catch {
						// ignore missing
					}
				}
			}
		}
		return {
			dynamicReadPaths: [...readSet],
			dynamicWritePaths: [...writeSet],
			unmaskedSensitivePaths: [...unmaskedSet],
		};
	}
}

/**
 * 持久化“本工作区允许”到已受信项目配置文件 `.pi/approval-config.json`。
 * 仅限人类在已受信工作区对非敏感路径的只读/写入确认时调用。
 */
export function persistWorkspaceSandboxRoots(
	cwd: string,
	paths: readonly string[],
	access: RequestAccessKind,
	isTrusted: boolean,
): { ok: boolean; filePath?: string; error?: string } {
	if (!isTrusted) {
		return { ok: false, error: "当前工作区未受信任，禁止持久化沙箱根目录到项目配置" };
	}
	for (const p of paths) {
		if (isProtectedPath(p)) {
			return { ok: false, error: `敏感文件不可写入项目级永久配置：${p}` };
		}
	}
	const piDir = join(cwd, ".pi");
	const filePath = join(piDir, "approval-config.json");
	try {
		if (!existsSync(piDir)) mkdirSync(piDir, { recursive: true });
		let current: Record<string, any> = {};
		if (existsSync(filePath)) {
			try {
				current = JSON.parse(readFileSync(filePath, "utf-8"));
			} catch {
				current = {};
			}
		}
		const sandbox = current.sandbox && typeof current.sandbox === "object" ? { ...current.sandbox } : {};
		const key = access === "write" ? "writableRoots" : "readableRoots";
		const existing = Array.isArray(sandbox[key]) ? sandbox[key].filter((v: unknown) => typeof v === "string") : [];
		sandbox[key] = [...new Set([...existing, ...paths.map((p) => resolve(p))])];
		const next = { ...current, sandbox };
		writeFileSync(filePath, JSON.stringify(next, null, 2), "utf-8");
		return { ok: true, filePath };
	} catch (err) {
		return { ok: false, error: `写入项目配置失败：${String(err)}` };
	}
}

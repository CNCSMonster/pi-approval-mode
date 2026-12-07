// approval-config.ts —— 模式词汇表与配置文件加载（纯模块，零 pi 运行时依赖，可单测）
//
// 从 approval-mode.ts 抽出：ApprovalMode 类型、旧名别名归一入口（normalizeMode）、
// 配置文件格式与带信任闸的加载逻辑。agentDir 由调用方注入（运行时传 getAgentDir()，
// 单测传临时目录），项目配置目录硬编码 ".pi"（与 permission-engine 规则文件路径约定一致）。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logClassifierDebug } from "./logger.ts";
import type { DenialLimits } from "./denial-tracker.ts";
import type { CaptureDatasetConfig } from "./approval-capture.ts";

// ==========================================
// 审批模式词汇表与旧名别名（v0.3.0: default → manual）
// ==========================================

export type ApprovalMode = "manual" | "auto-edit" | "auto" | "yolo" | "readonly" | "dontAsk" | "plan";

export const ALL_MODES: ApprovalMode[] = ["manual", "auto-edit", "auto", "yolo", "readonly", "dontAsk"];

/** 旧模式名别名：兼容既有配置、CLI 参数与历史会话状态（plan 归一化为 readonly，default 归一化为 manual）。 */
const MODE_ALIAS: Record<string, ApprovalMode> = { default: "manual", plan: "readonly", dontask: "dontAsk" };

/** 规范化模式字符串：接受旧别名，返回合法模式或 undefined（非法值交由内置默认回退）。 */
export function normalizeMode(value: unknown): ApprovalMode | undefined {
	if (typeof value !== "string") return undefined;
	const aliased = MODE_ALIAS[value] ?? value;
	return ALL_MODES.includes(aliased as ApprovalMode) ? (aliased as ApprovalMode) : undefined;
}

// ==========================================
// 配置文件格式定义 (~/.pi/agent/approval-config.json)
// ==========================================

export interface LoopDetectionConfig {
	identicalThreshold?: number; // 连续同名同参熔断阈值（默认 3）
	denialThreshold?: number; // 连续被拒熔断阈值（默认 3）
	stagnationThreshold?: number; // 参数颠簸停滞熔断阈值（默认 6）
}

// ==========================================
// 分类器思考档位词汇表 (Extended Thinking Levels)
// 取值域：off / minimal / low / medium / high / xhigh / max
// ==========================================

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const EXTENDED_THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (EXTENDED_THINKING_LEVELS as readonly string[]).includes(value);
}

// ==========================================
// 审批弹窗应答超时 (Approval Ack Timeout)
// 单位：秒；0 = 一直阻塞。会话级启动参数可覆盖配置文件。
// ==========================================

export const APPROVAL_ACK_TIMEOUT_DEFAULT_SECONDS = 0;
export const APPROVAL_ACK_TIMEOUT_MAX_SECONDS = 86400;

export interface ApprovalAckTimeoutResolution {
	seconds: number;
	violated: boolean;
	reason?: string;
}

export function resolveApprovalAckTimeout(raw: unknown): ApprovalAckTimeoutResolution {
	if (typeof raw === "undefined") {
		return { seconds: APPROVAL_ACK_TIMEOUT_DEFAULT_SECONDS, violated: false };
	}
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > APPROVAL_ACK_TIMEOUT_MAX_SECONDS) {
		return {
			seconds: APPROVAL_ACK_TIMEOUT_DEFAULT_SECONDS,
			violated: true,
			reason: `approvalAckTimeout 收到 ${typeof raw === "number" ? String(raw) : JSON.stringify(raw)}（须为 0–${APPROVAL_ACK_TIMEOUT_MAX_SECONDS} 的整数秒，0 = 一直阻塞）`,
		};
	}
	return { seconds: raw, violated: false };
}

export interface ApprovalAckFlagResolution {
	seconds?: number;
	violated: boolean;
	reason?: string;
}

export function resolveApprovalAckFlag(raw: unknown): ApprovalAckFlagResolution {
	if (raw === undefined || raw === null || raw === "") {
		return { violated: false };
	}
	if (raw === "never") {
		return { seconds: 0, violated: false };
	}
	if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
		return { violated: true, reason: `--approval-ack-timeout 收到 ${JSON.stringify(raw)}（须为正整数秒或 never）` };
	}
	const seconds = Number(raw);
	if (!Number.isInteger(seconds) || seconds < 0 || seconds > APPROVAL_ACK_TIMEOUT_MAX_SECONDS) {
		return { violated: true, reason: `--approval-ack-timeout 收到 ${raw}（须为 0–${APPROVAL_ACK_TIMEOUT_MAX_SECONDS} 的整数秒或 never）` };
	}
	return { seconds, violated: false };
}

export interface SandboxConfigFile {
	enabled?: boolean; // 兼容旧配置：true = workspace-write，false = danger-full-access
	mode?: "read-only" | "workspace-write" | "danger-full-access";
	onUnavailable?: "degrade" | "block";
	presets?: string[]; // 常用工具链缓存预设（node/python/rust/go/java/playwright/deno/bun）
	writableRoots?: string[]; // 额外可写根；工作目录始终可写
	readableRoots?: string[]; // 额外只读根（长期放行的绝对路径，不覆盖敏感遮蔽）
	network?: boolean; // true = 共享宿主网络；默认 false
	envAllow?: string[]; // 额外透传的环境变量名或前缀通配（如 "MY_*"）
}

export interface ApprovalConfigFile {
	classifierModel?: string; // 审批分类器模型，例如 "llm-proxy-openai-chat/gemini-3.8-flash-high-lp"
	classifierStage1Model?: string; // 审批分类器 Stage 1 (快筛) 模型
	classifierStage2Model?: string; // 审批分类器 Stage 2 (复核) 模型
	classifierStage1Thinking?: ThinkingLevel; // Stage 1 思考档位 (off..max)
	classifierStage2Thinking?: ThinkingLevel; // Stage 2 思考档位 (off..max)
	defaultMode?: ApprovalMode; // 默认启动模式，例如 "auto" 或 "manual"（旧值 "default" 自动映射为 manual）
	classifierTimeoutMs?: number; // Stage 1 快筛超时毫秒数 (默认 1500ms)
	classifierStage2TimeoutMs?: number; // Stage 2 复核超时毫秒数 (缺省 = Stage 1 × 2)
	approvalAckTimeout?: number; // 审批弹窗无人应答超时（秒；0 = 一直阻塞，会话启动参数可覆盖）
	approvalRecordEnabled?: boolean; // 是否保存最小审批记录（默认 true；显式 false 关闭留痕）
	sandbox?: SandboxConfigFile; // 本机隔离执行后端（默认请求 workspace-write）
	loopDetection?: LoopDetectionConfig; // 死循环与连续失败统计熔断阈值用户偏好配置
	denialLimits?: Partial<DenialLimits>; // 无头拦截与连续失败阈值 (对齐 Qwen Code)
	headlessAbortOnDenialCap?: boolean; // 已废弃，仅用于迁移提示
	captureDataset?: CaptureDatasetConfig; // 业务场景数据采集（单向开启：全局/env 可开，项目级只能收紧）
	comment?: string;
}

export interface LoadApprovalConfigResult {
	config: ApprovalConfigFile;
	projectConfigFound: boolean;
	projectConfigBlocked: boolean;
	deprecatedDenialCapKeys: string[];
}

/**
 * 加载配置文件（工作区 .pi/approval-config.json 需经信任闸核验后方可覆盖全局配置）。
 *
 * 信任闸为**文件粒度**：未受信任时项目级配置整份跳过（含 defaultMode 等任意键），
 * 杜绝恶意仓库经 `defaultMode: "yolo"` 静默提权。
 *
 * @param cwd        工作区根目录
 * @param isTrusted  项目是否受信任（ctx.isProjectTrusted()）
 * @param agentDir   pi agent 配置目录（运行时 getAgentDir()，单测注入临时目录）
 */
export function loadApprovalConfig(
	cwd: string,
	isTrusted: boolean,
	agentDir: string,
): LoadApprovalConfigResult {
	let config: ApprovalConfigFile = {};
	let projectConfigFound = false;
	let projectConfigBlocked = false;
	const deprecatedDenialCapKeys = new Set<string>();
	function inspectDeprecated(data: any): void {
		if (data && typeof data === "object") {
			if (Object.hasOwn(data, "headlessAbortOnDenialCap")) deprecatedDenialCapKeys.add("headlessAbortOnDenialCap");
			if (data.denialLimits && typeof data.denialLimits === "object" && Object.hasOwn(data.denialLimits, "maxTotalDenials")) deprecatedDenialCapKeys.add("denialLimits.maxTotalDenials");
		}
	}

	// 1. 全局配置
	const globalConfigPath = join(agentDir, "approval-config.json");
	if (existsSync(globalConfigPath)) {
		try {
			const data = JSON.parse(readFileSync(globalConfigPath, "utf-8"));
			inspectDeprecated(data);
			config = { ...config, ...data };
		} catch {
			// ignore
		}
	}

	// 2. 项目工作区配置覆盖（经信任闸核验）
	const projectConfigPath = join(cwd, ".pi", "approval-config.json");
	if (existsSync(projectConfigPath)) {
		projectConfigFound = true;
		if (isTrusted) {
			try {
				const data = JSON.parse(readFileSync(projectConfigPath, "utf-8"));
				inspectDeprecated(data);
				config = { ...config, ...data };
			} catch {
				// ignore
			}
		} else {
			projectConfigBlocked = true;
		}
	}

	return { config, projectConfigFound, projectConfigBlocked, deprecatedDenialCapKeys: [...deprecatedDenialCapKeys] };
}

// ==========================================
// 自然语言审批策略加载 (~/.pi/agent/approval-policy.md 与 .pi/approval-policy.md)
// ==========================================

export const GLOBAL_POLICY_MAX_LENGTH = 2500;
export const PROJECT_POLICY_MAX_LENGTH = 2500;

export interface LoadApprovalPoliciesResult {
	globalPolicy?: string;
	projectPolicy?: string;
	projectPolicyFound: boolean;
	projectPolicyBlocked: boolean;
	globalPolicyTruncated: boolean;
	projectPolicyTruncated: boolean;
}

export interface LoadProjectApprovalPolicyResult {
	policy: string | undefined;
	policyFound: boolean;
	policyBlocked: boolean;
	policyTruncated: boolean;
	globalPolicy?: string;
	projectPolicy?: string;
}

/**
 * 分层加载全局用户偏好与项目工作区审批策略。
 *
 * 信任层级与安全隔离：
 * 1. 全局策略（~/.pi/agent/approval-policy.md）：用户个人跨项目基准，信任度最高，无条件读取生效。
 * 2. 项目策略（.pi/approval-policy.md）：工作区定制特征，经信任闸（isTrusted）核验；未信任时绝对阻断。
 * 3. 预算控制：全局与项目级各自独立享受 2500 字符预算截断，超长部分安全截断。
 *
 * @param cwd        工作区根目录
 * @param isTrusted  项目是否受信任（ctx.isProjectTrusted()）
 * @param agentDir   pi agent 配置目录（运行时 getAgentDir()，单测注入临时目录）
 */
export function loadApprovalPolicies(
	cwd: string,
	isTrusted: boolean,
	agentDir: string,
): LoadApprovalPoliciesResult {
	let globalPolicy: string | undefined;
	let projectPolicy: string | undefined;
	let projectPolicyFound = false;
	let projectPolicyBlocked = false;
	let globalPolicyTruncated = false;
	let projectPolicyTruncated = false;

	// 1. 全局级策略（用户个人基准偏好，始终加载）
	const globalPolicyPath = join(agentDir, "approval-policy.md");
	if (existsSync(globalPolicyPath)) {
		try {
			const raw = readFileSync(globalPolicyPath, "utf-8").trim();
			if (raw.length > 0) {
				if (raw.length > GLOBAL_POLICY_MAX_LENGTH) {
					globalPolicy = raw.slice(0, GLOBAL_POLICY_MAX_LENGTH);
					globalPolicyTruncated = true;
					logClassifierDebug(
						`[ApprovalMode] 全局审批偏好超出预算上限 (${GLOBAL_POLICY_MAX_LENGTH} 字符)，已安全截断（原始长度: ${raw.length}）。`,
					);
				} else {
					globalPolicy = raw;
				}
			}
		} catch {
			// ignore
		}
	}

	// 2. 项目级策略（工作区专属定制，经信任闸核验）
	const projectPolicyPath = join(cwd, ".pi", "approval-policy.md");
	if (existsSync(projectPolicyPath)) {
		projectPolicyFound = true;
		if (isTrusted) {
			try {
				const raw = readFileSync(projectPolicyPath, "utf-8").trim();
				if (raw.length > 0) {
					if (raw.length > PROJECT_POLICY_MAX_LENGTH) {
						projectPolicy = raw.slice(0, PROJECT_POLICY_MAX_LENGTH);
						projectPolicyTruncated = true;
						logClassifierDebug(
							`[ApprovalMode] 项目审批策略超出预算上限 (${PROJECT_POLICY_MAX_LENGTH} 字符)，已安全截断（原始长度: ${raw.length}）。`,
						);
					} else {
						projectPolicy = raw;
					}
				}
			} catch {
				// ignore
			}
		} else {
			projectPolicyBlocked = true;
		}
	}

	return {
		globalPolicy,
		projectPolicy,
		projectPolicyFound,
		projectPolicyBlocked,
		globalPolicyTruncated,
		projectPolicyTruncated,
	};
}

/**
 * 兼容性封装：返回兼顾旧 API 签名的结果。
 */
export function loadProjectApprovalPolicy(
	cwd: string,
	isTrusted: boolean,
	agentDir: string,
): LoadProjectApprovalPolicyResult {
	const res = loadApprovalPolicies(cwd, isTrusted, agentDir);
	// 兼容策略：如果存在项目策略则返回项目策略，否则返回全局策略；但同时附带分层字段
	const policy = res.projectPolicy ?? res.globalPolicy;
	return {
		policy,
		policyFound: res.projectPolicyFound,
		policyBlocked: res.projectPolicyBlocked,
		policyTruncated: res.projectPolicyTruncated || res.globalPolicyTruncated,
		globalPolicy: res.globalPolicy,
		projectPolicy: res.projectPolicy,
	};
}

/**
 * 读取采集数据集配置的两层原始来源（不做合并）。
 *
 * 单向开启原则要求消费方看到全局与项目两层的**原始**配置分别做裁决：
 * 全局可开启，项目级只能收紧（enabled→false、降低配额/保留期、追加排除名单）。
 * 项目级配置仅在受信任工作区读取（未信任时返回 undefined，与信任闸语义一致）。
 */
export function loadCaptureDatasetLayers(
	cwd: string,
	isTrusted: boolean,
	agentDir: string,
): { global?: CaptureDatasetConfig; project?: CaptureDatasetConfig } {
	const readLayer = (filePath: string): CaptureDatasetConfig | undefined => {
		if (!existsSync(filePath)) return undefined;
		try {
			const data = JSON.parse(readFileSync(filePath, "utf-8"));
			const capture = data?.captureDataset;
			return capture && typeof capture === "object" ? (capture as CaptureDatasetConfig) : undefined;
		} catch {
			return undefined;
		}
	};
	const globalLayer = readLayer(join(agentDir, "approval-config.json"));
	const projectLayer = isTrusted ? readLayer(join(cwd, ".pi", "approval-config.json")) : undefined;
	return { global: globalLayer, project: projectLayer };
}

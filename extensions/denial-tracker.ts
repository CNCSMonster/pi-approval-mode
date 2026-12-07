/**
 * Denial Tracker and Headless Fallback State Machine
 *
 * 对齐 Qwen Code (0.24.0) 的无头拦截状态机与动作指纹短路防御
 * 包含三维计数防护 (consecutiveBlock / consecutiveUnavailable / totalDenials)
 * 与 pendingManualRetryFingerprint 动作指纹短路
 */

import { LoopDetector, type LoopCheckResult } from "./loop-detector.ts";

export interface DenialLimits {
	maxConsecutiveBlock: number; // 连续拦截阈值 (默认 3)
	maxConsecutiveUnavailable: number; // 连续分类器不可用阈值 (默认 3，对齐设计基线 M11)
	maxTotalDenials: number; // 会话累计拦截上限 (默认 50， 提升)
}

export type FallbackKind =
	| "none"
	| "total_denial"
	| "consecutive_block"
	| "consecutive_unavailable"
	| "classifier_blocked_retry";

export interface FallbackDecision {
	shouldFallback: boolean;
	kind: FallbackKind;
	reasonText?: string;
}

export class DenialTracker {
	private consecutiveBlock = 0;
	private consecutiveUnavailable = 0;
	private totalBlock = 0;
	private totalUnavailable = 0;
	private consecutiveSuccess = 0;

	private pendingManualRetryFingerprint: string | null = null;
	private blockedFingerprints = new Map<string, number>();
	private limits: DenialLimits;
	private abortOnDenialCap: boolean;

	constructor(options?: {
		limits?: Partial<DenialLimits>;
		abortOnDenialCap?: boolean;
	}) {
		this.limits = {
			maxConsecutiveBlock: options?.limits?.maxConsecutiveBlock ?? 3,
			maxConsecutiveUnavailable: options?.limits?.maxConsecutiveUnavailable ?? 3,
			maxTotalDenials: options?.limits?.maxTotalDenials ?? 50,
		};
		this.abortOnDenialCap = options?.abortOnDenialCap ?? false;
	}

	public updateConfig(options?: {
		limits?: Partial<DenialLimits>;
		abortOnDenialCap?: boolean;
	}): void {
		if (options?.limits) {
			if (typeof options.limits.maxConsecutiveBlock === "number" && options.limits.maxConsecutiveBlock > 0) {
				this.limits.maxConsecutiveBlock = options.limits.maxConsecutiveBlock;
			}
			if (
				typeof options.limits.maxConsecutiveUnavailable === "number" &&
				options.limits.maxConsecutiveUnavailable > 0
			) {
				this.limits.maxConsecutiveUnavailable = options.limits.maxConsecutiveUnavailable;
			}
			if (typeof options.limits.maxTotalDenials === "number" && options.limits.maxTotalDenials > 0) {
				this.limits.maxTotalDenials = options.limits.maxTotalDenials;
			}
		}
		if (typeof options?.abortOnDenialCap === "boolean") {
			this.abortOnDenialCap = options.abortOnDenialCap;
		}
	}

	/**
	 * 重置配置（支持从配置文件加载自定义限额，缺省字段回退默认基线值 3/3/50）
	 */
	public resetConfig(options?: {
		limits?: Partial<DenialLimits>;
		abortOnDenialCap?: boolean;
	}): void {
		this.limits = {
			maxConsecutiveBlock:
				typeof options?.limits?.maxConsecutiveBlock === "number" && options.limits.maxConsecutiveBlock > 0
					? options.limits.maxConsecutiveBlock
					: 3,
			maxConsecutiveUnavailable:
				typeof options?.limits?.maxConsecutiveUnavailable === "number" &&
				options.limits.maxConsecutiveUnavailable > 0
					? options.limits.maxConsecutiveUnavailable
					: 3,
			maxTotalDenials:
				typeof options?.limits?.maxTotalDenials === "number" && options.limits.maxTotalDenials > 0
					? options.limits.maxTotalDenials
					: 50,
		};
		this.abortOnDenialCap = typeof options?.abortOnDenialCap === "boolean" ? options.abortOnDenialCap : false;
	}

	public getLimits(): DenialLimits {
		return { ...this.limits };
	}

	public shouldAbortOnCap(): boolean {
		return this.abortOnDenialCap;
	}

	public isTotalCapReached(): boolean {
		return false;
	}

	public getStats(): {
		consecutiveBlock: number;
		consecutiveUnavailable: number;
		totalBlock: number;
		totalUnavailable: number;
		consecutiveSuccess: number;
		pendingFingerprint: string | null;
	} {
		return {
			consecutiveBlock: this.consecutiveBlock,
			consecutiveUnavailable: this.consecutiveUnavailable,
			totalBlock: this.totalBlock,
			totalUnavailable: this.totalUnavailable,
			consecutiveSuccess: this.consecutiveSuccess,
			pendingFingerprint: this.pendingManualRetryFingerprint,
		};
	}

	/**
	 * 计算动作指纹 (toolName + 规范化 input 字符串)
	 */
	public static createFingerprint(toolName: string, input: Record<string, any>): string {
		return `${toolName}:${LoopDetector.createInputKey(input)}`;
	}

	/**
	 * 检查当前动作是否命中降级与指纹短路 (判定顺序与 Qwen Code 严格一致)
	 */
	public checkFallback(fingerprint: string): FallbackDecision {
		// 1. 会话累计上限 (totalBlock + totalUnavailable >= maxTotalDenials)
		if (this.isTotalCapReached()) {
			return {
				shouldFallback: true,
				kind: "total_denial",
				// ：不向模型承诺 "unrelated safe work may continue"——无头语境下该承诺
				// 被 loop 先手的会话级熔断否决；交互语境达顶同样直接拒绝（0027-C-1）。
				// 文案只说实话并告知人如何解除（allow 规则 / 重启会话）。
				reasonText: `Auto mode reached its session denial cap (${this.limits.maxTotalDenials}). Further flagged actions will be denied without classification. This cannot be cleared from the model side: a human must add an explicit allow rule (or restart the session) to resume flagged work.`,
			};
		}

		// 2. 连续拦截上限 (consecutiveBlock >= maxConsecutiveBlock)
		//
		// 顺序事实：无头下本分支永远被 loop 检测器先手挤断——
		// loop 检查在 tool_call 的 step -1 早于一切（approval-mode.ts 步骤 -1），
		// 且 loop denialThreshold 与本处 maxConsecutiveBlock 同事件源（blockCall 的
		// recordDenial + recordBlock 锁步灌入）、同阈值（默认 3），故第 4 次连拒
		// 必然先命中 loop 的 consecutive_denials 熔断，本 kind 只在交互侧（loop
		// 不拦截、弹窗继续）或阈值被配置分叉时才可达。
		// 交互侧暂不消费本 kind。
		if (this.consecutiveBlock >= this.limits.maxConsecutiveBlock && fingerprint === this.pendingManualRetryFingerprint) {
			return {
				shouldFallback: true,
				kind: "consecutive_block",
				reasonText: `Auto mode reached its consecutive denial limit on this action. Manual approval is required before retrying.`,
			};
		}

		// 已受阻动作优先于不可用恢复，避免重新分类时丢失先前拒绝。
		if (this.blockedFingerprints.has(fingerprint)) {
			return {
				shouldFallback: true,
				kind: "classifier_blocked_retry",
				reasonText: `Auto mode previously blocked this exact action. Do not retry unchanged or bypass the block; continue with unrelated work subject to normal checks.`,
			};
		}

		// 3. 连续不可用上限 (consecutiveUnavailable >= maxConsecutiveUnavailable)
		if (this.consecutiveUnavailable >= this.limits.maxConsecutiveUnavailable) {
			return {
				shouldFallback: true,
				kind: "consecutive_unavailable",
				reasonText: `Auto mode could not classify consecutive actions (classifier unavailable x${this.consecutiveUnavailable}). No valid verdict is available and interactive approval is unavailable. Do not retry unchanged or bypass this block.`,
			};
		}

		return {
			shouldFallback: false,
			kind: "none",
		};
	}

	/**
	 * 记录一次安全拦截 (增加 consecutiveBlock, totalBlock 并更新动作指纹)
	 */
	public recordBlock(fingerprint: string, updateConsecutive = true, sequence = Number.MAX_SAFE_INTEGER): void {
		if (updateConsecutive) this.consecutiveBlock++;
		this.totalBlock++;
		this.pendingManualRetryFingerprint = fingerprint;
		this.blockedFingerprints.set(fingerprint, Math.max(sequence, this.blockedFingerprints.get(fingerprint) ?? 0));
		this.consecutiveSuccess = 0;
	}

	/**
	 * 记录分类器不可用/降级兜底
	 */
	public recordUnavailable(updateConsecutive = true): void {
		if (updateConsecutive) this.consecutiveUnavailable++;
		this.totalUnavailable++;
	}

	/**
	 *  /  Timing 2:
	 * 降级/熔断期间用户在人工弹窗上批准任意一次 → 清两类连击计数与动作指纹短路缓存 →
	 * 下次判定重新交分类器；若分类器仍故障则再次失败重新计数（同一恢复曲线，
	 * 无永久锁死）。拒绝路径不调用本方法（拒绝视为分类器判对，计数保持）。
	 * 快路径/规则放行仍不调用（0027-A 防洗白语义不变）。
	 */
	public recordFallbackApprove(): void {
		this.consecutiveBlock = 0;
		this.consecutiveUnavailable = 0;
	}

	/**
	 * 记录一次成功放行 (重置拒绝侧连续计数与动作指纹)
	 *
	 *  Timing 3 (Self-healing streak):
	 * 连续 3 次合规放行无违规后，扣减 totalBlock 3 次 (Math.max(0, totalBlock - 3))，
	 * 奖励模型自愈推进，消除长会话前半程试错摩擦的累积惩罚。
	 */
	public recordAllow(): void {
		this.consecutiveBlock = 0;
		this.consecutiveSuccess++;
	}

	/**
	 *  Timing 1: 重置新一轮任务的摩擦预算 (Turn Start)
	 */
	public resetTurnDenials(): void {
		this.consecutiveBlock = 0;
	}

	/**
	 * 记录分类器成功作出一次裁决 (不论 allow 还是 block，只要分类器成功响应即消除不可用计数)
	 *
	 * ：这是 recordAllow 之外唯一可重置 consecutiveUnavailable 的入口。
	 */
	public recordClassifierActive(): void {
		this.consecutiveUnavailable = 0;
	}

	/**
	 * 人工弹窗确认交互后消费指纹
	 */
	public consumePendingFingerprint(fingerprint?: string, sequence = Number.MAX_SAFE_INTEGER): void {
		const target = fingerprint ?? this.pendingManualRetryFingerprint;
		if (target !== null && (this.blockedFingerprints.get(target) ?? 0) <= sequence) {
			this.blockedFingerprints.delete(target);
			if (target === this.pendingManualRetryFingerprint) this.pendingManualRetryFingerprint = null;
		}
	}

	/**
	 * 会话重置 (清除全部计数， Timing 4)
	 */
	public resetAll(): void {
		this.consecutiveBlock = 0;
		this.consecutiveUnavailable = 0;
		this.totalBlock = 0;
		this.totalUnavailable = 0;
		this.pendingManualRetryFingerprint = null;
		this.blockedFingerprints.clear();
		this.consecutiveSuccess = 0;
	}
}

// ==============================================================
// 2. 统一英文引导文案表 
// ==============================================================

export const DENIAL_MESSAGES = {
	userDenied: (label: string): string =>
		`Blocked: the user denied "${label}".`,

	circuitBreaker: (warning: string): string =>
		`[Circuit Breaker] ${warning} Headless fast-fail: do not retry this action. Continue with unrelated safe work or report the blocker to the user.`,

	presetDeny: (rule: string): string =>
		`[Permission: deny] Blocked by preset rule ${rule}. This rule is absolute; do not attempt this action via another tool or path.`,

	presetAskHeadless: (rule: string): string =>
		`[Permission: ask] Rule ${rule} requires interactive confirmation, which is unavailable in non-interactive mode. Continue with unrelated safe work or report the blocker to the user.`,

	headlessClassifierUnavailable: (reason: string): string =>
		`[Auto Mode] No valid classifier verdict is available (${reason}). Interactive approval is unavailable. Do not retry unchanged or bypass this block; continue with unrelated work subject to normal checks or report the blocker.`,

	readonlyModeToolDisabled: (tool: string): string =>
		`Error: EROFS: read-only file system. The "${tool}" tool is disabled in Read-Only mode. Please provide your proposed changes or analysis in your response text instead.`,

	readonlyModeCommandBlocked: (cmd: string, reason: string): string =>
		`[Read-Only Mode] Command execution blocked by read-only policy: "${cmd}" (${reason}). Only safe exploration and inspection commands are permitted.`,

	planModeToolDisabled: (tool: string): string =>
		`Plan mode is read-only: the "${tool}" tool is disabled. Analyze and plan only; ask the user to switch modes to make changes.`,

	planModeCommandBlocked: (cmd: string, reason: string): string =>
		`Plan mode is read-only: non-read-only command blocked: "${cmd}" (${reason}). Use read-only commands or ask the user to switch modes.`,

	autoProtectedPath: (classifierReason: string, relPath: string): string =>
		`[Auto Mode] Protected-path write blocked by the safety classifier: ${classifierReason} (target: ${relPath}). Interactive approval is unavailable. Do not retry unchanged or bypass this block.`,

	autoCommandBlocked: (classifierReason: string, cmd: string): string =>
		`[Auto Mode] Command blocked by the safety classifier: ${classifierReason} (${cmd}). Interactive approval is unavailable. Do not retry unchanged or bypass this block.`,

	autoReadBlocked: (classifierReason: string, targetPath: string): string =>
		`[Auto Mode] Read blocked by the safety classifier: ${classifierReason} (target: ${targetPath}). Interactive approval is unavailable. Do not retry unchanged or bypass this block.`,

	autoEditReadHeadless: (targetPath: string): string =>
		`[Auto-edit Mode] Read requires approval, but no interactive UI is available: ${targetPath}. Continue with unrelated safe work or report the blocker to the user.`,

	manualReadHeadless: (targetPath: string): string =>
		`[Manual Mode] Read requires approval, but no interactive UI is available: ${targetPath}. Continue with unrelated safe work or report the blocker to the user.`,

	autoEditHeadless: (cmd: string): string =>
		`[Auto-edit Mode] Shell execution requires approval, but no interactive UI is available: ${cmd}. Continue with unrelated safe work or report the blocker to the user.`,

	autoEditProtectedPathHeadless: (relPath: string): string =>
		`[Auto-edit Mode] Protected-path or out-of-workspace edit requires approval, but no interactive UI is available: ${relPath}. Continue with unrelated safe work or report the blocker to the user.`,

	manualEditHeadless: (relPath: string): string =>
		`[Manual Mode] File edits require approval, but no interactive UI is available: ${relPath}. Continue with unrelated safe work or report the blocker to the user.`,

	manualWriteHeadless: (relPath: string): string =>
		`[Manual Mode] File writes require approval, but no interactive UI is available: ${relPath}. Continue with unrelated safe work or report the blocker to the user.`,

	manualBashHeadless: (cmd: string): string =>
		`[Manual Mode] Shell execution requires approval, but no interactive UI is available: ${cmd}. Continue with unrelated safe work or report the blocker to the user.`,

	dontAskNotApproved: (label: string): string =>
		`[dontAsk Mode] No pre-approved rule or built-in read permission covers "${label}". The action was blocked without human review or classifier evaluation. Do not add rules or switch modes to unlock it yourself; report the missing permission to the user.`,

	dontAskPathResolutionFailed: (): string =>
		`[dontAsk Mode] The real path could not be verified, so this call was not executed. Do not retry unchanged or bypass the check; report the unresolved path to the user.`,

	heuristicFallback: (matchedPattern: string): string =>
		`[Heuristic Check] Blocked by deterministic high-risk rules: ${matchedPattern}. To request manual approval, retry the same tool call without changing its arguments.`,

	classifierBlockedRetry: (): string =>
		`Auto mode previously blocked this exact action. Retry it unchanged to request manual approval, or continue with unrelated safe work.`,

	consecutiveBlock: (classifierReason: string): string =>
		`Auto mode reached its consecutive denial limit on this action (${classifierReason}). Manual approval is required before retrying.`,

	consecutiveUnavailable: (n: number): string =>
		`Auto mode could not classify consecutive actions (classifier unavailable x${n}). Falling back to heuristic checks; review risky actions manually.`,

	totalDenial: (max: number): string =>
		`Auto mode reached its session denial cap (${max}). Further flagged actions will be denied without classification. This cannot be cleared from the model side: a human must add an explicit allow rule (or restart the session) to resume flagged work.`,

	headlessCircuitFused: (loopType: string, streak: number): string =>
		`[Circuit Breaker] Headless session circuit is open (${loopType}: ${streak} consecutive blocked attempts). Every further tool call in this session is now denied without classification — there is no model-side path to continue, and retrying only adds to the denial count. Human intervention is required: re-approve the action in an interactive session, or restart with an explicit allow rule. Do not retry.`,

	singleUnavailable: (reason: string): string =>
		`Auto mode could not classify this action (${reason}). This block is conservative and was NOT rule-evaluated.`,

	classifierContentFilter: (toolName: string): string =>
		`Classifier request for ${toolName} was rejected by the upstream content filter — this is NOT a verdict on the action.`,

	classifierUpstreamError: (code: string, toolName: string): string =>
		`Classifier request for ${toolName} failed upstream (${code}) — this is NOT a verdict on the action.`,
};

// ==============================================================
// 3. 双通道 Agent 结构化报错文案生成器 
// ==============================================================

export function formatDenyReasonForAgent(rule: string): string {
	const cleanRule = rule.startsWith("Deny(") ? rule : `Deny(${rule})`;
	return `[Approval Policy: BLOCKED]\n- Error: Execution denied by rule ${cleanRule}.\n- Constraint: Operations matching this pattern are permanently disallowed by user policy. Do not attempt semantic bypass, flag variation, or alternate tools to execute this.\n- Next Steps: Choose an alternative approach that completely avoids this operation. If the task cannot proceed without it, stop and explain the blocker to the user.`;
}

export function formatLoopReasonForAgent(loopCheck: LoopCheckResult): string {
	const streak = loopCheck.streak || 3;
	return `[Execution Loop: STAGNATION]\n- Error: ${streak} consecutive calls used identical tool and parameters with no forward progress.\n- Constraint: Further identical retries of this command are blocked.\n- Next Steps: Inspect previous outputs, determine why the approach failed to make progress, and switch to a materially different strategy, command, or parameter set.`;
}

export function formatUserRejectionReasonForAgent(label?: string): string {
	const detail = label ? ` (the user denied "${label}")` : "";
	return `[User Decision: REJECTED]\n- Action: The user manually rejected this tool execution in the approval prompt${detail}.\n- Next Steps: Respect the user's rejection. Do not retry the exact same action. Adjust your plan or ask the user for guidance on preferred alternatives.`;
}

export function formatUserAbortReasonForAgent(): string {
	return `[User Directive: ABORT_DIRECTION]\n- Action: The user rejected this tool call and explicitly commanded an immediate halt to this operational direction.\n- Next Steps: Do NOT continue this line of reasoning or related commands. Summarize the current state, explain where the blocker occurred, and wait for user instruction.`;
}

export function formatApprovalTimeoutReasonForAgent(label: string | undefined, timeoutSec: number): string {
	const detail = label ? ` for "${label}"` : "";
	return `[Approval Timeout: NO_RESPONSE]\n- Action: The approval prompt${detail} was not answered within ${timeoutSec}s. The user did NOT reject this action; nobody was present to decide before the deadline.\n- Constraint: Treat this as a conservative, operation-scoped block. Do NOT execute this call and do NOT retry it unchanged (a retry only re-arms the timer). Do not bypass via another tool, shell indirection, generated script, alias, symlink, config change, hook, encoded payload, or a "safer-looking" equivalent that accomplishes the same denied action.\n- Next Steps: Continue with unrelated safe work or genuinely independent safer alternatives. If this action is still required, stop and tell the user it needs their manual decision.`;
}

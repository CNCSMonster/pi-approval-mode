/**
 * control-plane-audit.ts
 *
 * 控制面审计只追加记录（独立于业务数据采集开关，默认开启）：
 * - 覆盖权限审批、越权拦截、沙箱边界扩张（request_access、host_exec）、动态授权到期与撤销；
 * - 落盘目录位于宿主 `agentDir/approval-audit`（沙箱不可见、不可写且不可通过扩权放行）；
 * - 只记录控制面与执行边界元数据，不记录敏感载荷明文，也不做进程内 syscall 级追踪。
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const AUDIT_DIR_NAME = "approval-audit";

export type AuditEventType =
	| "approval_verdict"
	| "access_requested"
	| "access_granted"
	| "access_denied"
	| "access_expired"
	| "access_revoked"
	| "host_exec_verdict";

export interface SandboxExecutionBoundarySnapshot {
	sandboxed: boolean;
	backend: "bubblewrap" | "none";
	mode: string;
	network: "unshared" | "shared" | "unknown";
	extraReadableRoots: string[];
	extraWritableRoots: string[];
	degradedReason?: string;
	conflictTools?: string[];
}

export interface ControlPlaneAuditEvent {
	eventType: AuditEventType;
	timestamp: number;
	isoTime: string;
	sessionId?: string;
	turnId?: number;
	toolName: string;
	paths?: string[];
	access?: "read" | "write";
	reason?: string;
	decisionMaker?: "rule" | "classifier" | "human" | "yolo" | "system";
	classifierStage?: "fast" | "thinking" | "fallback";
	verdict: "approved" | "blocked" | "granted" | "denied" | "expired" | "revoked";
	requestedScope?: string;
	effectiveScope?: string;
	expiresAt?: number;
	executionBoundary: SandboxExecutionBoundarySnapshot;
}

export class ControlPlaneAuditLogger {
	readonly auditDir: string;
	private readonly dateFn: () => number;

	constructor(agentDir: string, now: () => number = () => Date.now()) {
		this.auditDir = join(agentDir, AUDIT_DIR_NAME);
		this.dateFn = now;
	}

	private getLogFile(ts: number): string {
		const d = new Date(ts);
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, "0");
		const day = String(d.getDate()).padStart(2, "0");
		return join(this.auditDir, `audit-${y}-${m}-${day}.jsonl`);
	}

	record(event: Omit<ControlPlaneAuditEvent, "timestamp" | "isoTime">): boolean {
		try {
			const ts = this.dateFn();
			if (!existsSync(this.auditDir)) {
				mkdirSync(this.auditDir, { recursive: true, mode: 0o700 });
				try {
					chmodSync(this.auditDir, 0o700);
				} catch {
					// ignore chmod error
				}
			}
			const full: ControlPlaneAuditEvent = {
				timestamp: ts,
				isoTime: new Date(ts).toISOString(),
				...event,
			};
			const file = this.getLogFile(ts);
			appendFileSync(file, `${JSON.stringify(full)}\n`, { encoding: "utf8", mode: 0o600 });
			return true;
		} catch {
			return false;
		}
	}
}

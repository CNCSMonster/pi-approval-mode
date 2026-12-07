import { test } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import approvalModeExtension from "../extensions/approval-mode.ts";
import {
	APPROVAL_ACK_TIMEOUT_DEFAULT_SECONDS,
	APPROVAL_ACK_TIMEOUT_MAX_SECONDS,
	resolveApprovalAckFlag,
	resolveApprovalAckTimeout,
} from "../extensions/approval-config.ts";
import { formatApprovalTimeoutReasonForAgent } from "../extensions/denial-tracker.ts";
import { clearRecentLogs, getRecentLogs } from "../extensions/logger.ts";

// 环境隔离：HOME / USERPROFILE 指向临时目录，不读写真实 ~/.pi。
const sandboxHome = mkdtempSync(join(tmpdir(), "pi-approval-ack-timeout-home-"));
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
delete process.env.PI_APPROVAL_MODE_CAPTURE;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Harness {
	handlers: Record<string, any>;
	commands: Record<string, any>;
	ctx: any;
	notices: string[];
	statuses: string[];
	logs: string[];
	submitted: any[];
	getComponent: () => any;
	getRendered: () => string;
	isSettled: () => boolean;
	startCall: (command: string) => Promise<{ promise: Promise<any> }>;
	finishWith: (action: string) => void;
}

async function setup(opts: {
	config?: Record<string, unknown>;
	flags?: Record<string, unknown>;
	capture?: boolean;
} = {}): Promise<Harness> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-approval-ack-timeout-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}", "utf-8");
	if (opts.config) {
		writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify(opts.config), "utf-8");
	}

	const handlers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const flags: Record<string, unknown> = {
		"approval-mode": "manual",
		...opts.flags,
	};
	const pi = {
		registerFlag: () => {},
		registerCommand: (name: string, def: any) => {
			commands[name] = def;
		},
		registerShortcut: () => {},
		getActiveTools: () => ["bash", "edit"],
		setActiveTools: () => {},
		on: (event: string, handler: Function) => {
			handlers[event] = handler;
		},
		appendEntry: () => {},
		getFlag: (name: string) => flags[name],
	};
	approvalModeExtension(pi as any);

	const notices: string[] = [];
	const statuses: string[] = [];
	let component: any = null;
	let doneCallback: ((action: any) => void) | null = null;
	let resolveCustom: (value: any) => void = () => {};
	let customFinished: Promise<any> = Promise.resolve(null);
	let settled = false;
	const submitted: any[] = [];

	const ctxModel = { provider: "ctx", id: "main" };
	const ctx: any = {
		modelRegistry: {
			models: [ctxModel],
			find: () => null,
			getAll: () => [ctxModel] as any[],
			hasConfiguredAuth: () => true,
			complete: async () => ({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] }),
		},
		model: ctxModel,
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (factory: any) => {
				const theme = {
					fg: (_color: string, text: string) => text,
					bold: (text: string) => text,
				};
				const tui = {
					terminal: { rows: 24, columns: 100 },
					requestRender: () => {},
				};
				doneCallback = (action: any) => {
					if (settled) return;
					settled = true;
					submitted.push(action);
					resolveCustom(action);
				};
				component = factory(tui, theme, {}, doneCallback);
				return customFinished;
			},
			notify: (message: string) => notices.push(message),
			select: async () => null,
			setStatus: (message: string) => statuses.push(String(message)),
			theme: {
				fg: (_color: string, text: string) => text,
				bold: (text: string) => text,
			},
		},
		cwd,
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [] },
	};

	if (opts.capture) {
		process.env.PI_APPROVAL_MODE_CAPTURE = "1";
	} else {
		delete process.env.PI_APPROVAL_MODE_CAPTURE;
	}

	clearRecentLogs();
	await handlers["session_start"]({ reason: "start" }, ctx);
	const logs = getRecentLogs();

	const startCall = async (command: string): Promise<{ promise: Promise<any> }> => {
		component = null;
		doneCallback = null;
		settled = false;
		customFinished = new Promise((resolve) => {
			resolveCustom = resolve;
		});
		const promise = handlers["tool_call"](
			{ toolName: "bash", input: { command } },
			ctx,
		);
		while (!component) {
			await sleep(0);
		}
		// 以对象返回，避免 async 函数 adopt 未完成的 tool_call promise。
		return { promise };
	};

	return {
		handlers,
		commands,
		ctx,
		notices,
		statuses,
		logs,
		submitted,
		getComponent: () => component,
		getRendered: () => String(component?.render(100)?.join("\n") ?? ""),
		isSettled: () => settled,
		startCall,
		finishWith: (action: string) => {
			assert.ok(doneCallback, "审批弹窗尚未挂载");
			doneCallback(action);
		},
	};
}

// ============================================================
// 配置解析：默认值、边界、非法回退、CLI never / 正整数
// ============================================================
test("approvalAckTimeout 配置解析：默认 0、边界合法、非法回退且 reason 完整", () => {
	assert.strictEqual(APPROVAL_ACK_TIMEOUT_DEFAULT_SECONDS, 0);
	assert.strictEqual(APPROVAL_ACK_TIMEOUT_MAX_SECONDS, 86400);

	assert.deepStrictEqual(resolveApprovalAckTimeout(undefined), { seconds: 0, violated: false });
	assert.deepStrictEqual(resolveApprovalAckTimeout(0), { seconds: 0, violated: false });
	assert.deepStrictEqual(resolveApprovalAckTimeout(86400), { seconds: 86400, violated: false });

	for (const bad of [-1, 1.5, "30", NaN, Infinity, 86401]) {
		const result = resolveApprovalAckTimeout(bad);
		assert.strictEqual(result.seconds, 0, `非法值 ${String(bad)} 必须回退 0`);
		assert.strictEqual(result.violated, true);
		assert.match(String(result.reason), /approvalAckTimeout/);
		assert.match(String(result.reason), /0–86400/);
	}
});

test("--approval-ack-timeout 解析：never=0、正整数合法、非法值与越界回退", () => {
	assert.deepStrictEqual(resolveApprovalAckFlag(undefined), { violated: false });
	assert.deepStrictEqual(resolveApprovalAckFlag("never"), { seconds: 0, violated: false });
	assert.deepStrictEqual(resolveApprovalAckFlag("30"), { seconds: 30, violated: false });
	assert.deepStrictEqual(resolveApprovalAckFlag("0"), { seconds: 0, violated: false });

	for (const bad of ["-1", "1.5", "abc", "86401", 30, ""]) {
		const result = resolveApprovalAckFlag(bad);
		if (bad === "") {
			assert.strictEqual(result.violated, false, "空参数视为未提供");
		} else {
			assert.strictEqual(result.violated, true, `非法值 ${String(bad)} 必须判违规`);
			assert.match(String(result.reason), /--approval-ack-timeout/);
		}
	}
});

test("审批超时文案：NO_RESPONSE、明确非用户拒绝且含三段约束", () => {
	const withLabel = formatApprovalTimeoutReasonForAgent("sudo rm -rf /tmp/ack-proof", 30);
	assert.match(withLabel, /^\[Approval Timeout: NO_RESPONSE\]/);
	assert.match(withLabel, /for "sudo rm -rf \/tmp\/ack-proof"/);
	assert.match(withLabel, /within 30s/);
	assert.match(withLabel, /The user did NOT reject this action/);
	assert.match(withLabel, /Do NOT execute this call/);
	assert.match(withLabel, /do NOT retry it unchanged/);
	assert.match(withLabel, /Do not bypass via another tool/);
	assert.match(withLabel, /Continue with unrelated safe work/);
	assert.doesNotMatch(withLabel, /\[User Decision: REJECTED\]/);

	const noLabel = formatApprovalTimeoutReasonForAgent(undefined, 5);
	assert.match(noLabel, /The approval prompt was not answered within 5s/);
	assert.doesNotMatch(noLabel, /for "/);
});

// ============================================================
// 会话级覆盖与默认零行为变化
// ============================================================
test("默认/never 一直阻塞：无倒计时，CLI never 优先于项目配置", async () => {
	const h = await setup({
		config: { approvalAckTimeout: 30 },
		flags: { "approval-ack-timeout": "never" },
	});
	assert.ok(
		h.logs.some((line) => line.includes("approval ack timeout effective: 0s (CLI)")),
		`CLI never 必须压倒项目配置，实得日志: ${JSON.stringify(h.logs)}`,
	);
	const { promise: call } = await h.startCall("echo ack-never");
	assert.doesNotMatch(h.getRendered(), /还剩 \d+s/, "never 不应显示倒计时");

	// 等待超过一个完整计时周期，确认没有隐式自动终态。
	await sleep(1100);
	assert.strictEqual(h.isSettled(), false, "never 配置下弹窗不得自动关闭");

	h.finishWith("block");
	const result = await call;
	assert.strictEqual(result?.block, true);
	assert.match(String(result?.reason), /\[User Decision: REJECTED\]/, "正常拒绝文案保持不变");
});

test("非法 CLI 值：告警并回退 0，且不继承配置文件中的合法值", async () => {
	const h = await setup({
		config: { approvalAckTimeout: 30 },
		flags: { "approval-ack-timeout": "abc" },
	});
	assert.ok(h.logs.some((line) => line.includes("approval ack timeout effective: 0s (invalid-cli-fallback)")));
	assert.ok(h.notices.some((message) => message.includes("--approval-ack-timeout")));

	const { promise: call } = await h.startCall("echo ack-invalid-cli");
	h.finishWith("block");
	const result = await call;
	assert.strictEqual(result?.block, true);
});

// ============================================================
// 到期终态：操作级 fail-closed、状态/日志/回灌文案
// ============================================================
test("审批弹窗到期：返回 timeout、保守阻断、状态提示与 decision=block_timeout 日志", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" } });
	const command = "echo ack-timeout-e2e";
	const { promise: call } = await h.startCall(command);
	assert.match(h.getRendered(), /还剩 1s/, "启用超时后标题应显示剩余秒数");

	const result = await call; // 真实 1s idle 到期

	assert.deepStrictEqual(h.submitted, ["timeout"], "到期必须以 timeout 终态关闭弹窗");
	assert.strictEqual(result?.block, true);
	assert.strictEqual((result as any)?.terminate, undefined, "超时绝不生成终止指令");
	assert.match(String(result?.reason), /\[Approval Timeout: NO_RESPONSE\]/);
	const statusesText = h.statuses.join("\n");
	assert.ok(
		statusesText.includes("审批超时：已保守阻止本次调用（非用户拒绝）"),
		`状态提示缺失: ${statusesText}`,
	);

	// 通过再次显式调用状态命令读取累计超时数（不改变审批状态）。
	await h.commands["classifier-model"].handler("", h.ctx);
	assert.ok(
		h.notices.some((message) => message.includes("approvalAckTimeout: 生效值 1s (本次会话累计超时 1 次)")),
		"状态报告必须显示生效值与累计超时数",
	);

	const timeoutLogs = h.logs.filter((line) => line.includes("decision=block_timeout"));
	assert.ok(timeoutLogs.length >= 1, "必须记录 decision=block_timeout");
	assert.ok(timeoutLogs.some((line) => line.includes(`timeoutMs=1000`)));
	assert.ok(timeoutLogs.some((line) => line.includes("tool=bash")));

	// 回灌文本由下一条断言独立校验；这里确认 timeout 终态未产生 terminate 指令。
	const { promise: closeAfter } = await h.startCall("echo ack-timeout-verify");
	h.finishWith("timeout");
	const timeoutResult = await closeAfter;
	assert.strictEqual(timeoutResult?.block, true);
	assert.strictEqual((timeoutResult as any)?.terminate, undefined, "超时绝不生成终止指令");
	assert.match(String(timeoutResult?.reason), /\[Approval Timeout: NO_RESPONSE\]/);
	assert.match(String(timeoutResult?.reason), /for "echo ack-timeout-verify"/);
});

test("超时后迟到批准不能改变终态或写入授权规则", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" } });
	const { promise } = await h.startCall("echo late-approval");
	const result = await promise;
	assert.equal(result?.block, true);
	h.finishWith("allow_session");
	assert.deepEqual(h.submitted, ["timeout"]);
	const { promise: retry } = await h.startCall("echo late-approval");
	h.finishWith("block");
	assert.equal((await retry)?.block, true, "迟到批准不能让后续相同动作免审批");
});

test("并发审批队列首个真实超时后第二个独立批准", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" } });
	const callbacks: Array<(action: string) => void> = [];
	const shown: string[] = [];
	h.ctx.ui.custom = (factory: any) => new Promise((resolve) => {
		let settled = false;
		const done = (action: string) => {
			if (settled) return;
			settled = true;
			resolve(action);
		};
		const component = factory(
			{ terminal: { rows: 24, columns: 100 }, requestRender: () => {} },
			{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
			{}, done,
		);
		callbacks.push(done);
		shown.push(component.render(100).join("\n"));
	});
	const first = h.handlers["tool_call"]({ toolName: "bash", input: { command: "echo queued-timeout" } }, h.ctx);
	while (callbacks.length < 1) await sleep(0);
	const second = h.handlers["tool_call"]({ toolName: "bash", input: { command: "echo queued-approval" } }, h.ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(callbacks.length, 1, "第二个弹窗不得提前显示");
	const firstResult = await first;
	assert.equal(firstResult?.block, true);
	assert.match(firstResult.reason, /Approval Timeout: NO_RESPONSE/);
	while (callbacks.length < 2) await sleep(0);
	assert.match(shown[1], /echo queued-approval/);
	callbacks[0]("allow_session");
	callbacks[1]("allow_once");
	assert.equal(await second, undefined);
	const retry = h.handlers["tool_call"]({ toolName: "bash", input: { command: "echo queued-timeout" } }, h.ctx);
	while (callbacks.length < 3) await sleep(0);
	callbacks[2]("block");
	assert.equal((await retry)?.block, true, "迟到批准不能建立规则");
});


// ============================================================
// 交互重置：按键、滚动、展开、翻页、模式切换均刷新 deadline
// ============================================================
test("任意交互重置倒计时：连续按键期间不误超时，停止交互后到期", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" } });
	const { promise: call } = await h.startCall("echo ack-interaction-reset");

	for (let i = 0; i < 3; i++) {
		await sleep(700);
		assert.strictEqual(h.isSettled(), false, `第 ${i + 1} 个等待周期不应先于交互超时`);
		// 详情面板切换、翻页、展开都属于任意交互，必须刷新 deadline。
		h.getComponent().handleInput(["m", "\u001b[6~", "v"][i]);
	}
	assert.strictEqual(h.isSettled(), false, "持续交互期间必须保持弹窗打开");

	const result = await call;
	assert.deepStrictEqual(h.submitted, ["timeout"]);
	assert.strictEqual(result?.block, true);
});

// ============================================================
// 统计隔离与采集归因
// ============================================================
test("超时不计入拒绝类统计：后续调用仍逐笔弹窗，正常拒绝文案不变", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" } });

	for (let i = 1; i <= 3; i++) {
		const { promise: call } = await h.startCall(`echo ack-timeout-stat-${i}`);
		h.finishWith("timeout");
		const result = await call;
		assert.strictEqual(result?.block, true);
		assert.match(String(result?.reason), /\[Approval Timeout: NO_RESPONSE\]/);
	}

	const { promise: afterTimeouts } = await h.startCall("echo ack-after-three-timeouts");
	assert.doesNotMatch(h.getRendered(), /连续被拒/, "三次超时不得污染 loop 连续拒绝计数");
	h.finishWith("block");
	const rejection = await afterTimeouts;
	assert.match(String(rejection?.reason), /\[User Decision: REJECTED\]/, "正常 block 文案保持不变");
	assert.doesNotMatch(String(rejection?.reason), /Circuit Breaker/, "超时不得触发拒绝熔断");
});

test("采集终局归因：timeout 落库为 SYSTEM_AUTO_DENIED / human_timeout", async () => {
	const h = await setup({ flags: { "approval-ack-timeout": "1" }, capture: true });
	try {
		const { promise: call } = await h.startCall("echo ack-capture-human-timeout");
		h.finishWith("timeout");
		const result = await call;
		assert.strictEqual(result?.block, true);

		await sleep(150); // 等待采集写队列落盘
		const captureDir = join(sandboxHome, ".pi", "agent", "approval-captures");
		assert.ok(existsSync(captureDir), "采集目录应存在");
		const files = readdirSync(captureDir).filter((name) => name.endsWith(".jsonl"));
		const records = files.flatMap((name) =>
			readFileSync(join(captureDir, name), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		);
		const outcome = records.find((record) => record.eventType === "human_outcome_recorded");
		assert.ok(outcome, "必须写入事件 B");
		assert.strictEqual(outcome.outcome, "SYSTEM_AUTO_DENIED");
		assert.strictEqual(outcome.decisionMaker, "system");
		assert.strictEqual(outcome.denialReason, "human_timeout");
		assert.notStrictEqual(outcome.outcome, "REJECTED", "超时不得冒充用户拒绝");
	} finally {
		delete process.env.PI_APPROVAL_MODE_CAPTURE;
	}
});

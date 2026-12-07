import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import approvalModeExtension from "../extensions/approval-mode.ts";
import { normalizeMode } from "../extensions/approval-config.ts";

const sandboxHome = mkdtempSync(join(tmpdir(), "pi-dontask-home-"));
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

async function setup(opts: {
	hasUI?: boolean;
	cwd?: string;
	rules?: Record<string, string[]>;
	modelCalls?: { count: number };
}): Promise<any> {
	const handlers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const notices: string[] = [];
	const dialogs: string[] = [];
	const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), "pi-dontask-cwd-"));
	if (opts.rules) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify(opts.rules));
	}

	const pi = {
		registerFlag: () => {},
		registerCommand: (name: string, def: any) => {
			commands[name] = def;
		},
		registerShortcut: () => {},
		getActiveTools: () => ["read", "bash", "edit", "write"],
		setActiveTools: () => {},
		on: (event: string, handler: Function) => {
			handlers[event] = handler;
		},
		appendEntry: () => {},
		getFlag: (name: string) => (name === "approval-mode" ? "dontAsk" : undefined),
	};

	approvalModeExtension(pi as any);

	const ctx = {
		hasUI: opts.hasUI !== false,
		cwd,
		isProjectTrusted: () => true,
		sessionManager: { getEntries: () => [], getBranch: () => [] },
		ui: {
			select: async () => {
				dialogs.push("dialog");
				return "1";
			},
			theme: { fg: (_c: string, t: string) => t },
			custom: async () => {
				dialogs.push("dialog");
				return "allow_once";
			},
			notify: (msg: string) => notices.push(msg),
			setStatus: () => {},
			setWidget: () => {},
		},
		modelRegistry: {
			find: () => undefined,
			getAll: () => [],
			hasConfiguredAuth: () => true,
			complete: async () => {
				if (opts.modelCalls) opts.modelCalls.count++;
				return { content: [{ type: "text", text: "REASON: unexpected\nDECISION: ALLOW" }] };
			},
		},
	};

	await handlers.session_start({}, ctx);
	return { handlers, commands, notices, dialogs, ctx, cwd };
}

test("dontAsk 模式词表与别名", () => {
	assert.equal(normalizeMode("dontAsk"), "dontAsk");
	assert.equal(normalizeMode("dontask"), "dontAsk");
	assert.equal(normalizeMode("DONTASK"), undefined);
});

test("dontAsk：区内读取与 skill 读取直接放行，不弹窗不调用分类器", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-dontask-read-"));
	writeFileSync(join(cwd, "note.txt"), "hello");
	const modelCalls = { count: 0 };
	const h = await setup({ cwd, modelCalls });

	const inside = await h.handlers.tool_call({ toolName: "read", input: { path: join(cwd, "note.txt") } }, h.ctx);
	assert.equal(inside, undefined);
	assert.equal(h.dialogs.length, 0);
	assert.equal(modelCalls.count, 0);
});

test("dontAsk：区外读取、编辑、Shell 与第三方工具无批准时直接拒绝", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-dontask-block-"));
	const outside = mkdtempSync(join(tmpdir(), "pi-dontask-outside-"));
	const outsideFile = join(outside, "secret.txt");
	writeFileSync(outsideFile, "secret");
	const modelCalls = { count: 0 };
	const h = await setup({ cwd, modelCalls });

	const calls: Array<[string, Record<string, any>]> = [
		["read", { path: outsideFile }],
		["edit", { path: join(cwd, "note.txt"), edits: [{ oldText: "a", newText: "b" }] }],
		["write", { path: join(cwd, "note.txt"), content: "x" }],
		["bash", { command: "echo hi" }],
		["mcp_tool", { action: "do" }],
	];
	for (const [toolName, input] of calls) {
		const res = await h.handlers.tool_call({ toolName, input }, h.ctx);
		assert.equal(res?.block, true, `${toolName} should be blocked`);
		assert.match(res.reason, /dontAsk Mode|DONT_ASK_NOT_APPROVED/);
	}
	assert.equal(h.dialogs.length, 0, "dontAsk 不弹人审");
	assert.equal(modelCalls.count, 0, "dontAsk 不调用分类器");
});

test("dontAsk：显式 allow 直接执行，显式 ask/default 阻断", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-dontask-rules-"));
	const h = await setup({
		cwd,
		rules: {
			allow: ["Bash(echo allowed)"],
			ask: ["Bash(echo asked)"],
			default: ["Read(./note.txt)"],
		},
	});

	const allowed = await h.handlers.tool_call({ toolName: "bash", input: { command: "echo allowed" } }, h.ctx);
	assert.equal(allowed, undefined);
	assert.equal(h.dialogs.length, 0);

	const asked = await h.handlers.tool_call({ toolName: "bash", input: { command: "echo asked" } }, h.ctx);
	assert.equal(asked?.block, true);
	assert.match(asked.reason, /dontAsk Mode|DONT_ASK_NOT_APPROVED/);

	const defaultRead = await h.handlers.tool_call({ toolName: "read", input: { path: "./note.txt" } }, h.ctx);
	assert.equal(defaultRead?.block, true);
	assert.match(defaultRead.reason, /dontAsk Mode|DONT_ASK_NOT_APPROVED/);
});

test("dontAsk：真实路径解析失败时阻断并保留 path_resolution_failed 归因", async () => {
	for (const hasUI of [true, false]) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dontask-loop-"));
		symlinkSync("loop", join(cwd, "loop"));
		const modelCalls = { count: 0 };
		const h = await setup({ cwd, hasUI, modelCalls });
		const res = await h.handlers.tool_call({ toolName: "read", input: { path: join(cwd, "loop") } }, h.ctx);
		assert.equal(res?.block, true);
		assert.equal(h.dialogs.length, 0);
		assert.equal(modelCalls.count, 0);
		if (hasUI) assert.match(res.reason, /real path could not be verified/);
		else assert.match(res.reason, /PATH_RESOLUTION_FAILED/);
	}
});

test("dontAsk：无头与交互结果一致，且不产生人审或分类器请求", async () => {
	for (const hasUI of [true, false]) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dontask-ui-"));
		const modelCalls = { count: 0 };
		const h = await setup({ cwd, hasUI, modelCalls });
		const res = await h.handlers.tool_call({ toolName: "bash", input: { command: "echo hi" } }, h.ctx);
		assert.equal(res?.block, true);
		assert.equal(h.dialogs.length, 0);
		assert.equal(modelCalls.count, 0);
	}
});

import { test } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import approvalModeExtension from "../extensions/approval-mode.ts";
import { HOST_EXEC_TOOL_NAME, REQUEST_ACCESS_TOOL_NAME } from "../extensions/sandbox-backend.ts";
import { DynamicSandboxGrants, persistWorkspaceSandboxRoots, validateRequestAccessInput } from "../extensions/sandbox-grants.ts";

const home = mkdtempSync(join(tmpdir(), "pi-sandbox-approval-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.PI_APPROVAL_MODE_CAPTURE;

async function setup(
	config: Record<string, unknown> | undefined,
	hasUI: boolean,
	opts: {
		mode?: string;
		rules?: Record<string, string[]>;
		flagless?: boolean;
		classifierDecision?: "ALLOW" | "DENY";
		selectChoice?: string;
		inputReply?: string;
		untrusted?: boolean;
	} = {},
) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-approval-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	if (!opts.untrusted) writeFileSync(join(cwd, ".pi", "settings.json"), "{}", "utf-8");
	if (config) writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify(config), "utf-8");
	if (opts.rules) writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify(opts.rules), "utf-8");

	const handlers: Record<string, any> = {};
	const notices: string[] = [];
	const statuses = new Map<string, string>();
	const tools = new Map<string, any>();
	let completeCalls = 0;
	const pi = {
		registerFlag: () => {},
		registerCommand: () => {},
		registerShortcut: () => {},
		registerTool: (tool: any) => {
			tools.set(tool.name, tool);
		},
		getActiveTools: () => ["bash", "edit"],
		setActiveTools: () => {},
		on: (event: string, handler: Function) => {
			handlers[event] = handler;
		},
		appendEntry: () => {},
		getFlag: (name: string) =>
			name === "approval-mode" ? (opts.flagless ? undefined : opts.mode ?? "manual") : undefined,
	};
	approvalModeExtension(pi as any);

	let dialogsShown = 0;
	let dialogDone: ((action: any) => void) | null = null;

	const verdictText =
		opts.classifierDecision === "DENY"
			? "需要进一步确认。\n\nREASON: risk\nDECISION: DENY"
			: "安全只读。\n\nREASON: safe\nDECISION: ALLOW";

	const ctx: any = {
		modelRegistry: {
			models: [{ provider: "ctx", id: "main" }],
			find: () => null,
			getAll: () => [{ provider: "ctx", id: "main" }],
			hasConfiguredAuth: () => true,
			complete: async () => {
				completeCalls++;
				return { content: [{ type: "text", text: verdictText }] };
			},
		},
		model: { provider: "ctx", id: "main" },
		mode: hasUI ? "tui" : "print",
		hasUI,
		ui: {
			custom: async (factory: any) => {
				dialogsShown += 1;
				const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
				const tui = { terminal: { rows: 24, columns: 100 }, requestRender: () => {} };
				let settled = false;
				return await new Promise((resolve) => {
					dialogDone = (action: any) => {
						if (settled) return;
						settled = true;
						resolve(action);
					};
					factory(tui, theme, {}, dialogDone);
				});
			},
			notify: (message: string) => notices.push(message),
			select: async () => opts.selectChoice ?? null,
			input: async () => opts.inputReply,
			setStatus: (key: string, value?: string) => {
				if (value !== undefined) statuses.set(key, value);
			},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		cwd,
		isProjectTrusted: () => !opts.untrusted,
		sessionManager: { getBranch: () => [] },
	};

	await handlers["session_start"]({ reason: "start" }, ctx);

	return {
		cwd,
		notices,
		statuses,
		tools,
		handlers,
		completeCalls: () => completeCalls,
		call: (toolName: string, input: Record<string, unknown>) => handlers["tool_call"]({ toolName, input }, ctx),
		answer: async (action: string) => {
			for (let i = 0; i < 100 && !dialogDone; i += 1) await new Promise((resolve) => setImmediate(resolve));
			assert.ok(dialogDone, "审批弹窗尚未挂载");
			const done = dialogDone;
			dialogDone = null;
			done(action);
		},
		dialogCount: () => dialogsShown,
		resetDialog: () => {
			dialogDone = null;
		},
	};
}

test("host_exec：显式关闭沙箱时无适用场景，直接阻断", async () => {
	const h = await setup({ sandbox: { enabled: false } }, false);
	const result = await h.call(HOST_EXEC_TOOL_NAME, { command: "touch /tmp/x", reason: "test" });
	assert.equal(result?.block, true);
});

test("host_exec：启用沙箱但无头会话一律拒绝，不落到分类器或模式豁免", async () => {
	const h = await setup({ sandbox: { enabled: true } }, false);
	const result = await h.call(HOST_EXEC_TOOL_NAME, { command: "touch /tmp/x", reason: "need host" });
	assert.equal(result?.block, true);
	assert.match(String(result?.reason), /HUMAN_REQUIRED/);
});

test("host_exec：交互会话必须人工确认，批准后才放行", async () => {
	const h = await setup({ sandbox: { enabled: true } }, true);
	const pending = h.call(HOST_EXEC_TOOL_NAME, { command: "touch /tmp/x", reason: "need host" });
	await h.answer("allow_once");
	assert.equal(await pending, undefined);
});

test("host_exec：人工拒绝时阻断并归因为用户拒绝", async () => {
	const h = await setup({ sandbox: { enabled: true } }, true);
	const pending = h.call(HOST_EXEC_TOOL_NAME, { command: "touch /tmp/x", reason: "need host" });
	await h.answer("deny");
	const result = await pending;
	assert.equal(result?.block, true);
});

test("真实沙箱路由：同名覆盖的 bash 在同一视图内执行，根目录写入被内核拒绝", async () => {
	const h = await setup({ sandbox: { enabled: true } }, false);
	const bash = h.tools.get("bash");
	assert.ok(bash, "bash 覆盖工具应已注册");
	const cwdResult = await bash.execute("id", { command: "pwd" }, undefined, undefined, { cwd: h.cwd });
	assert.match(JSON.stringify(cwdResult), new RegExp(h.cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

	const roResult = await bash.execute("id", { command: "echo nope > /etc/sandbox-probe" }, undefined, undefined, { cwd: h.cwd });
	const text = JSON.stringify(roResult);
	assert.ok(/Read-only file system|EROFS|failed/i.test(text), text);

	const writeResult = await h.tools.get("write").execute(
		"id",
		{ path: `${h.cwd}/inside.txt`, content: "ok" },
		undefined,
		undefined,
		{ cwd: h.cwd },
	);
	assert.ok(writeResult);
});

test("显式关闭沙箱时不注册任何覆盖工具，不干扰其它插件", async () => {
	const h = await setup({ sandbox: { enabled: false } }, false);
	assert.equal(h.tools.size, 0);
});

test("默认配置下沙箱自动接管内建工具", async () => {
	const h = await setup(undefined, false);
	assert.ok(h.tools.has("read"));
	assert.ok(h.tools.has("bash"));
	assert.ok(h.tools.has(HOST_EXEC_TOOL_NAME));
});

test("yolo 真无审批：显式 ask 规则不弹窗，直接放行", async () => {
	const h = await setup({ sandbox: { enabled: true } }, true, {
		mode: "yolo",
		rules: { ask: ["Bash(*)"] },
	});
	const result = await h.call("bash", { command: "echo hi" });
	assert.equal(result, undefined);
	assert.equal(h.dialogCount(), 0);
});

test("无隔离后端：yolo 保持 yolo，命令按 danger-full-access 免审执行", async () => {
	const h = await setup({ sandbox: { enabled: false } }, true, { mode: "yolo" });
	assert.ok(!h.notices.some((notice) => notice.includes("yolo 已回退为 manual")));
	const result = await h.call("bash", { command: "echo hi" });
	assert.equal(result, undefined);
	assert.equal(h.dialogCount(), 0);
});

test("read-only 沙箱模式：接管工具、工作区也不可写，yolo 仍可用", async () => {
	const h = await setup({ sandbox: { mode: "read-only" } }, true, { mode: "yolo" });
	assert.ok(h.tools.has("read"));
	assert.ok(h.tools.has("bash"));
	const result = await h.tools.get("bash").execute(
		"id",
		{ command: "echo nope > inside.txt" },
		undefined,
		undefined,
		{ cwd: h.cwd },
	);
	assert.match(JSON.stringify(result), /Read-only file system|failed/i);
	assert.equal(h.dialogCount(), 0);
});

test("danger-full-access 下 yolo 保持 yolo，零注册且命令免审", async () => {
	const h = await setup({ sandbox: { mode: "danger-full-access" } }, true, { mode: "yolo" });
	assert.ok(!h.notices.some((notice) => notice.includes("yolo 已回退为 manual")));
	assert.equal(h.tools.size, 0);
	assert.equal(await h.call("bash", { command: "echo hi" }), undefined);
	assert.equal(h.dialogCount(), 0);
});

test("默认启动模式为 auto：未配置 defaultMode、未传 --approval-mode 时，区内编辑走分类器自动批准", async () => {
	const h = await setup(undefined, true, { flagless: true });
	const result = await h.call("edit", {
		path: join(h.cwd, "inside.txt"),
		oldText: "",
		newText: "hello",
	});
	assert.equal(result, undefined);
	assert.equal(h.dialogCount(), 0);
});

test("对照：显式 manual 下同一编辑必须弹窗", async () => {
	const h = await setup(undefined, true, { mode: "manual" });
	const pending = h.call("edit", {
		path: join(h.cwd, "inside.txt"),
		oldText: "",
		newText: "hello",
	});
	await h.answer("deny");
	const result = await pending;
	assert.equal(result?.block, true);
	assert.equal(h.dialogCount(), 1);
});


test("yolo 免去审批规则：读类工具 grep 仍直接放行", async () => {
	const h = await setup({ sandbox: { mode: "workspace-write" } }, true, { mode: "yolo" });
	const result = await h.call("grep", { pattern: "needle", path: h.cwd });
	assert.equal(result, undefined);
	assert.equal(h.dialogCount(), 0);
});

test("状态栏沙箱徽标：按实际生效模式独立显示 ws / ro / full", async () => {
	const ws = await setup({ sandbox: { mode: "workspace-write" } }, true);
	assert.equal(ws.statuses.get("approval-sandbox"), "[🧱 ws]");

	const ro = await setup({ sandbox: { mode: "read-only" } }, true);
	assert.equal(ro.statuses.get("approval-sandbox"), "[🧱 ro]");

	const full = await setup({ sandbox: { mode: "danger-full-access" } }, true);
	assert.equal(full.statuses.get("approval-sandbox"), "[🧱 full]");
});

test("request_access：auto 下非敏感只读 temporary 走分类器放行且新轮次失效", async () => {
	const h = await setup(undefined, false, { mode: "auto", classifierDecision: "ALLOW" });
	const extra = mkdtempSync(join(tmpdir(), "pi-req-extra-"));
	writeFileSync(join(extra, "ref.txt"), "hello-extra\n");

	const blocked = await h.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [extra],
		access: "read",
		scope: "temporary",
		reason: "need reference docs",
	});
	assert.equal(blocked, undefined);
	assert.equal(h.completeCalls() > 0, true);

	// 已注入动态只读路径：read 可读到工作区外文件
	const readRes = await h.tools.get("read").execute("r1", { path: join(extra, "ref.txt") }, undefined, undefined, { cwd: h.cwd });
	assert.match(readRes.content[0].text, /hello-extra/);

	// 下一轮开始自动收回 current turn 授权
	await h.handlers.before_agent_start?.({}, { cwd: h.cwd });
	await assert.rejects(
		() => h.tools.get("read").execute("r2", { path: join(extra, "ref.txt") }, undefined, undefined, { cwd: h.cwd }),
		/不存在或未在沙箱中授权/,
	);
});

test("request_access：敏感文件、写入与 yolo 必须跳过分类器强制人审，无头拒绝", async () => {
	const hAutoHeadless = await setup(undefined, false, { mode: "auto", classifierDecision: "ALLOW" });
	const envFile = join(hAutoHeadless.cwd, ".env");
	writeFileSync(envFile, "TOKEN=abc\n");

	const sensRes = await hAutoHeadless.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [envFile],
		access: "read",
		scope: "temporary",
		reason: "inspect env",
	});
	assert.equal(sensRes?.block, true);
	assert.equal(hAutoHeadless.completeCalls(), 0, "敏感文件不得进分类器");

	const writeRes = await hAutoHeadless.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [tmpdir()],
		access: "write",
		scope: "temporary",
		reason: "write outside",
	});
	assert.equal(writeRes?.block, true);
	assert.equal(hAutoHeadless.completeCalls(), 0, "写入扩权不得进分类器");

	const hYolo = await setup(undefined, true, { mode: "yolo", inputReply: "5" });
	const extra = mkdtempSync(join(tmpdir(), "pi-req-yolo-"));
	writeFileSync(join(extra, "note.txt"), "yolo-granted\n");
	const pending = hYolo.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [extra],
		access: "read",
		scope: "session",
		reason: "yolo still needs human",
	});
	await hYolo.answer("temporary");
	const yoloOutcome = await pending;
	assert.equal(yoloOutcome, undefined);
	assert.equal(hYolo.dialogCount(), 1, "yolo 下 request_access 仍必须弹窗人审");
	const readRes = await hYolo.tools.get("read").execute("r3", { path: join(extra, "note.txt") }, undefined, undefined, { cwd: hYolo.cwd });
	assert.match(readRes.content[0].text, /yolo-granted/);
});

test("request_access：批准父目录不解封 L3 敏感文件，显式点名批准方可读", async () => {
	const h = await setup(undefined, true, { mode: "manual" });
	const envFile = join(h.cwd, ".env");
	writeFileSync(envFile, "SECRET=topsecret\n");

	// 批准工作区父目录
	const p1 = h.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [h.cwd],
		access: "read",
		scope: "session",
		reason: "read workspace",
	});
	await h.answer("session");
	assert.equal(await p1, undefined);
	await assert.rejects(
		() => h.tools.get("read").execute("r4", { path: envFile }, undefined, undefined, { cwd: h.cwd }),
		/Permission denied/,
	);

	// 显式点名批准 .env
	const p2 = h.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [envFile],
		access: "read",
		scope: "session",
		reason: "read .env explicitly",
	});
	await h.answer("session");
	assert.equal(await p2, undefined);
	const envRead = await h.tools.get("read").execute("r5", { path: envFile }, undefined, undefined, { cwd: h.cwd });
	assert.match(envRead.content[0].text, /SECRET=topsecret/);
});

test("控制面审计与防篡改：request_access 审批/撤销落盘且审计目录在沙箱内不可见也不可申请", async () => {
	const h = await setup(undefined, false, { mode: "auto", classifierDecision: "ALLOW" });
	const extra = mkdtempSync(join(tmpdir(), "pi-audit-extra-"));
	writeFileSync(join(extra, "ref.txt"), "audit-ok\n");

	assert.equal(
		await h.call(REQUEST_ACCESS_TOOL_NAME, {
			paths: [extra],
			access: "read",
			scope: "temporary",
			reason: "audit check",
		}),
		undefined,
	);

	// 下一轮收回时记录撤销审计
	await h.handlers.before_agent_start?.({}, { cwd: h.cwd });

	// 尝试申请审计目录本身必须被硬拒绝
	const auditDir = join(home, ".pi", "agent", "approval-audit");
	const denyAudit = await h.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [auditDir],
		access: "read",
		scope: "temporary",
		reason: "tamper audit",
	});
	assert.equal(denyAudit?.block, true);

	// 沙箱内 bash 无法读取审计目录（L1 不可见）
	const bashRes = await h.tools.get("bash").execute(
		"b1",
		{ command: `ls ${auditDir}` },
		undefined,
		undefined,
		{ cwd: h.cwd },
	);
	assert.match(JSON.stringify(bashRes), /No such file or directory|cannot access/i);

	// 宿主侧审计日志包含 request / granted / revoked / denied 与 executionBoundary
	const { readdirSync, readFileSync } = await import("node:fs");
	const files = readdirSync(auditDir).filter((f) => f.endsWith(".jsonl"));
	assert.ok(files.length >= 1, "宿主审计目录应有只追加日志");
	const events = readFileSync(join(auditDir, files[0]), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	const granted = events.find((e) => e.eventType === "access_granted" && e.paths?.includes(extra));
	assert.ok(granted);
	assert.equal(granted.executionBoundary.sandboxed, true);
	assert.equal(granted.executionBoundary.backend, "bubblewrap");
	assert.ok(events.some((e) => e.eventType === "access_revoked" && e.paths?.includes(extra)));
	assert.ok(events.some((e) => e.eventType === "access_denied" && e.paths?.includes(auditDir)));
});

test("sandbox-grants：TTL 到期失效、审计目录硬拒绝与非受信/敏感持久化硬拦截", () => {
	const ws = mkdtempSync(join(tmpdir(), "pi-grant-unit-"));
	const auditDir = join(ws, "audit-logs");
	mkdirSync(auditDir, { recursive: true });
	const vBad = validateRequestAccessInput(
		{ paths: [auditDir], access: "read", scope: "temporary", reason: "peek" },
		ws,
		[auditDir],
	);
	assert.equal(vBad.ok, false);
	assert.match(vBad.error ?? "", /禁止/);

	const grants = new DynamicSandboxGrants();
	grants.addGrant({
		paths: [ws],
		access: "read",
		scope: "ttl",
		sensitive: false,
		reason: "10m",
		grantedBy: "human",
		durationMinutes: 10,
		now: 1000,
	});
	assert.equal(grants.toPolicyOverlay(1000 + 5 * 60_000).dynamicReadPaths.length, 1);
	assert.equal(grants.toPolicyOverlay(1000 + 11 * 60_000).dynamicReadPaths.length, 0);

	assert.equal(persistWorkspaceSandboxRoots(ws, [ws], "read", false).ok, false);
	assert.equal(persistWorkspaceSandboxRoots(ws, [join(ws, ".env")], "read", true).ok, false);
	const okPersist = persistWorkspaceSandboxRoots(ws, [join(ws, "docs")], "read", true);
	assert.equal(okPersist.ok, true);

	// 补齐参数校验异常分支与 revoke/clear 分支
	assert.equal(validateRequestAccessInput({ paths: [ws], access: "exec", scope: "temporary", reason: "r" }, ws).ok, false);
	assert.equal(validateRequestAccessInput({ paths: [ws], access: "read", scope: "forever", reason: "r" }, ws).ok, false);
	assert.equal(validateRequestAccessInput({ paths: [ws], access: "read", scope: "temporary", reason: " " }, ws).ok, false);
	assert.equal(validateRequestAccessInput({ paths: [], access: "read", scope: "temporary", reason: "r" }, ws).ok, false);
	assert.equal(validateRequestAccessInput({ paths: [123], access: "read", scope: "temporary", reason: "r" }, ws).ok, false);
	assert.equal(validateRequestAccessInput({ paths: [""], access: "read", scope: "temporary", reason: "r" }, ws).ok, false);

	const g2 = grants.addGrant({
		paths: [ws],
		access: "write",
		scope: "session",
		sensitive: false,
		reason: "w",
		grantedBy: "human",
	});
	grants.addGrant({
		paths: [ws],
		access: "read",
		scope: "session",
		sensitive: false,
		reason: "r",
		grantedBy: "human",
	});
	assert.equal(grants.revoke(g2.id).length, 1);
	assert.equal(grants.revoke().length, 1);
});

test("request_access 工具执行摘要与沙箱关闭态委托", async () => {
	const hReq = await setup(undefined, false, { mode: "auto", classifierDecision: "ALLOW" });
	const extra = mkdtempSync(join(tmpdir(), "pi-req-exec-"));
	await hReq.call(REQUEST_ACCESS_TOOL_NAME, {
		paths: [extra],
		access: "read",
		scope: "temporary",
		reason: "summary test",
	});
	const execRes = await hReq.tools.get(REQUEST_ACCESS_TOOL_NAME).execute("rx", {
		paths: [extra],
		access: "read",
		scope: "temporary",
		reason: "summary test",
	});
	assert.match(execRes.content[0].text, /已授予|已受理/);
});

test("readonly 模式与沙箱协同：不嵌套双层 bwrap，且工作区写被内核拒绝、兄弟目录 L1 不可见", async () => {
	const h = await setup({ sandbox: { mode: "workspace-write" } }, true, { mode: "readonly" });
	const sibling = mkdtempSync(join(tmpdir(), "pi-ro-sibling-"));
	writeFileSync(join(sibling, "secret.txt"), "hidden\n");

	const bashInput: Record<string, any> = { command: `ls ${sibling}` };
	const hookRes = await h.call("bash", bashInput);
	assert.equal(hookRes, undefined);
	assert.equal(bashInput.command.startsWith("bwrap "), false, "已由沙箱工具层接管时不得再二次嵌套 bwrap");

	// 在沙箱内执行：工作区外兄弟目录 L1 不可见，工作区内写入被 readOnly 挂载拒绝
	const lsRes = await h.tools.get("bash").execute("ro1", bashInput, undefined, undefined, { cwd: h.cwd });
	assert.match(JSON.stringify(lsRes), /No such file or directory|cannot access/i);

	const writeRes = await h.tools.get("bash").execute(
		"ro2",
		{ command: "echo nope > probe.txt" },
		undefined,
		undefined,
		{ cwd: h.cwd },
	);
	assert.match(JSON.stringify(writeRes), /Read-only file system|failed/i);
});

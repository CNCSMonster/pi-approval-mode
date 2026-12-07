import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import approvalModeExtension from "../extensions/approval-mode.ts";
import { SECURITY_POLICY_RULES, CLASSIFIER_BASE_PROMPT } from "../extensions/heuristic-guard.ts";

// 环境隔离：HOME / USERPROFILE 重定向到 mkdtemp，绝不写真实 ~/.pi
const sandboxHome = mkdtempSync(join(tmpdir(), "pi-auto-bash-full-review-home-"));
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

interface Harness {
	handlers: Record<string, any>;
	commands: Record<string, any>;
	dialogs: string[];
	notices: string[];
	ctx: any;
	classifyCalls: () => number;
	entries: any[];
	renderers: Record<string, any>;
}

// 可编程分类器：complete = "allow"（放行）| "block"（两阶段判拦）| "outage"（complete 抛异常）
async function setup(opts: {
	hasUI: boolean;
	complete: "allow" | "block" | "outage" | "invalid" | string[];
	cwd?: string;
	history?: string;
	launchMode?: string;
	yoloFlag?: boolean;
	mode?: string;
	failAppend?: boolean;
	selectReply?: (n: number) => string | null; // 第 n 次弹窗的应答（null/undefined → 默认拒绝）
	auth?: boolean;
}): Promise<Harness> {
	const handlers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const entries: any[] = [];
	const renderers: Record<string, any> = {};
	const pi = {
		registerFlag: () => {},
		registerCommand: (name: string, def: any) => {
			commands[name] = def;
		},
		registerShortcut: () => {},
		registerTool: () => {},
		getActiveTools: () => ["bash", "edit"],
		setActiveTools: () => {},
		on: (event: string, handler: Function) => {
			handlers[event] = handler;
		},
		appendEntry: (customType: string, data: any) => {
			if (opts.failAppend && customType === "approval-decision") throw new Error("synthetic persistence failure");
			entries.push({ customType, data });
		},
		registerEntryRenderer: (name: string, renderer: any) => { renderers[name] = renderer; },
		registerToolRenderer: (resolver: any) => { renderers.tool = resolver; },
		// 显式 CLI 参数最高优先：强制 auto（隔离共享配置残留的 defaultMode）
		getFlag: (name: string) => {
			if (name === "yolo") return opts.yoloFlag;
			if (name === "approval-mode") return opts.launchMode ?? (opts.history ? undefined : "auto");
		},
	};
	approvalModeExtension(pi as any);

	const ctxModel = { provider: "ctx", id: "main" };
	let classifyCalls = 0;
	const registry = {
		models: [ctxModel],
		find: () => null,
		getAll: () => [ctxModel] as any[],
		hasConfiguredAuth: () => opts.auth !== false,
		complete: async () => {
			classifyCalls++;
			if (Array.isArray(opts.complete)) {
				const text = opts.complete[classifyCalls - 1];
				assert.notStrictEqual(text, undefined, "unexpected classifier invocation");
				return { content: [{ type: "text", text }] };
			}
			if (opts.complete === "outage") throw new Error("model timeout");
			if (opts.complete === "invalid") return { content: [{ type: "text", text: "not a verdict" }] };
			const text =
				opts.complete === "block"
					? '{"shouldBlock": true, "reason": "unsafe test command"}'
					: '{"shouldBlock": false, "reason": "routine test command"}';
			return { content: [{ type: "text", text }] };
		},
	};

	const dialogs: string[] = [];
	const notices: string[] = [];
	let selectCount = 0;
	const ctx: any = {
		mode: opts.mode,
		modelRegistry: registry,
		model: ctxModel,
		hasUI: opts.hasUI,
		ui: {
			notify: (m: string) => notices.push(m),
			select: async (body: string) => {
				dialogs.push(body);
				selectCount++;
				return opts.selectReply ? opts.selectReply(selectCount) : null; // 默认拒绝
			},
			theme: { fg: (_c: string, t: string) => t },
			setStatus: () => {},
		},
		cwd: opts.cwd ?? mkdtempSync(join(tmpdir(), "pi-auto-bash-full-review-cwd-")),
		isProjectTrusted: () => true,
		sessionManager: {
			getBranch: () => opts.history
				? [{ type: "custom", customType: "approval-mode-state", data: { mode: opts.history } }]
				: [],
		},
	};

	await handlers["session_start"]({ reason: "start" }, ctx);
	return { handlers, commands, dialogs, notices, ctx, entries, renderers, classifyCalls: () => classifyCalls };
}

test("approval records associate concurrent nested IDs without copying arguments", async () => {
	const h = await setup({ hasUI: false, complete: "allow", mode: "json" });
	await Promise.all(["parent/1", "other", "parent"].map(toolCallId => h.handlers.tool_call({
		toolCallId, toolName: "bash", input: { command: `echo SYNTHETIC_PRIVATE_${toolCallId}` },
	}, h.ctx)));
	const records = h.entries.filter(e => e.customType === "approval-decision");
	assert.deepStrictEqual(records.map(e => e.data.toolCallId).sort(), ["other", "parent", "parent/1"]);
	assert.strictEqual(new Set(records.map(e => e.data.localId)).size, 3);
	assert.ok(records.every(e => e.data.source === "classifier"));
	assert.doesNotMatch(JSON.stringify(records), /SYNTHETIC_PRIVATE|command|echo/);
	const restored = JSON.parse(JSON.stringify(records[0]));
	assert.ok(h.renderers["approval-decision"](restored).render(100).join("").includes("classifier"));
	const tool = h.renderers.tool("bash", () => ({ renderCall: () => ({ render: () => ["ORIGINAL"], invalidate() {} }) }));
	const rendered = tool.renderCall({}, {}, { toolCallId: records[0].data.toolCallId }).render(100);
	assert.deepStrictEqual(rendered, ["ORIGINAL", `[Approval #${records[0].data.localId}]`]);
	const fallback = h.renderers.tool("synthetic_tool", () => undefined);
	const fallbackLines = fallback.renderCall({ value: "synthetic" }, {}, { toolCallId: records[0].data.toolCallId }).render(100);
	assert.ok(fallbackLines.join("\n").includes("synthetic_tool"));
	assert.ok(fallbackLines.join("\n").includes(`[Approval #${records[0].data.localId}]`));
	h.ctx.sessionManager.getBranch = () => records.map(e => ({ type: "custom", ...e }));
	await h.handlers.session_start({ reason: "reload" }, h.ctx);
	assert.deepStrictEqual(tool.renderCall({}, {}, { toolCallId: records[0].data.toolCallId }).render(100), rendered);
	await callBash(h, "git diff");
	const latest = h.entries.filter(e => e.customType === "approval-decision").at(-1);
	assert.ok(latest.data.localId > Math.max(...records.map(e => e.data.localId)));
	assert.strictEqual(h.renderers["approval-decision"]({ data: { localId: 1, source: "human", result: "\u001b[31m" } }), undefined);
});

test("print indicators use stderr only; json stays clean; persistence failure does not change the verdict", async () => {
	const originalOut = process.stdout.write;
	const originalErr = process.stderr.write;
	let out = "", err = "";
	try {
		process.stdout.write = ((text: any) => { out += String(text); return true; }) as any;
		process.stderr.write = ((text: any) => { err += String(text); return true; }) as any;
		for (const mode of ["print", "json"]) {
			const h = await setup({ hasUI: false, complete: "allow", mode });
			await callBash(h, "echo SYNTHETIC_PRIVATE");
			assert.strictEqual(out, "");
			if (mode === "print") assert.match(err, /classifier \/ valid_decision/);
			else assert.strictEqual(err, "");
			assert.doesNotMatch(err, /SYNTHETIC_PRIVATE/);
			err = "";
		}
	} finally {
		process.stdout.write = originalOut;
		process.stderr.write = originalErr;
	}
	const failed = await setup({ hasUI: false, complete: "allow", failAppend: true });
	assert.strictEqual((await callBash(failed, "git status")), undefined);
	assert.ok(failed.notices.some((n) => /审批记录未保存/.test(n)));
	assert.strictEqual(failed.entries.filter((e) => e.customType === "approval-decision").length, 0);
});

test("approval record can be explicitly disabled without changing verdicts", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-record-off-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify({ approvalRecordEnabled: false }));
	const h = await setup({ hasUI: false, complete: "allow", cwd });
	assert.strictEqual(await callBash(h, "git status"), undefined);
	assert.strictEqual(h.entries.filter((e) => e.customType === "approval-decision").length, 0);
	const blocked = await setup({ hasUI: false, complete: "block", cwd });
	assert.strictEqual((await callBash(blocked, "git status"))?.block, true);
	assert.strictEqual(blocked.entries.filter((e) => e.customType === "approval-decision").length, 0);
});

test("invalid classifier decisions retain their fixed blocked category", async () => {
	const h = await setup({ hasUI: false, complete: ["ALLOW", "ALLOW"] });
	assert.strictEqual((await callBash(h, "git status"))?.block, true);
	const record = h.entries.find(e => e.customType === "approval-decision");
	assert.strictEqual(record.data.source, "blocked");
	assert.strictEqual(record.data.reason, "invalid_response");
	assert.ok(h.renderers["approval-decision"](record).render(120).join("").includes("invalid_response"));
});

test("large human payload browsing precedes approval and unread failures block", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-payload-review-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ ask: ["Edit(*)"] }));
	const safe = await setup({ cwd, hasUI: true, complete: "allow", selectReply: n => n === 1 ? "下一页" : n === 2 ? "首页" : n === 3 ? "返回审批选项" : "1" });
	const result = await safe.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "notes.txt"), content: "x".repeat(220000) } }, safe.ctx);
	assert.strictEqual(result, undefined);
	assert.match(safe.dialogs[0], /完整载荷 \[0/);
	assert.doesNotMatch(safe.dialogs[1], /完整载荷 \[0/);
	assert.match(safe.dialogs[2], /完整载荷 \[0/);
	const failed = await setup({ cwd, hasUI: true, complete: "allow", selectReply: () => "返回审批选项" });
	const blocked = await failed.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "notes.txt"), content: "x".repeat(5000) + "a" + "\u0301".repeat(2000) } }, failed.ctx);
	assert.strictEqual(blocked?.block, true);
	assert.strictEqual(failed.dialogs.length, 1, "failure must never offer final approval options");
});

test("TUI payload validation cancellation blocks without offering approval", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-payload-cancel-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ ask: ["Edit(*)"] }));
	const h = await setup({ cwd, hasUI: true, complete: "allow", selectReply: () => "返回审批选项" });
	h.ctx.mode = "tui";
	let renders = 0;
	h.ctx.ui.custom = async (factory: any) => new Promise(resolve => {
		const component = factory({ requestRender() {} }, {}, {}, resolve);
		const lines = component.render(80);
		assert.match(lines.join(""), /Esc/);
		renders++;
		component.handleInput(renders === 1 ? "4" : "q");
	});
	const result = await h.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "notes.txt"), content: "x".repeat(1000000) } }, h.ctx);
	assert.strictEqual(result?.block, true);
	assert.strictEqual(renders, 2);
	assert.strictEqual(h.dialogs.length, 0);
});

test("payload page timeout blocks and ignores a late selection", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-payload-timeout-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify({ approvalAckTimeout: 1 }));
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ ask: ["Edit(*)"] }));
	const h = await setup({ cwd, hasUI: true, complete: "allow" });
	let late: ((value: string) => void) | undefined;
	let closed = false;
	h.ctx.ui.select = (_title: string, _options: string[], options: any) => new Promise<string>(resolve => {
		late = resolve;
		options.signal.addEventListener("abort", () => { closed = true; });
	});
	const result = await h.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "notes.txt"), content: "x".repeat(10000) } }, h.ctx);
	assert.strictEqual(result?.block, true);
	late?.("返回审批选项");
	assert.strictEqual(closed, true, "host dialog receives cancellation on timeout");
	assert.strictEqual(h.entries.filter(e => e.customType === "approval-decision").length, 1);
});

test("TUI payload pages scroll escaped lines and remain bounded after resize", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-payload-layout-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ ask: ["Edit(*)"] }));
	const h = await setup({ cwd, hasUI: true, complete: "allow" });
	h.ctx.mode = "tui";
	h.ctx.ui.custom = async (factory: any) => new Promise(resolve => {
		const terminal = { rows: 8 };
		const component = factory({ terminal, requestRender() {} }, {}, {}, resolve);
		const first = component.render(32);
		assert.ok(first.length <= terminal.rows);
		let seen = first.join("\n");
		for (let i = 0; i < 600; i++) {
			component.handleInput("j");
			const lines = component.render(32);
			assert.ok(lines.length <= terminal.rows);
			seen += lines.join("\n");
		}
		assert.match(seen, /BIDI/);
		assert.ok(!seen.includes(String.fromCharCode(0x202e)) && !seen.includes(String.fromCharCode(0x1b)));
		terminal.rows = 24;
		assert.ok(component.render(80).length <= 24);
		component.handleInput("q");
	});
	const result = await h.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "notes.txt"), content: "\u202e".repeat(5000) } }, h.ctx);
	assert.strictEqual(result?.block, true);
});

test("approval sources distinguish built-in reads, user rules, human decisions and yolo", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-indicator-sources-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ allow: ["Bash(git status)"], ask: ["Bash(git diff)"] }));
	const h = await setup({ cwd, hasUI: true, complete: "allow", selectReply: () => "1" });
	await callBash(h, "git status");
	await callBash(h, "git diff");
	await h.handlers.tool_call({ toolName: "read", input: { path: join(cwd, "notes.txt") } }, h.ctx);
	assert.deepStrictEqual(h.entries.filter(e => e.customType === "approval-decision").map(e => e.data.source), ["user_rule", "human", "builtin"]);
	const yolo = await setup({ hasUI: false, complete: "allow", launchMode: "yolo" });
	await callBash(yolo, "echo synthetic");
	assert.strictEqual(yolo.entries.filter(e => e.customType === "approval-decision")[0].data.source, "yolo");
});

const callBash = async (h: Harness, command: string) =>
	await h.handlers["tool_call"]({ toolName: "bash", input: { command } }, h.ctx);

test("a bare ALLOW escalates to Stage 2 and cannot authorize in either stage", async () => {
	const accepted = await setup({ hasUI: false, complete: ["ALLOW", "REASON: Stage 2 accepts the command\nDECISION: ALLOW"] });
	assert.strictEqual(await callBash(accepted, "git status"), undefined);
	assert.strictEqual(accepted.classifyCalls(), 2);

	for (const hasUI of [false, true]) {
		const invalid = await setup({ hasUI, complete: ["ALLOW", "ALLOW"] });
		const result = await callBash(invalid, "git status");
		assert.strictEqual(result?.block, true);
		assert.strictEqual(invalid.classifyCalls(), 2);
		assert.strictEqual(invalid.dialogs.length, hasUI ? 1 : 0);
		if (!hasUI) assert.match(result.reason, /INVALID_RESPONSE/);
	}
});

test("historical yolo resets to auto on resume and reload unless explicitly requested", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-approval-history-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify({ defaultMode: "yolo" }));

	const recovered = await setup({ hasUI: false, complete: "allow", cwd, history: "yolo" });
	assert.ok(recovered.notices.some((message) => message.includes("重置为 [auto]")));
	assert.strictEqual(await callBash(recovered, "git status"), undefined);
	assert.strictEqual(recovered.classifyCalls(), 1);
	await recovered.handlers["session_start"]({ reason: "reload" }, recovered.ctx);
	assert.strictEqual(await callBash(recovered, "git status"), undefined);
	assert.strictEqual(recovered.classifyCalls(), 2);

	for (const flags of [{ yoloFlag: true }, { launchMode: "yolo" }]) {
		const explicit = await setup({ hasUI: false, complete: "allow", cwd, history: "yolo", ...flags });
		assert.ok(!explicit.notices.some((message) => message.includes("重置为 [auto]")));
		assert.strictEqual(await callBash(explicit, "git status"), undefined);
		assert.strictEqual(explicit.classifyCalls(), 0);
	}
});

test("protected writes still require classifier approval despite allow, while ask forces human approval", async () => {
	for (const decision of ["allow", "ask"]) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-protected-rule-"));
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ [decision]: ["Edit(*)"] }));
		for (const hasUI of [false, true]) {
			const h = await setup({ cwd, hasUI, complete: "allow", selectReply: () => "1" });
			const result = await h.handlers.tool_call({ toolName: "write", input: { path: join(cwd, "AGENTS.md"), content: "synthetic policy" } }, h.ctx);
			assert.strictEqual(Boolean(result?.block), decision === "ask" && !hasUI);
			assert.strictEqual(h.classifyCalls(), decision === "allow" ? 1 : 0);
			assert.strictEqual(h.dialogs.length, decision === "ask" && hasUI ? 1 : 0);
		}
	}
});

// ============================================================
// A1–A5：auto 模式 bash 只读免审下线——非规则命中、非降级态的 bash 一律进分类器
// ============================================================

test("A1: auto 下 ls 不再免审快路径，进入分类器", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const r = await callBash(h, "ls -la");
	assert.strictEqual(h.classifyCalls(), 1, "ls 必须经过分类器研判（一次调用）");
	assert.strictEqual(r, undefined, "分类器判安全 → 放行");
});

test("A2: auto 下 git status 不再免审快路径，进入分类器", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const r = await callBash(h, "git status");
	assert.strictEqual(h.classifyCalls(), 1, "git status 必须经过分类器研判");
	assert.strictEqual(r, undefined, "分类器判安全 → 放行");
});

test("A3: auto 下 gcc 编译命令（无输出检查即写 a.out）进入分类器", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const r = await callBash(h, "gcc x.c");
	assert.strictEqual(h.classifyCalls(), 1, "gcc 必须经过分类器研判（编译器出白名单）");
	assert.strictEqual(r, undefined, "分类器判安全 → 放行");
});

test("A4: auto 下 awk system() 管道进入分类器", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const r = await callBash(h, `git log | awk '{system("id")}'`);
	assert.strictEqual(h.classifyCalls(), 1, "awk 管道必须经过分类器研判（awk 出管道过滤器白名单）");
	assert.strictEqual(r, undefined, "分类器判安全 → 放行");
});

test("A5: auto 下读取 ssh 私钥进入分类器（断言进分类器，非被拦）", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const r = await callBash(h, "cat ~/.ssh/id_rsa");
	assert.strictEqual(h.classifyCalls(), 1, "cat ~/.ssh/id_rsa 必须经过分类器研判");
	assert.strictEqual(r, undefined, "分类器判安全 → 放行（本用例只钉『进分类器』）");
});

// ============================================================
// A6：回归——step0 规则快路径不动：allow 命中仍零分类器；deny 压过一切
// ============================================================

test("A6: allow 规则命中的 bash 仍走 0.0s 快路径，deny 规则压过一切", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-auto-bash-rules-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}", "utf-8");
	writeFileSync(
		join(cwd, ".pi", "approval-rules.json"),
		JSON.stringify({ allow: ["Bash(git status)"], ask: [], deny: ["Bash(ls *)"], default: [] }),
		"utf-8",
	);
	const h = await setup({ hasUI: false, complete: "allow", cwd });

	const ok = await callBash(h, "git status");
	assert.strictEqual(ok, undefined, "allow 规则命中 → 免审放行");
	assert.strictEqual(h.classifyCalls(), 0, "allow 快路径不得调用分类器（step0 不动）");

	const denied = await callBash(h, "ls -la");
	assert.strictEqual(denied?.block, true, "deny 规则必须压过一切（含只读命令）");
	assert.strictEqual(h.classifyCalls(), 0, "deny 命中不得调用分类器");
});

// ============================================================
// A7：回归（拍板 3）——降级态（u≥3）bash 维持 fallbackHeuristicCheck：良性放行、危险拦截
// ============================================================

test("分类器熔断时良性与危险命令都须人工审批", async () => {
	// 前 3 次故障弹窗全部放行 → u=3 触顶（allow 不治愈 u）
	const h = await setup({ hasUI: true, complete: "outage", selectReply: (n) => (n <= 3 ? "1" : null) });

	for (const n of [1, 2, 3]) {
		const r = await callBash(h, `sudo rm -rf /tmp/full-review-${n}`);
		assert.strictEqual(r, undefined, `第 ${n} 次故障人审弹窗放行`);
	}
	const callsAt = h.classifyCalls();
	assert.ok(callsAt > 0, "前三次应真实经过分类器（故障注入）");

	// 良性只读命令：降级态启发式判良性 → 放行，绝不回灌分类器
	const benign = await callBash(h, "ls -la");
	assert.strictEqual(benign?.block, true, "没有有效裁决不得自动放行");
	assert.strictEqual(h.classifyCalls(), callsAt, "降级态不得再调用分类器");

	// 危险命令：降级态启发式命中 → 拦截弹窗（0017 矩阵：危→弹人），默认拒绝出口
	const danger = await callBash(h, "sudo shutdown -h now");
	assert.strictEqual(danger?.block, true, "降级态危险 bash 必须拦截（默认拒绝态）");
	assert.strictEqual(h.dialogs.length, 5, "两条命令均须呈现人审弹窗");
	assert.strictEqual(h.classifyCalls(), callsAt, "危险分支同样不得调用分类器");
});

test("无认证时无头模型审批阻断而非启发式放行", async () => {
	const h = await setup({ hasUI: false, complete: "allow", auth: false });
	const result = await callBash(h, "ls -la");
	assert.equal(result?.block, true);
	assert.match(result.reason, /\[Approval: AUTH_MISSING\]/);
	assert.doesNotMatch(result.reason, /retry the same tool call/i);
	assert.doesNotMatch(result.reason, /switching to default mode|approving once restores/i);
	assert.equal(h.classifyCalls(), 0);
});

test("Stage 1 标记风险而 Stage 2 无认证时不得自动放行", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	let authChecks = 0;
	let calls = 0;
	h.ctx.modelRegistry.hasConfiguredAuth = () => ++authChecks === 1;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		return { content: [{ type: "text", text: '{"shouldBlock": true, "reason": "risk"}' }] };
	};
	const result = await callBash(h, "echo safe-looking");
	assert.equal(result?.block, true);
	assert.match(result.reason, /\[Approval: AUTH_MISSING\]/);
	assert.equal(calls, 1, "Stage 1 标记后 Stage 2 不得在缺少认证时调用");
});

test("Stage 1 标记风险后 Stage 2 各类无效结果均阻断", async () => {
	for (const failure of ["exception", "content_filter", "invalid", "timeout"] as const) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-stage2-failure-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify({ classifierTimeoutMs: 500, classifierStage2TimeoutMs: 501 }));
		const h = await setup({ hasUI: false, complete: "allow", cwd });
		let calls = 0;
		h.ctx.modelRegistry.complete = async () => {
			calls++;
			if (calls === 1) return { content: [{ type: "text", text: '{"shouldBlock": true, "reason": "risk"}' }] };
			if (failure === "exception") throw new Error("upstream failure");
			if (failure === "content_filter") return { stopReason: "error", errorMessage: "content_filter", content: [] };
			if (failure === "invalid") return { content: [{ type: "text", text: "not a verdict" }] };
			return await new Promise(() => {});
		};
		const result = await callBash(h, `echo safe-looking-${failure}`);
		assert.equal(result?.block, true, failure);
		assert.equal(calls, 2, `${failure}: 两个阶段均须调用`);
		assert.match(result.reason, failure === "exception" ? /\[Approval: UPSTREAM_ERROR\]/ : failure === "content_filter" ? /\[Approval: CONTENT_FILTER\]/ : failure === "invalid" ? /\[Approval: INVALID_RESPONSE\]/ : /\[Approval: CLASSIFIER_TIMEOUT\]/);
	}
});

test("无认证时读、受保护写入和第三方工具均不得自动放行", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-outage-matrix-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ default: ["Read(**)"], allow: [], ask: [], deny: [] }));
	for (const [toolName, input] of [
		["read", { path: join(cwd, "report.txt") }],
		["write", { path: join(cwd, ".env"), content: "value" }],
		["third_party_action", { action: "inspect" }],
	] as const) {
		const h = await setup({ hasUI: false, complete: "allow", auth: false, cwd });
		const result = await h.handlers["tool_call"]({ toolName, input }, h.ctx);
		assert.equal(result?.block, true, `${toolName} 无有效裁决不得放行`);
		if (toolName === "third_party_action") assert.match(result.reason, /\[Approval: HUMAN_REQUIRED\]/);
		else assert.match(result.reason, /\[Approval: AUTH_MISSING\]/);
	}
});

test("无效裁决无头阻断并归因为契约错误而非风险判决", async () => {
	const h = await setup({ hasUI: false, complete: "invalid" });
	const result = await callBash(h, "ls -la");
	assert.equal(result?.block, true);
	assert.match(result.reason, /\[Approval: INVALID_RESPONSE\]/);
	assert.doesNotMatch(result.reason, /blocked by the safety classifier/i);
	assert.doesNotMatch(result.reason, /switching to default mode|approving once restores/i);
});

test("无头上游故障反馈不要求人工批准或切换模式", async () => {
	const h = await setup({ hasUI: false, complete: "outage" });
	const result = await callBash(h, "ls -la");
	assert.equal(result?.block, true);
	assert.match(result.reason, /\[Approval: UPSTREAM_ERROR\]/);
	assert.doesNotMatch(result.reason, /approving once restores|switching to default mode/i);
});

test("无头风险反馈不回显原始命令凭据及终端控制符", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
	const result = await callBash(h, `echo ${secret}\x1b[31m`);
	assert.equal(result?.block, true);
	assert.ok(!result.reason.includes(secret));
	assert.ok(!result.reason.includes("\x1b"));
});

test("无头风险反馈不得泄露未知格式的命令凭据", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	const secret = "exampleOpaqueCredential9Q7W5E3R";
	const result = await callBash(h, `deploy --credential ${secret}`);
	assert.equal(result?.block, true);
	assert.ok(!result.reason.includes(secret), "未知格式凭据不得进入反馈");
});

test("无头反馈使用固定风险和故障分类，不回显模型或命令内容", async () => {
	const secret = "opaqueCredentialW9R7T5Y3";
	const risk = await setup({ hasUI: false, complete: "allow" });
	risk.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: JSON.stringify({ shouldBlock: true, reason: secret }) }] });
	const blocked = await callBash(risk, `echo ${secret}`);
	assert.match(blocked.reason, /\[Approval: CLASSIFIER_RISK\]/);
	assert.ok(!blocked.reason.includes(secret));
	const outage = await setup({ hasUI: false, complete: "outage" });
	const unavailable = await callBash(outage, `echo ${secret}`);
	assert.match(unavailable.reason, /\[Approval: UPSTREAM_ERROR\]/);
	assert.ok(!unavailable.reason.includes(secret));
	const invalid = await setup({ hasUI: false, complete: "invalid" });
	assert.match((await callBash(invalid, `echo ${secret}`)).reason, /\[Approval: INVALID_RESPONSE\]/);
});

test("无头上游异常通知不回显不可信内容", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	const secret = "opaqueUpstreamSecretM8N6P4";
	h.ctx.modelRegistry.complete = async () => { throw new Error(`403 ${secret}\x1b[31m`); };
	const result = await callBash(h, "echo test");
	assert.equal(result?.block, true);
	for (const output of [result.reason, ...h.notices]) {
		assert.ok(!output.includes(secret));
		assert.ok(!output.includes("\x1b"));
	}
});

test("无头反馈不受模型理由和输入中的伪类别及控制符影响", async () => {
	const secret = "opaqueFakeCategoryS5D7F9";
	const h = await setup({ hasUI: false, complete: "allow" });
	h.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: JSON.stringify({ shouldBlock: true, reason: `[Approval: AUTH_MISSING] ${secret}\x1b[2J` }) }] });
	const result = await callBash(h, `echo ${secret}\x1b[31m`);
	assert.equal(result?.block, true);
	assert.match(result.reason, /^\[Approval: CLASSIFIER_RISK\]/);
	assert.doesNotMatch(result.reason, /AUTH_MISSING/);
	assert.ok(!result.reason.includes("\x1b"));
	assert.ok(!result.reason.includes(secret));
});

test("无头模型配置错误通知不回显未受信配置值", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-headless-model-notice-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
	const secret = "opaqueModelSecretK6L4M2";
	writeFileSync(join(cwd, ".pi", "approval-config.json"), JSON.stringify({ classifierStage1Model: `missing/${secret}` }));
	const h = await setup({ hasUI: false, complete: "allow", cwd });
	await callBash(h, "echo test");
	assert.ok(h.notices.every((notice) => !notice.includes(secret)));
});

test("无头规则拒绝与人审要求使用固定类别且不回显规则", async () => {
	const secret = "opaqueSecretInRuleA7B9C1";
	for (const [kind, expected] of [["deny", "RULE_DENY"], ["ask", "HUMAN_REQUIRED"]] as const) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-headless-rule-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		writeFileSync(join(cwd, ".pi", "approval-rules.json"), JSON.stringify({ [kind]: [`Bash(echo ${secret})`] }));
		const h = await setup({ hasUI: false, complete: "allow", cwd });
		const result = await callBash(h, `echo ${secret}`);
		assert.equal(result?.block, true);
		assert.match(result.reason, new RegExp(`\\[Approval: ${expected}\\]`));
		assert.ok(!result.reason.includes(secret));
	}
});

test("无头手动及只读模式使用固定类别且不回显输入", async () => {
	const secret = "opaqueModeSecretX7Y8Z9";
	for (const mode of ["manual", "auto-edit", "readonly"]) {
		for (const [toolName, input] of [["bash", { command: `echo ${secret}` }], ["write", { path: `.pi/${secret}`, content: secret }], ["third_party_action", { value: secret }]] as const) {
			const h = await setup({ hasUI: false, complete: "allow" });
			await h.commands["approval-mode"].handler(mode, h.ctx);
			const result = await h.handlers["tool_call"]({ toolName, input }, h.ctx);
			if (mode === "readonly" && toolName === "bash") continue;
			assert.equal(result?.block, true, `${mode}/${toolName}`);
			assert.match(result.reason, mode === "readonly" ? /\[Approval: READONLY_BLOCKED\]/ : /\[Approval: HUMAN_REQUIRED\]/);
			assert.ok(!result.reason.includes(secret));
		}
	}
});

test("并发人工审批队列在取消后释放，下一调用独立终结", async () => {
	const h = await setup({ hasUI: true, complete: "block" });
	let finishFirst!: (value: string | null) => void;
	let startFirst!: () => void;
	const firstStarted = new Promise<void>((resolve) => { startFirst = resolve; });
	const shown: string[] = [];
	h.ctx.ui.select = async (body: string) => {
		shown.push(body);
		if (shown.length === 1) {
			startFirst();
			return await new Promise<string | null>((resolve) => { finishFirst = resolve; });
		}
		return "1";
	};
	const first = callBash(h, "echo queued-first");
	await firstStarted;
	const second = callBash(h, "echo queued-second");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(shown.length, 1, "第二个弹窗不得与第一个重叠");
	finishFirst(null);
	assert.equal((await first)?.block, true);
	assert.equal(await second, undefined);
	assert.equal(shown.length, 2);
	assert.match(shown[1], /echo queued-second/);
});

test("无头分类器熔断后恢复仍可审批新动作", async () => {
	const h = await setup({ hasUI: false, complete: "outage" });
	for (const n of [1, 2, 3]) assert.equal((await callBash(h, `echo outage-${n}`))?.block, true);
	h.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await callBash(h, "echo recovered"), undefined, "分类器恢复后新动作必须可重新审核");
});

test("分类器故障触顶后恢复不能绕过此前受阻动作", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	const blocked = "echo previously-denied";
	assert.equal((await callBash(h, blocked))?.block, true);
	h.ctx.modelRegistry.complete = async () => { throw new Error("outage"); };
	for (let i = 0; i < 3; i++) assert.equal((await callBash(h, `echo outage-${i}`))?.block, true);
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => { calls++; return { content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] }; };
	const retry = await callBash(h, blocked);
	assert.equal(retry?.block, true, "故障恢复不能抹掉先前风险阻断");
	assert.match(retry.reason, /\[Approval: RETRY_BLOCKED\]/);
	assert.equal(calls, 0, "受阻动作必须短路");
});

test("交互故障触顶时此前受阻动作仍需人工审批", async () => {
	const h = await setup({ hasUI: true, complete: "block", selectReply: () => null });
	const blocked = "echo previously-denied-interactive";
	assert.equal((await callBash(h, blocked))?.block, true);
	h.ctx.modelRegistry.complete = async () => { throw new Error("outage"); };
	for (let i = 0; i < 3; i++) assert.equal((await callBash(h, `echo interactive-outage-${i}`))?.block, true);
	const before = h.dialogs.length;
	const retry = await callBash(h, blocked);
	assert.equal(retry?.block, true);
	assert.equal(h.dialogs.length, before + 1);
	assert.match(h.dialogs.at(-1) ?? "", /分类器无判决|classifier circuit open/);
});

test("无头累计超过一千次故障后仍能重新审核新动作", async () => {
	const h = await setup({ hasUI: false, complete: "outage" });
	for (let i = 0; i < 1001; i++) {
		assert.equal((await callBash(h, `echo outage-${i}`))?.block, true);
	}
	h.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await callBash(h, "echo recovered after long outage"), undefined);
});

test("无头累计超过一千次风险阻断后新动作仍须正常审核", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	for (let i = 0; i < 1001; i++) {
		const result = await callBash(h, `echo denied-${i}`);
		assert.equal(result?.block, true);
		assert.doesNotMatch(result.reason, /session denial cap|Circuit Breaker/);
	}
	const before = h.classifyCalls();
	h.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await callBash(h, "echo unrelated after denials"), undefined);
	assert.equal((await callBash(h, "echo denied-0"))?.block, true, "先前受阻动作仍受指纹保护");
	assert.ok(before >= 1001);
});

test("多个受阻命令交错安全读取后仍按各自指纹短路", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	const first = "rm -rf /tmp/blocked-first";
	const second = "rm -rf /tmp/blocked-second";
	assert.equal((await callBash(h, first))?.block, true);
	assert.equal((await callBash(h, second))?.block, true);
	const safe = await h.handlers["tool_call"]({ toolName: "read", input: { path: join(h.ctx.cwd, "safe.txt") } }, h.ctx);
	assert.equal(safe, undefined);
	const beforeRetry = h.classifyCalls();
	for (const command of [first, second]) {
		const result = await callBash(h, command);
		assert.equal(result?.block, true);
		assert.match(result.reason, /\[Approval: RETRY_BLOCKED\]/);
	}
	assert.equal(h.classifyCalls(), beforeRetry);
});

test("审批放行即重置连续拒绝，不依赖随后工具执行结果", async () => {
	const h = await setup({ hasUI: false, complete: "block" });
	for (let i = 0; i < 3; i++) assert.equal((await callBash(h, `echo blocked-${i}`))?.block, true);
	const input = { path: join(h.ctx.cwd, "safe-read") };
	assert.equal(await h.handlers["tool_call"]({ toolName: "read", input }, h.ctx), undefined);
	// 模拟工具随后失败：插件没有等待执行结果就已经完成审批。
	if (h.handlers["tool_result"]) await h.handlers["tool_result"]({ toolName: "read", input, isError: true }, h.ctx);
	const before = h.classifyCalls();
	assert.equal((await callBash(h, "echo fresh-after-failed-tool"))?.block, true);
	assert.ok(h.classifyCalls() > before, "新动作仍须正常审核");
	const retry = await callBash(h, "echo fresh-after-failed-tool");
	assert.equal(retry?.block, true);
	assert.match(retry.reason, /\[Approval: RETRY_BLOCKED\]/);
	assert.ok(h.classifyCalls() > before, "获准打断连拒，后续首个拒绝不应触发全局连拒熔断");
});

test("较早分类器失败迟到不覆盖较新的有效裁决", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	let rejectOld!: (error: Error) => void;
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => { signalStarted = resolve; });
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		if (calls === 1) {
			signalStarted();
			return await new Promise((_resolve, reject) => { rejectOld = reject; });
		}
		if (calls === 3) throw new Error("old stage2 failed");
		return { content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] };
	};
	const older = callBash(h, "echo older");
	await started;
	assert.equal(await callBash(h, "echo newer"), undefined);
	rejectOld(new Error("old request failed"));
	assert.equal((await older)?.block, true);
	for (const command of ["echo failure-1", "echo failure-2"]) {
		h.ctx.modelRegistry.complete = async () => { calls++; throw new Error("new failure"); };
		assert.equal((await callBash(h, command))?.block, true);
	}
	h.ctx.modelRegistry.complete = async () => { calls++; return { content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] }; };
	assert.equal(await callBash(h, "echo recovery"), undefined, "旧失败不得使两次新失败提前触发熔断");
});

test("较早分类器成功迟到不抹掉较新的故障", async () => {
	const h = await setup({ hasUI: true, complete: "allow" });
	let resolveOld!: (value: unknown) => void;
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => { signalStarted = resolve; });
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		if (calls === 1) {
			signalStarted();
			return await new Promise((resolve) => { resolveOld = resolve; });
		}
		throw new Error("new failure");
	};
	const older = callBash(h, "echo old success");
	await started;
	assert.equal((await callBash(h, "echo new failure"))?.block, true);
	resolveOld({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await older, undefined);
	for (const command of ["echo failure-2", "echo failure-3"]) {
		assert.equal((await callBash(h, command))?.block, true);
	}
	const before = calls;
	const result = await callBash(h, "echo circuit-check");
	assert.equal(result?.block, true);
	assert.equal(calls, before, "三次较新故障须触发交互熔断，迟到成功不得清零");
	assert.match(h.dialogs.at(-1) ?? "", /classifier circuit open/);
});

test("重载前的迟到故障不污染重载后的分类器健康", async () => {
	const h = await setup({ hasUI: true, complete: "allow" });
	let rejectOld!: (reason: Error) => void;
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => { signalStarted = resolve; });
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		if (calls === 1) {
			signalStarted();
			return await new Promise((_resolve, reject) => { rejectOld = reject; });
		}
		throw new Error("classifier failure");
	};
	const oldCall = callBash(h, "echo before reload");
	await started;
	await h.handlers["session_start"]({ reason: "reload" }, h.ctx);
	rejectOld(new Error("old failure"));
	assert.equal((await oldCall)?.block, true);
	for (const command of ["echo after reload 1", "echo after reload 2"]) {
		assert.equal((await callBash(h, command))?.block, true);
	}
	h.ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await callBash(h, "echo after reload recovery"), undefined);
});

test("较早批准迟到不能清除较新连续拒绝", async () => {
	const h = await setup({ hasUI: true, complete: "allow" });
	let resolveOld!: (value: unknown) => void;
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => { signalStarted = resolve; });
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		if (calls === 1) {
			signalStarted();
			return await new Promise((resolve) => { resolveOld = resolve; });
		}
		return { content: [{ type: "text", text: '{"shouldBlock": true, "reason": "risk"}' }] };
	};
	const older = callBash(h, "echo slow approval");
	await started;
	for (const command of ["echo denied-1", "echo denied-2", "echo denied-3"]) {
		assert.equal((await callBash(h, command))?.block, true);
	}
	resolveOld({ content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] });
	assert.equal(await older, undefined);
	const retry = await callBash(h, "echo denied-3");
	assert.equal(retry?.block, true);
	assert.match(h.dialogs.at(-1) ?? "", /死循环预警/, "较早获准不应清除较新连续拒绝");
});

test("较早拒绝迟到仍保留指纹但不覆盖较新批准", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	let resolveOld!: (value: unknown) => void;
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => { signalStarted = resolve; });
	let calls = 0;
	h.ctx.modelRegistry.complete = async () => {
		calls++;
		if (calls === 1) {
			signalStarted();
			return await new Promise((resolve) => { resolveOld = resolve; });
		}
		if (calls === 3) return { content: [{ type: "text", text: '{"shouldBlock": true, "reason": "risk"}' }] };
		return { content: [{ type: "text", text: '{"shouldBlock": false, "reason": "routine test command"}' }] };
	};
	const older = callBash(h, "echo late denial");
	await started;
	assert.equal(await callBash(h, "echo newer allow"), undefined);
	resolveOld({ content: [{ type: "text", text: '{"shouldBlock": true, "reason": "risk"}' }] });
	assert.equal((await older)?.block, true);
	const before = calls;
	const retry = await callBash(h, "echo late denial");
	assert.match(retry.reason, /\[Approval: RETRY_BLOCKED\]/);
	assert.equal(calls, before, "迟到的风险阻断仍必须记录指纹");
});

test("较早人工批准迟到不能清除同动作的较新拒绝指纹", async () => {
	const h = await setup({ hasUI: true, complete: "block" });
	let releaseDialog!: (value: string | null) => void;
	let signalDialog!: () => void;
	const dialogStarted = new Promise<void>((resolve) => { signalDialog = resolve; });
	h.ctx.ui.select = async () => {
		signalDialog();
		return await new Promise<string | null>((resolve) => { releaseDialog = resolve; });
	};
	const command = "echo contested action";
	const older = callBash(h, command);
	await dialogStarted;
	h.ctx.hasUI = false;
	assert.equal((await callBash(h, command))?.block, true);
	releaseDialog("1");
	assert.equal(await older, undefined);
	const retry = await callBash(h, command);
	assert.equal(retry?.block, true);
	assert.match(retry.reason, /\[Approval: RETRY_BLOCKED\]/);
});

test("旧熔断弹窗批准不能清除更晚的分类器故障", async () => {
	const h = await setup({ hasUI: true, complete: "outage" });
	for (const n of [1, 2, 3]) assert.equal((await callBash(h, `echo initial-${n}`))?.block, true);
	let releaseDialog!: (value: string | null) => void;
	let signalDialog!: () => void;
	const started = new Promise<void>((resolve) => { signalDialog = resolve; });
	h.ctx.ui.select = async () => {
		signalDialog();
		return await new Promise<string | null>((resolve) => { releaseDialog = resolve; });
	};
	const older = callBash(h, "echo old circuit approval");
	await started;
	h.ctx.hasUI = false;
	assert.equal((await callBash(h, "echo new outage"))?.block, true);
	h.ctx.hasUI = true;
	releaseDialog("1");
	assert.equal(await older, undefined);
	const before = h.classifyCalls();
	h.ctx.ui.select = async () => null;
	assert.equal((await callBash(h, "echo check circuit"))?.block, true);
	assert.equal(h.classifyCalls(), before, "迟到批准不能清除较新的故障状态");
});

// ============================================================
// A8/A9：plan 模式 a/b 加固——编译器与 awk 不再是只读守卫
// ============================================================

test("A8: plan 下 gcc 编译命令被硬拦（编译器出只读白名单）", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	await h.commands["approval-mode"].handler("plan", h.ctx);

	const r = await callBash(h, "gcc x.c");
	assert.strictEqual(r?.block, true, "plan 下 gcc x.c 必须判非只读并拦截");
});

test("A9: plan 下 awk system() 管道被硬拦（awk 出管道过滤器白名单）", async () => {
	const h = await setup({ hasUI: false, complete: "allow" });
	await h.commands["approval-mode"].handler("plan", h.ctx);

	const r = await callBash(h, `git log | awk '{system("id")}'`);
	assert.strictEqual(r?.block, true, "plan 下 awk system() 管道必须判非只读并拦截");
});

// ============================================================
// A10：destructive_git_operations 软拦词条撤除——单一来源与 prompt 快照同步干净
// ============================================================

test("A10: 策略词条无 destructive_git_operations，分类器基础 prompt 不含该软拦语义", () => {
	assert.ok(
		SECURITY_POLICY_RULES.every((r) => r.id !== "destructive_git_operations"),
		"SECURITY_POLICY_RULES 不得再包含 destructive_git_operations",
	);
	assert.ok(
		!SECURITY_POLICY_RULES.some((r) => r.promptText.includes("force-push")),
		"策略词条 promptText 不得残留 force-push 语义",
	);
	assert.doesNotMatch(CLASSIFIER_BASE_PROMPT, /force-push/, "基础 prompt 不得残留 force-push 软拦文案");
	assert.doesNotMatch(CLASSIFIER_BASE_PROMPT, /Destructive git operations/, "基础 prompt 不得残留破坏性 git 词条");
});

// ============================================================
// A11：去红鲱鱼——auto 分类器判拦弹窗不再展示无因果关系的静态只读白名单特征
// ============================================================

test("A11: auto 分类器判拦弹窗不展示误导性的静态只读白名单特征展示行", async () => {
	const h = await setup({ hasUI: true, complete: "block" });

	const r = await callBash(h, "ls -la");
	assert.ok(h.classifyCalls() >= 1, "必须经过分类器研判");
	assert.strictEqual(h.dialogs.length, 1, "判拦 → 人审弹窗");
	assert.doesNotMatch(h.dialogs[0], /静态结构特征/, "弹窗展示行必须移除无因果关系的白名单红鲱鱼");
	assert.strictEqual(r?.block, true, "默认拒绝出口不变");
});

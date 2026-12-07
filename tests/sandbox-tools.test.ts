import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSandboxedTools, registerSandboxTools, resolveSandboxRuntime, runHostCommand, type SandboxRuntime } from "../extensions/sandbox-tools.ts";
import { HOST_EXEC_TOOL_NAME, type SandboxOperations } from "../extensions/sandbox-backend.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function fakeOperations(tag: string): SandboxOperations {
	return {
		read: {
			readFile: async () => Buffer.from(`${tag}:read`),
			access: async () => {},
			detectImageMimeType: async () => null,
		},
		write: {
			writeFile: async () => {},
			mkdir: async () => {},
		},
		edit: {
			readFile: async () => Buffer.from("x"),
			writeFile: async () => {},
			access: async () => {},
		},
		bash: {
			exec: async (_command, _cwd, options) => {
				options.onData(Buffer.from(`${tag}:bash`));
				return { exitCode: 0 };
			},
		},
		ls: {
			exists: async () => true,
			stat: async () => ({ isDirectory: () => true }),
			readdir: async () => [`${tag}.txt`],
		},
		find: {
			exists: async () => true,
			glob: async () => [`${tag}/found.ts`],
		},
		grepRun: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
	};
}

function fakePi(): { api: ExtensionAPI; tools: Map<string, any> } {
	const tools = new Map<string, any>();
	const api = {
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	return { api, tools };
}

test("沙箱运行时：默认请求 workspace-write，无后端平台降级并告警", () => {
	const linux = resolveSandboxRuntime(undefined, process.cwd(), { platform: "linux", home: "/home/test" });
	assert.equal(linux.defaulted, true);
	assert.equal(linux.mode, "workspace-write");
	assert.equal(linux.enabled, true);

	const linuxOff = resolveSandboxRuntime({ enabled: false }, process.cwd(), { platform: "linux" });
	assert.equal(linuxOff.mode, "danger-full-access");
	assert.equal(linuxOff.enabled, false);

	const darwin = resolveSandboxRuntime(undefined, process.cwd(), { platform: "darwin", home: "/Users/test" });
	assert.equal(darwin.requestedMode, "workspace-write");
	assert.equal(darwin.mode, "danger-full-access");
	assert.equal(darwin.enabled, false);
	assert.equal(darwin.degraded, true);
	assert.ok(darwin.warnings.some((w) => w.includes("已降级为 danger-full-access")));

	const explicitUnsupported = resolveSandboxRuntime({ enabled: true }, process.cwd(), {
		platform: "darwin",
		home: "/Users/test",
	});
	assert.equal(explicitUnsupported.mode, "danger-full-access");
	assert.equal(explicitUnsupported.degraded, true);
	assert.equal(explicitUnsupported.capabilities.available, false);

	const runtime = resolveSandboxRuntime({ enabled: true, network: true, writableRoots: ["/tmp"] }, process.cwd());
	assert.equal(runtime.policy.network, true);
	assert.deepEqual(runtime.policy.writableRoots, ["/tmp"]);
});

test("沙箱模式：read-only 不开放任何宿主可写根，workspace-write 才带预设与自定义根", () => {
	const readOnly = resolveSandboxRuntime({ mode: "read-only", presets: ["node"] }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
	});
	assert.equal(readOnly.mode, "read-only");
	assert.equal(readOnly.policy.readOnly, true);
	assert.deepEqual(readOnly.policy.writableRoots, undefined);
	assert.equal(readOnly.capabilities.filesystem, "same-view-read-only");

	const workspace = resolveSandboxRuntime({ mode: "workspace-write", presets: ["node"] }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
	});
	assert.equal(workspace.mode, "workspace-write");
	assert.equal(workspace.policy.readOnly, false);
	assert.match(workspace.policy.writableRoots!.join(","), /\.npm/);

	const full = resolveSandboxRuntime({ mode: "danger-full-access" }, process.cwd(), { platform: "linux" });
	assert.equal(full.mode, "danger-full-access");
	assert.equal(full.enabled, false);
});

test("沙箱模式：非法值与 onUnavailable=block 的语义", () => {
	const invalid = resolveSandboxRuntime({ mode: "nope" as any }, process.cwd(), { platform: "linux" });
	assert.equal(invalid.mode, "workspace-write");
	assert.ok(invalid.warnings.some((w) => w.includes("未知 sandbox.mode")));

	const blocked = resolveSandboxRuntime({ mode: "workspace-write", onUnavailable: "block" }, process.cwd(), {
		platform: "darwin",
		home: "/Users/test",
	});
	assert.equal(blocked.mode, "workspace-write");
	assert.equal(blocked.enabled, true);
	assert.equal(blocked.degraded, false);
	assert.equal(blocked.capabilities.available, false);
});

test("沙箱预设：展开可写根、未知预设告警、缺网提示与 envAllow", () => {
	const runtime = resolveSandboxRuntime(
		{ presets: ["node", "nope"], network: false, envAllow: ["MY_*"] },
		process.cwd(),
		{ platform: "linux", home: "/home/test" },
	);
	assert.ok(runtime);
	const roots = runtime!.policy.writableRoots!.join(",");
	assert.match(roots, /\/home\/test\/\.npm/);
	assert.match(roots, /\/home\/test\/\.cache\/node/);
	assert.deepEqual(runtime!.policy.envAllow, ["MY_*"]);
	assert.ok(runtime!.warnings.some((w) => w.includes('未知沙箱预设 "nope"')));
	assert.ok(runtime!.warnings.some((w) => w.includes('预设 "node"')));
});

test("沙箱工具：内建工具复用同一套 operations", async () => {
	const tools = createSandboxedTools(process.cwd(), { cwd: process.cwd() }, () => fakeOperations("sandbox"));
	const readResult = await tools.read.execute("id", { path: "whatever.txt" } as any, undefined, undefined);
	assert.match(JSON.stringify(readResult), /sandbox:read/);
});

test("沙箱注册：未启用时委托宿主实现", async () => {
	const { api, tools } = fakePi();
	registerSandboxTools(api, () => null);
	assert.ok(tools.has("read") && tools.has("write") && tools.has("edit") && tools.has("bash"));
	assert.ok(tools.has(HOST_EXEC_TOOL_NAME));
	const output = await tools.get("bash").execute("id", { command: "echo host-ok" }, undefined, undefined, { cwd: process.cwd() });
	assert.match(JSON.stringify(output), /host-ok/);
});

test("沙箱注册：后端不可用时失败关闭并指向宿主执行申请", async () => {
	const { api, tools } = fakePi();
	const unavailable: SandboxRuntime = {
		enabled: true,
		policy: { cwd: process.cwd() },
		capabilities: {
			available: false,
			reason: "未检测到 bubblewrap",
			filesystem: "none",
			network: "unknown",
			writableRoots: [process.cwd()],
		},
		warnings: [],
		defaulted: false,
		mode: "workspace-write",
		requestedMode: "workspace-write",
		degraded: false,
	};
	registerSandboxTools(api, () => unavailable);
	await assert.rejects(
		() => tools.get("read").execute("id", { path: "x" }, undefined, undefined, { cwd: process.cwd() }),
		/host_exec/,
	);
});

test("沙箱注册：可用时读取经由注入的沙箱 operations", async () => {
	const { api, tools } = fakePi();
	const available: SandboxRuntime = {
		enabled: true,
		policy: { cwd: process.cwd() },
		capabilities: {
			available: true,
			filesystem: "same-view-readonly-except-writable-roots",
			network: "unshared",
			writableRoots: [process.cwd()],
		},
		warnings: [],
		defaulted: false,
		mode: "workspace-write",
		requestedMode: "workspace-write",
		degraded: false,
	};
	registerSandboxTools(api, () => available, () => fakeOperations("isolated"));
	const result = await tools.get("read").execute("id", { path: "x" }, undefined, undefined, { cwd: process.cwd() });
	assert.match(JSON.stringify(result), /isolated:read/);
});

test("宿主执行申请：工具本身只负责执行，输出与退出码一并返回", async () => {
	const result = await runHostCommand("echo host-exec-ok", process.cwd());
	assert.equal(result.exitCode, 0);
	assert.match(result.output, /host-exec-ok/);
});

test("宿主执行申请工具：返回输出、退出码与申请理由", async () => {
	const { api, tools } = fakePi();
	registerSandboxTools(api, () => null);
	const tool = tools.get(HOST_EXEC_TOOL_NAME);
	const result = await tool.execute(
		"id",
		{ command: "echo passthrough", reason: "sandbox 无法访问宿主路径" },
		undefined,
		() => {},
		{ cwd: process.cwd() },
	);
	const serialized = JSON.stringify(result);
	assert.match(serialized, /passthrough/);
	assert.match(serialized, /sandbox 无法访问宿主路径/);
});

test("沙箱注册：缺少 registerTool 的旧宿主直接跳过，不抛错", () => {
	const api = {} as unknown as ExtensionAPI;
	assert.doesNotThrow(() => registerSandboxTools(api, () => null));
});

test("沙箱注册：四个内建工具都路由到沙箱，缓存命中与缺省 ctx 取值", async () => {
	const { api, tools } = fakePi();
	const available: SandboxRuntime = {
		enabled: true,
		policy: { cwd: process.cwd() },
		capabilities: {
			available: true,
			filesystem: "same-view-readonly-except-writable-roots",
			network: "unshared",
			writableRoots: [process.cwd()],
		},
		warnings: [],
		defaulted: false,
		mode: "workspace-write",
		requestedMode: "workspace-write",
		degraded: false,
	};
	registerSandboxTools(api, () => available, () => fakeOperations("cached"));
	await tools.get("read").execute("id", { path: "a" }, undefined, undefined, { cwd: process.cwd() });
	await tools.get("read").execute("id", { path: "b" }, undefined, undefined, { cwd: process.cwd() });
	await tools.get("write").execute("id", { path: "a", content: "x" }, undefined, undefined, { cwd: process.cwd() });
	const editResult = await tools.get("edit").execute(
		"id",
		{ path: "a", edits: [{ oldText: "x", newText: "y" }] },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	assert.ok(editResult);

	// 运行时被关闭且缺少 ctx 时按进程工作目录委托宿主实现。
	const second = fakePi();
	let runtime: SandboxRuntime | null = available;
	registerSandboxTools(second.api, () => runtime, () => fakeOperations("cached"));
	runtime = null;
	const bash = await second.tools.get("bash").execute("id", { command: "echo no-ctx" }, undefined, undefined, undefined);
	assert.match(JSON.stringify(bash), /no-ctx/);
});

test("沙箱运行时：非法额外可写根被过滤，network 缺省为 false", () => {
	const runtime = resolveSandboxRuntime({ enabled: true, writableRoots: ["/tmp", 42 as any, ""] }, process.cwd());
	assert.ok(runtime);
	assert.deepEqual(runtime!.policy.writableRoots, ["/tmp"]);
	assert.equal(runtime!.policy.network, false);
});

test("沙箱工具：未注入 operations 时使用真实后端构造器", () => {
	const tools = createSandboxedTools(process.cwd(), { cwd: process.cwd() });
	assert.equal(typeof tools.read.execute, "function");
	assert.equal(typeof tools.bash.execute, "function");
});

test("沙箱未启用：write/edit 也回到宿主实现，host_exec 处理非字符串参数", async () => {
	const { api, tools } = fakePi();
	registerSandboxTools(api, () => null);
	const cwd = process.cwd();
	await tools.get("write").execute("id", { path: `${process.env.TMPDIR || "/tmp"}/sandbox-tools-host.txt`, content: "x" }, undefined, undefined, { cwd });
	await assert.rejects(
		() => tools.get("edit").execute("id", { path: "/definitely/missing.txt", edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, { cwd }),
	);
	await assert.rejects(
		() => tools.get(HOST_EXEC_TOOL_NAME).execute("id", { command: 1, reason: null }, undefined, undefined, { cwd }),
		/non-empty command/,
	);
	const result = await tools.get(HOST_EXEC_TOOL_NAME).execute("id", { command: "", reason: "x" }, undefined, undefined, { cwd }).catch((err) => err);
	assert.match(String(result), /non-empty command/);
});

test("同名冲突：其它扩展已占用 read 时不抢占，其余工具照常接管", () => {
	const { api, tools } = fakePi();
	(api as any).getAllTools = () => [
		{ name: "read", sourceInfo: { source: "extension", path: "/other-extension.ts" } },
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
	];
	const result = registerSandboxTools(api, () => null);
	assert.deepEqual(result.conflicts, ["read"]);
	assert.equal(tools.has("read"), false);
	assert.equal(tools.has("bash"), true);
	assert.match(result.registered.join(","), /bash/);
});

test("同名冲突：内建来源不算冲突，全部接管", () => {
	const { api, tools } = fakePi();
	(api as any).getAllTools = () =>
		["read", "write", "edit", "bash", "ls", "find", "grep"].map((name) => ({
			name,
			sourceInfo: { source: "builtin", path: `builtin:${name}` },
		}));
	const result = registerSandboxTools(api, () => null);
	assert.deepEqual(result.conflicts, []);
	assert.deepEqual(result.registered.sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
	assert.equal(tools.has(HOST_EXEC_TOOL_NAME), true);
});

test("重复 session_start：只接管一次，不重复注册也不把自己判成冲突", () => {
	const { api, tools } = fakePi();
	let current = ["read", "write", "edit", "bash", "ls", "find", "grep"].map((name) => ({
		name,
		sourceInfo: { source: "builtin", path: `builtin:${name}` },
	}));
	(api as any).getAllTools = () => current;
	const first = registerSandboxTools(api, () => null);
	assert.equal(first.registered.length, 7);
	current = [...current, ...Array.from(tools.keys()).map((name) => ({ name, sourceInfo: { source: "extension", path: "/ours.ts" } }))];
	const second = registerSandboxTools(api, () => null);
	assert.deepEqual(second.registered, []);
	assert.deepEqual(second.conflicts, []);
});

test("沙箱运行时：命名空间真实探测失败时按 onUnavailable 降级或阻断", () => {
	const failProbe = () => ({ ok: false, reason: "userns restricted by apparmor" });
	const degraded = resolveSandboxRuntime({ mode: "workspace-write" }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
		probe: failProbe,
	});
	assert.equal(degraded.enabled, false);
	assert.equal(degraded.mode, "danger-full-access");
	assert.equal(degraded.degraded, true);
	assert.ok(degraded.warnings.some((w) => w.includes("userns restricted by apparmor")));

	const blocked = resolveSandboxRuntime({ mode: "workspace-write", onUnavailable: "block" }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
		probe: failProbe,
	});
	assert.equal(blocked.enabled, true);
	assert.equal(blocked.mode, "workspace-write");
	assert.equal(blocked.degraded, false);
	assert.equal(blocked.capabilities.available, false);
});

test("沙箱工具缓存：切换 readOnly 与 envAllow 时重新构造工具实例", async () => {
	const { api, tools } = fakePi();
	const seen: Array<{ readOnly?: boolean; envAllow?: string[] }> = [];
	let current = resolveSandboxRuntime({ mode: "workspace-write", envAllow: ["A_*"] }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
		probe: () => ({ ok: true }),
	});
	registerSandboxTools(api, () => current, (policy) => {
		seen.push({ readOnly: policy.readOnly, envAllow: policy.envAllow });
		return fakeOperations(policy.readOnly ? "ro" : "ws");
	});
	await tools.get("read").execute("1", { path: "package.json" }, undefined, undefined, { cwd: process.cwd() });
	current = resolveSandboxRuntime({ mode: "read-only", envAllow: ["B_*"] }, process.cwd(), {
		platform: "linux",
		home: "/home/test",
		probe: () => ({ ok: true }),
	});
	await tools.get("read").execute("2", { path: "package.json" }, undefined, undefined, { cwd: process.cwd() });
	assert.equal(seen.length, 2);
	assert.equal(seen[0].readOnly, false);
	assert.equal(seen[1].readOnly, true);
	assert.deepEqual(seen[1].envAllow, ["B_*"]);
});

test("真实 bwrap：ls / find / grep 接入同一沙箱并受 L1/L3 隔离约束", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "sandbox-ro-tools-live-"));
	try {
		const ws = join(base, "ws");
		const sibling = join(base, "sibling");
		mkdirSync(join(ws, "src"), { recursive: true });
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(ws, "src", "app.ts"), "export const needle = 42;\nexport const longLine = \"" + "x".repeat(600) + "\";\n");
		writeFileSync(join(ws, ".env"), "SECRET=needle\n");
		writeFileSync(join(sibling, "secret.txt"), "sibling_needle\n");

		const runtime = resolveSandboxRuntime({ mode: "workspace-write" }, ws, { platform: "linux" });
		if (!runtime.capabilities.available) {
			t.skip(runtime.capabilities.reason ?? "bwrap unavailable");
			return;
		}
		const tools = createSandboxedTools(ws, runtime.policy);

		const lsRes = await tools.ls.execute("1", { path: ws }, undefined, undefined, { cwd: ws } as any);
		const lsText = lsRes.content[0].text;
		assert.match(lsText, /src\//);
		await assert.rejects(() => tools.ls.execute("2", { path: sibling }, undefined, undefined, { cwd: ws } as any));

		const findRes = await tools.find.execute("3", { pattern: "*.ts", path: ws }, undefined, undefined, { cwd: ws } as any);
		assert.match(findRes.content[0].text, /app\.ts/);
		await assert.rejects(() => tools.find.execute("4", { pattern: "*", path: sibling }, undefined, undefined, { cwd: ws } as any));

		const grepRes = await tools.grep.execute("5", { pattern: "needle", path: ws }, undefined, undefined, { cwd: ws } as any);
		assert.match(grepRes.content[0].text, /app\.ts:1: export const needle = 42;/);
		assert.equal(grepRes.content[0].text.includes("SECRET=needle"), false, "L3 .env 内容不得被 grep 读出");
		const grepLong = await tools.grep.execute("6", { pattern: "longLine", path: ws }, undefined, undefined, { cwd: ws } as any);
		assert.equal(grepLong.details?.linesTruncated, true);
		await assert.rejects(() => tools.grep.execute("7", { pattern: "sibling_needle", path: sibling }, undefined, undefined, { cwd: ws } as any));

		// 覆盖 grep 参数选项与 registerSandboxTools 委托 ls/find/grep 到宿主
		const grepOpts = await tools.grep.execute(
			"8",
			{ pattern: "NEEDLE", path: ws, glob: "*.ts", ignoreCase: true, literal: true, context: 1, limit: 1 },
			undefined,
			undefined,
			{ cwd: ws } as any,
		);
		assert.match(grepOpts.content[0].text, /needle/);
		const grepNone = await tools.grep.execute("9", { pattern: "NO_SUCH_SYMBOL_XYZ", path: ws }, undefined, undefined, { cwd: ws } as any);
		assert.equal(grepNone.content[0].text, "No matches found");

		const { api, tools: regTools } = fakePi();
		registerSandboxTools(api, () => null);
		const hostLs = await regTools.get("ls").execute("h1", { path: ws }, undefined, undefined, { cwd: ws });
		assert.match(hostLs.content[0].text, /src\//);
		const hostFind = await regTools.get("find").execute("h2", { pattern: "*.ts", path: ws }, undefined, undefined, { cwd: ws });
		assert.match(hostFind.content[0].text, /app\.ts/);
		const hostGrep = await regTools.get("grep").execute("h3", { pattern: "needle", path: ws }, undefined, undefined, { cwd: ws });
		assert.match(hostGrep.content[0].text, /needle/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	buildSandboxArgv,
	collectWorkspaceSensitiveFiles,
	createSandboxOperations,
	detectSandboxCapabilities,
	discoverToolchainRoots,
	formatSandboxDiagnostics,
	formatSandboxReadOnly,
	formatSandboxUnavailable,
	isInsideWritableRoots,
	resolveReadableRoots,
	resolveWritableRoots,
	runBubblewrap,
	shQuote,
	type SandboxRunner,
} from "../extensions/sandbox-backend.ts";

function fakeRunner(record: Array<{ argv: string[]; stdin?: string; env?: NodeJS.ProcessEnv }>): SandboxRunner {
	return async (argv, options) => {
		record.push({ argv, stdin: options?.stdin, env: options?.env });
		if (argv.includes("test") && argv.includes("missing")) {
			return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("missing") };
		}
		const stdout = Buffer.from("ok");
		options?.onData?.(stdout);
		return { code: 0, stdout, stderr: Buffer.alloc(0) };
	};
}

test("沙箱可写根：工作目录始终在列，重复与嵌套根去重", () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-roots-"));
	try {
		mkdirSync(join(root, "nested"), { recursive: true });
		const roots = resolveWritableRoots({
			cwd: root,
			writableRoots: [root, join(root, "nested"), join(root, "missing")],
		});
		assert.deepEqual(roots, [root]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("沙箱参数：A1 白名单只读系统根 + 可写根位于 tmpfs 之后 + 默认断网", () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-argv-"));
	try {
		const argv = buildSandboxArgv({ cwd: root }, ["cat", "--", "/etc/hosts"]);
		assert.equal(argv[0], "--ro-bind");
		assert.deepEqual(argv.slice(0, 3), ["--ro-bind", "/usr", "/usr"]);
		assert.equal(argv.some((arg, i) => arg === "--ro-bind" && argv[i + 1] === "/" && argv[i + 2] === "/"), false);
		const tmpfsIndex = argv.indexOf("/tmp");
		const bindIndex = argv.indexOf(root);
		assert.ok(tmpfsIndex > 0 && bindIndex > tmpfsIndex, "可写根必须挂在 /tmp tmpfs 之后");
		assert.deepEqual(argv.slice(bindIndex - 1, bindIndex + 2), ["--bind", root, root]);
		assert.ok(argv.includes("--unshare-net"));
		const separator = argv.indexOf("--", 3);
		assert.deepEqual(argv.slice(separator - 2, separator + 2), ["--chdir", root, "--", "cat"]);
		assert.deepEqual(argv.slice(-4), ["--", "cat", "--", "/etc/hosts"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("只读模式：不开放任何宿主可写根，参数中不出现 cwd 的 --bind", () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-ro-"));
	try {
		assert.deepEqual(resolveWritableRoots({ cwd: root, readOnly: true }), []);
		const argv = buildSandboxArgv({ cwd: root, readOnly: true }, ["true"]);
		const bindIndex = argv.indexOf("--bind");
		assert.equal(bindIndex, -1, "只读模式不应出现任何 --bind");
		assert.equal(detectSandboxCapabilities({ cwd: root, readOnly: true }).filesystem, "same-view-read-only");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("沙箱参数：显式共享网络时不再 unshare", () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-net-"));
	try {
		const argv = buildSandboxArgv({ cwd: root, network: true }, ["true"]);
		assert.ok(!argv.includes("--unshare-net"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("沙箱能力探测：非 Linux 明确失败关闭并说明原因", () => {
	const original = process.platform;
	Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
	try {
		const status = detectSandboxCapabilities({ cwd: tmpdir() });
		assert.equal(status.available, false);
		assert.match(status.reason ?? "", /只支持 Linux/);
	} finally {
		Object.defineProperty(process, "platform", { value: original, configurable: true });
	}
});

test("operation 层：读写与 bash 都走同一套沙箱参数", async () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-ops-"));
	try {
		const calls: Array<{ argv: string[]; stdin?: string }> = [];
		const ops = createSandboxOperations({ cwd: root }, fakeRunner(calls));

		assert.equal((await ops.read.readFile("/etc/hosts")).toString(), "ok");
		assert.equal((await ops.read.detectImageMimeType("/a/b.PNG")), "image/png");
		assert.equal((await ops.read.detectImageMimeType("/a/b.txt")), null);

		await ops.write.writeFile("/tmp/x", "hello");
		const writeCall = calls.at(-1)!;
		assert.ok(writeCall.argv.includes(root), "写入必须带入沙箱参数");
		assert.equal(writeCall.stdin, "hello");

		await ops.write.mkdir("/tmp/dir");
		assert.ok(calls.at(-1)!.argv.slice(-3).includes("/tmp/dir"));

		const chunks: string[] = [];
		const result = await ops.bash.exec("echo hi", root, { onData: (chunk) => chunks.push(chunk.toString()) });
		assert.equal(result.exitCode, 0);
		assert.deepEqual(chunks, ["ok"]);
		assert.deepEqual(calls.at(-1)!.argv.slice(-3), ["sh", "-c", "echo hi"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("operation 层：非零退出不静默返回空内容", async () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-fail-"));
	try {
		const ops = createSandboxOperations({ cwd: root }, async () => ({
			code: 2,
			stdout: Buffer.alloc(0),
			stderr: Buffer.from("boom"),
		}));
		await assert.rejects(() => ops.read.readFile("/etc/hosts"), /boom/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("可用性与文案：失败关闭并指向宿主执行申请", () => {
	const status = detectSandboxCapabilities({ cwd: tmpdir() });
	assert.equal(typeof status.available, "boolean");
	const text = formatSandboxUnavailable("no bwrap");
	assert.match(text, /host_exec/);
	const ro = formatSandboxReadOnly("/etc/passwd", [tmpdir()]);
	assert.match(ro, /EROFS/);
	assert.match(ro, /host_exec/);
	assert.equal(isInsideWritableRoots(join(tmpdir(), "a"), [tmpdir()]), true);
	assert.equal(isInsideWritableRoots("/etc/passwd", [tmpdir()]), false);
});

test("真实 bwrap：同路径视图、可写根可写、根目录只读、网络阻断", async (t) => {
	const status = detectSandboxCapabilities({ cwd: tmpdir() });
	if (!status.available) {
		t.skip(status.reason);
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "sandbox-live-"));
	try {
		writeFileSync(join(root, "seed.txt"), "seed\n");
		const ops = createSandboxOperations({ cwd: root });

		assert.equal((await ops.read.readFile(join(root, "seed.txt"))).toString(), "seed\n");

		await ops.write.writeFile(join(root, "out.txt"), "written\n");
		assert.equal((await ops.read.readFile(join(root, "out.txt"))).toString(), "written\n");

		const roAttempt = await ops.bash.exec(`echo nope > /etc/sandbox-probe`, root, {});
		assert.notEqual(roAttempt.exitCode, 0);

		const net = await ops.bash.exec("timeout 3 sh -c 'echo > /dev/tcp/1.1.1.1/80'", root, {});
		assert.notEqual(net.exitCode, 0, "默认应阻断外网连接");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("能力探测：缺少 bwrap 时失败关闭", () => {
	const status = detectSandboxCapabilities({ cwd: tmpdir() }, false);
	assert.equal(status.available, false);
	assert.match(status.reason ?? "", /bubblewrap/);
	assert.equal(status.network, "unknown");
});

test("命令引用：单引号按 POSIX 规则转义", () => {
	assert.equal(shQuote("a'b"), `'a'\\''b'`);
});

test("只读根文案：无可用可写根时明确说明", () => {
	const text = formatSandboxReadOnly("/etc/passwd", []);
	assert.match(text, /（无）/);
});

test("真实 bwrap runner：stdin、退出码、超时与中止", async (t) => {
	if (!detectSandboxCapabilities({ cwd: tmpdir() }).available) {
		t.skip("bwrap unavailable");
		return;
	}
	const stdinResult = await runBubblewrap(buildSandboxArgv({ cwd: tmpdir() }, ["sh", "-c", "cat"]), {
		stdin: "piped",
	});
	assert.equal(stdinResult.code, 0);
	assert.equal(stdinResult.stdout.toString(), "piped");

	const timeoutResult = await runBubblewrap(
		buildSandboxArgv({ cwd: tmpdir() }, ["sh", "-c", "sleep 5"]),
		{ timeoutMs: 100 },
	);
	assert.notEqual(timeoutResult.code, 0);

	const controller = new AbortController();
	const aborted = runBubblewrap(buildSandboxArgv({ cwd: tmpdir() }, ["sh", "-c", "sleep 5"]), {
		signal: controller.signal,
	});
	controller.abort();
	assert.notEqual((await aborted).code, 0);
});

test("真实 bwrap 流式读取：按块返回文件内容", async (t) => {
	if (!detectSandboxCapabilities({ cwd: tmpdir() }).available) {
		t.skip("bwrap unavailable");
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "sandbox-stream-"));
	try {
		writeFileSync(join(root, "big.txt"), "line-1\nline-2\n");
		const ops = createSandboxOperations({ cwd: root });
		const chunks: string[] = [];
		for await (const chunk of ops.read.createReadStream!(join(root, "big.txt"), {})) {
			chunks.push(Buffer.from(chunk).toString("utf8"));
		}
		assert.equal(chunks.join(""), "line-1\nline-2\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("真实 bwrap：bash 工具传入的环境变量在沙箱内可见", async (t) => {
	if (!detectSandboxCapabilities({ cwd: tmpdir() }).available) {
		t.skip("bwrap unavailable");
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "sandbox-env-"));
	try {
		const ops = createSandboxOperations({ cwd: root });
		let output = "";
		const result = await ops.bash.exec('printf %s "$PI_SANDBOX_TEST"', root, {
			env: { ...process.env, PI_SANDBOX_TEST: "env-ok" },
			onData: (chunk) => {
				output += chunk.toString();
			},
		});
		assert.equal(result.exitCode, 0);
		assert.equal(output, "env-ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("operation 层：环境变量按白名单进入沙箱，密钥默认丢弃", async () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-env-filter-"));
	process.env.SANDBOX_SECRET_TEST = "secret";
	process.env.SANDBOX_ALLOWED_TEST = "allowed";
	try {
		const calls: Array<{ argv: string[]; stdin?: string; env?: NodeJS.ProcessEnv }> = [];
		await createSandboxOperations({ cwd: root }, fakeRunner(calls)).read.readFile("/etc/hosts");
		const dropped = calls.at(-1)!.env!;
		assert.equal(dropped.SANDBOX_SECRET_TEST, undefined);
		assert.equal(dropped.SANDBOX_ALLOWED_TEST, undefined);
		assert.equal(typeof dropped.PATH, "string");

		await createSandboxOperations({ cwd: root, envAllow: ["SANDBOX_ALLOWED_*"] }, fakeRunner(calls)).read.readFile("/etc/hosts");
		const allowed = calls.at(-1)!.env!;
		assert.equal(allowed.SANDBOX_ALLOWED_TEST, "allowed");
		assert.equal(allowed.SANDBOX_SECRET_TEST, undefined);
	} finally {
		delete process.env.SANDBOX_SECRET_TEST;
		delete process.env.SANDBOX_ALLOWED_TEST;
		rmSync(root, { recursive: true, force: true });
	}
});

test("真实 bwrap：未列入白名单的密钥变量在沙箱内不可见", async (t) => {
	if (!detectSandboxCapabilities({ cwd: tmpdir() }).available) {
		t.skip("bwrap unavailable");
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "sandbox-env-secret-"));
	process.env.SANDBOX_REAL_SECRET = "leak";
	try {
		const ops = createSandboxOperations({ cwd: root });
		let output = "";
		const result = await ops.bash.exec('printf %s "${SANDBOX_REAL_SECRET:-missing}"', root, {
			env: { ...process.env },
			onData: (chunk) => {
				output += chunk.toString();
			},
		});
		assert.equal(result.exitCode, 0);
		assert.equal(output, "missing");
	} finally {
		delete process.env.SANDBOX_REAL_SECRET;
		rmSync(root, { recursive: true, force: true });
	}
});

test("真实 bwrap：只读模式下工作区写入也被拒绝", async (t) => {
	if (!detectSandboxCapabilities({ cwd: tmpdir() }).available) {
		t.skip("bwrap unavailable");
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "sandbox-ro-live-"));
	try {
		writeFileSync(join(root, "seed.txt"), "seed\n");
		const ops = createSandboxOperations({ cwd: root, readOnly: true });
		assert.equal((await ops.read.readFile(join(root, "seed.txt"))).toString(), "seed\n");
		await assert.rejects(() => ops.write.writeFile(join(root, "out.txt"), "nope"), /Read-only file system|执行失败/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("真实探测：bwrap 可执行但命名空间创建失败时必须报不可用", () => {
	const root = mkdtempSync(join(tmpdir(), "sandbox-probe-fail-"));
	try {
		const status = detectSandboxCapabilities({ cwd: root }, undefined, "linux", () => ({
			ok: false,
			reason: "bubblewrap (bwrap) 无法按当前策略建立命名空间：userns disabled",
		}));
		assert.equal(status.available, false);
		assert.match(status.reason ?? "", /userns disabled/);
		assert.equal(status.filesystem, "none");
		assert.equal(status.network, "unknown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("A1 工具链自动发现：提升 /opt/<pkg> 与版本管理器根，拒绝过宽目录与凭据目录", () => {
	const base = mkdtempSync(join(tmpdir(), "sandbox-tc-"));
	try {
		const fakeHome = join(base, "home");
		const miseBin = join(fakeHome, ".local", "share", "mise", "installs", "node", "24", "bin");
		const cargoBin = join(fakeHome, ".cargo", "bin");
		const optBin = join(base, "opt-like", "bin");
		const sshDir = join(fakeHome, ".ssh");
		const excludedDir = join(base, "audit-logs");
		for (const d of [miseBin, cargoBin, optBin, sshDir, excludedDir]) {
			mkdirSync(d, { recursive: true });
		}
		const pathEnv = [
			miseBin,
			cargoBin,
			optBin,
			sshDir,
			excludedDir,
			fakeHome,
			join(fakeHome, ".local"),
			"/mnt/c/Windows",
			"/usr/bin",
		].join(":");
		const discovered = discoverToolchainRoots(pathEnv, fakeHome, [excludedDir]);
		assert.ok(discovered.includes(join(fakeHome, ".local", "share", "mise")));
		assert.ok(discovered.includes(join(fakeHome, ".cargo")));
		assert.ok(discovered.includes(optBin));
		assert.equal(discovered.includes(sshDir), false);
		assert.equal(discovered.includes(excludedDir), false);
		assert.equal(discovered.includes(fakeHome), false);
		assert.equal(discovered.includes(join(fakeHome, ".local")), false);
		assert.equal(discovered.some((p) => p.startsWith("/mnt/")), false);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("readableRoots 与诊断摘要：只接受存在路径并输出纯路径元数据", () => {
	const base = mkdtempSync(join(tmpdir(), "sandbox-ro-roots-"));
	try {
		const extra = join(base, "docs");
		const audit = join(base, "audit");
		mkdirSync(extra, { recursive: true });
		mkdirSync(audit, { recursive: true });
		const resolved = resolveReadableRoots({
			cwd: base,
			readableRoots: [extra, extra, join(base, "missing"), "relative/path", audit],
			excludedPaths: [audit],
		});
		assert.deepEqual(resolved, [extra]);
		const caps = detectSandboxCapabilities({ cwd: base, readableRoots: [extra], excludedPaths: [audit] }, true);
		const diag = formatSandboxDiagnostics(caps);
		assert.match(diag, /systemRoots:/);
		assert.match(diag, /readableRoots:.*docs/);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("真实 bwrap L1/L3 隔离：工作区外兄弟目录不可见、.env 存在可见但 EACCES、工具链只读可用", async (t) => {
	const status = detectSandboxCapabilities({ cwd: tmpdir() });
	if (!status.available) {
		t.skip(status.reason);
		return;
	}
	const base = mkdtempSync(join(tmpdir(), "sandbox-read-scope-"));
	try {
		const ws = join(base, "ws");
		const sibling = join(base, "secret-sibling");
		mkdirSync(ws, { recursive: true });
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(ws, "src.txt"), "public-code\n");
		writeFileSync(join(ws, ".env"), "API_SECRET=super-secret\n");
		writeFileSync(join(sibling, "private.txt"), "sibling-secret\n");

		const ops = createSandboxOperations({ cwd: ws });
		assert.equal((await ops.read.readFile(join(ws, "src.txt"))).toString(), "public-code\n");

		// L1：工作区外兄弟目录不可见，报错统一不泄露宿主存在性
		await assert.rejects(
			() => ops.read.readFile(join(sibling, "private.txt")),
			/不存在或未在沙箱中授权.*request_access/,
		);
		const lsSibling = await ops.bash.exec(`ls ${shQuote(sibling)}`, ws, {});
		assert.notEqual(lsSibling.exitCode, 0);

		// L3：工作区内 .env 在 ls 中存在可见，但内容读取返回 Permission denied
		let lsOut = "";
		const lsWs = await ops.bash.exec("ls -la .env", ws, {
			onData: (chunk) => {
				lsOut += chunk.toString();
			},
		});
		assert.equal(lsWs.exitCode, 0);
		assert.match(lsOut, /\.env/);
		await assert.rejects(
			() => ops.read.readFile(join(ws, ".env")),
			/Permission denied.*request_access/,
		);
		assert.deepEqual(collectWorkspaceSensitiveFiles(ws), [join(ws, ".env")]);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

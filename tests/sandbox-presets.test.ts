import assert from "node:assert/strict";
import test from "node:test";
import {
	BASE_SANDBOX_ENV,
	expandPresetRoots,
	filterSandboxEnv,
	matchesEnvName,
	presetIds,
	SANDBOX_PRESETS,
} from "../extensions/sandbox-presets.ts";

test("预设目录：展开到主目录、去重、未知项单独返回", () => {
	const result = expandPresetRoots(["node", "node", "nope", 42], "/home/u", false);
	assert.deepEqual(result.unknown.sort(), ["42", "nope"]);
	assert.equal(result.roots.filter((p) => p === "/home/u/.npm").length, 1);
	assert.ok(result.roots.includes("/home/u/.cache/node"));
	assert.deepEqual(result.networkHints, ["node"]);
	const withNetwork = expandPresetRoots(["python"], "/home/u", true);
	assert.deepEqual(withNetwork.networkHints, []);
	assert.ok(withNetwork.roots.includes("/home/u/.cache/pip"));
});

test("预设目录：非数组输入返回空结果", () => {
	assert.deepEqual(expandPresetRoots(undefined, "/home/u", false), { roots: [], unknown: [], networkHints: [] });
});

test("预设目录：不把可执行文件目录放进可写范围", () => {
	for (const preset of Object.values(SANDBOX_PRESETS)) {
		for (const root of preset.writableRoots) {
			assert.ok(!/(^|\/)bin$/.test(root), `${preset.id} 不应开放 bin 目录: ${root}`);
		}
	}
	assert.ok(presetIds().includes("node"));
});

test("环境白名单：基础变量与 PI_/LC_ 保留，密钥默认丢弃", () => {
	const filtered = filterSandboxEnv({
		PATH: "/usr/bin",
		HOME: "/home/u",
		PI_SESSION_ID: "s1",
		LC_ALL: "C.UTF-8",
		OPENAI_API_KEY: "sk-secret",
		AWS_SECRET_ACCESS_KEY: "aws-secret",
		RANDOM_VAR: "x",
	});
	assert.equal(filtered.PATH, "/usr/bin");
	assert.equal(filtered.HOME, "/home/u");
	assert.equal(filtered.PI_SESSION_ID, "s1");
	assert.equal(filtered.LC_ALL, "C.UTF-8");
	assert.equal(filtered.OPENAI_API_KEY, undefined);
	assert.equal(filtered.AWS_SECRET_ACCESS_KEY, undefined);
	assert.equal(filtered.RANDOM_VAR, undefined);
	assert.ok(BASE_SANDBOX_ENV.includes("PATH"));
});

test("环境白名单：精确名、前缀通配与非法规则", () => {
	const filtered = filterSandboxEnv(
		{ MY_TOKEN: "1", MY_OTHER: "2", OTHER: "3" },
		["MY_*", "OTHER", "", "  "],
	);
	assert.equal(filtered.MY_TOKEN, "1");
	assert.equal(filtered.MY_OTHER, "2");
	assert.equal(filtered.OTHER, "3");
	assert.equal(matchesEnvName("ABC_X", ["ABC_*"]), true);
	assert.equal(matchesEnvName("ABC", ["ABC_*"]), false);
	assert.equal(matchesEnvName("ABC", ["", "ABC"]), true);
	assert.equal(matchesEnvName("ABC", []), false);
});

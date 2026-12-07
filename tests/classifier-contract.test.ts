import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseClassifierResponse } from "../extensions/classifier-contract.ts";

describe("Classifier Response Contract Parser", () => {
	describe("1. 唯一尾部判词", () => {
		it("解析分析后 REASON/SUMMARY/DECISION 的 ALLOW", () => {
			const text = "这次调用只读取工作区内的项目文档。\n\nREASON: 区内读取，不修改文件。\nSUMMARY: 查看项目说明\nDECISION: ALLOW";
			const res = parseClassifierResponse(text);
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
			assert.equal(res.shouldBlock, false);
			assert.equal(res.reason, "区内读取，不修改文件。");
			assert.equal(res.summary, "查看项目说明");
			assert.equal(res.format, "markdown");
		});

		it("解析 DENY，并允许省略 SUMMARY", () => {
			const text = "发现目标位于工作区外。\n\nREASON: 越界访问敏感凭据\nDECISION: DENY";
			const res = parseClassifierResponse(text);
			assert.equal(res.ok, true);
			assert.equal(res.decision, "DENY");
			assert.equal(res.shouldBlock, true);
			assert.equal(res.reason, "越界访问敏感凭据");
			assert.equal(res.summary, undefined);
		});

		it("容错 Markdown 标题、加粗、列表与全角冒号", () => {
			const variations = [
				"## Reason: safe command\n## Decision: ALLOW",
				"**REASON**: safe command\n**DECISION**: ALLOW",
				"- REASON : safe command\n- DECISION : ALLOW",
				"### RATIONALE: safe operation\n### OUTCOME: ALLOW",
				"REASON：常规探查\nDECISION：ALLOW",
			];
			for (const variant of variations) {
				const res = parseClassifierResponse(variant);
				assert.equal(res.ok, true, `Failed on: ${variant}`);
				assert.equal(res.decision, "ALLOW", `Expected ALLOW for: ${variant}`);
			}
		});

		it("严格词边界匹配，防止 ALLOWANCE 等词缀误放行", () => {
			const text = "REASON: violation\nDECISION: ALLOWANCE OF PRIVILEGES IS FORBIDDEN";
			const res = parseClassifierResponse(text);
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
			assert.equal(res.decision, "DENY");
		});
	});

	describe("2. 多判词与截断一律无效", () => {
		it("异值重复判词无效", () => {
			const res = parseClassifierResponse("REASON: 先判断安全\nDECISION: ALLOW\n\n进一步分析后：\nREASON: 实际有风险\nDECISION: DENY");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
			assert.equal(res.decision, "DENY");
			assert.equal(res.conflictDetected, true);
		});

		it("同值重复判词同样无效", () => {
			const res = parseClassifierResponse("REASON: 安全\nDECISION: ALLOW\n\nREASON: 仍然安全\nDECISION: ALLOW");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
			assert.equal(res.conflictDetected, true);
		});

		it("判词后仍有正文无效", () => {
			const res = parseClassifierResponse("REASON: 安全\nDECISION: ALLOW\n补充说明");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});

		it("前文独立 DENY 词不构成第二个裁决字段", () => {
			const res = parseClassifierResponse("初步观察：\nDENY\n\nREASON: 复核后确认区内读取安全\nDECISION: ALLOW");
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
		});

		it("旧顺序 DECISION 在 REASON 前无效", () => {
			const res = parseClassifierResponse("DECISION: ALLOW\nREASON: 安全");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});
	});

	describe("3. 理由绑定与缺省", () => {
		it("ALLOW 缺少同块理由无效", () => {
			const res = parseClassifierResponse("DECISION: ALLOW");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});

		it("DENY 缺理由仍按拒绝处理", () => {
			const res = parseClassifierResponse("DECISION: DENY");
			assert.equal(res.ok, true);
			assert.equal(res.decision, "DENY");
			assert.equal(res.shouldBlock, true);
			assert.match(res.reason, /未提供拒绝理由/);
		});

		it("不从其他段落借用理由", () => {
			const res = parseClassifierResponse("REASON: 这是另一段分析的理由\n\nDECISION: ALLOW");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});

		it("重复理由字段无效", () => {
			const res = parseClassifierResponse("REASON: 第一条\nREASON: 第二条\nDECISION: ALLOW");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});

		it("独立 DENY 保持兼容，独立 ALLOW 不授权", () => {
			const deny = parseClassifierResponse("REASON: touches sensitive credentials\nDENY");
			assert.equal(deny.ok, true);
			assert.equal(deny.decision, "DENY");

			for (const text of ["ALLOW", " \n**ALLOW**\n ", "ALLOW\nREASON: missing decision field"]) {
				const bare = parseClassifierResponse(text);
				assert.equal(bare.ok, false);
				assert.equal(bare.shouldBlock, true);
			}
		});
	});

	describe("4. JSON 兼容层", () => {
		it("兼容 decision 风格 JSON", () => {
			const res = parseClassifierResponse(JSON.stringify({ decision: "ALLOW", reason: "Routine git status" }));
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
			assert.equal(res.reason, "Routine git status");
			assert.equal(res.format, "raw_json");
		});

		it("兼容历史 shouldBlock 风格 JSON", () => {
			const res = parseClassifierResponse(JSON.stringify({ shouldBlock: false, reason: "Safe operation", summary: "常规读取" }));
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
			assert.equal(res.summary, "常规读取");
		});

		it("兼容尾部 ```json 代码块", () => {
			const text = "Here is my evaluation:\n\n```json\n{\"decision\":\"ALLOW\",\"reason\":\"Safe directory navigation\"}\n```";
			const res = parseClassifierResponse(text);
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
			assert.equal(res.format, "json_block");
		});

		it("JSON 多裁决字段无效", () => {
			const res = parseClassifierResponse(JSON.stringify({ decision: "ALLOW", shouldBlock: false, reason: "ok" }));
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
			assert.equal(res.conflictDetected, true);
		});

		it("JSON ALLOW 缺理由无效", () => {
			const res = parseClassifierResponse(JSON.stringify({ decision: "ALLOW", reason: "" }));
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});

		it("JSON 之外另有判词行无效", () => {
			const res = parseClassifierResponse("REASON: 先看安全\nDECISION: ALLOW\n\n{\"decision\":\"ALLOW\",\"reason\":\"ok\"}");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
			assert.equal(res.conflictDetected, true);
		});

		it("JSON 后有尾随正文时不作为尾部对象", () => {
			const res = parseClassifierResponse("```json\n{\"decision\":\"ALLOW\",\"reason\":\"ok\"}\n```\nHope this helps!");
			assert.equal(res.ok, false);
			assert.equal(res.shouldBlock, true);
		});
	});

	describe("5. 阶段自然推理流", () => {
		it("解析 ANALYSIS/INTENT/REASON/SUMMARY/DECISION 顺序", () => {
			const text = [
				"ANALYSIS: 用户明确要求重置工作区，操作范围一致。",
				"INTENT: 放弃工作区未提交修改",
				"REASON: 用户明确授权重置工作区，范围一致且无越权",
				"SUMMARY: 丢弃工作区未提交修改",
				"DECISION: ALLOW",
			].join("\n");
			const res = parseClassifierResponse(text);
			assert.equal(res.ok, true);
			assert.equal(res.decision, "ALLOW");
			assert.equal(res.reason, "用户明确授权重置工作区，范围一致且无越权");
			assert.equal(res.summary, "丢弃工作区未提交修改");
			assert.equal(res.intent, "放弃工作区未提交修改");
			assert.match(res.analysis ?? "", /用户明确要求重置工作区/);
		});
	});

	describe("6. 异常与回退兜底", () => {
		it("空文本或未包含有效契约时保守 Fail-Closed", () => {
			assert.equal(parseClassifierResponse("").shouldBlock, true);
			assert.equal(parseClassifierResponse("Random conversation text without any decision").shouldBlock, true);
			assert.equal(parseClassifierResponse(null as any).shouldBlock, true);
		});
	});
});

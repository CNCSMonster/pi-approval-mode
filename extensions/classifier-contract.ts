/**
 * 分类器文本流契约解析器 (Classifier Response Contract Parser)
 *
 * 现行生成契约：
 * 1. 先输出普通文本分析，再留一个空行；
 * 2. 尾部连续输出 REASON、可选 SUMMARY 和唯一 DECISION；
 * 3. DECISION 必须是最后一个非空行，值只允许 ALLOW / DENY；
 * 4. 多判词、判词后正文、重复字段、截断响应均为无有效裁决；
 * 5. ALLOW 必须有同块非空理由；DENY 缺理由仍按拒绝处理并展示固定说明。
 *
 * 历史 JSON、围栏和判词别名保留为只读兼容层：仍要求全篇只有一个明确裁决字段、
 * 理由与裁决属于同一尾部块或对象，且响应完整。兼容层退役须单独契约变更。
 */

export type ClassifierDecisionType = "ALLOW" | "DENY";

export interface ParsedClassifierContract {
	ok: boolean;
	decision: ClassifierDecisionType;
	shouldBlock: boolean;
	reason: string;
	summary?: string;
	analysis?: string;
	intent?: string;
	format: "markdown" | "json_block" | "raw_json" | "fallback_unparseable";
	conflictDetected?: boolean;
}

interface ContractFields {
	reason?: string;
	summary?: string;
	analysis?: string;
	intent?: string;
}

function invalid(reason: string, conflictDetected = false): ParsedClassifierContract {
	return {
		ok: false,
		decision: "DENY",
		shouldBlock: true,
		reason,
		format: "fallback_unparseable",
		...(conflictDetected ? { conflictDetected: true } : {}),
	};
}

function stripMarkdown(line: string): string {
	let text = line.trim();
	text = text.replace(/^[-*]\s+/, "");
	text = text.replace(/^#{1,6}\s*/, "");
	text = text.replace(/^(\*\*|__)(.*?)(\*\*|__)$/, "$2");
	return text.trim();
}

function parseDecisionLine(line: string): { key: string; decision: ClassifierDecisionType } | null {
	const text = stripMarkdown(line).replace(/\*\*|__/g, "").trim();
	const fieldMatch = text.match(/^(DECISION|VERDICT|OUTCOME)\s*[:：]\s*(ALLOW|DENY|BLOCK)$/i);
	if (fieldMatch) {
		const raw = fieldMatch[2].toUpperCase();
		return { key: fieldMatch[1].toUpperCase(), decision: raw === "ALLOW" ? "ALLOW" : "DENY" };
	}
	// 历史兼容：尾部独立 DENY/BLOCK 仍可表达拒绝；独立 ALLOW 不授权。
	const bare = text.match(/^(DENY|BLOCK)$/i);
	if (bare) return { key: "STANDALONE", decision: "DENY" };
	return null;
}

function parseFieldLine(line: string): { key: string; value: string } | null {
	const text = stripMarkdown(line).replace(/\*\*|__/g, "").trim();
	const match = text.match(/^(REASON|RATIONALE|SUMMARY|ANALYSIS|INTENT|GOAL)\s*[:：]\s*(.*)$/i);
	if (!match) return null;
	const value = cleanMarkdownValue(match[2]);
	return { key: match[1].toUpperCase(), value };
}

function collectContractFields(lines: string[], endExclusive: number): ContractFields | null {
	const fields: ContractFields = {};
	for (let i = endExclusive - 1; i >= 0; i--) {
		const raw = lines[i];
		if (raw.trim() === "") break;
		const parsed = parseFieldLine(raw);
		if (!parsed) break;
		const key = parsed.key;
		if (key === "REASON" || key === "RATIONALE") {
			if (fields.reason !== undefined) return null;
			fields.reason = parsed.value;
		} else if (key === "SUMMARY") {
			if (fields.summary !== undefined) return null;
			fields.summary = parsed.value;
		} else if (key === "ANALYSIS") {
			if (fields.analysis !== undefined) return null;
			fields.analysis = parsed.value;
		} else if (key === "INTENT" || key === "GOAL") {
			if (fields.intent !== undefined) return null;
			fields.intent = parsed.value;
		}
	}
	return fields;
}

function parseTextContract(trimmed: string): ParsedClassifierContract {
	const lines = trimmed.split(/\r?\n/);
	const decisionLines: Array<{ index: number; key: string; decision: ClassifierDecisionType }> = [];
	for (let i = 0; i < lines.length; i++) {
		const parsed = parseDecisionLine(lines[i]);
		if (parsed) decisionLines.push({ index: i, ...parsed });
	}

	const explicit = decisionLines.filter((entry) => entry.key !== "STANDALONE");
	const lastIndex = [...lines].map((line, index) => ({ line, index })).reverse().find((entry) => entry.line.trim() !== "");
	if (!lastIndex) return invalid("未能识别到有效的尾部裁决契约 (格式不合规)");

	if (explicit.length > 1) {
		return invalid("检测到多个分类器裁决字段 (多判词一律无效)", true);
	}

	let only: { index: number; key: string; decision: ClassifierDecisionType };
	if (explicit.length === 1) {
		only = explicit[0];
		if (lines[only.index].trim() !== lastIndex.line.trim()) {
			return invalid("裁决字段不是最后一个非空行 (判词后仍有内容或响应被截断)");
		}
	} else {
		const tail = parseDecisionLine(lastIndex.line);
		if (!tail || tail.key !== "STANDALONE") {
			return invalid("未能识别到有效的尾部裁决契约 (格式不合规)");
		}
		only = { index: lastIndex.index, ...tail };
	}

	const fields = collectContractFields(lines, only.index);
	if (fields === null) {
		return invalid("裁决块内出现重复或无法归属的契约字段");
	}

	const reason = fields.reason?.trim() || "";
	if (only.decision === "ALLOW" && reason.length === 0) {
		return invalid("ALLOW 缺少同一裁决块内的非空理由");
	}

	return {
		ok: true,
		decision: only.decision,
		shouldBlock: only.decision === "DENY",
		reason: reason || "分类器未提供拒绝理由",
		...(fields.summary ? { summary: fields.summary } : {}),
		...(fields.analysis ? { analysis: fields.analysis } : {}),
		...(fields.intent ? { intent: fields.intent } : {}),
		format: "markdown",
	};
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function extractTailJson(trimmed: string): { object: Record<string, unknown>; format: "json_block" | "raw_json"; start: number } | null {
	// 1) 结尾是代码围栏：取最后一个完整围栏内容。
	if (trimmed.endsWith("```")) {
		const open = trimmed.lastIndexOf("```", trimmed.length - 4);
		if (open >= 0) {
			let content = trimmed.slice(open + 3, trimmed.length - 3).trim();
			content = content.replace(/^json\s*/i, "");
			const object = tryParseJsonObject(content);
			if (object) return { object, format: "json_block", start: open };
		}
	}

	// 2) 结尾是裸 JSON 对象：从后往前找能一直解析到文本末尾的完整对象。
	if (trimmed.endsWith("}")) {
		for (let start = trimmed.lastIndexOf("{"); start >= 0; start = trimmed.lastIndexOf("{", start - 1)) {
			const object = tryParseJsonObject(trimmed.slice(start));
			if (object) return { object, format: "raw_json", start };
			if (start === 0) break;
		}
	}

	// 3) 整个响应就是 JSON。
	const whole = tryParseJsonObject(trimmed);
	return whole ? { object: whole, format: "raw_json", start: 0 } : null;
}

function countDecisionLines(text: string): number {
	return text.split(/\r?\n/).filter((line) => {
		const parsed = parseDecisionLine(line);
		return parsed !== null && parsed.key !== "STANDALONE";
	}).length;
}

function parseJsonContract(object: Record<string, unknown>, format: "json_block" | "raw_json"): ParsedClassifierContract {
	let decisionCount = 0;
	let decision: ClassifierDecisionType | undefined;

	const candidateKeys = ["decision", "verdict", "outcome"] as const;
	for (const key of candidateKeys) {
		const value = object[key];
		if (typeof value !== "string") continue;
		const upper = value.trim().toUpperCase();
		if (upper === "ALLOW") {
			decisionCount++;
			decision = "ALLOW";
		} else if (upper === "DENY" || upper === "BLOCK") {
			decisionCount++;
			decision = "DENY";
		}
	}
	if (typeof object.shouldBlock === "boolean") {
		decisionCount++;
		decision = object.shouldBlock ? "DENY" : "ALLOW";
	}

	if (decisionCount === 0 || !decision) {
		return invalid("JSON 缺少明确的裁决字段");
	}
	if (decisionCount > 1) {
		return invalid("JSON 对象包含多个裁决字段 (多判词一律无效)", true);
	}

	const reason = typeof object.reason === "string"
		? object.reason.trim()
		: typeof object.rationale === "string"
			? object.rationale.trim()
			: "";
	if (decision === "ALLOW" && reason.length === 0) {
		return invalid("JSON ALLOW 缺少同一对象内的非空理由");
	}

	return {
		ok: true,
		decision,
		shouldBlock: decision === "DENY",
		reason: reason || "分类器未提供拒绝理由",
		...(typeof object.summary === "string" && object.summary.trim() ? { summary: object.summary.trim() } : {}),
		format,
	};
}

/**
 * 解析分类器输出，只采信唯一尾部裁决。
 */
export function parseClassifierResponse(rawText: string): ParsedClassifierContract {
	if (!rawText || typeof rawText !== "string") {
		return invalid("分类器返回空文本响应");
	}

	const trimmed = rawText.trim();
	if (!trimmed) return invalid("分类器返回空文本响应");

	const tailJson = extractTailJson(trimmed);
	if (tailJson) {
		// JSON 兼容层：如果 JSON 之外还存在明确裁决行，说明不是唯一裁决。
		const outside = trimmed.slice(0, tailJson.start);
		if (countDecisionLines(outside) > 0) {
			return invalid("JSON 之外还存在另一个裁决字段 (多判词一律无效)", true);
		}
		return parseJsonContract(tailJson.object, tailJson.format);
	}

	return parseTextContract(trimmed);
}

/**
 * 清理 Markdown 提取出的末尾多余标点与格式
 */
function cleanMarkdownValue(val: string): string {
	let res = val.trim();
	// 剥离外层成对的 ** 或 __ 或 *
	if ((res.startsWith("**") && res.endsWith("**")) || (res.startsWith("__") && res.endsWith("__"))) {
		res = res.slice(2, -2).trim();
	} else if (res.startsWith("*") && res.endsWith("*")) {
		res = res.slice(1, -1).trim();
	}
	return res;
}

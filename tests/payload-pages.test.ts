import { test } from "node:test";
import assert from "node:assert/strict";
import { PayloadPages } from "../extensions/payload-pages.ts";
import { sanitizeUntrustedDetail } from "../extensions/detail-sanitizer.ts";

test("bounded payload pages preserve long Unicode content and safely escape controls", () => {
	const source = "中e\u0301👩‍💻🇺🇳\u001b\u202e\n".repeat(20000) + "MIDDLE" + "x".repeat(210000);
	const pages = new PayloadPages(source);
	let offset = 0, output = "", count = 0;
	do {
		const page = pages.page(offset);
		assert.ok(page.next > offset);
		assert.ok(page.next - offset <= pages.pageUnits);
		output += page.text;
		offset = page.next;
		count++;
	} while (offset < source.length);
	assert.equal(output, sanitizeUntrustedDetail(source).text);
	assert.ok(count > 100);
	assert.match(output, /MIDDLE/);
});

test("page failures are explicit and empty payloads remain valid", () => {
	assert.equal(new PayloadPages("").page().done, true);
	assert.throws(() => new PayloadPages("x", 0));
	assert.throws(() => new PayloadPages("x").page(-1));
	assert.throws(() => new PayloadPages("a" + "\u0301".repeat(100), 16).page(), /resource budget/);
});

test("unvisited resource failures cannot pass full validation; cancellation remains responsive", async () => {
	const pages = new PayloadPages("x".repeat(4096) + "a" + "\u0301".repeat(4096), 512);
	assert.ok(pages.page().next > 0);
	await assert.rejects(pages.validate(), /resource budget/);
	const controller = new AbortController();
	const large = new PayloadPages("x".repeat(4000000));
	setImmediate(() => controller.abort());
	await assert.rejects(large.validate(controller.signal), /cancelled/);
	await new PayloadPages("中e\u0301👩‍💻".repeat(10000)).validate();
	const last = await large.last();
	assert.equal(large.page(last).done, true);
	const previous = await large.previous(last);
	assert.equal(large.page(previous).next, last);
	assert.equal(await large.previous(0), 0);
	await assert.rejects(large.previous(last, controller.signal), /cancelled/);
	await assert.rejects(large.last(controller.signal), /cancelled/);
});

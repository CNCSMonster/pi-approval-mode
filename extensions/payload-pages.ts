import { sanitizeUntrustedDetail } from "./detail-sanitizer.ts";

/** Bounded source pages; offsets refer to original UTF-16, never escaped output. */
export class PayloadPages {
	private readonly segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	private readonly source: string;
	readonly pageUnits: number;
	constructor(source: string, pageUnits = 2048) {
		this.source = source;
		this.pageUnits = pageUnits;
		if (!Number.isSafeInteger(pageUnits) || pageUnits < 2) throw new Error("Invalid page budget");
	}

	page(offset = 0): { text: string; start: number; next: number; done: boolean } {
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.source.length) throw new Error("Invalid page offset");
		let end = Math.min(this.source.length, offset + this.pageUnits);
		if (end < this.source.length && /[\uD800-\uDBFF]/.test(this.source[end - 1])) end--;
		let raw = this.source.slice(offset, end);
		if (end < this.source.length) {
			let last = 0;
			for (const segment of this.segmenter.segment(raw)) last = segment.index;
			end = offset + last;
			if (end === offset) throw new Error("Grapheme exceeds page resource budget");
			raw = this.source.slice(offset, end);
		}
		return { text: sanitizeUntrustedDetail(raw).text, start: offset, next: end, done: end === this.source.length };
	}

	/** Validate unseen pages without retaining a full visual-line index. */
	async validate(signal?: AbortSignal): Promise<void> {
		let offset = 0;
		do {
			if (signal?.aborted) throw new Error("Payload review cancelled");
			const page = this.page(offset);
			offset = page.next;
			if (page.done) return;
			await new Promise<void>(resolve => setImmediate(resolve));
		} while (offset < this.source.length);
	}

	async last(signal?: AbortSignal): Promise<number> {
		let offset = 0;
		for (;;) {
			if (signal?.aborted) throw new Error("Payload review cancelled");
			const page = this.page(offset);
			if (page.done) return offset;
			offset = page.next;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
	}

	async previous(offset: number, signal?: AbortSignal): Promise<number> {
		let current = 0;
		while (current < offset) {
			if (signal?.aborted) throw new Error("Payload review cancelled");
			const page = this.page(current);
			if (page.next >= offset || page.done) return current;
			current = page.next;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		return 0;
	}
}

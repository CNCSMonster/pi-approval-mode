import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DenialTracker } from "../extensions/denial-tracker.ts";
import { LoopDetector } from "../extensions/loop-detector.ts";

test("unrelated calls are not preemptively blocked by consecutive denials", () => {
	const detector = new LoopDetector({ denialThreshold: 3 });
	for (const path of ["one", "two", "three"]) detector.recordDenial("read", { path });
	assert.equal(detector.checkBeforeExecution("read", { path: "safe" }).isLoop, false);
});

test("historical denials do not impose a session-wide approval cap", () => {
	const tracker = new DenialTracker({ limits: { maxTotalDenials: 2, maxConsecutiveBlock: 100 } });
	tracker.recordBlock("read:one");
	tracker.recordBlock("read:two");
	assert.notEqual(tracker.checkFallback("read:unrelated").kind, "total_denial");
});

test("an unrelated approved action does not erase a blocked action fingerprint", () => {
	const tracker = new DenialTracker();
	tracker.recordBlock("read:sensitive");
	tracker.recordAllow();
	assert.equal(tracker.checkFallback("read:sensitive").kind, "classifier_blocked_retry");
});

test("interleaved blocked fingerprints survive unrelated approvals and turn resets", () => {
	const tracker = new DenialTracker();
	tracker.recordBlock("read:first");
	tracker.recordBlock("read:second");
	tracker.recordAllow();
	tracker.resetTurnDenials();
	assert.equal(tracker.checkFallback("read:first").kind, "classifier_blocked_retry");
	assert.equal(tracker.checkFallback("read:second").kind, "classifier_blocked_retry");
});

test("resolving one fingerprint leaves other blocked actions protected", () => {
	const tracker = new DenialTracker();
	tracker.recordBlock("read:first");
	tracker.recordBlock("read:second");
	tracker.consumePendingFingerprint("read:second");
	assert.equal(tracker.checkFallback("read:first").kind, "classifier_blocked_retry");
	assert.equal(tracker.checkFallback("read:second").kind, "none");
});

test("late unavailable results retain diagnostic totals without changing the current streak", () => {
	const tracker = new DenialTracker();
	tracker.recordUnavailable();
	tracker.recordClassifierActive();
	tracker.recordUnavailable(false);
	assert.equal(tracker.getStats().consecutiveUnavailable, 0);
	assert.equal(tracker.getStats().totalUnavailable, 2);
});

test("approval resets both consecutive-denial counters without erasing diagnostics or fingerprints", () => {
	const detector = new LoopDetector({ denialThreshold: 3 });
	const tracker = new DenialTracker({ limits: { maxConsecutiveBlock: 3 } });
	for (let i = 0; i < 3; i++) {
		const input = { command: `blocked-${i}` };
		detector.recordDenial("bash", input);
		tracker.recordBlock(DenialTracker.createFingerprint("bash", input));
	}
	tracker.recordUnavailable();
	assert.equal(detector.getConsecutiveDenials(), 3);
	assert.equal(tracker.getStats().consecutiveBlock, 3);
	detector.recordSuccess("read", { path: "safe" });
	tracker.recordAllow();
	assert.equal(detector.getConsecutiveDenials(), 0);
	assert.equal(tracker.getStats().consecutiveBlock, 0);
	assert.equal(tracker.getStats().totalBlock, 3);
	assert.equal(tracker.getStats().totalUnavailable, 1);
	assert.equal(tracker.getStats().consecutiveUnavailable, 1);
	assert.equal(tracker.checkFallback(DenialTracker.createFingerprint("bash", { command: "blocked-0" })).kind, "classifier_blocked_retry");
});

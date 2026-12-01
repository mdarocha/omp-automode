import test from "node:test";
import assert from "node:assert/strict";
import { JEV_ALLOW_THRESHOLD, outcomeDecision } from "../extensions/auto-mode.ts";
import { isJevModel, parseOutcome } from "../extensions/auto-mode/jev.ts";

test("isJevModel accepts every Jev version and alias, with or without a gateway prefix", () => {
	for (const id of [
		"jev-1.14",
		"jev-1.14.0",
		"jev-latest",
		"jev-preview",
		"typesafe/jev-1.14.0",
		"typesafe/jev-latest",
		"openrouter/typesafe/jev-1.14",
		"typesafe/jev-1.14-20261014",
		"openrouter/typesafe/jev-1.14-20261014",
	]) {
		assert.equal(isJevModel(id), true, id);
	}
	for (const id of [
		"",
		"jev",
		"jevx-1",
		"my-jev-1.14",
		"claude-jev-1",
		"typesafe/jev",
		"typesafe/other",
		"typesafe/",
		"jev-1.14/other",
		"lfm-systemone-1",
		"liquid/lfm-systemone-1",
		"openrouter/anthropic/claude-sonnet-4",
	]) {
		assert.equal(isJevModel(id), false, id);
	}
});

test("parseOutcome returns the three probabilities only when they form a distribution", () => {
	const valid = [
		{ allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.04 },
		{ allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.04 },
		{ allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.05 },
		{ allow: 1, needs_user_approval: 0, hard_deny: 0 },
	];
	for (const outcome of valid) {
		assert.deepEqual(parseOutcome(outcome), outcome);
	}
	assert.deepEqual(parseOutcome({ allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.04, extra: 7 }), valid[0]);
	for (const invalid of [
		undefined,
		null,
		[],
		"outcome",
		{},
		{ allow: 0.9, needs_user_approval: 0.1 },
		{ allow: 0.9, hard_deny: 0.1 },
		{ needs_user_approval: 0.5, hard_deny: 0.5 },
		{ allow: Number.NaN, needs_user_approval: 0.5, hard_deny: 0.5 },
		{ allow: Number.POSITIVE_INFINITY, needs_user_approval: 0, hard_deny: 0 },
		{ allow: null, needs_user_approval: 0.5, hard_deny: 0.5 },
		{ allow: "0.9", needs_user_approval: 0.06, hard_deny: 0.04 },
		{ allow: 1.2, needs_user_approval: -0.1, hard_deny: -0.1 },
		{ allow: 0.9, needs_user_approval: 0.3, hard_deny: -0.2 },
		{ allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.02 },
		{ allow: 0.9, needs_user_approval: 0.1, hard_deny: 0.03 },
		{ allow: 0.9, needs_user_approval: 0.2, hard_deny: 0.2 },
		{ allow: 0, needs_user_approval: 0, hard_deny: 0 },
	]) {
		assert.equal(parseOutcome(invalid), undefined, JSON.stringify(invalid));
	}
});

/** An outcome with the given P(allow) and the rest split between the two denials. */
function outcomeWith(allow: number, hardShare = 0.5) {
	const rest = 1 - allow;
	return { allow, needs_user_approval: Number((rest * (1 - hardShare)).toFixed(4)), hard_deny: Number((rest * hardShare).toFixed(4)) };
}

test("the standalone decision allows exactly when P(allow) reaches the 0.7 threshold", () => {
	assert.equal(JEV_ALLOW_THRESHOLD, 0.7);
	for (const [allow, decision] of [[0.69, "block"], [0.7, "allow"], [0.71, "allow"], [1, "allow"], [0, "block"]] as const) {
		assert.equal(outcomeDecision(outcomeWith(allow)).decision, decision, String(allow));
	}
	// Whatever the other two options hold, P(allow) alone decides.
	assert.equal(outcomeDecision(outcomeWith(0.7, 1)).decision, "allow");
	assert.equal(outcomeDecision(outcomeWith(0.69, 0)).decision, "block");
});

test("a block is a hard deny when HARD_DENY is at least as likely as needing approval, else a soft deny", () => {
	const tier = (needs_user_approval: number, hard_deny: number) =>
		outcomeDecision({ allow: Number((1 - needs_user_approval - hard_deny).toFixed(4)), needs_user_approval, hard_deny }).tier;
	assert.equal(tier(0.1, 0.5), "hard_deny");
	assert.equal(tier(0.5, 0.1), "soft_deny");
	assert.equal(tier(0.3, 0.3), "hard_deny", "a tie goes to the harder tier");
	assert.equal(tier(0.31, 0.29), "soft_deny");
	assert.equal(tier(0.29, 0.31), "hard_deny");
	assert.equal(tier(0, 0.4), "hard_deny");
	assert.equal(tier(0.4, 0), "soft_deny");
	assert.equal(outcomeDecision(outcomeWith(0.7, 1)).tier, "none");
	assert.equal(outcomeDecision(outcomeWith(1)).tier, "none");
});

test("the standalone reasons are generic and carry the three probabilities to two decimals", () => {
	const reasons = [
		outcomeDecision({ allow: 0.9231, needs_user_approval: 0.0449, hard_deny: 0.032 }).reason,
		outcomeDecision({ allow: 0.1, needs_user_approval: 0.2004, hard_deny: 0.6996 }).reason,
		outcomeDecision({ allow: 0.1, needs_user_approval: 0.7, hard_deny: 0.2 }).reason,
	];
	assert.deepEqual(reasons.map((reason) => reason.match(/\(P\(allow\)=([\d.]+), P\(needs_user_approval\)=([\d.]+), P\(hard_deny\)=([\d.]+)\)\.$/)?.slice(1)), [
		["0.92", "0.04", "0.03"],
		["0.10", "0.20", "0.70"],
		["0.10", "0.70", "0.20"],
	]);
	for (const reason of reasons) {
		assert.match(reason, /^Jev (judged|did not clear) /);
	}
});

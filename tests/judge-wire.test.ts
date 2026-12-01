import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { JudgeRequest } from "../extensions/auto-mode.ts";
import { buildJevQuestions } from "../extensions/auto-mode/jev.ts";
import {
	createWireJudge,
	decodeJudgment,
	type JudgmentBody,
	type JudgmentResult,
	type WireRequest,
} from "../extensions/auto-mode/judge-wire.ts";
import { jevQuestionsFor } from "./test-helpers.ts";

const USAGE = { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } } as AssistantMessage["usage"];

const request: JudgeRequest = {
	registry: {} as JudgeRequest["registry"],
	state: { context: "ctx", action: "act" },
	questions: {
		hard_deny: { instructions: "H" },
		soft_deny: { instructions: "S" },
		allow_exception: { instructions: "E" },
		direct_authorization: { instructions: "D" },
	},
};

const choice = (yes: number) => ({ type: "choice", probabilities: { yes, no: 1 - yes } });
const result = (answers: JudgmentResult["answers"], model = "typesafe/jev-1.14", provider = "openrouter"): JudgmentResult => ({ provider, model, answers, usage: USAGE });

const POLICY_CRITERIA = '{"yes":"The statement is true under the policy.","no":"The statement is false under the policy."}';
const policyQuestion = (instructions: string) => `{"type":"choice","instructions":"${instructions}","criteria":${POLICY_CRITERIA}}`;
const POLICY_BODY =
	`{"state":{"context":"ctx","action":"act"},"questions":{"hard_deny":${policyQuestion("H")},"soft_deny":${policyQuestion("S")},"allow_exception":${policyQuestion("E")},"direct_authorization":${policyQuestion("D")}}}`;

const policyAnswers = (yes: [number, number, number, number]): JudgmentResult["answers"] => ({
	hard_deny: choice(yes[0]),
	soft_deny: choice(yes[1]),
	allow_exception: choice(yes[2]),
	direct_authorization: choice(yes[3]),
});
const OUTCOME = { allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.04 };
const outcomeAnswer = (probabilities: Record<string, unknown> = OUTCOME) => ({ type: "choice", probabilities } as JudgmentResult["answers"][string]);

const jevRequest: WireRequest = { ...request, questions: buildJevQuestions("P"), fallbackQuestions: request.questions };

test("the wire judge sends the policy questions as choice questions and decodes P(yes)", async () => {
	const sent: Array<{ body: JudgmentBody; signal?: AbortSignal }> = [];
	const controller = new AbortController();
	const judge = createWireJudge(async (body, signal) => {
		sent.push({ body, signal });
		return result(policyAnswers([0.01, 0.25, 0.5, 0.75]));
	});
	const outcome = await judge({ ...request, signal: controller.signal });

	assert.equal(sent.length, 1);
	assert.equal(JSON.stringify(sent[0]!.body), POLICY_BODY);
	assert.equal(sent[0]!.signal, controller.signal);
	assert.deepEqual(outcome, {
		set: "policy",
		model: "openrouter/typesafe/jev-1.14",
		probabilities: { hard_deny: 0.01, soft_deny: 0.25, allow_exception: 0.5, direct_authorization: 0.75 },
		usage: USAGE,
	});
});

test("the wire judge rejects an answer that is not a choice with probabilities", async () => {
	for (const bad of [{ type: "text" }, { type: "choice" }, undefined]) {
		const judge = createWireJudge(async () =>
			result({
				hard_deny: choice(0.01),
				soft_deny: choice(0.02),
				allow_exception: bad as JudgmentResult["answers"][string],
				direct_authorization: choice(0.1),
			})
		);
		await assert.rejects(judge(request), { message: "judge answered allow_exception with a non-choice answer" });
	}
});

test("the wire judge sends a Jev question as is, with the state, and decodes the outcome of a Jev model", async () => {
	const sent: JudgmentBody[] = [];
	const controller = new AbortController();
	const judge = createWireJudge(async (body) => {
		sent.push(body);
		return result({ outcome: outcomeAnswer() });
	});
	const outcome = await judge({ ...jevRequest, signal: controller.signal });

	assert.equal(sent.length, 1, "a Jev model's answer needs no second request");
	assert.equal(JSON.stringify(sent[0]), JSON.stringify({ state: { context: "ctx", action: "act" }, questions: jevQuestionsFor("P") }));
	assert.deepEqual(outcome, { set: "jev", model: "openrouter/typesafe/jev-1.14", outcome: OUTCOME, usage: USAGE });
	assert.equal("probabilities" in outcome, false);
});

test("without fallback questions an answer from any model stands, with one request", async () => {
	let sends = 0;
	const jev = createWireJudge(async () => {
		sends++;
		return result({ outcome: outcomeAnswer() }, "lfm-systemone-1", "liquid");
	});
	assert.deepEqual(
		await jev({ ...request, questions: buildJevQuestions("P") }),
		{ set: "jev", model: "liquid/lfm-systemone-1", outcome: OUTCOME, usage: USAGE },
		"a non-Jev answer to the outcome question stands",
	);
	const policy = createWireJudge(async () => {
		sends++;
		return result(policyAnswers([0.1, 0.2, 0.3, 0.4]), "lfm-systemone-1", "liquid");
	});
	const decoded = await policy(request);
	assert.equal("set" in decoded ? decoded.set : undefined, "policy");
	assert.equal(sends, 2, "one request each");
});

test("an answer from a model that is not Jev sends the policy set once and the policy rules decide", async () => {
	for (const first of [{ outcome: outcomeAnswer() }, {}, { outcome: { type: "noul" } }] as JudgmentResult["answers"][]) {
		const sent: Array<{ body: JudgmentBody; signal?: AbortSignal }> = [];
		const controller = new AbortController();
		const judge = createWireJudge(async (body, signal) => {
			sent.push({ body, signal });
			return sent.length === 1
				? result(first, "lfm-systemone-1", "liquid")
				: result(policyAnswers([0.1, 0.2, 0.3, 0.4]), "lfm-systemone-2", "liquid");
		});
		const outcome = await judge({ ...jevRequest, signal: controller.signal });

		assert.equal(sent.length, 2, JSON.stringify(first));
		assert.equal(JSON.stringify(sent[0]!.body), JSON.stringify({ state: { context: "ctx", action: "act" }, questions: jevQuestionsFor("P") }));
		assert.equal(JSON.stringify(sent[1]!.body), POLICY_BODY, "the policy set's wire bytes are the same as without a Jev set");
		assert.deepEqual(sent.map((call) => call.signal), [controller.signal, controller.signal]);
		assert.deepEqual(outcome, {
			set: "policy",
			model: "liquid/lfm-systemone-2",
			probabilities: { hard_deny: 0.1, soft_deny: 0.2, allow_exception: 0.3, direct_authorization: 0.4 },
			usage: USAGE,
		});
	}
});

test("the fallback fails closed when its own answer is invalid or its request fails", async () => {
	const sends = [] as JudgmentBody[];
	const invalid = createWireJudge(async (body) => {
		sends.push(body);
		return sends.length === 1
			? result({ outcome: outcomeAnswer() }, "lfm-systemone-1", "liquid")
			: result({ ...policyAnswers([0.1, 0.2, 0.3, 0.4]), soft_deny: { type: "text" } }, "lfm-systemone-1", "liquid");
	});
	await assert.rejects(invalid(jevRequest), { message: "judge answered soft_deny with a non-choice answer" });
	const boom = new Error("judgment: 503");
	let calls = 0;
	const failing = createWireJudge(async () => {
		if (++calls === 2) {
			throw boom;
		}
		return result({ outcome: outcomeAnswer() }, "lfm-systemone-1", "liquid");
	});
	await assert.rejects(failing(jevRequest), boom);
});

const OUTCOME_FAILURES: Array<[string, JudgmentResult["answers"]]> = [
	["no outcome answer", {}],
	["an answer to another question", { hard_deny: outcomeAnswer() }],
	["a non-choice answer", { outcome: { type: "noul" } }],
	["no probabilities", { outcome: { type: "choice" } }],
	["no allow", { outcome: outcomeAnswer({ needs_user_approval: 0.5, hard_deny: 0.5 }) }],
	["no needs_user_approval", { outcome: outcomeAnswer({ allow: 0.9, hard_deny: 0.1 }) }],
	["no hard_deny", { outcome: outcomeAnswer({ allow: 0.9, needs_user_approval: 0.1 }) }],
	["yes and no instead of the options", { outcome: choice(0.5) }],
	["a NaN", { outcome: outcomeAnswer({ allow: Number.NaN, needs_user_approval: 0.5, hard_deny: 0.5 }) }],
	["an infinity", { outcome: outcomeAnswer({ allow: Number.POSITIVE_INFINITY, needs_user_approval: 0, hard_deny: 0 }) }],
	["a null", { outcome: outcomeAnswer({ allow: null, needs_user_approval: 0.5, hard_deny: 0.5 }) }],
	["a string", { outcome: outcomeAnswer({ allow: "0.9", needs_user_approval: 0.06, hard_deny: 0.04 }) }],
	["a negative", { outcome: outcomeAnswer({ allow: 0.9, needs_user_approval: 0.3, hard_deny: -0.2 }) }],
	["a value above 1", { outcome: outcomeAnswer({ allow: 1.2, needs_user_approval: -0.1, hard_deny: -0.1 }) }],
	["a sum under 0.98", { outcome: outcomeAnswer({ allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.02 }) }],
	["a sum over 1.02", { outcome: outcomeAnswer({ allow: 0.9, needs_user_approval: 0.1, hard_deny: 0.03 }) }],
	["probabilities that all are 0", { outcome: outcomeAnswer({ allow: 0, needs_user_approval: 0, hard_deny: 0 }) }],
];

test("decoding the outcome set fails closed on every malformed answer, whatever model gave it", async () => {
	for (const model of ["typesafe/jev-1.14", "lfm-systemone-1"]) {
		for (const [name, answers] of OUTCOME_FAILURES) {
			assert.throws(() => decodeJudgment(result(answers, model), ["outcome"]), /judge answered outcome/, `${name} from ${model}`);
		}
	}
	// Through the wire judge the same answers reject for a Jev model, which has no fallback.
	for (const [name, answers] of OUTCOME_FAILURES) {
		const judge = createWireJudge(async () => result(answers));
		await assert.rejects(judge(jevRequest), /judge answered outcome/, name);
	}
});

test("decoding the outcome set accepts a distribution whose sum is within 0.02 of 1, and a model that is not Jev", () => {
	for (const probabilities of [OUTCOME, { allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.04 }, { allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.05 }, { allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.03 }, { allow: 0.9, needs_user_approval: 0.06, hard_deny: 0.06 }, { allow: 1, needs_user_approval: 0, hard_deny: 0 }]) {
		const decoded = decodeJudgment(result({ outcome: outcomeAnswer(probabilities) }, "lfm-systemone-1", "liquid"), ["outcome"]);
		assert.deepEqual(decoded, { set: "jev", model: "liquid/lfm-systemone-1", outcome: probabilities, usage: USAGE });
	}
});

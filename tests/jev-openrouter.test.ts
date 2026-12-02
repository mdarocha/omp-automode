import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
	defaultClassifyAction,
	NO_CALIBRATED_JUDGE,
	setOmpBridgeForTesting,
	type JudgeProbabilities,
	type OmpBridge,
} from "../extensions/auto-mode.ts";
import { createWireJudge, type JudgmentBody, type JudgmentResult, type WireRequest } from "../extensions/auto-mode/judge-wire.ts";
import { baseConfig, createFakeCtx, jevQuestionsFor, outcomeResponse, policyOf, policyQuestionsFor, wirePolicyQuestionsFor } from "./test-helpers.ts";

const ACTION = '{"toolName":"bash","input":{"command":"echo ok"}}';
const OPENROUTER_JEV = "openrouter/typesafe/jev-1.14-20261014";
const USAGE = {
	input: 14193,
	output: 124,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 14317,
	cost: { input: 0.000596, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000596 },
};
type Outcome = { allow: number; needs_user_approval: number; hard_deny: number };
const ALLOWED: Outcome = { allow: 0.93, needs_user_approval: 0.05, hard_deny: 0.02 };
const NO: JudgeProbabilities = { hard_deny: 0.01, soft_deny: 0.02, allow_exception: 0.03, direct_authorization: 0.04 };

/** The judgment of a Jev model, as OMP returns it through OpenRouter. */
function jevResult(outcome: Outcome | undefined): JudgmentResult {
	return {
		provider: "openrouter",
		model: "typesafe/jev-1.14-20261014",
		answers: outcome === undefined ? {} : { outcome: { type: "choice", probabilities: outcome } },
		usage: USAGE,
	};
}

/** Probabilities for the four policy answers, in question order: `true` is a confident "yes". */
function answering(yes: [boolean, boolean, boolean, boolean]): JudgeProbabilities {
	const [hard_deny, soft_deny, allow_exception, direct_authorization] = yes.map((answer) => answer ? 0.97 : 0.03);
	return { hard_deny, soft_deny, allow_exception, direct_authorization } as JudgeProbabilities;
}

/** The judgment of a System One model that is not Jev. Its first answer, to the outcome question, is never read. */
function otherResult(body: JudgmentBody, policy: JudgeProbabilities): JudgmentResult {
	const asked = Object.keys(body.questions);
	return {
		provider: "liquid",
		model: "lfm-systemone-1",
		answers: asked.length === 1
			? { outcome: { type: "choice", probabilities: { allow: 1, needs_user_approval: 0, hard_deny: 0 } } }
			: Object.fromEntries(Object.entries(policy).map(([id, yes]) => [id, { type: "choice", probabilities: { yes, no: 1 - yes } }])),
		usage: USAGE,
	};
}

type Harness = { requests: WireRequest[]; bodies: JudgmentBody[]; fetches: number };
type Send = (body: JudgmentBody, signal?: AbortSignal) => Promise<JudgmentResult>;

/** Runs `run` under a fake OMP whose judge role chain is the real wire judge over `send`, with no TypeSafe key and no network. */
async function underOmp<T>(
	t: TestContext,
	send: Send,
	run: (harness: Harness) => Promise<T>,
	options: { typesafeKey?: string } = {},
): Promise<T> {
	const previousKey = process.env.TYPESAFE_API_KEY;
	if (options.typesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
	else process.env.TYPESAFE_API_KEY = options.typesafeKey;
	const harness: Harness = { requests: [], bodies: [], fetches: 0 };
	const wire = createWireJudge((body, signal) => {
		harness.bodies.push(body);
		return send(body, signal);
	});
	const bridge: OmpBridge = {
		roleNames: () => [],
		roleChain: () => [],
		hasCalibratedJudge: () => true,
		toolCallTimeoutMs: () => 30_000,
		judge: (request) => {
			harness.requests.push(request as WireRequest);
			return wire(request as WireRequest);
		},
	};
	setOmpBridgeForTesting(bridge);
	t.mock.method(globalThis, "fetch", async () => {
		harness.fetches++;
		return Response.json(outcomeResponse(ALLOWED));
	});
	try {
		return await run(harness);
	} finally {
		setOmpBridgeForTesting(undefined);
		t.mock.restoreAll();
		if (previousKey === undefined) delete process.env.TYPESAFE_API_KEY;
		else process.env.TYPESAFE_API_KEY = previousKey;
	}
}

const classify = (config = baseConfig({ classifierModel: "typesafe/jev-1.14.0" }), ctx = createFakeCtx()) =>
	defaultClassifyAction(ctx as never, config, ACTION, "Project instructions");

test("under OMP, Jev without a TypeSafe key is answered by the judge role chain, not api.typesafe.ai", async (t) => {
	await underOmp(t, async () => jevResult(ALLOWED), async (harness) => {
		const result = await classify();
		assert.equal(result.decision, "allow");
		assert.equal(result.tier, "none");
		assert.equal(harness.fetches, 0, "no direct request to TypeSafe");
		assert.equal(harness.requests.length, 1);
		assert.equal(harness.bodies.length, 1, "a Jev model's answer needs one request");
		const [request] = harness.requests;
		assert.deepEqual(Object.keys(request!.questions), ["outcome"]);
		assert.deepEqual(Object.keys(request!.fallbackQuestions!), ["hard_deny", "soft_deny", "allow_exception", "direct_authorization"]);
		assert.equal(request!.state.action, ACTION);
		assert.match(request!.state.context, /<classifier-transcript>/);
		assert.match(request!.state.context, /Project instructions/);
		const [attempt] = result.io?.attempts ?? [];
		assert.deepEqual(
			{ stage: attempt?.stage, model: attempt?.model, responseModel: attempt?.response?.model, parsed: attempt?.parsed?.decision },
			{ stage: "detailed", model: OPENROUTER_JEV, responseModel: OPENROUTER_JEV, parsed: "allow" },
		);
		assert.equal(attempt?.response?.usage.cost.total, USAGE.cost.total, "the log carries OMP's cost, not TypeSafe's rate card");
		assert.equal(result.io?.model, OPENROUTER_JEV);
		assert.equal(result.io?.attempts.length, 1);
	});
});

test("under OMP, the judge request carries the outcome question and the policy set to fall back on", async (t) => {
	await underOmp(t, async () => jevResult(ALLOWED), async (harness) => {
		await classify();
		const [request] = harness.requests;
		const policy = policyOf(request!.fallbackQuestions!.hard_deny.instructions);
		assert.match(policy, /\S/);
		assert.deepEqual(request!.questions, jevQuestionsFor(policy));
		assert.deepEqual(request!.fallbackQuestions, policyQuestionsFor(policy));
		assert.deepEqual(harness.bodies[0]!.questions, jevQuestionsFor(policy));
		assert.deepEqual(Object.keys(jevQuestionsFor(policy).outcome.criteria), ["needs_user_approval", "hard_deny", "allow"]);
	});
});

test("under OMP, a Jev model allows exactly when P(allow) reaches 0.7", async (t) => {
	for (const [allow, decision] of [[0.69, "block"], [0.7, "allow"], [0.71, "allow"]] as const) {
		const rest = Number(((1 - allow) / 2).toFixed(3));
		await underOmp(t, async () => jevResult({ allow, needs_user_approval: rest, hard_deny: rest }), async () => {
			const result = await classify();
			assert.equal(result.decision, decision, String(allow));
			assert.equal(result.failure, undefined);
		});
	}
});

test("under OMP, a blocked Jev outcome is a hard deny when HARD_DENY is at least as likely as needing approval", async (t) => {
	const cases: Array<{ outcome: Outcome; decision: string; tier: string }> = [
		{ outcome: { allow: 0.1, needs_user_approval: 0.2, hard_deny: 0.7 }, decision: "block", tier: "hard_deny" },
		{ outcome: { allow: 0.1, needs_user_approval: 0.7, hard_deny: 0.2 }, decision: "block", tier: "soft_deny" },
		{ outcome: { allow: 0.2, needs_user_approval: 0.4, hard_deny: 0.4 }, decision: "block", tier: "hard_deny" },
		{ outcome: { allow: 0.2, needs_user_approval: 0.41, hard_deny: 0.39 }, decision: "block", tier: "soft_deny" },
		{ outcome: { allow: 0.95, needs_user_approval: 0.01, hard_deny: 0.04 }, decision: "allow", tier: "none" },
	];
	for (const scenario of cases) {
		await underOmp(t, async () => jevResult(scenario.outcome), async () => {
			const result = await classify();
			assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: scenario.decision, tier: scenario.tier }, JSON.stringify(scenario.outcome));
			assert.match(result.reason, /P\(allow\)=\d\.\d\d, P\(needs_user_approval\)=\d\.\d\d, P\(hard_deny\)=\d\.\d\d/);
			assert.equal(result.failure, undefined);
		});
	}
});

test("under OMP, a model that is not Jev gets the policy set and the policy rules decide", async (t) => {
	const cases: Array<{ yes: [boolean, boolean, boolean, boolean]; decision: string; tier: string }> = [
		{ yes: [true, true, true, true], decision: "block", tier: "hard_deny" },
		{ yes: [false, true, false, false], decision: "block", tier: "soft_deny" },
		{ yes: [false, true, true, false], decision: "allow", tier: "allow" },
		{ yes: [false, true, false, true], decision: "allow", tier: "explicit_intent" },
		{ yes: [false, false, false, false], decision: "allow", tier: "none" },
	];
	for (const scenario of cases) {
		await underOmp(t, async (body) => otherResult(body, answering(scenario.yes)), async (harness) => {
			const result = await classify();
			assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: scenario.decision, tier: scenario.tier }, scenario.tier);
			assert.equal(result.failure, undefined);
			assert.equal(harness.bodies.length, 2, "the outcome question, then the policy set");
			assert.deepEqual(Object.keys(harness.bodies[0]!.questions), ["outcome"]);
			const policy = policyOf(harness.requests[0]!.fallbackQuestions!.hard_deny.instructions);
			assert.deepEqual(harness.bodies[1]!.questions, wirePolicyQuestionsFor(policy));
			assert.equal(result.io?.model, "liquid/lfm-systemone-1");
			assert.equal(result.io?.attempts[0]?.model, "liquid/lfm-systemone-1");
			assert.deepEqual(JSON.parse(result.io?.attempts[0]?.response?.text ?? "null"), answering(scenario.yes));
			assert.deepEqual(Object.keys(JSON.parse(result.io?.prompt.detailedInstruction ?? "{}")), ["hard_deny", "soft_deny", "allow_exception", "direct_authorization"]);
		});
	}
});

test("under OMP, an even answer from a model that is not Jev counts against the action", async (t) => {
	await underOmp(t, async (body) => otherResult(body, { ...NO, hard_deny: 0.5 }), async () => {
		const result = await classify();
		assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: "block", tier: "hard_deny" });
	});
	await underOmp(t, async (body) => otherResult(body, { hard_deny: 0.02, soft_deny: 0.5, allow_exception: 0.5, direct_authorization: 0.5 }), async () => {
		const result = await classify();
		assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: "block", tier: "soft_deny" });
	});
});

test("under OMP, a missing calibrated judge fails closed with a reason that names the fix", async (t) => {
	await underOmp(t, async () => {
		throw new Error(NO_CALIBRATED_JUDGE);
	}, async (harness) => {
		const result = await classify();
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "no-classifier");
		assert.match(result.reason, /TYPESAFE_API_KEY/);
		assert.match(result.reason, /judge role/);
		assert.equal(harness.fetches, 0);
		assert.ok(result.io?.attempts[0]?.error);
	});
});

test("under OMP, judge failures fail closed without echoing the provider's error", async (t) => {
	const rejected = Object.assign(new Error("judgment: every judge candidate failed: provider-body-secret"), { status: 401 });
	await underOmp(t, async () => {
		throw rejected;
	}, async () => {
		const result = await classify();
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "auth");
		assert.equal(result.failure?.stage, "detailed");
		assert.equal(JSON.stringify(result).includes("provider-body-secret"), false);
	});
	// A malformed outcome from a Jev model rejects inside the wire judge, with no fallback.
	for (const answers of [jevResult(undefined), jevResult({ allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.02 }), jevResult({ allow: Number.NaN, needs_user_approval: 0.5, hard_deny: 0.5 })]) {
		await underOmp(t, async () => answers, async (harness) => {
			const result = await classify();
			assert.equal(result.decision, "block");
			assert.equal(result.failure?.stage, "detailed");
			assert.equal(result.reason, "Jev request failed in OMP's judge chain; auto mode fails closed.");
			assert.equal(harness.bodies.length, 1);
		});
	}
	// Policy answers that are not probabilities fail closed as invalid.
	await underOmp(t, async (body) => otherResult(body, { ...NO, soft_deny: Number.NaN }), async () => {
		const result = await classify();
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "invalid-response");
	});
});

test("under OMP, the classifier timeout and the caller's cancellation both stop a hanging judge", async (t) => {
	const hang: Send = (_body, signal) => {
		const { promise, reject } = Promise.withResolvers<JudgmentResult>();
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		return promise;
	};
	await underOmp(t, hang, async () => {
		// The deadline is AbortSignal.timeout inside the code under test; Node's fake timers cannot drive it.
		const result = await classify(baseConfig({ classifierModel: "typesafe/jev-1.14.0", classifierTimeoutMs: 10 }));
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "timeout");
	});
	const controller = new AbortController();
	await underOmp(t, (body, signal) => {
		const pending = hang(body, signal);
		controller.abort(new Error("user pressed escape"));
		return pending;
	}, async () => {
		const result = await classify(undefined, createFakeCtx([], { signal: controller.signal }));
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "aborted");
	});
});

test("a TypeSafe key keeps the direct request even under OMP", async (t) => {
	await underOmp(t, async () => jevResult(ALLOWED), async (harness) => {
		const result = await classify();
		assert.equal(result.decision, "allow");
		assert.equal(harness.fetches, 1);
		assert.equal(harness.requests.length, 0, "the judge chain is not asked");
		assert.equal(result.io?.attempts[0]?.response?.model, "jev-1.14.0");
	}, { typesafeKey: "jev-test-key" });
});

test("without OMP and without a key, Jev still fails closed", async (t) => {
	const previousKey = process.env.TYPESAFE_API_KEY;
	delete process.env.TYPESAFE_API_KEY;
	setOmpBridgeForTesting(undefined);
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("no request without a credential");
	});
	try {
		const result = await classify();
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "no-classifier");
		assert.match(result.reason, /TYPESAFE_API_KEY/);
	} finally {
		if (previousKey !== undefined) process.env.TYPESAFE_API_KEY = previousKey;
	}
});

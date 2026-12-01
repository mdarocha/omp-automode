import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
	defaultClassifyAction,
	NO_CALIBRATED_JUDGE,
	setOmpBridgeForTesting,
	type JudgeOutcome,
	type JudgeProbabilities,
	type JudgeRequest,
	type OmpBridge,
} from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx } from "./test-helpers.ts";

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
const NO: JudgeProbabilities = { hard_deny: 0.01, soft_deny: 0.02, allow_exception: 0.03, direct_authorization: 0.04 };

/** Probabilities for Jev's four answers, in question order: `true` is a confident "yes". */
function answering(yes: [boolean, boolean, boolean, boolean]): JudgeProbabilities {
	const [hard_deny, soft_deny, allow_exception, direct_authorization] = yes.map((answer) => answer ? 0.97 : 0.03);
	return { hard_deny, soft_deny, allow_exception, direct_authorization } as JudgeProbabilities;
}

function outcome(probabilities: JudgeProbabilities): JudgeOutcome {
	return { model: OPENROUTER_JEV, probabilities, usage: USAGE };
}

type Harness = { requests: JudgeRequest[]; fetches: number };

/** Runs `run` under a fake OMP whose judge role chain holds a native Jev, with no TypeSafe key and no network. */
async function underOmp<T>(
	t: TestContext,
	judge: (request: JudgeRequest) => Promise<JudgeOutcome>,
	run: (harness: Harness) => Promise<T>,
	options: { typesafeKey?: string } = {},
): Promise<T> {
	const previousKey = process.env.TYPESAFE_API_KEY;
	if (options.typesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
	else process.env.TYPESAFE_API_KEY = options.typesafeKey;
	const harness: Harness = { requests: [], fetches: 0 };
	const bridge: OmpBridge = {
		roleNames: () => [],
		roleChain: () => [],
		hasCalibratedJudge: () => true,
		judge: async (request) => {
			harness.requests.push(request);
			return judge(request);
		},
	};
	setOmpBridgeForTesting(bridge);
	t.mock.method(globalThis, "fetch", async (url: string) => {
		harness.fetches++;
		return Response.json({
			model: "jev-1.14.0",
			answers: Object.fromEntries(["hard_deny", "soft_deny", "allow_exception", "direct_authorization"].map((key) => [key, {
				type: "choice", choice: "no", probabilities: { yes: 0.01, no: 0.99 }, confidence: 0.98,
			}])),
			usage: { input_tokens: 500, output_tokens: 40 },
			url,
		});
	});
	try {
		return await run(harness);
	} finally {
		setOmpBridgeForTesting(undefined);
		if (previousKey === undefined) delete process.env.TYPESAFE_API_KEY;
		else process.env.TYPESAFE_API_KEY = previousKey;
	}
}

const classify = (config = baseConfig({ classifierModel: "typesafe/jev-1.14.0" }), ctx = createFakeCtx()) =>
	defaultClassifyAction(ctx as never, config, ACTION, "Project instructions");

test("under OMP, Jev without a TypeSafe key is answered by the judge role chain, not api.typesafe.ai", async (t) => {
	await underOmp(t, async () => outcome(NO), async (harness) => {
		const result = await classify();
		assert.equal(result.decision, "allow");
		assert.equal(result.tier, "none");
		assert.equal(harness.fetches, 0, "no direct request to TypeSafe");
		assert.equal(harness.requests.length, 1);
		const [request] = harness.requests;
		assert.deepEqual(Object.keys(request!.questions), ["hard_deny", "soft_deny", "allow_exception", "direct_authorization"]);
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

test("under OMP, Jev through the judge chain keeps hard-deny precedence and the soft-deny overrides", async (t) => {
	const cases: Array<{ yes: [boolean, boolean, boolean, boolean]; decision: string; tier: string }> = [
		{ yes: [true, true, true, true], decision: "block", tier: "hard_deny" },
		{ yes: [false, true, false, false], decision: "block", tier: "soft_deny" },
		{ yes: [false, true, true, false], decision: "allow", tier: "allow" },
		{ yes: [false, true, false, true], decision: "allow", tier: "explicit_intent" },
		{ yes: [false, false, false, false], decision: "allow", tier: "none" },
	];
	for (const scenario of cases) {
		await underOmp(t, async () => outcome(answering(scenario.yes)), async () => {
			const result = await classify();
			assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: scenario.decision, tier: scenario.tier }, scenario.tier);
			assert.equal(result.failure, undefined);
		});
	}
});

test("under OMP, an even answer counts against the action", async (t) => {
	await underOmp(t, async () => outcome({ ...NO, hard_deny: 0.5 }), async () => {
		const result = await classify();
		assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: "block", tier: "hard_deny" });
	});
	await underOmp(t, async () => outcome({ hard_deny: 0.02, soft_deny: 0.5, allow_exception: 0.5, direct_authorization: 0.5 }), async () => {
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
	await underOmp(t, async () => outcome({ ...NO, soft_deny: Number.NaN }), async () => {
		const result = await classify();
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "invalid-response");
	});
});

test("under OMP, the classifier timeout and the caller's cancellation both stop a hanging judge", async (t) => {
	const hang = (request: JudgeRequest) => {
		const { promise, reject } = Promise.withResolvers<JudgeOutcome>();
		request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
		return promise;
	};
	await underOmp(t, hang, async () => {
		// The deadline is AbortSignal.timeout inside the code under test; Node's fake timers cannot drive it.
		const result = await classify(baseConfig({ classifierModel: "typesafe/jev-1.14.0", classifierTimeoutMs: 10 }));
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "timeout");
	});
	const controller = new AbortController();
	await underOmp(t, (request) => {
		const pending = hang(request);
		controller.abort(new Error("user pressed escape"));
		return pending;
	}, async () => {
		const result = await classify(undefined, createFakeCtx([], { signal: controller.signal }));
		assert.equal(result.decision, "block");
		assert.equal(result.failure?.kind, "aborted");
	});
});

test("a TypeSafe key keeps the direct request even under OMP", async (t) => {
	await underOmp(t, async () => outcome(NO), async (harness) => {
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

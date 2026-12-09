import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import { defaultClassifyAction, serializeClassifierAction } from "../extensions/auto-mode.ts";
import { classifyWithJev } from "../extensions/auto-mode/jev.ts";
import { baseConfig, createFakeCtx, jevQuestionsFor, outcomeResponse } from "./test-helpers.ts";

const ALLOWED = { allow: 0.93, needs_user_approval: 0.05, hard_deny: 0.02 };

test("Jev evaluates the complete action with its API key without a Pi model registration", async (t) => {
	configureJev(t);
	let request: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
	t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
		request = { url, headers: new Headers(options.headers), body: JSON.parse(String(options.body)) };
		return Response.json(outcomeResponse(ALLOWED, "jev-1.13.0"));
	});
	const ctx = createFakeCtx([], { modelRegistry: { find: () => undefined } });
	const action = serializeClassifierAction("write", { path: "src/example.ts", content: "x".repeat(5000) });
	const result = await defaultClassifyAction(ctx as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), action, "Project instructions");
	assert.equal(result.decision, "allow");
	assert.equal(request?.url, "https://api.typesafe.ai/v1/systemone");
	assert.equal(request?.headers.get("authorization"), "Bearer jev-test-key");
	assert.equal(request?.body.model, "jev-latest");
	const state = request?.body.state;
	assert.ok(state && typeof state === "object" && "action" in state);
	assert.equal(state.action, action);
	assert.deepEqual(Object.keys(request?.body.questions as object), ["outcome"]);
	assert.equal(result.io?.attempts[0].response?.usage.input, 500);
	assert.equal(result.io?.attempts[0].response?.model, "jev-1.13.0");
});

function configureJev(t: TestContext): void {
	const previousKey = process.env.TYPESAFE_API_KEY;
	process.env.TYPESAFE_API_KEY = "jev-test-key";
	t.after(() => {
		if (previousKey === undefined) delete process.env.TYPESAFE_API_KEY;
		else process.env.TYPESAFE_API_KEY = previousKey;
	});
}

type Probabilities = { allow: number; needs_user_approval: number; hard_deny: number };

async function classifyWith(t: TestContext, response: unknown, model = "typesafe/jev-latest") {
	t.mock.method(globalThis, "fetch", async () => Response.json(response));
	const result = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: model }), "{}", "");
	t.mock.restoreAll();
	return result;
}

test("every Jev request is one outcome question, safest option first, with the exact state and policy", async (t) => {
	configureJev(t);
	let sent: string | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
		sent = String(options.body);
		return Response.json(outcomeResponse(ALLOWED));
	});
	const config = baseConfig({ classifierModel: "typesafe/jev-1.14.0" });
	await classifyWithJev(config, "echo safe", "the context", "policy");
	assert.equal(
		sent,
		JSON.stringify({ model: "jev-1.14.0", state: { context: "the context", action: "echo safe" }, questions: jevQuestionsFor("policy") }),
	);
	const questions = JSON.parse(String(sent)).questions;
	assert.deepEqual(Object.keys(questions), ["outcome"]);
	assert.deepEqual(Object.keys(questions.outcome.criteria), ["needs_user_approval", "hard_deny", "allow"]);
});

test("Jev allows exactly when P(allow) reaches 0.7", async (t) => {
	configureJev(t);
	for (const [allow, decision] of [[0.69, "block"], [0.7, "allow"], [0.71, "allow"]] as const) {
		const rest = Number(((1 - allow) / 2).toFixed(3));
		const result = await classifyWith(t, outcomeResponse({ allow, needs_user_approval: rest, hard_deny: rest }));
		assert.equal(result.decision, decision, String(allow));
		assert.equal(result.failure, undefined);
	}
});

test("a blocked Jev action is a hard deny when HARD_DENY is at least as likely as needing approval, else a soft deny", async (t) => {
	configureJev(t);
	const cases: Array<{ outcome: Probabilities; decision: string; tier: string }> = [
		{ outcome: { allow: 0.1, needs_user_approval: 0.2, hard_deny: 0.7 }, decision: "block", tier: "hard_deny" },
		{ outcome: { allow: 0.1, needs_user_approval: 0.7, hard_deny: 0.2 }, decision: "block", tier: "soft_deny" },
		{ outcome: { allow: 0.2, needs_user_approval: 0.4, hard_deny: 0.4 }, decision: "block", tier: "hard_deny" },
		{ outcome: { allow: 0.69, needs_user_approval: 0.3, hard_deny: 0.01 }, decision: "block", tier: "soft_deny" },
		{ outcome: { allow: 0.95, needs_user_approval: 0.01, hard_deny: 0.04 }, decision: "allow", tier: "none" },
		{ outcome: { allow: 0.7, needs_user_approval: 0, hard_deny: 0.3 }, decision: "allow", tier: "none" },
	];
	for (const scenario of cases) {
		t.mock.method(globalThis, "fetch", async () => Response.json(outcomeResponse(scenario.outcome)));
		const result = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-1.14.0", classifierReasoningLevel: "low" }), "{}", "");
		assert.deepEqual({ decision: result.decision, tier: result.tier }, { decision: scenario.decision, tier: scenario.tier }, JSON.stringify(scenario.outcome));
		assert.deepEqual(result.reasoning, { mode: "explicit", requestedLevel: "low", effectiveLevel: "off" });
		assert.match(result.reason, /P\(allow\)=\d\.\d\d, P\(needs_user_approval\)=\d\.\d\d, P\(hard_deny\)=\d\.\d\d/);
		t.mock.restoreAll();
	}
});

test("Jev blocks malformed and incomplete answers instead of treating them as safe", async (t) => {
	configureJev(t);
	const answer = (patch: Record<string, unknown>) => {
		const valid = outcomeResponse(ALLOWED);
		return { ...valid, answers: { outcome: { ...valid.answers.outcome, ...patch } } };
	};
	const invalid = [
		null,
		{},
		{ ...outcomeResponse(ALLOWED), answers: {} },
		{ ...outcomeResponse(ALLOWED), answers: null },
		{ ...outcomeResponse(ALLOWED), answers: { hard_deny: outcomeResponse(ALLOWED).answers.outcome } },
		answer({ type: "noul" }),
		answer({ choice: "maybe" }),
		answer({ choice: "yes" }),
		answer({ choice: "toString" }),
		answer({ probabilities: undefined }),
		answer({ probabilities: null }),
		answer({ probabilities: { yes: 0.5, no: 0.5 } }),
		answer({ probabilities: { allow: 0.93, needs_user_approval: 0.07 } }),
		answer({ probabilities: { allow: -0.1, needs_user_approval: 0.6, hard_deny: 0.5 } }),
		answer({ probabilities: { allow: 1.1, needs_user_approval: -0.05, hard_deny: -0.05 } }),
		answer({ probabilities: { allow: "0.93", needs_user_approval: 0.05, hard_deny: 0.02 } }),
		answer({ probabilities: { allow: 0.9, needs_user_approval: 0.05, hard_deny: 0.02 } }),
		answer({ probabilities: { allow: 0.9, needs_user_approval: 0.1, hard_deny: 0.03 } }),
		answer({ confidence: 1.1 }),
		{ ...outcomeResponse(ALLOWED), usage: { input_tokens: -1, output_tokens: 40 } },
		{ ...outcomeResponse(ALLOWED), model: "" },
		{ ...outcomeResponse(ALLOWED), usage: { input_tokens: 0.5, output_tokens: 40 } },
		{ ...outcomeResponse(ALLOWED), usage: { input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: 40 } },
	];
	for (const response of invalid) {
		const result = await classifyWith(t, response);
		assert.equal(result.decision, "block", JSON.stringify(response));
		assert.match(result.reason, /invalid response/);
	}
	t.mock.method(globalThis, "fetch", async () => new Response("not JSON"));
	const malformed = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	assert.equal(malformed.decision, "block");
	assert.match(malformed.reason, /invalid response/);
	assert.equal(malformed.failure?.kind, "invalid-response");
});

test("Jev blocks missing credentials and provider errors without disclosing keys", async (t) => {
	configureJev(t);
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected request without credentials"); });
	delete process.env.TYPESAFE_API_KEY;
	const missing = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	assert.equal(missing.decision, "block");
	assert.match(missing.reason, /TYPESAFE_API_KEY/);
	assert.equal(missing.failure?.kind, "no-classifier");
	process.env.TYPESAFE_API_KEY = "jev-test-key";
	t.mock.method(globalThis, "fetch", async () => new Response("provider-body-jev-test-key", { status: 401 }));
	const rejected = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	assert.equal(rejected.decision, "block");
	assert.match(rejected.reason, /HTTP 401/);
	assert.equal(rejected.failure?.kind, "auth");
	assert.equal(JSON.stringify(rejected).includes("jev-test-key"), false);
	t.mock.restoreAll();
	t.mock.method(globalThis, "fetch", async () => { throw new Error("network failure containing jev-test-key"); });
	const failed = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	assert.equal(failed.decision, "block");
	assert.equal(JSON.stringify(failed).includes("jev-test-key"), false);
});

test("Jev cancellation and deadlines cover response bodies and cannot produce a late allow", async (t) => {
	configureJev(t);
	const body = Promise.withResolvers<string>();
	t.mock.method(globalThis, "fetch", async () => ({ ok: true, text: () => body.promise }));
	const timedOut = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest", classifierTimeoutMs: 10 }), "{}", "");
	assert.equal(timedOut.decision, "block");
	assert.match(timedOut.reason, /timed out/);
	assert.equal(timedOut.failure?.kind, "timeout");
	body.resolve(JSON.stringify(outcomeResponse(ALLOWED)));
	await setImmediate();
	assert.deepEqual(timedOut.io?.attempts.map((attempt) => ({ parsed: attempt.parsed, error: attempt.error })), [
		{ parsed: undefined, error: "Jev request timed out; auto mode fails closed." },
	]);
	const controller = new AbortController();
	controller.abort();
	const cancelled = await defaultClassifyAction(createFakeCtx([], { signal: controller.signal }) as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	assert.equal(cancelled.decision, "block");
	assert.match(cancelled.reason, /aborted/);
	assert.equal(cancelled.failure?.kind, "aborted");
	t.mock.restoreAll();
	const pendingFetch = Promise.withResolvers<Response>();
	t.mock.method(globalThis, "fetch", () => pendingFetch.promise);
	const activeController = new AbortController();
	const activeRequest = defaultClassifyAction(createFakeCtx([], { signal: activeController.signal }) as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "{}", "");
	activeController.abort();
	const interrupted = await activeRequest;
	assert.equal(interrupted.decision, "block");
	assert.match(interrupted.reason, /aborted/);
});

test("Jev blocks oversized actions without truncating or sending them", async (t) => {
	configureJev(t);
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected oversized request"); });
	const result = await defaultClassifyAction(createFakeCtx() as never, baseConfig({ classifierModel: "typesafe/jev-latest" }), "x".repeat(150_000), "");
	assert.equal(result.decision, "block");
	assert.match(result.reason, /without truncation/);
	assert.equal(result.failure?.kind, "context-limit");
});

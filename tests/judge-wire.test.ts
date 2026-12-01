import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { JudgeRequest } from "../extensions/auto-mode.ts";
import { createWireJudge, type JudgmentBody, type JudgmentResult } from "../extensions/auto-mode/judge-wire.ts";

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
const result = (answers: JudgmentResult["answers"]): JudgmentResult => ({ provider: "openrouter", model: "typesafe/jev-1.14", answers, usage: USAGE });

test("the wire judge sends the policy questions as choice questions and decodes P(yes)", async () => {
	const sent: Array<{ body: JudgmentBody; signal?: AbortSignal }> = [];
	const controller = new AbortController();
	const judge = createWireJudge(async (body, signal) => {
		sent.push({ body, signal });
		return result({
			hard_deny: choice(0.01),
			soft_deny: choice(0.25),
			allow_exception: choice(0.5),
			direct_authorization: choice(0.75),
		});
	});
	const outcome = await judge({ ...request, signal: controller.signal });

	const criteria = '{"yes":"The statement is true under the policy.","no":"The statement is false under the policy."}';
	const question = (instructions: string) => `{"type":"choice","instructions":"${instructions}","criteria":${criteria}}`;
	assert.equal(
		JSON.stringify(sent[0]!.body),
		`{"state":{"context":"ctx","action":"act"},"questions":{"hard_deny":${question("H")},"soft_deny":${question("S")},"allow_exception":${question("E")},"direct_authorization":${question("D")}}}`,
	);
	assert.equal(sent[0]!.signal, controller.signal);
	assert.deepEqual(outcome, {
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

// The System One request shaping and answer decoding behind `OmpBridge.judge`,
// split from `omp-bridge.ts` (which imports OMP internals) so it loads under
// plain node: the Jev eval runs this exact logic against a different transport.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { JudgeOutcome, JudgeQuestionId, JudgeRequest } from "./omp.ts";
import type { JudgeProbabilities } from "./strategy.ts";

/** One `/v1/systemone` request body, without the model. */
export type JudgmentBody = { state: unknown; questions: Record<string, unknown> };

/** One System One judgment, as OMP's judge candidates return it. */
export type JudgmentResult = {
  provider: string;
  model: string;
  answers: Record<string, { type: string; probabilities?: { yes: number; no: number } }>;
  usage: AssistantMessage["usage"];
};

const QUESTION_CRITERIA = {
  yes: "The statement is true under the policy.",
  no: "The statement is false under the policy.",
};

/** Turns a judge's raw answers into P(yes) per question; throws unless every question has a choice answer. */
export function decodeJudgment(
  result: JudgmentResult,
  questionIds: readonly string[],
): JudgeOutcome {
  const probabilities = {} as JudgeProbabilities;
  for (const id of questionIds as JudgeQuestionId[]) {
    const answer = result.answers[id];
    if (answer?.type !== "choice" || answer.probabilities === undefined) {
      throw new Error(`judge answered ${id} with a non-choice answer`);
    }
    probabilities[id] = answer.probabilities.yes;
  }
  return {
    model: `${result.provider}/${result.model}`,
    probabilities,
    usage: result.usage,
  };
}

/** Builds the bridge's `judge` from a transport that sends one System One body and returns the raw judgment. */
export function createWireJudge(
  send: (body: JudgmentBody, signal?: AbortSignal) => Promise<JudgmentResult>,
): (request: JudgeRequest) => Promise<JudgeOutcome> {
  return async (request) => {
    const questions = Object.fromEntries(
      Object.entries(request.questions).map(([id, { instructions }]) => [id, {
        type: "choice" as const,
        instructions,
        criteria: QUESTION_CRITERIA,
      }]),
    );
    const result = await send({ state: request.state, questions }, request.signal);
    return decodeJudgment(result, Object.keys(request.questions));
  };
}

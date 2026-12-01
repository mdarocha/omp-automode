// The System One request shaping and answer decoding behind `OmpBridge.judge`,
// split from `omp-bridge.ts` (which imports OMP internals) so it loads under
// plain node: the Jev eval runs this exact logic against a different transport.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isJevModel, type JevQuestions, parseOutcome } from "./jev.ts";
import type { JudgeOutcome, JudgeQuestionId, JudgeRequest, OmpBridge } from "./omp.ts";
import type { OutcomeProbabilities } from "./strategy.ts";

/** One `/v1/systemone` request body, without the model. */
export type JudgmentBody = { state: unknown; questions: Record<string, unknown> };

/** One System One judgment, as OMP's judge candidates return it. */
export type JudgmentResult = {
  provider: string;
  model: string;
  answers: Record<string, { type: string; probabilities?: Record<string, number> }>;
  usage: AssistantMessage["usage"];
};

/** The four yes/no policy questions, which every System One model that is not Jev answers. */
export type PolicyQuestions = Record<JudgeQuestionId, { instructions: string }>;

/**
 * A judge request over either question set. OMP's `JudgeRequest` only knows the
 * policy set; the bridge forwards the request to `createWireJudge` unchanged.
 */
export type WireRequest = Omit<JudgeRequest, "questions"> & {
  questions: JevQuestions | PolicyQuestions;
  /** Sent once, in place of `questions`, when the model that answered is not a Jev model. */
  fallbackQuestions?: PolicyQuestions;
};

/** A judge's answer: the policy set's P(yes) per question, or the Jev set's probability per outcome. */
export type WireOutcome =
  | (JudgeOutcome & { set: "policy" })
  | { set: "jev"; model: string; outcome: OutcomeProbabilities; usage: JudgeOutcome["usage"] };

const QUESTION_CRITERIA = {
  yes: "The statement is true under the policy.",
  no: "The statement is false under the policy.",
};

const OUTCOME_ID: keyof JevQuestions = "outcome";

/** Turns a judge's raw answers into a `WireOutcome`; throws unless every question has a valid choice answer. */
export function decodeJudgment(
  result: JudgmentResult,
  questionIds: readonly string[],
): WireOutcome {
  const model = `${result.provider}/${result.model}`;
  if (questionIds.length === 1 && questionIds[0] === OUTCOME_ID) {
    const answer = result.answers[OUTCOME_ID];
    if (answer?.type !== "choice" || answer.probabilities === undefined) {
      throw new Error("judge answered outcome with a non-choice answer");
    }
    const outcome = parseOutcome(answer.probabilities);
    if (outcome === undefined) {
      throw new Error("judge answered outcome with invalid probabilities");
    }
    return { set: "jev", model, outcome, usage: result.usage };
  }
  const probabilities = {} as JudgeOutcome["probabilities"];
  for (const id of questionIds as JudgeQuestionId[]) {
    const answer = result.answers[id];
    if (answer?.type !== "choice" || answer.probabilities === undefined) {
      throw new Error(`judge answered ${id} with a non-choice answer`);
    }
    probabilities[id] = answer.probabilities.yes;
  }
  return { set: "policy", model, probabilities, usage: result.usage };
}

/** A question with a `type` is already a wire question; one with only `instructions` is a yes/no choice. */
function toWireQuestions(questions: WireRequest["questions"]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [
      id,
      "type" in question
        ? question
        : { type: "choice" as const, instructions: question.instructions, criteria: QUESTION_CRITERIA },
    ]),
  );
}

/**
 * Builds the bridge's `judge` from a transport that sends one System One body and returns the raw judgment.
 *
 * The bridge's `JudgeOutcome` type is the policy set's, so the result is typed
 * as that; `judgeOnWire` reads it back as a `WireOutcome`.
 */
export function createWireJudge(
  send: (body: JudgmentBody, signal?: AbortSignal) => Promise<JudgmentResult>,
): (request: WireRequest) => Promise<JudgeOutcome> {
  return async (request) => {
    const result = await send({ state: request.state, questions: toWireQuestions(request.questions) }, request.signal);
    const { fallbackQuestions } = request;
    // Only Jev is calibrated on the outcome question. Any other model keeps the policy set and its rules.
    if (fallbackQuestions !== undefined && !isJevModel(result.model)) {
      const fallback = await send({ state: request.state, questions: toWireQuestions(fallbackQuestions) }, request.signal);
      return decodeJudgment(fallback, Object.keys(fallbackQuestions)) as JudgeOutcome;
    }
    return decodeJudgment(result, Object.keys(request.questions)) as JudgeOutcome;
  };
}

/** Puts a `WireRequest` to a bridge's `judge` and types the answer as the `WireOutcome` that `createWireJudge` produced. */
export async function judgeOnWire(bridge: Pick<OmpBridge, "judge">, request: WireRequest): Promise<WireOutcome> {
  return (await bridge.judge(request as JudgeRequest)) as WireOutcome;
}

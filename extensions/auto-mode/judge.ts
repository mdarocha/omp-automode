import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifierCacheSessionId } from "./classifier.ts";
import { failureFromThrown } from "./classifier-errors.ts";
import {
  buildJevQuestions,
  JEV_UNAVAILABLE,
  JUDGE_EVIDENCE,
  jevDecision,
  type JevQuestions,
  jevReasoning,
  POLICY_QUESTIONS,
} from "./jev.ts";
import { judgeOnWire, type PolicyQuestions, type WireOutcome } from "./judge-wire.ts";
import type { JudgeQuestionId, OmpBridge } from "./omp.ts";
import {
  type JudgeVerdict,
  judgeVerdict,
  NO_CALIBRATED_JUDGE,
  outcomeDecision,
  outcomeVerdict,
} from "./strategy.ts";
import type {
  ClassificationDecision,
  ClassifierFailure,
  ClassifierIo,
  ClassifierIoAttempt,
  ClassifyResult,
  EffectiveConfig,
} from "./types.ts";

/** The four yes/no policy questions for System One models that are not Jev. */
export function buildJudgeQuestions(systemPrompt: string): PolicyQuestions {
  return Object.fromEntries(
    Object.entries(POLICY_QUESTIONS).map(([id, question]) => [id, {
      instructions: `${systemPrompt}\n\n${JUDGE_EVIDENCE}\n\nQuestion: ${question}`,
    }]),
  ) as PolicyQuestions;
}

export type JudgeStageResult = {
  /** Set only when the judge approved the action. A doubtful or failed judge leaves it unset. */
  approved?: ClassifyResult;
  attempt: ClassifierIoAttempt;
};

function validProbability(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

type JudgeInput = {
  bridge: OmpBridge;
  ctx: ExtensionContext;
  config: EffectiveConfig;
  systemPrompt: string;
  contextText: string;
  action: string;
};

/** The questions a judge call puts: Jev's outcome question, with the policy set for any other model. */
type JudgeQuestions = { jev: JevQuestions; policy: PolicyQuestions };

/** Put the questions to OMP's `judge` role chain, which answers with a calibrated native judge or rejects. */
function askJudge(
  input: JudgeInput,
  questions: JudgeQuestions,
  signal: AbortSignal,
): Promise<WireOutcome> {
  const { ctx } = input;
  return judgeOnWire(input.bridge, {
    registry: ctx.modelRegistry,
    sessionModel: ctx.model,
    sessionId: classifierCacheSessionId(ctx),
    sessionManager: ctx.sessionManager,
    state: { context: input.contextText, action: input.action },
    questions: questions.jev,
    fallbackQuestions: questions.policy,
    signal,
  });
}

/**
 * Ask the OMP judge whether an action is clearly safe. The judge never blocks:
 * a verdict short of approval, an invalid answer, an unavailable judge, or an
 * error all return no approval, and the caller escalates to the classifier.
 */
export async function runJudge(input: JudgeInput): Promise<JudgeStageResult> {
  const { bridge, ctx, config } = input;
  const started = Date.now();
  const failed = (message: string): JudgeStageResult => ({
    attempt: { stage: "judge", attempt: 1, error: message, durationMs: Date.now() - started },
  });
  if (!bridge.judge) {
    return failed("OMP judge is not available");
  }
  const signals = [AbortSignal.timeout(config.classifierTimeoutMs)];
  if (ctx.signal) {
    signals.push(ctx.signal);
  }
  try {
    const outcome = await askJudge(
      input,
      { jev: buildJevQuestions(input.systemPrompt), policy: buildJudgeQuestions(input.systemPrompt) },
      AbortSignal.any(signals),
    );
    let verdict: JudgeVerdict;
    if (outcome.set === "jev") {
      verdict = outcomeVerdict(outcome.outcome, config.judgeConfidence);
    } else if (Object.values(outcome.probabilities).every(validProbability)) {
      verdict = judgeVerdict(outcome.probabilities, config.judgeConfidence);
    } else {
      return failed("judge returned an invalid probability");
    }
    const attempt: ClassifierIoAttempt = {
      stage: "judge",
      attempt: 1,
      model: outcome.model,
      durationMs: Date.now() - started,
      response: {
        stopReason: "stop",
        text: JSON.stringify(outcome.set === "jev" ? outcome.outcome : outcome.probabilities),
        model: outcome.model,
        timestamp: started,
        usage: outcome.usage,
      },
    };
    if (!verdict.allow) {
      return { attempt: { ...attempt, error: `escalated: ${verdict.reason}` } };
    }
    return {
      attempt,
      approved: {
        decision: "allow",
        tier: verdict.tier,
        reason: `Judge ${outcome.model} cleared the action (${verdict.reason}).`,
      },
    };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Classify with Jev through OMP's `judge` role chain, for a session without a
 * TypeSafe key. OMP's own credentials reach Jev, directly or through
 * OpenRouter. The questions and the way their answers combine match the direct
 * request, so unlike the hybrid stage this classifier can block. The chain's
 * first calibrated native judge answers, and the version in `classifierModel`
 * does not pick it: set the `judge` role for that.
 */
export async function classifyWithOmpJudge(input: JudgeInput): Promise<ClassifyResult> {
  const { ctx, config } = input;
  const reasoning = jevReasoning(config);
  const started = Date.now();
  const questions: JudgeQuestions = {
    jev: buildJevQuestions(input.systemPrompt),
    policy: buildJudgeQuestions(input.systemPrompt),
  };
  const logged = (attempt: ClassifierIoAttempt, model: string, asked: object): ClassifierIo => ({
    model,
    reasoning,
    prompt: {
      system: input.systemPrompt,
      context: input.contextText,
      action: input.action,
      fastInstruction: "",
      detailedInstruction: JSON.stringify(asked),
    },
    attempts: [attempt],
    durationMs: Date.now() - started,
  });
  // Reasons stay generic: the provider's error text never reaches the agent.
  const failClosed = (failure: ClassifierFailure, reason: string): ClassifyResult => ({
    decision: "block",
    tier: "none",
    reason,
    reasoning,
    failure: { ...failure, message: reason },
    io: logged({ stage: "detailed", attempt: 1, error: reason, durationMs: Date.now() - started }, config.classifierModel!, questions.jev),
  });

  const deadline = AbortSignal.timeout(config.classifierTimeoutMs);
  let outcome: WireOutcome;
  try {
    outcome = await askJudge(input, questions, ctx.signal ? AbortSignal.any([deadline, ctx.signal]) : deadline);
  } catch (error) {
    if (error instanceof Error && error.message === NO_CALIBRATED_JUDGE) {
      return failClosed({ kind: "no-classifier" }, JEV_UNAVAILABLE);
    }
    if (ctx.signal?.aborted) {
      return failClosed({ kind: "aborted", stage: "detailed" }, "Jev request was aborted; auto mode fails closed.");
    }
    if (deadline.aborted) {
      return failClosed({ kind: "timeout", stage: "detailed" }, "Jev request timed out; auto mode fails closed.");
    }
    return failClosed(
      { ...failureFromThrown(error, undefined), stage: "detailed" },
      "Jev request failed in OMP's judge chain; auto mode fails closed.",
    );
  }
  let parsed: ClassificationDecision;
  let answers: object;
  if (outcome.set === "jev") {
    parsed = outcomeDecision(outcome.outcome);
    answers = outcome.outcome;
  } else {
    const probabilities = outcome.probabilities;
    if (!(Object.keys(POLICY_QUESTIONS) as JudgeQuestionId[]).every((id) => validProbability(probabilities[id]))) {
      return failClosed({ kind: "invalid-response", stage: "detailed" }, "Jev returned an invalid response; auto mode fails closed.");
    }
    // An even answer counts against the action: a tied deny question matches, a tied permitting one does not.
    parsed = jevDecision({
      hardDeny: probabilities.hard_deny >= 0.5,
      softDeny: probabilities.soft_deny >= 0.5,
      allowException: probabilities.allow_exception > 0.5,
      authorized: probabilities.direct_authorization > 0.5,
    });
    answers = probabilities;
  }
  const attempt: ClassifierIoAttempt = {
    stage: "detailed",
    attempt: 1,
    model: outcome.model,
    parsed,
    durationMs: Date.now() - started,
    response: {
      stopReason: "stop",
      text: JSON.stringify(answers),
      model: outcome.model,
      timestamp: started,
      usage: outcome.usage,
    },
  };
  return { ...parsed, reasoning, io: logged(attempt, outcome.model, outcome.set === "jev" ? questions.jev : questions.policy) };
}

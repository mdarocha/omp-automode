import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JudgeProbabilities } from "./strategy.ts";

export type ExtensionModelRegistry = ExtensionContext["modelRegistry"];
export type JudgeQuestionId = keyof JudgeProbabilities;

export type JudgeRequest = {
  registry: ExtensionModelRegistry;
  sessionModel?: Model<any>;
  sessionId?: string;
  /** Lets OMP journal the judge's cost on the session when its manager supports it. */
  sessionManager?: unknown;
  state: { context: string; action: string };
  questions: Record<JudgeQuestionId, { instructions: string }>;
  signal?: AbortSignal;
};

export type JudgeOutcome = {
  /** `provider/id` of the judge model that answered. */
  model: string;
  /** Probability that each question's answer is "yes". */
  probabilities: JudgeProbabilities;
  usage: AssistantMessage["usage"];
};

/** OMP-only capabilities. Absent under Pi, where classifier models are `provider/id` only. */
export type OmpBridge = {
  /**
   * Models for an OMP model role in attempt order: the role's own model and
   * fallback chain first, then the fallbacks that `retry.fallbackChains` sets
   * for that model (an exact `provider/model-id` key, then a `provider/*` key),
   * then OMP's built-in fallbacks. They may sit on other providers.
   */
  roleChain(role: string, registry: ExtensionModelRegistry): Model<any>[];
  /**
   * Answer the four policy questions through OMP's `judge` role chain, using
   * only calibrated native judges (TypeSafe Jev). Chat and on-device
   * candidates are skipped. Rejects when no calibrated candidate can answer.
   */
  judge(request: JudgeRequest): Promise<JudgeOutcome>;
  /**
   * Whether the `judge` role chain holds a calibrated native judge (TypeSafe
   * Jev, direct or through OpenRouter) that OMP has credentials for.
   */
  hasCalibratedJudge(registry: ExtensionModelRegistry): boolean;
  /** Model roles that can serve as the classifier: chat roles plus `judge`, built-in and custom. */
  roleNames(): string[];
  /**
   * OMP's active-work limit for a `tool_call` handler
   * (`extensionHandlers.toolCallTimeoutMs`). A slower handler fails the tool
   * with a host error instead of returning its block.
   */
  toolCallTimeoutMs(): number;
  /** Whether the transcript shows tool calls (`display.toolActivity` other than `hidden`). */
  showsToolActivity(): boolean;
  /** OMP's `ask.timeout` in seconds, which its `ask` tool and `cfg://` approvals use; 0 disables it. */
  askTimeoutSeconds(): number;
  /**
   * Raise OMP's "waiting for input" terminal notification, as its `ask` tool
   * does, unless the user set `ask.notify` to `off`. `body` says who waits.
   * Never throws: a terminal that cannot be notified is not an error.
   */
  notifyAsk(body: string): void;
};

let bridge: OmpBridge | undefined;
let loading: Promise<OmpBridge | undefined> | undefined;
let loadError: string | undefined;

/**
 * Load the OMP bridge once. The bridge statically imports OMP internals, so
 * the import fails under Pi and in unit tests; callers then use the Pi path.
 */
export function loadOmpBridge(): Promise<OmpBridge | undefined> {
  loading ??= import("./omp-bridge.ts").then(
    (module) => (bridge = module.ompBridge),
    (error: unknown) => {
      loadError = error instanceof Error ? error.message : String(error);
      return undefined;
    },
  );
  return loading;
}

/** The loaded bridge, for synchronous callers that ran `loadOmpBridge()` first. */
export function getOmpBridge(): OmpBridge | undefined {
  return bridge;
}

/** Why the bridge is unavailable, when its import failed. */
export function ompBridgeLoadError(): string | undefined {
  return loadError;
}

/** Install a fake bridge (or none) in tests. */
export function setOmpBridgeForTesting(next: OmpBridge | undefined): void {
  bridge = next;
  loading = Promise.resolve(next);
  loadError = undefined;
}

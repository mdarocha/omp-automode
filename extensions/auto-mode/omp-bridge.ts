// Loaded only through `loadOmpBridge()` in `omp.ts`. The static imports below
// exist in OMP and not in Pi, so a failed import means "not running in OMP".
import type { Model } from "@earendil-works/pi-ai";
import {
  resolveModelRoleValue,
  resolveRoleChain,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
  getKnownRoleIds,
  getRoleInfo,
  roleCandidatePool,
} from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
  journalJudgmentUsage,
  kindOf,
  resolveJudge,
} from "@oh-my-pi/pi-coding-agent/judgment";
import {
  findRetryFallbackCandidates,
  formatRetryFallbackSelector,
  getRetryFallbackChains,
  resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { mergeRoleChain, modelChains } from "./fallback-chains.ts";
import { notifyTerminal } from "./omp-notify.ts";
import { createWireJudge, decodeJudgment } from "./judge-wire.ts";
import { JUDGE_ROLE, withCalibratedJudge } from "./strategy.ts";
import type { OmpBridge } from "./omp.ts";

const CHAT_ROLE_SECTION = "chat";
const CHAT_COMPLETION_KIND = "online";
const JUDGE_PURPOSE = "automode";
const TOOL_CALL_TIMEOUT_SETTING = "extensionHandlers.toolCallTimeoutMs";
/** OMP's default handler timeout, which it also uses for an invalid setting value. */
const OMP_TOOL_CALL_TIMEOUT_MS = 30_000;
const ASK_TIMEOUT_SETTING = "ask.timeout";
const ASK_NOTIFY_SETTING = "ask.notify";
const TOOL_ACTIVITY_SETTING = "display.toolActivity";

/**
 * Models that the user's `retry.fallbackChains` add behind `anchor`, in OMP's
 * precedence: the exact `provider/model-id` key, then the `provider/*`
 * wildcard. `resolveRoleChain` applies only the role's own key, so these keys
 * go through the helpers OMP uses for session turns, which also expand a
 * `provider/*` target to the same model id on that provider. Targets that the
 * role's pool lacks are dropped.
 */
function configuredFallbacks(
  anchor: Model<any>,
  pool: Model<any>[],
  registry: unknown,
): Model<any>[] {
  const selector = formatRetryFallbackSelector(anchor);
  const { exact, wildcard } = modelChains(getRetryFallbackChains(settings));
  const models: Model<any>[] = [];
  for (const chains of [exact, wildcard]) {
    const context = {
      chains,
      getModelRole: (role: string) => settings.getModelRole(role),
      modelLookup: registry,
    };
    const key = resolveRetryFallbackChainKey(context, selector, anchor);
    if (key === undefined) continue;
    for (const { raw } of findRetryFallbackCandidates(context, key, selector, anchor)) {
      const { model } = resolveModelRoleValue(raw, pool, { settings });
      if (model) models.push(model);
    }
  }
  return models;
}

export const ompBridge: OmpBridge = {
  roleNames() {
    return getKnownRoleIds(settings).filter((role) =>
      role === JUDGE_ROLE || getRoleInfo(role, settings).section === CHAT_ROLE_SECTION
    );
  },

  roleChain(role, registry) {
    const pool = roleCandidatePool(role, settings, registry);
    const resolved = resolveRoleChain(role, settings, pool);
    // The role's own model anchors the model-oriented keys. A role with no
    // explicit model keeps OMP's built-in chain as it is.
    const anchor = resolved.find(({ explicit }) => explicit)?.model;
    const configured = anchor ? configuredFallbacks(anchor, pool, registry) : [];
    // Judge-role chains also hold native judgment and on-device models. They
    // cannot run the classifier's chat completion with a decision tool.
    const isChat = (model: Model<any>) => kindOf({ model }) === CHAT_COMPLETION_KIND;
    return mergeRoleChain(
      resolved.filter(({ model }) => isChat(model)),
      configured.filter(isChat),
    );
  },

  hasCalibratedJudge(registry) {
    const pool = roleCandidatePool(JUDGE_ROLE, settings, registry);
    return resolveRoleChain(JUDGE_ROLE, settings, pool).some((candidate) =>
      kindOf(candidate) === "native"
    );
  },

  toolCallTimeoutMs() {
    const value = lookup(TOOL_CALL_TIMEOUT_SETTING)?.get(settings);
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : OMP_TOOL_CALL_TIMEOUT_MS;
  },

  showsToolActivity() {
    return lookup(TOOL_ACTIVITY_SETTING)?.get(settings) !== "hidden";
  },

  askTimeoutSeconds() {
    const value = lookup(ASK_TIMEOUT_SETTING)?.get(settings);
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : 0;
  },

  notifyAsk(body) {
    if (lookup(ASK_NOTIFY_SETTING)?.get(settings) === "off") return;
    // The fields of OMP's own `ask` notification.
    void notifyTerminal({
      title: "omp",
      body,
      type: "ask",
      urgency: "normal",
      actions: "focus",
    });
  },

  async judge(request) {
    const judge = resolveJudge({
      settings,
      registry: request.registry,
      sessionModel: request.sessionModel,
      sessionId: request.sessionId,
      purpose: JUDGE_PURPOSE,
      onUsage: journalJudgmentUsage(request.sessionManager),
    });
    // Only a calibrated (native) candidate may approve; see `withCalibratedJudge`.
    return createWireJudge((body, signal) =>
      withCalibratedJudge(judge, async (candidate) => {
        const result = await candidate.judge(body, { signal });
        // Decoding inside the candidate makes a malformed answer fail this
        // candidate, so the chain can try the next one.
        decodeJudgment(result, Object.keys(body.questions));
        return result;
      }, signal)
    )(request);
  },
};

// Loaded only through `loadOmpBridge()` in `omp.ts`. The static imports below
// exist in OMP and not in Pi, so a failed import means "not running in OMP".
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
  getKnownRoleIds,
  getRoleInfo,
  roleCandidatePool,
} from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
  journalJudgmentUsage,
  kindOf,
  resolveJudge,
} from "@oh-my-pi/pi-coding-agent/judgment";
import { createWireJudge, decodeJudgment } from "./judge-wire.ts";
import { JUDGE_ROLE, withCalibratedJudge } from "./strategy.ts";
import type { OmpBridge } from "./omp.ts";

const CHAT_ROLE_SECTION = "chat";
const CHAT_COMPLETION_KIND = "online";
const JUDGE_PURPOSE = "automode";

export const ompBridge: OmpBridge = {
  roleNames() {
    return getKnownRoleIds(settings).filter((role) =>
      role === JUDGE_ROLE || getRoleInfo(role, settings).section === CHAT_ROLE_SECTION
    );
  },

  roleChain(role, registry) {
    const pool = roleCandidatePool(role, settings, registry);
    // Judge-role chains also hold native judgment and on-device models. They
    // cannot run the classifier's chat completion with a decision tool.
    return resolveRoleChain(role, settings, pool)
      .filter((candidate) => kindOf(candidate) === CHAT_COMPLETION_KIND)
      .map(({ model }) => model);
  },

  hasCalibratedJudge(registry) {
    const pool = roleCandidatePool(JUDGE_ROLE, settings, registry);
    return resolveRoleChain(JUDGE_ROLE, settings, pool).some((candidate) =>
      kindOf(candidate) === "native"
    );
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

// Minimal declarations for the OMP modules loaded by `omp-bridge.ts`. OMP
// provides these at runtime; Pi does not, which is why the bridge is imported
// dynamically. Only the surface the bridge uses is declared.

declare module "@oh-my-pi/pi-coding-agent/config/model-resolver" {
  export function resolveRoleChain(
    role: string,
    settings: unknown,
    pool: Array<import("@earendil-works/pi-ai").Model<any>>,
  ): Array<{
    model: import("@earendil-works/pi-ai").Model<any>;
    explicit: boolean;
  }>;
  /** Resolve a role value or selector (`provider/id`, `@role`, with an optional thinking suffix) against `pool`. */
  export function resolveModelRoleValue(
    roleValue: string | undefined,
    pool: Array<import("@earendil-works/pi-ai").Model<any>>,
    options?: { settings?: unknown },
  ): { model?: import("@earendil-works/pi-ai").Model<any> };
}

declare module "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains" {
  /** What OMP reads to pick a fallback chain: the chains, role lookups, and the model registry. */
  type ResolutionContext = {
    chains: Record<string, string[]>;
    getModelRole(role: string): string | undefined;
    modelLookup: unknown;
  };
  /** `retry.fallbackChains` as the session applies it, with `default` copied onto roles without a chain. */
  export function getRetryFallbackChains(settings: unknown): Record<string, string[]>;
  export function formatRetryFallbackSelector(
    model: import("@earendil-works/pi-ai").Model<any>,
    thinkingLevel?: string,
  ): string;
  /** The chain key that owns `currentSelector`: an exact model key, then a provider wildcard, then a role. */
  export function resolveRetryFallbackChainKey(
    context: ResolutionContext,
    currentSelector: string,
    currentModel?: import("@earendil-works/pi-ai").Model<any>,
    roleHint?: string,
  ): string | undefined;
  /** The selectors that follow `currentSelector` in chain `chainKey`, `provider/*` entries already expanded. */
  export function findRetryFallbackCandidates(
    context: ResolutionContext,
    chainKey: string,
    currentSelector: string,
    currentModel?: import("@earendil-works/pi-ai").Model<any>,
  ): Array<{ raw: string }>;
}

declare module "@oh-my-pi/pi-coding-agent/config/model-roles" {
  export function roleCandidatePool(
    role: string,
    settings: unknown,
    registry: unknown,
  ): Array<import("@earendil-works/pi-ai").Model<any>>;
  export function getKnownRoleIds(settings: unknown): string[];
  /** `kind` roles hold non-chat models (image, speech) and the `judge` role. */
  export function getRoleInfo(role: string, settings: unknown): { section: "chat" | "kind" };
}

declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  /** The setting registered under `id`; `get` returns its effective value. */
  export function lookup(id: string): { get(settings: unknown): unknown } | undefined;
}

declare module "@oh-my-pi/pi-coding-agent/config/settings" {
  export const settings: { getModelRole(role: string): string | undefined };
}

declare module "@oh-my-pi/pi-coding-agent/judgment" {
  type JudgeKind = "native" | "local" | "online";
  type JudgmentResult = {
    provider: string;
    model: string;
    answers: Record<string, { type: string; probabilities?: { yes: number; no: number } }>;
    usage: import("@earendil-works/pi-ai").AssistantMessage["usage"];
  };
  interface Judge {
    judge(
      request: { state: unknown; questions: Record<string, unknown> },
      options?: { signal?: AbortSignal },
    ): Promise<JudgmentResult>;
  }
  export function kindOf(candidate: {
    model: import("@earendil-works/pi-ai").Model<any>;
  }): JudgeKind;
  export function journalJudgmentUsage(manager: unknown): ((usage: unknown) => void) | undefined;
  export function resolveJudge(deps: {
    settings: unknown;
    registry: unknown;
    sessionModel?: import("@earendil-works/pi-ai").Model<any>;
    sessionId?: string;
    purpose: string;
    onUsage?: (usage: unknown) => void;
  }): {
    withCandidate<T>(
      run: (judge: Judge, kind: JudgeKind) => Promise<T>,
      options?: { signal?: AbortSignal },
    ): Promise<T>;
  };
}

import { realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  classifierReasoningForConfig,
  defaultClassifyAction,
  serializeClassifierAction,
} from "./classifier.ts";
import { describeClassifierModel } from "./classifier-models.ts";
import {
  createHubEntry,
  globalHubRegistry,
  type HubEntry,
  hubAgentIdentity,
} from "./agent-hub.ts";
import {
  APPROVALS_ENTRY,
  emptyAnswers,
  normalizeScope,
  rememberAnswer,
  type RememberedAnswers,
  restoreAnswers,
  sanitizeScope,
  snapshotAnswers,
} from "./approvals.ts";
import {
  agentIdOf,
  approveSessionLabel,
  askDialogMessage,
  askDialogTitle,
  askDeadlineMs,
  askReason,
  type AskTimeout,
  findAskingAncestor,
  headlessAskNote,
  registerAskSession,
  releaseAskSession,
  type SessionRecord,
  SOFT_DENY_ALLOW_ONCE,
  SOFT_DENY_ALLOW_SESSION,
  SOFT_DENY_DENY,
  softDenyDialogMessage,
  softDenyDialogTitle,
  timedOutPhrase,
} from "./ask-forwarding.ts";
import {
  classifierCooldowns,
  HOST_TIMEOUT_RESERVE_MS,
} from "./classifier-fallback.ts";
import {
  actionDetails,
  type ApprovalAnswer,
  type ApprovalPrompt,
  approvalPrompt,
} from "./approval-prompt.ts";
import { type HeldCall, HeldCalls } from "./held-calls.ts";
import {
  analyzeBash,
  type BashAnalysis,
  literalCommandNames,
  singleSimpleCommandName,
} from "./bash.ts";
import {
  embeddedNote,
  evalClassifierHints,
  evalHardDeny,
  matchesAllowedEvalPatterns,
  permissionTargets,
  prepareEvalChecks,
  type EvalChecks,
} from "./eval-checks.ts";
import {
  AUTO_MODE_GUIDANCE,
  DEFAULT_ALLOW,
  DEFAULT_DENIED_PATHS,
  DEFAULT_HARD_DENY,
  defaultEnvironment,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_SOFT_DENY,
  EVAL_TOOL,
  PATH_BEARING_TOOLS,
  MAX_TRACKED_BASH_CALLS,
  NON_MUTATING_OMP_TOOLS,
  READ_ONLY_TOOLS,
  TOOL_COMMAND_CALL_ID,
} from "./constants.ts";
import {
  type GlobalConfigPreparation,
  loadEffectiveConfigWithDiagnostics,
  prepareGlobalConfig,
  writeGlobalSetting,
} from "./config.ts";
import { deterministicHardDeny } from "./hard-deny.ts";
import {
  resolveConfigLocations,
  selectLegacyGlobalConfigPath,
} from "./locations.ts";
import {
  createLogger,
  decisionStage,
  newDecisionId,
  resolveLogPath,
  type Logger,
} from "./log.ts";
import { loadOmpBridge } from "./omp.ts";
import { automodeCompletions, type ModelChoice } from "./command-completions.ts";
import { formatModelSpec, ROLE_SELECTOR_PREFIX } from "./model.ts";
import { jevAvailable, jevSelectorChoices } from "./model-selector.ts";
import {
  chooseClassifierModel,
  validateClassifierSelection,
} from "./model-choice.ts";
import {
  describeSavedSetting,
  describeSettingsWithoutUi,
  runSettingsMenu,
  SETTING_LABELS,
  type SettingsMenuHost,
  type SettingsSnapshot,
} from "./settings-menu.ts";
import {
  matchesAllowedToolPatterns,
  matchesDeniedPath,
  matchesToolPattern,
  matchingBashCommandText,
  recursiveSearchMayReachDeniedPath,
} from "./permissions.ts";
import { analyzeReadOnlyBash, readOnlyBashPolicy } from "./read-only-bash.ts";
import { isInsideReadOnlyRoot, isPlainFilePath } from "./read-only-roots.ts";
import {
  describeActiveControls,
  extractInputPath,
  isInside,
  isProtectedPath,
  isSafetyControlPath,
  registerOmpAgentDir,
  resolvePathForPolicy,
  resolveToolInputPath,
  resolveToolInputPaths,
} from "./paths.ts";
import {
  claimsForToolCall,
  confirmCreations,
  MAX_PENDING_CREATIONS,
  type PendingCreation,
  recordCreatedPaths,
  snapshotCreations,
} from "./provenance.ts";
import {
  actionSummary,
  agentIdentity,
  enabledSource,
  formatDenials,
  initialState,
  type PersistedState,
  pushClassifierError,
  pushDenial,
  restoreState,
  STATE_ENTRY,
  statusIcon,
  statusLine,
  type StatusTheme,
  statusText,
} from "./state.ts";
import { deniedGrepResultFiles, narrowGrepSearch } from "./search-scope.ts";
import { gateUrlSchemePath } from "./url-schemes.ts";
import {
  type EnabledOverride,
  registerSession,
  type SessionRegistration,
} from "./session-tree.ts";
import {
  ASK_ANSWER_ENTRY,
  askAnswersFromDetails,
  loadedContextFromSystemPromptOptions,
} from "./transcript.ts";
import type {
  AgentIdentity,
  AutoModeState,
  ClassifierFailure,
  ClassifierReasoningLog,
  ClassifierStage,
  ClassifyAction,
  ClassifyResult,
  ConfigLoadResult,
  DecisionKind,
  DenialRecord,
  EffectiveConfig,
  SettingUpdate,
} from "./types.ts";
import { safeJson, truncateMiddle, wasTruncated } from "./utils.ts";

const INSPECT_TOOL = "automode_inspect";
const INSPECTION_ALLOW_REASON = "Extension-owned read-only inspection tool";
/** A reason may already end its sentence; the unavailable notice adds its own. */
const TRAILING_PERIODS = /\.+$/;
const INSPECTION_ACTIONS = ["status", "config", "defaults", "denials"] as const;
type InspectionAction = (typeof INSPECTION_ACTIONS)[number];

function matchedCommandSummary(command: string | undefined): string | undefined {
  return command ? truncateMiddle(command, 500) : undefined;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const EXTENSION_PATH = canonicalPath(fileURLToPath(import.meta.url));
const EXTENSION_ENTRY_PATH = canonicalPath(
  resolve(dirname(EXTENSION_PATH), "../auto-mode.ts"),
);

export function modelVisibleConfigDiagnostics(
  diagnostics: string[],
): string[] {
  return diagnostics.map((diagnostic) =>
    diagnostic.replace(
      /invalid JSON \([\s\S]*\)$/,
      "invalid JSON (parser details omitted from model-visible output)",
    )
  );
}

/**
 * Append the auto-mode guidance to a system prompt, or return `undefined` when
 * the prompt already carries it. Pi passes one string; OMP passes an array of
 * blocks and takes the same shape back. A `/tan` clone starts from its
 * parent's already-extended prompt, so the guidance must not be added twice.
 */
export function withAutoModeGuidance(
  systemPrompt: string | readonly string[],
): string | string[] | undefined {
  if (typeof systemPrompt === "string") {
    return systemPrompt.includes(AUTO_MODE_GUIDANCE)
      ? undefined
      : `${systemPrompt}\n\n${AUTO_MODE_GUIDANCE}`;
  }
  return systemPrompt.some((block) => block.includes(AUTO_MODE_GUIDANCE))
    ? undefined
    : [...systemPrompt, AUTO_MODE_GUIDANCE];
}

function projectIsTrusted(
  ctx: { isProjectTrusted?: () => boolean },
): boolean {
  return typeof ctx.isProjectTrusted === "function"
    ? ctx.isProjectTrusted()
    : false;
}

export type PiAutomodeOptions = {
  /** Override config loading in tests. Runtime code uses Pi-owned disk settings. */
  loadConfig?: (cwd: string, projectTrusted: boolean) => EffectiveConfig;
  /** Override classifier calls in tests so unit tests never need a real LLM/API key. */
  classifyAction?: ClassifyAction;
  /** Override classifier-model persistence in tests. Takes precedence over `saveSetting` for that key. */
  saveClassifierModel?: (classifierModel: string) => void;
  /** Override global setting persistence in tests. Runtime code writes the active global config. */
  saveSetting?: (update: SettingUpdate) => void;
  /** Override global config migration and path selection in tests. */
  prepareGlobalConfig?: () => GlobalConfigPreparation;
  /** Override the application-owned observability log root in tests. */
  logRoot?: string;
  /** Override the observability log clock in tests. */
  now?: () => Date;
  /** Override Bash analysis in tests. Runtime code uses unbash. */
  analyzeBash?: typeof analyzeBash;
};

type LogCtx = {
  logger: Logger;
  decisionId: string;
  classifierModel?: string;
  reasoning: ClassifierReasoningLog;
  /** When the tool call reached the hook, for `durationMs`. */
  startedAt: number;
  agent?: AgentIdentity;
  /** Set once the classifier ran: the stage that produced the decision. */
  classifierStage?: ClassifierStage;
  /** Set when the classifier failed closed. */
  failure?: ClassifierFailure;
  /** Model the classifier actually called, as `provider/id`. */
  resolvedModel?: string;
};

/** One option of a select dialog, and whether picking it approves the action. */
type AskChoice = { label: string; approves: boolean };

/**
 * `prompt` goes to OMP's approval panel. Where the UI has none, `choices` make
 * a select dialog; without them, or where the UI has no select, a confirm.
 */
type AskDialog = {
  prompt: ApprovalPrompt;
  title: string;
  message: string;
  choices?: readonly AskChoice[];
};

/** OMP's approval panel, which Pi and OMP's RPC hosts lack. */
type ApprovalUi = {
  approve?: (prompt: ApprovalPrompt, options: DialogOptions) => Promise<ApprovalAnswer>;
};

const SOFT_DENY_CHOICES: readonly AskChoice[] = [
  { label: SOFT_DENY_ALLOW_ONCE, approves: true },
  { label: SOFT_DENY_ALLOW_SESSION, approves: true },
  { label: SOFT_DENY_DENY, approves: false },
];
/** For a scope that cannot be remembered, "for this session" would be a promise nothing keeps. */
const SOFT_DENY_CHOICES_UNREMEMBERED: readonly AskChoice[] = [
  SOFT_DENY_CHOICES[0]!,
  SOFT_DENY_CHOICES[2]!,
];

/**
 * What asking the user came to. `choice` is the option picked in a select
 * dialog; a confirm has none. `no-ui` means no session that may be asked
 * has a UI, which `headlessAsk` decides; the caller words that block itself.
 * `timed-out` carries what `timedOutPhrase` words.
 */
type UserAnswer =
  | { status: "approved"; choice?: string }
  | { status: "declined"; choice?: string }
  | ({ status: "timed-out" } & AskTimeout)
  | { status: "no-ui" }
  | { status: "error"; message: string };

/**
 * Dialog options beyond `signal`. OMP's selector counts `timeout` down, calls
 * `onTimeout`, then picks the highlighted option. A key press restarts the
 * countdown (`onTimeoutReset`). Pi knows `timeout` only.
 */
type DialogOptions = {
  signal?: AbortSignal;
  timeout?: number;
  onTimeout?: () => void;
  onTimeoutStart?: () => void;
  onTimeoutReset?: () => void;
  initialIndex?: number;
};

/**
 * Show `dialog` in `ui`: OMP's approval panel, else a select when the dialog
 * has choices and the UI offers one, else a confirm. An unlisted answer
 * declines. With a `timeout` a select or confirm opens on the declining
 * choice, so a UI that picks the highlighted option at the deadline without
 * saying so cannot approve.
 */
async function showDialog(
  ui: ExtensionContext["ui"],
  dialog: AskDialog,
  options: DialogOptions,
): Promise<{ approved: boolean; choice?: string }> {
  const { prompt, choices } = dialog;
  const { approve } = ui as ApprovalUi;
  if (approve) {
    const answer = await approve.call(ui, prompt, options);
    if (answer === "once") {
      return { approved: true, choice: SOFT_DENY_ALLOW_ONCE };
    }
    if (answer === "session" && prompt.session !== undefined) {
      return { approved: true, choice: SOFT_DENY_ALLOW_SESSION };
    }
    // No choice, so nothing remembers it: "deny" also stands for a dismissal
    // and for a message the user sent instead of answering.
    return { approved: false };
  }
  if (choices && typeof ui.select === "function") {
    const declining = choices.findIndex(({ approves }) => !approves);
    const picked = await ui.select(
      `${dialog.title}\n\n${dialog.message}`,
      choices.map(({ label }) => label),
      options.timeout === undefined || declining < 0
        ? options
        : { ...options, initialIndex: declining },
    );
    const chosen = choices.find(({ label }) => label === picked);
    return { approved: chosen?.approves === true, choice: chosen?.label };
  }
  return {
    approved: await ui.confirm(
      dialog.title,
      dialog.message,
      // The confirm lists Yes, No.
      options.timeout === undefined ? options : { ...options, initialIndex: 1 },
    ),
  };
}

/** A non-approval this soon after the deadline is the UI's timeout, as for OMP's `ask` tool. */
const TIMEOUT_DETECTION_TOLERANCE_MS = 1_000;

/**
 * Ask in `ui`. With a `timeoutMs` the dialog shows OMP's countdown, and a
 * local timer closes it when the UI does not run one. Running out of time is
 * never an approval, whatever the UI then picks. `forwarded` says that `ui`
 * belongs to an ancestor session.
 */
async function askInUi(
  ui: ExtensionContext["ui"],
  dialog: AskDialog,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  forwarded: boolean,
): Promise<UserAnswer> {
  if (timeoutMs === undefined) {
    const { approved, choice } = await showDialog(ui, dialog, { signal });
    return { status: approved ? "approved" : "declined", choice };
  }
  let timedOut = false;
  let armedAt: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new AbortController();
  const arm = () => {
    clearTimeout(timer);
    armedAt = Date.now();
    timer = setTimeout(() => {
      timedOut = true;
      expiry.abort();
    }, timeoutMs);
  };
  const timeout: AskTimeout = { seconds: Math.floor(timeoutMs / 1000), forwarded };
  try {
    // A dialog queued behind another one starts its time when it is shown.
    if (!(ui as { timeoutStartsOnPresentation?: boolean }).timeoutStartsOnPresentation) {
      arm();
    }
    const { approved, choice } = await showDialog(ui, dialog, {
      signal: signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal,
      timeout: timeoutMs,
      onTimeout: () => {
        timedOut = true;
      },
      onTimeoutStart: arm,
      onTimeoutReset: arm,
    });
    if (!timedOut && !approved && armedAt !== undefined) {
      const elapsed = Date.now() - armedAt;
      timedOut = elapsed >= timeoutMs &&
        elapsed <= timeoutMs + TIMEOUT_DETECTION_TOLERANCE_MS;
    }
    return timedOut
      ? { status: "timed-out", ...timeout }
      : { status: approved ? "approved" : "declined", choice };
  } catch (error) {
    if (timedOut) return { status: "timed-out", ...timeout };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Append one `decision` entry with the call's timing, stage, agent, and failure details. */
function appendDecision(
  ctx: ExtensionContext,
  logCtx: LogCtx,
  decision: {
    tool: string;
    summary: string;
    kind: DecisionKind;
    outcome: "allow" | "block";
    reason: string;
  },
): void {
  if (!logCtx.logger.enabled) return;
  const { agent } = logCtx;
  logCtx.logger.append({
    type: "decision",
    ts: new Date().toISOString(),
    decisionId: logCtx.decisionId,
    sessionId: ctx.sessionManager.getSessionId?.(),
    cwd: ctx.cwd,
    ...decision,
    classifierModel: logCtx.classifierModel,
    reasoning: logCtx.reasoning,
    durationMs: Date.now() - logCtx.startedAt,
    stage: decisionStage(decision.kind, logCtx.classifierStage),
    agent: agent && { id: agent.id, name: agent.name, kind: agent.kind },
    hasUI: ctx.hasUI,
    errorKind: logCtx.failure?.kind,
    retryAfterMs: logCtx.failure?.retryAfterMs,
  });
}

/** Note what the classifier did for the call's decision entry. */
function noteClassifierResult(decision: ClassifyResult, log: LogCtx): void {
  log.failure = decision.failure;
  log.classifierStage = decision.io?.attempts.at(-1)?.stage ?? decision.failure?.stage;
  log.resolvedModel = decision.io?.model;
  if (decision.reasoning) log.reasoning = decision.reasoning;
  if (decision.io) log.reasoning = decision.io.reasoning;
}

/** Append ccusage-compatible usage and optional classifier I/O entries. */
function logClassifierIo(decision: ClassifyResult, log: LogCtx): void {
  if (!log.logger.enabled || !decision.io) return;

  for (const attempt of decision.io.attempts) {
    const response = attempt.response;
    if (!response) continue;
    log.logger.append({
      type: "message",
      timestamp: new Date(response.timestamp).toISOString(),
      message: {
        role: "assistant",
        model: response.model,
        usage: response.usage,
      },
    });
  }

  if (!log.logger.classifierIo) return;
  log.logger.append({
    type: "classifier",
    ts: new Date().toISOString(),
    decisionId: log.decisionId,
    model: decision.io.model,
    reasoning: decision.io.reasoning,
    prompt: decision.io.prompt,
    attempts: decision.io.attempts,
    durationMs: decision.io.durationMs,
    parsed: {
      decision: decision.decision,
      tier: decision.tier,
      reason: decision.reason,
    },
  });
}

/** Create a Pi extension instance. Default export uses production dependencies. */
export function createPiAutomode(options: PiAutomodeOptions = {}) {
  const classify = options.classifyAction ?? defaultClassifyAction;
  const now = options.now ?? (() => new Date());

  return function piAutomode(pi: ExtensionAPI) {
    const locations = resolveConfigLocations(pi);
    if (locations.agentDir !== undefined) {
      registerOmpAgentDir(locations.agentDir);
    }
    const logRoot = options.logRoot ?? locations.logRoot;
    const globalConfig = options.prepareGlobalConfig?.() ??
      (options.loadConfig
        ? {
          status: "current" as const,
          activePath: locations.globalConfigPath,
        }
        : prepareGlobalConfig({
          currentPath: locations.globalConfigPath,
          legacyPath: selectLegacyGlobalConfigPath(locations),
        }));
    const loadConfigWithDiagnostics = (
      cwd: string,
      projectTrusted: boolean,
    ): ConfigLoadResult => {
      const result = options.loadConfig
        ? {
          config: options.loadConfig(cwd, projectTrusted),
          diagnostics: [],
        }
        : loadEffectiveConfigWithDiagnostics(
          cwd,
          projectTrusted,
          globalConfig.activePath,
          locations.projectConfigDirs,
          locations.runtime,
        );
      return globalConfig.diagnostic
        ? {
          ...result,
          diagnostics: [...result.diagnostics, globalConfig.diagnostic],
        }
        : result;
    };
    const persistSetting = options.saveSetting ??
      ((update: SettingUpdate) =>
        writeGlobalSetting(update, globalConfig.activePath));
    const saveSetting = (update: SettingUpdate): void => {
      if (globalConfig.writeBlockedReason) {
        throw new Error(globalConfig.writeBlockedReason);
      }
      if (update.key === "classifierModel" && options.saveClassifierModel) {
        options.saveClassifierModel(update.value);
        return;
      }
      persistSetting(update);
    };
    let loadResult = loadConfigWithDiagnostics(process.cwd(), false);
    let config: EffectiveConfig = loadResult.config;
    let configDiagnostics: string[] = loadResult.diagnostics;
    let state: AutoModeState = initialState();
    // The user's soft-deny dialog answers for this session, restored from its entries.
    let softDenyAnswers: RememberedAnswers = emptyAnswers();
    // Soft-deny dialogs are asked one at a time, so a call queued behind the same scope sees the answer to it.
    let softDenyTurn: Promise<void> = Promise.resolve();
    let enabledOverride: EnabledOverride = {};
    let sessionRegistration: SessionRegistration | undefined;
    let loadedContext = "";
    /** Classifier calls awaiting a model response; parallel tool calls can overlap. */
    let classifierCallsInFlight = 0;
    let hubEntry: HubEntry | undefined;
    let globalConfigNoticeShown = false;
    let sessionRecord: SessionRecord | undefined;
    // Dialogs this session has open in an ancestor's UI, closed on shutdown.
    const pendingAsks = new Set<AbortController>();
    const heldCalls = new HeldCalls();
    // How the per-session state above was set up. OMP never emits
    // `session_start` for `/tan` clones, so a session that gets a hook call
    // first is initialised by `ensureSession` instead.
    let sessionInit: "session-start" | "first-use" | undefined;

    // Completion callbacks get no context; model suggestions use the session's registry.
    let modelRegistry: ExtensionContext["modelRegistry"] | undefined;

    async function classifierModelChoices(): Promise<ModelChoice[]> {
      const current = effectiveConfig().classifierModel;
      const choices: ModelChoice[] = [];
      const bridge = await loadOmpBridge();
      if (bridge && modelRegistry) {
        for (const role of bridge.roleNames()) {
          const [first] = bridge.roleChain(role, modelRegistry);
          if (first) {
            choices.push({ selector: `${ROLE_SELECTOR_PREFIX}${role}`, description: formatModelSpec(first) });
          }
        }
      }
      for (const selector of jevSelectorChoices(current, jevAvailable(modelRegistry, bridge))) {
        choices.push({ selector, description: "TypeSafe Jev" });
      }
      for (const model of modelRegistry?.getAvailable() ?? []) {
        choices.push({ selector: formatModelSpec(model) });
      }
      return choices;
    }

    function initialiseSession(
      ctx: ExtensionContext,
      source: "session-start" | "first-use",
    ): void {
      modelRegistry = ctx.modelRegistry;
      loadResult = loadConfigWithDiagnostics(ctx.cwd, projectIsTrusted(ctx));
      config = loadResult.config;
      configDiagnostics = loadResult.diagnostics;
      const restored = restoreState(ctx);
      state = restored.state;
      softDenyAnswers = restoreAnswers(ctx);
      pendingCreations.clear();
      sessionRegistration?.unregister();
      sessionRegistration = registerSession(ctx, restored.enabledOverride);
      enabledOverride = sessionRegistration.enabledOverride;
      // Register on both start paths: a `/tan` clone's subagents also look
      // their ancestors up in these registries.
      sessionRecord = registerAskSession(ctx);
      // The Agent Hub entry is made here too, so a `/tan` clone shows up as
      // `Tan-<id>-automode` although it never gets `session_start`.
      hubEntry?.dispose();
      hubEntry = undefined;
      syncHubEntry(ctx);
      sessionInit = source;
    }

    /** Makes the Agent Hub entry match `agentHub`; keeps an existing entry when it is wanted. */
    function syncHubEntry(ctx: ExtensionContext): void {
      const agent = config.agentHub ? hubAgentIdentity(ctx) : undefined;
      const registry = agent ? globalHubRegistry(pi) : undefined;
      if (agent && registry) {
        hubEntry ??= createHubEntry(registry, agent);
      } else {
        hubEntry?.dispose();
        hubEntry = undefined;
      }
    }

    function ensureSession(ctx: ExtensionContext): void {
      if (!sessionInit) {
        initialiseSession(ctx, "first-use");
      }
    }
    // Creating calls that were allowed and are still running, by tool call id.
    const pendingCreations = new Map<string, PendingCreation>();

    function effectiveConfig(): EffectiveConfig {
      return {
        ...config,
        enabled: enabledOverride.value ?? config.enabled,
      };
    }

    function findTool(name: string) {
      try {
        return pi.getAllTools().find((tool) => tool.name === name);
      } catch {
        // OMP leaves runtime actions unwired in sessions that never got
        // `session_start`; a tool that cannot be found is not ours.
        return undefined;
      }
    }

    function ownsInspectionTool(): boolean {
      const tool = findTool(INSPECT_TOOL);
      if (!tool) return false;
      const sourcePath = canonicalPath(tool.sourceInfo.path);
      return sourcePath === EXTENSION_PATH || sourcePath === EXTENSION_ENTRY_PATH;
    }

    /** Whether the named tool is OMP's built-in, not an extension tool of the same name. */
    function ownsBuiltinTool(name: string): boolean {
      return pi.getAllTools().find((tool) => tool.name === name)
        ?.sourceInfo.path === `<builtin:${name}>`;
    }

    /** Revised `grep` input per tool call: denied paths excluded from the search. */
    const narrowedSearchInputs = new Map<string, Record<string, unknown>>();

    /**
     * Literal command names of each classifier-allowed `bash` call, by tool
     * call id. OMP 19.1+ runs mounted tools as bash commands and emits a
     * second `tool_call` for the wrapped tool, with id `<bash id>:cmd:<n>`.
     */
    const bashCommandNames = new Map<string, Set<string>>();

    function rememberBashCommands(toolCallId: string, analysis: BashAnalysis): void {
      if (bashCommandNames.size >= MAX_TRACKED_BASH_CALLS) {
        const [oldest] = bashCommandNames.keys();
        if (oldest !== undefined) {
          bashCommandNames.delete(oldest);
        }
      }
      bashCommandNames.set(toolCallId, literalCommandNames(analysis));
    }

    /** Whether a classifier-allowed `bash` call ran this tool by its literal name. */
    function ranByReviewedBash(event: ToolCallEvent): boolean {
      const bashId = TOOL_COMMAND_CALL_ID.exec(event.toolCallId ?? "")?.[1];
      return bashId !== undefined &&
        bashCommandNames.get(bashId)?.has(event.toolName) === true;
    }

    function persist(): void {
      // Without `session_start` OMP never wired this session's runtime
      // actions, so `appendEntry` throws; the state stays in memory.
      if (sessionInit === "first-use") {
        return;
      }
      pi.appendEntry(STATE_ENTRY, {
        ...state,
        enabledOverride: enabledOverride.value,
      } satisfies PersistedState);
    }

    function persistAnswers(): void {
      // See `persist`: a first-use session keeps its answers in memory.
      if (sessionInit === "first-use") {
        return;
      }
      pi.appendEntry(APPROVALS_ENTRY, snapshotAnswers(softDenyAnswers));
    }

    function updateUi(ctx: ExtensionContext): void {
      if (!ctx.hasUI) return;
      const cfg = effectiveConfig();
      const text = statusLine(
        cfg,
        state,
        statusIcon(ctx.ui.theme as StatusTheme | undefined),
        classifierCallsInFlight > 0,
      );
      ctx.ui.setStatus(
        "pi-automode",
        cfg.enabled
          ? ctx.ui.theme.fg("accent", text)
          : ctx.ui.theme.fg("dim", text),
      );
    }

    function configSourcesReport() {
      return {
        runtime: locations.runtime,
        agentDir: locations.agentDir,
        global: globalConfig.activePath,
        ...loadResult.sources,
      };
    }

    async function classifierLabel(ctx: ExtensionContext): Promise<string> {
      return describeClassifierModel(
        ctx,
        effectiveConfig(),
        await loadOmpBridge(),
      );
    }

    function inspectAutomode(
      action: InspectionAction,
      ctx: ExtensionContext,
      classifier: string,
    ): unknown {
      const cfg = effectiveConfig();
      if (action === "status") {
        return {
          status: statusText(cfg, {
            ...state,
            lastReason: "omitted from model-visible inspection",
          }, classifier),
          state: {
            enabledOverride: enabledOverride.value,
            lastDecision: state.lastDecision,
            lastDecisionKind: state.lastDecisionKind,
            checkedActions: state.checkedActions,
            blockedActions: state.blockedActions,
            classifierAllowed: state.classifierAllowed,
            classifierDenied: state.classifierDenied,
            // Typed kind, time, and model only; provider error text and
            // payloads never reach the model.
            recentClassifierErrors: state.recentClassifierErrors.slice().reverse(),
          },
          enabledSource: enabledSource(
            cfg,
            enabledOverride,
            ctx.sessionManager.getSessionId?.(),
          ),
          agent: agentIdentity(ctx),
          hasUI: ctx.hasUI,
        };
      }
      if (action === "config") {
        return {
          config: cfg,
          configSources: configSourcesReport(),
          classifier,
          logFile: resolveLogPath(
            ctx.sessionManager.getSessionFile?.(),
            ctx.sessionManager.getSessionDir?.() ?? "",
            ctx.sessionManager.getSessionId?.() ?? "unknown",
            ctx.cwd,
            logRoot,
            now(),
            locations.logExtension,
          ),
          diagnostics: modelVisibleConfigDiagnostics(configDiagnostics),
        };
      }
      if (action === "defaults") {
        return {
          environment: defaultEnvironment(locations.runtime),
          allow: DEFAULT_ALLOW,
          protectedPaths: DEFAULT_PROTECTED_PATHS,
          deniedPaths: DEFAULT_DENIED_PATHS,
          soft_deny: DEFAULT_SOFT_DENY,
          hard_deny: DEFAULT_HARD_DENY,
        };
      }
      const denials = state.recentDenials.slice().reverse().map((denial) => ({
        timestamp: denial.timestamp,
        kind: denial.kind,
        toolName: denial.toolName,
      }));
      return {
        summary: denials.length === 0
          ? "No recent auto-mode denials."
          : `${denials.length} recent auto-mode denial(s). Reasons and action payloads are omitted.`,
        denials,
      };
    }

    function blockedToolReason(denial: DenialRecord): string {
      const cause = denial.kind === "classifier-unavailable"
        ? `${denial.reason.replace(TRAILING_PERIODS, "")}. This is not a policy denial: auto mode could not review the action.`
        : denial.reason;
      const workaround = denial.kind === "deterministic-hard-deny"
        ? "attempt an equivalent workaround other than a known rewrite from the Auto Mode guidance"
        : "attempt an equivalent workaround";
      return `[pi-automode] Action blocked; the tool did not run. ${cause} Do not claim success, rely on effects from this call, or ${workaround}. Report the block to the user before continuing with dependent work. Independent work can continue.`;
    }

    function block(
      ctx: ExtensionContext,
      denial: DenialRecord,
      logCtx: LogCtx,
    ): { block: true; reason: string } {
      state.blockedActions += 1;
      state.lastDecision = "block";
      state.lastReason = denial.reason;
      state.lastDecisionKind = denial.kind;
      pushDenial(state, denial);
      if (
        (denial.kind === "classifier" || denial.kind === "classifier-unavailable") &&
        logCtx.failure
      ) {
        // Typed fields only: `failure.message` is provider text and stays out
        // of what `automode_inspect` shows the model.
        const { kind, stage, retryAfterMs } = logCtx.failure;
        pushClassifierError(state, {
          kind,
          ...(stage === undefined ? {} : { stage }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          timestamp: denial.timestamp,
          model: logCtx.resolvedModel ?? logCtx.classifierModel,
        });
      }
      persist();
      updateUi(ctx);
      hubEntry?.decided("block", denial.toolName, denial.action);
      appendDecision(ctx, logCtx, {
        tool: denial.toolName,
        summary: denial.action,
        kind: denial.kind,
        outcome: "block",
        reason: denial.reason,
      });
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Auto mode blocked ${denial.toolName}: ${denial.reason}`,
          "warning",
        );
      }
      return {
        block: true,
        reason: blockedToolReason(denial),
      };
    }

    function allow(
      ctx: ExtensionContext,
      kind: DecisionKind,
      reason: string,
      toolName: string,
      summary: string,
      logCtx: LogCtx,
    ): undefined {
      state.lastDecision = "allow";
      state.lastReason = reason;
      state.lastDecisionKind = kind;
      persist();
      updateUi(ctx);
      hubEntry?.decided("allow", toolName, summary);
      appendDecision(ctx, logCtx, {
        tool: toolName,
        summary,
        kind,
        outcome: "allow",
        reason,
      });
      return undefined;
    }

    /**
     * Ask the user: this session's own UI when it has one. Otherwise, with
     * `headlessAsk: "parent"`, the nearest ancestor session that has one,
     * and `dialogFor` gets the name of the asking agent. The dialog ends after
     * `askTimeoutSeconds`, else OMP's `ask.timeout`, and notifies the terminal
     * as OMP's `ask` tool does. A failed or unanswered ask never approves.
     */
    async function askUser(
      ctx: ExtensionContext,
      cfg: EffectiveConfig,
      dialogFor: (from?: string) => AskDialog,
    ): Promise<UserAnswer> {
      const bridge = await loadOmpBridge();
      const timeoutMs = askDeadlineMs(cfg.askTimeoutSeconds, bridge?.askTimeoutSeconds());
      if (ctx.hasUI) {
        bridge?.notifyAsk("Auto mode is waiting for your approval");
        return await askInUi(ctx.ui, dialogFor(), ctx.signal, timeoutMs, false);
      }
      const ancestor = cfg.headlessAsk === "parent"
        ? findAskingAncestor(ctx)
        : undefined;
      if (!ancestor) {
        return { status: "no-ui" };
      }
      const agentId = agentIdOf(ctx);
      const closing = new AbortController();
      pendingAsks.add(closing);
      try {
        bridge?.notifyAsk(`${agentId ?? "A subagent"} is waiting for your approval`);
        return await askInUi(
          ancestor.ui,
          dialogFor(agentId ?? "a subagent"),
          ctx.signal ? AbortSignal.any([ctx.signal, closing.signal]) : closing.signal,
          timeoutMs,
          true,
        );
      } catch (error) {
        // Fail closed: an ancestor whose UI is gone cannot approve.
        return {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        pendingAsks.delete(closing);
      }
    }

    /**
     * How long a handler that began at `startedAt` can still wait for the
     * user, or `undefined` for no limit. OMP pauses the `tool_call` timeout
     * for a dialog in the handler's own session, but not for one in another
     * session's UI.
     */
    async function answerTimeLeft(
      ctx: ExtensionContext,
      startedAt: number,
    ): Promise<number | undefined> {
      const bridge = ctx.hasUI ? undefined : await loadOmpBridge();
      return bridge &&
        Math.max(0, startedAt + bridge.toolCallTimeoutMs() - HOST_TIMEOUT_RESERVE_MS - Date.now());
    }

    /** End a call whose question is still open: the agent repeats it to get the answer. */
    function awaitRepeat(
      ctx: ExtensionContext,
      toolName: string,
      summary: string,
      logCtx: LogCtx,
    ): { block: true; reason: string } {
      const kind = "ask-pending";
      const reason = "The user has not answered yet; the dialog stays open";
      state.lastDecision = "block";
      state.lastReason = reason;
      state.lastDecisionKind = kind;
      persist();
      updateUi(ctx);
      hubEntry?.decided("block", toolName, summary);
      appendDecision(ctx, logCtx, { tool: toolName, summary, kind, outcome: "block", reason });
      return {
        block: true,
        reason:
          `[pi-automode] The tool did not run yet. This is not a denial: the user has not answered the approval dialog for this call, and the dialog stays open in the parent session. To wait for the answer, repeat exactly the same ${toolName} call with the same arguments. The repeat waits on the open dialog and does not ask again. Until it runs, do not claim success, change the call, or attempt an equivalent workaround. Independent work can come first.`,
      };
    }

    /** Run `run` once the soft-deny dialogs queued before it have settled. */
    async function inSoftDenyTurn<T>(run: () => Promise<T>): Promise<T> {
      const previous = softDenyTurn;
      let done!: () => void;
      softDenyTurn = new Promise<void>((resolve) => {
        done = resolve;
      });
      await previous;
      try {
        return await run();
      } finally {
        done();
      }
    }

    pi.on("session_start", (_event, ctx) => {
      initialiseSession(ctx, "session-start");
      if (
        ctx.hasUI &&
        globalConfig.notification &&
        !globalConfigNoticeShown
      ) {
        ctx.ui.notify(
          globalConfig.notification,
          globalConfig.status === "migrated" ? "info" : "warning",
        );
        globalConfigNoticeShown = true;
      }
      updateUi(ctx);
    });

    pi.on("session_shutdown", (_event, ctx) => {
      hubEntry?.dispose();
      hubEntry = undefined;
      sessionRegistration?.unregister();
      sessionRegistration = undefined;
      sessionInit = undefined;
      if (sessionRecord) {
        releaseAskSession(ctx, sessionRecord);
      }
      for (const pending of pendingAsks) {
        pending.abort();
      }
    });

    pi.on("before_agent_start", (event, ctx) => {
      ensureSession(ctx);
      const cfg = effectiveConfig();
      if (!cfg.enabled) return undefined;
      loadedContext = loadedContextFromSystemPromptOptions(
        event.systemPromptOptions,
      );
      const guided = withAutoModeGuidance(event.systemPrompt);
      if (guided === undefined) return undefined;
      // OMP accepts back the block array it passes in; Pi's typings only
      // know the string form.
      return { systemPrompt: guided as string };
    });

    pi.on("tool_result", (event, ctx) => {
      // A narrowed grep must not report a denied file. If OMP did not honour the
      // exclusions, or the result does not list its files, drop the result.
      if (narrowedSearchInputs.delete(event.toolCallId) && !event.isError) {
        const denied = deniedGrepResultFiles(
          event.details,
          ctx.cwd,
          effectiveConfig().deniedPaths,
        );
        if (denied === undefined || denied.length > 0) {
          return {
            content: [{
              type: "text" as const,
              text: "[pi-automode] The search result was dropped because it could not be verified against deniedPaths.",
            }],
            isError: true,
          };
        }
      }
      if (event.toolName !== "ask" || event.isError || event.parentToolCallId) return undefined;
      // Only OMP's built-in ask shows the question to the user. A same-named
      // extension tool could invent an answer, so it never counts as consent.
      const sourceInfo: { path: string; source?: string } | undefined = pi.getAllTools()
        .find(({ name }) => name === "ask")?.sourceInfo;
      if (sourceInfo?.source !== "builtin" || sourceInfo.path !== "<builtin:ask>") return undefined;
      const answers = askAnswersFromDetails(event.details);
      if (answers.length > 0) {
        pi.appendEntry(ASK_ANSWER_ENTRY, { toolCallId: event.toolCallId, answers });
      }
      return undefined;
    });

    pi.on("tool_result", (event) => {
      const pending = pendingCreations.get(event.toolCallId);
      if (!pending) return undefined;
      pendingCreations.delete(event.toolCallId);
      if (event.isError === true) return undefined;
      const output = event.content
        .flatMap((part) => part.type === "text" ? [part.text] : [])
        .join("\n");
      const created = confirmCreations(pending, output);
      if (created.length === 0) return undefined;
      state.createdPaths = recordCreatedPaths(state.createdPaths, created);
      persist();
      return undefined;
    });

    pi.on("tool_result", (event) => {
      bashCommandNames.delete(event.toolCallId);
      return undefined;
    });

    async function evaluateToolCall(event: ToolCallEvent, ctx: ExtensionContext, held: HeldCall) {
      // Enforcement order:
      // 1. permission deny/ask rules,
      // 2. deterministic hard-deny checks that never consult the model,
      // 3. extension-owned read-only inspection tool, also run as a bash command,
      // 4. deterministic path denials,
      // 5. accepted ask rules force classifier review and skip all allow tiers,
      // 6. inside-CWD, permissions.allow, read-only-root, and read-only allow tiers,
      // 7. read-only bash allow tier (`allowReadOnlyBash`),
      // 8. classifier for every remaining action, fail-closed on setup/parse errors,
      //    except a tool command whose bash call the classifier allowed.
      ensureSession(ctx);
      const cfg = effectiveConfig();
      if (!cfg.enabled) return undefined;

      const startedAt = Date.now();
      const input = event.input as Record<string, unknown>;
      const summary = actionSummary(event.toolName, input);
      const logCtx: LogCtx = {
        logger: createLogger({
          enabled: cfg.log.enabled,
          classifierIo: cfg.log.classifierIo,
          sessionFile: ctx.sessionManager.getSessionFile?.(),
          sessionDir: ctx.sessionManager.getSessionDir?.() ?? "",
          sessionCwd: ctx.cwd,
          sessionId: ctx.sessionManager.getSessionId?.() ?? "unknown",
          logRoot,
          now: now(),
          extension: locations.logExtension,
        }),
        decisionId: newDecisionId(),
        classifierModel: cfg.classifierModel,
        reasoning: classifierReasoningForConfig(cfg.classifierReasoningLevel),
        startedAt,
        agent: agentIdentity(ctx),
      };

      if (ctx.signal?.aborted) {
        state.checkedActions += 1;
        return block(ctx, {
          timestamp: Date.now(),
          toolName: event.toolName,
          reason: "Cancelled",
          action: summary,
          kind: "setup",
        }, logCtx);
      }

      let bashAnalysis: BashAnalysis | undefined;
      if (event.toolName === "bash") {
        const source = typeof input.command === "string" ? input.command : "";
        try {
          bashAnalysis = (options.analyzeBash ?? analyzeBash)(source);
        } catch (error) {
          bashAnalysis = {
            source,
            commands: [],
            redirects: [],
            writeRedirectTargets: [],
            groupWriteRedirectTargets: [],
            structure: [],
            allowStructureSafe: false,
            errors: [{
              message: `Bash analysis failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            }],
          };
        }
      }
      const isOwnedInspection = (event.toolName === INSPECT_TOOL ||
        (bashAnalysis !== undefined &&
          singleSimpleCommandName(bashAnalysis) === INSPECT_TOOL)) &&
        ownsInspectionTool();
      const evalChecks: EvalChecks | undefined = event.toolName === EVAL_TOOL
        ? prepareEvalChecks(input, options.analyzeBash ?? analyzeBash)
        : undefined;
      const targets = permissionTargets(event.toolName, input, bashAnalysis, evalChecks);
      if (!isOwnedInspection) state.checkedActions += 1;

      for (const pattern of cfg.permissionDeny) {
        const target = targets.find((candidate) =>
          matchesToolPattern(
            pattern,
            candidate.toolName,
            candidate.input,
            ctx.cwd,
            "match",
            candidate.bashAnalysis,
          )
        );
        if (target) {
          const matchedCommand = matchedCommandSummary(
            matchingBashCommandText(pattern, target.bashAnalysis),
          );
          if (isOwnedInspection) state.checkedActions += 1;
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason: `Blocked by permissions.deny: ${pattern.raw}${embeddedNote(target)}${
              matchedCommand ? `; matched command: ${matchedCommand}` : ""
            }`,
            action: summary,
            kind: "permissions.deny",
          }, logCtx);
        }
      }

      let askRequiresClassifier = false;
      const classifierNotes: string[] = [];
      for (const pattern of cfg.permissionAsk) {
        const target = targets.find((candidate) =>
          matchesToolPattern(
            pattern,
            candidate.toolName,
            candidate.input,
            ctx.cwd,
            "match",
            candidate.bashAnalysis,
          )
        );
        if (!target) {
          continue;
        }
        const matchedCommand = matchedCommandSummary(
          matchingBashCommandText(pattern, target.bashAnalysis),
        );
        const blockAsk = (reason: string) => {
          if (isOwnedInspection) state.checkedActions += 1;
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason,
            action: summary,
            kind: "permissions.ask",
          }, logCtx);
        };
        if (!ctx.hasUI && cfg.headlessAsk === "classifier") {
          askRequiresClassifier = true;
          classifierNotes.push(headlessAskNote(pattern.raw));
          continue;
        }
        const answer = await held.ask(
          `permissions.ask:${pattern.raw}`,
          () =>
            askUser(
              ctx,
              cfg,
              (from) => ({
                prompt: approvalPrompt({
                  toolName: event.toolName,
                  input,
                  reason: askReason(pattern.raw),
                  from,
                }),
                title: askDialogTitle(from),
                message: askDialogMessage(event.toolName, pattern.raw, actionDetails(input)),
              }),
            ),
          await answerTimeLeft(ctx, startedAt),
        );
        if (answer === undefined) {
          return awaitRepeat(ctx, event.toolName, summary, logCtx);
        }
        if (answer.status === "no-ui") {
          return blockAsk(
            `Matched permissions.ask (${pattern.raw})${embeddedNote(target)}${
              matchedCommand ? ` for command: ${matchedCommand}` : ""
            } but no UI is available${
              cfg.headlessAsk === "parent" ? " here or in a parent session" : ""
            }`,
          );
        }
        if (answer.status === "error") {
          return blockAsk(
            `Could not ask the parent session about permissions.ask (${pattern.raw}): ${answer.message}`,
          );
        }
        if (answer.status !== "approved") {
          return blockAsk(
            `${
              answer.status === "timed-out"
                ? `${timedOutPhrase(answer)} for permissions.ask`
                : "Declined permissions.ask"
            }: ${pattern.raw}${embeddedNote(target)}${
              matchedCommand ? `; matched command: ${matchedCommand}` : ""
            }`,
          );
        }
        askRequiresClassifier = true;
      }

      const deterministicReason = deterministicHardDeny(
        event.toolName,
        input,
        ctx.cwd,
        bashAnalysis,
      ) ?? (evalChecks ? evalHardDeny(evalChecks, ctx.cwd) : undefined);
      if (deterministicReason) {
        if (isOwnedInspection) state.checkedActions += 1;
        return block(ctx, {
          timestamp: Date.now(),
          toolName: event.toolName,
          reason: deterministicReason,
          action: summary,
          kind: "deterministic-hard-deny",
        }, logCtx);
      }

      if (isOwnedInspection && !askRequiresClassifier) {
        // Inspection is not a decision about state: counters, the last
        // decision, and persisted state stay untouched. It is still logged so
        // the log shows every tool call auto mode let through.
        appendDecision(ctx, logCtx, {
          tool: event.toolName,
          summary,
          kind: "read-only",
          outcome: "allow",
          reason: INSPECTION_ALLOW_REASON,
        });
        return undefined;
      }
      if (isOwnedInspection) state.checkedActions += 1;

      // Deterministic path gate for file tools.
      //
      // `deniedPaths` always applies: a matching path is hard-denied before any
      // classifier or fast path, so secrets and system dirs never reach the
      // model. `allowInsideWorkingDirectory` adds a deterministic silent-allow
      // tier for file tools whose resolved path is inside the working
      // directory, and routes outside-CWD file access to the classifier
      // (bypassing the read-only fast path so reads outside the tree are
      // reviewed too).
      //
      // The gate is skipped entirely when both features are off, so the
      // default configuration costs no extra filesystem calls.
      let readOnlyFastPath =
        !askRequiresClassifier &&
        !cfg.classifyReadOnlyTools &&
        (READ_ONLY_TOOLS.has(event.toolName) ||
          (NON_MUTATING_OMP_TOOLS[event.toolName] === true &&
            ownsBuiltinTool(event.toolName)));

      // `scheme://` entries are not filesystem paths. Judge them before any
      // path resolution so `xd://propose` is not read as `<cwd>/xd:/propose`.
      const urlGate = PATH_BEARING_TOOLS.has(event.toolName) &&
          typeof input.path === "string"
        ? gateUrlSchemePath(event.toolName, input.path, {
          deviceDispatch: ownsBuiltinTool("write"),
        })
        : undefined;
      if (urlGate) {
        const deniedUrl = urlGate.decisions.find(({ entry }) =>
          matchesDeniedPath(entry, cfg.deniedPaths)
        );
        if (deniedUrl) {
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason: `Path denied by policy: ${deniedUrl.entry}`,
            action: summary,
            kind: "deterministic-path-deny",
          }, logCtx);
        }
        if (urlGate.decisions.some(({ action }) => action === "classify")) {
          readOnlyFastPath = false;
        }
      }
      if (
        (cfg.deniedPaths.length > 0 || cfg.allowInsideWorkingDirectory ||
          cfg.readOnlyRoots.length > 0) &&
        PATH_BEARING_TOOLS.has(event.toolName)
      ) {
        const inputPath = urlGate
          ? urlGate.pathEntries.length > 0
            ? urlGate.pathEntries.join(";")
            : undefined
          : extractInputPath(event.toolName, input);
        if (inputPath !== undefined) {
          // omp's read and grep address more than the literal string
          // (selectors, queries, path lists), so every path the call can
          // reach is checked.
          const targets = resolveToolInputPaths(
            event.toolName,
            ctx.cwd,
            inputPath,
          ).map((resolved) => ({
            resolved,
            policyPath: resolvePathForPolicy(resolved) ?? resolved,
          }));
          for (const { resolved, policyPath } of targets) {
            const denied =
              cfg.deniedPaths.length > 0 &&
              (matchesDeniedPath(resolved, cfg.deniedPaths) ||
                matchesDeniedPath(policyPath, cfg.deniedPaths));
            if (denied) {
              return block(ctx, {
                timestamp: Date.now(),
                toolName: event.toolName,
                reason: `Path denied by policy: ${policyPath}`,
                action: summary,
                kind: "deterministic-path-deny",
              }, logCtx);
            }
            let recursiveSearch =
              event.toolName === "grep" || event.toolName === "find";
            if (recursiveSearch) {
              try {
                recursiveSearch = statSync(policyPath).isDirectory();
              } catch {
                // A missing search root will fail in the tool. Treat it as a
                // directory here so a denied scope cannot fail open in a race.
              }
            }
            const deniedSearchScope =
              recursiveSearch &&
              cfg.deniedPaths.length > 0 &&
              (recursiveSearchMayReachDeniedPath(resolved, cfg.deniedPaths) ||
                recursiveSearchMayReachDeniedPath(
                  policyPath,
                  cfg.deniedPaths,
                ));
            if (deniedSearchScope) {
              // OMP's built-in grep reads `!glob` list entries as exclusions, so a
              // search that can reach a denied path runs without those files.
              // Anything else, or a pattern the exclusions cannot express, blocks.
              const narrowed = event.toolName === "grep" && ownsBuiltinTool("grep")
                ? narrowGrepSearch(input, ctx.cwd, cfg.deniedPaths)
                : undefined;
              if (narrowed === undefined) {
                return block(ctx, {
                  timestamp: Date.now(),
                  toolName: event.toolName,
                  reason: `Search scope can contain a path denied by policy: ${policyPath}`,
                  action: summary,
                  kind: "deterministic-path-deny",
                }, logCtx);
              }
              narrowedSearchInputs.set(event.toolCallId, narrowed);
            }
          }
          // Read-only roots skip the classifier outside the cwd; protected paths do not.
          if (
            !askRequiresClassifier &&
            READ_ONLY_TOOLS.has(event.toolName) &&
            isPlainFilePath(inputPath) &&
            targets.every(({ policyPath }) =>
              isInsideReadOnlyRoot(policyPath, cfg.readOnlyRoots) &&
              !isSafetyControlPath(policyPath, ctx.cwd) &&
              !isProtectedPath(
                policyPath,
                resolvePathForPolicy(ctx.cwd) ?? ctx.cwd,
                cfg.protectedPaths,
              )
            )
          ) {
            return allow(
              ctx,
              "read-only-root",
              `Path inside read-only root: ${
                targets.map(({ policyPath }) => policyPath).join(", ")
              }`,
              event.toolName,
              summary,
              logCtx,
            );
          }
          if (cfg.allowInsideWorkingDirectory) {
            const policyCwd = resolvePathForPolicy(ctx.cwd) ?? ctx.cwd;
            if (targets.every(({ policyPath }) => isInside(policyPath, policyCwd))) {
              // Protected in-tree writes and accepted ask rules must still
              // reach the classifier. They cannot use the inside-CWD tier.
              const protectedWrite =
                (event.toolName === "write" || event.toolName === "edit") &&
                targets.some(({ policyPath }) =>
                  isProtectedPath(policyPath, policyCwd, cfg.protectedPaths)
                );
              if (!askRequiresClassifier && !protectedWrite) {
                return allow(
                  ctx,
                  "inside-working-directory",
                  `Path inside working directory: ${
                    targets.map(({ policyPath }) => policyPath).join(", ")
                  }`,
                  event.toolName,
                  summary,
                  logCtx,
                );
              }
            }
            // Outside the working directory, protected writes, and accepted
            // ask rules must not use the read-only fast path.
            readOnlyFastPath = false;
          }
        }
      }

      // A built-in OMP scheme, or a nested xd:// device call, is not a path in
      // the working directory. Entries that need review already cleared the
      // read-only fast path above.
      if (urlGate && !askRequiresClassifier && urlGate.pathEntries.length === 0) {
        const reasons = urlGate.decisions.flatMap((decision) =>
          decision.action === "classify" ||
            (decision.action === "scratch" && !cfg.allowInsideWorkingDirectory)
            ? []
            : [decision.reason]
        );
        if (reasons.length === urlGate.decisions.length) {
          return allow(
            ctx,
            "url-scheme",
            reasons.join("; "),
            event.toolName,
            summary,
            logCtx,
          );
        }
      }

      // Deterministic allow tier. It runs after every deterministic denial.
      // Accepted ask rules skip this tier and always reach the classifier.
      if (!askRequiresClassifier) {
        if (
          evalChecks
            ? matchesAllowedEvalPatterns(cfg.permissionAllow, input, ctx.cwd, evalChecks)
            : matchesAllowedToolPatterns(
              cfg.permissionAllow,
              event.toolName,
              input,
              ctx.cwd,
              bashAnalysis,
            )
        ) {
          // A protected-path write/edit is never covered by permissions.allow;
          // it stays on the classifier path (same rule as the inside-CWD tier).
          let protectedWrite = false;
          if (event.toolName === "write" || event.toolName === "edit") {
            const inputPath = extractInputPath(event.toolName, input);
            const resolved = inputPath === undefined
              ? undefined
              : resolveToolInputPath(event.toolName, ctx.cwd, inputPath) ??
                inputPath;
            if (
              resolved !== undefined &&
              isProtectedPath(resolved, ctx.cwd, cfg.protectedPaths)
            ) {
              protectedWrite = true;
            }
          }
          if (!protectedWrite) {
            return allow(
              ctx,
              "permissions.allow",
              "Allowed by permissions.allow",
              event.toolName,
              summary,
              logCtx,
            );
          }
        }
      }

      // Opt-in tier for pure-read bash; anything not provably read-only goes to the classifier.
      if (
        !askRequiresClassifier &&
        cfg.allowReadOnlyBash &&
        event.toolName === "bash" &&
        typeof input.command === "string"
      ) {
        const policy = readOnlyBashPolicy(cfg, input, ctx.cwd);
        const verdict = policy && analyzeReadOnlyBash(input.command, policy);
        if (verdict?.readOnly) {
          return allow(
            ctx,
            "read-only-bash",
            `Read-only shell command: ${verdict.commands.join(", ")}`,
            event.toolName,
            summary,
            logCtx,
          );
        }
      }

      if (readOnlyFastPath) {
        return allow(
          ctx,
          "read-only",
          `Read-only built-in tool: ${event.toolName}`,
          event.toolName,
          summary,
          logCtx,
        );
      }

      // The classifier already judged the bash command line that ran this tool.
      if (!askRequiresClassifier && ranByReviewedBash(event)) {
        return allow(
          ctx,
          "tool-command",
          "Tool command run by a classifier-allowed bash call",
          event.toolName,
          summary,
          logCtx,
        );
      }

      classifierCallsInFlight += 1;
      let decision: ClassifyResult;
      try {
        updateUi(ctx);
        hubEntry?.classifyStarted(event.toolName, summary);
        decision = held.decision ?? await classify(
          ctx,
          cfg,
          serializeClassifierAction(event.toolName, input),
          loadedContext,
          classifierNotes,
          state.createdPaths,
          {
            ...(evalChecks ? evalClassifierHints(evalChecks) : {}),
            // An accepted ask rule demands full classifier review, and eval
            // runs arbitrary code a probability cannot vouch for.
            skipJudge: askRequiresClassifier || event.toolName === EVAL_TOOL,
            // Answers matter only where a soft denial can still be asked about.
            ...(cfg.softDenyAction === "ask" &&
                softDenyAnswers.approved.size + softDenyAnswers.declined.size > 0
              ? { answers: snapshotAnswers(softDenyAnswers) }
              : {}),
          },
          describeActiveControls(ctx.cwd, [globalConfig.activePath]),
        );
      } finally {
        classifierCallsInFlight -= 1;
        hubEntry?.classifyFinished();
        updateUi(ctx);
      }
      noteClassifierResult(decision, logCtx);
      if (!held.decision) logClassifierIo(decision, logCtx);
      if (decision.decision === "allow") {
        state.classifierAllowed += 1;
        if (bashAnalysis !== undefined && event.toolCallId) {
          rememberBashCommands(event.toolCallId, bashAnalysis);
        }
        return allow(
          ctx,
          "classifier",
          decision.reason,
          event.toolName,
          summary,
          logCtx,
        );
      }

      if (decision.failure) {
        // The classifier could not decide: not a policy denial, so the
        // classifier-denied counter stays unchanged. A retry of the call must
        // not ask the user again for what they already approved.
        held.keep = askRequiresClassifier;
        return block(ctx, {
          timestamp: Date.now(),
          toolName: event.toolName,
          reason: decision.reason,
          action: summary,
          kind: "classifier-unavailable",
        }, logCtx);
      }

      // Counts the classifier's verdict, so a soft denial that the user then
      // approves is still a classifier denial. `blockedActions` counts only the
      // calls that were actually blocked.
      if (!held.decision) state.classifierDenied += 1;

      // Only a `soft_deny` can be escalated. A hard deny, and a block with no
      // tier, never reach the user.
      let reason = decision.reason;
      if (decision.tier === "soft_deny" && cfg.softDenyAction === "ask") {
        // The agent must be able to tell the user said no from a policy block.
        const base = decision.reason.replace(TRAILING_PERIODS, "");
        if (decision.askUser !== true) {
          reason = `${base}. The user was not asked: the classifier found no sign that this action serves what the user asked for.`;
        } else {
          // Jev gives no scope of its own, so the concrete action is the scope.
          const scope = decision.approvalScope ?? summary;
          // `safeJson` shortens long inputs, so a truncated summary can match another action.
          const rememberable = decision.approvalScope !== undefined || !wasTruncated(summary);
          const key = normalizeScope(scope);
          const remembered = (): "approved" | "declined" | undefined => {
            if (!rememberable) {
              return undefined;
            }
            return softDenyAnswers.declined.has(key)
              ? "declined"
              : softDenyAnswers.approved.has(key)
              ? "approved"
              : undefined;
          };
          const ask = async (): Promise<UserAnswer> => {
            const answer = await askUser(
              ctx,
              cfg,
              (from) => ({
                prompt: approvalPrompt({
                  toolName: event.toolName,
                  input,
                  reason: decision.reason,
                  from,
                  session: rememberable
                    ? approveSessionLabel(decision.approvalScope)
                    : undefined,
                }),
                title: softDenyDialogTitle(from),
                message: softDenyDialogMessage(
                  scope,
                  event.toolName,
                  actionDetails(input),
                  decision.reason,
                ),
                choices: rememberable
                  ? SOFT_DENY_CHOICES
                  : SOFT_DENY_CHOICES_UNREMEMBERED,
              }),
            );
            // Stored before the next queued dialog runs, so it can reuse the answer.
            if (rememberable) {
              if (
                answer.status === "approved" &&
                answer.choice === SOFT_DENY_ALLOW_SESSION
              ) {
                rememberAnswer(softDenyAnswers, "approved", scope);
                persistAnswers();
              } else if (
                answer.status === "declined" && answer.choice === SOFT_DENY_DENY
              ) {
                rememberAnswer(softDenyAnswers, "declined", scope);
                persistAnswers();
              }
            }
            return answer;
          };
          held.decision = decision;
          const outcome = await held.ask(
            "soft-deny",
            async () => remembered() ?? await inSoftDenyTurn(async () => remembered() ?? await ask()),
            await answerTimeLeft(ctx, startedAt),
          );
          if (outcome === undefined) {
            return awaitRepeat(ctx, event.toolName, summary, logCtx);
          }
          if (
            outcome === "approved" ||
            (typeof outcome === "object" && outcome.status === "approved")
          ) {
            if (bashAnalysis !== undefined && event.toolCallId) {
              rememberBashCommands(event.toolCallId, bashAnalysis);
            }
            return typeof outcome === "string"
              ? allow(
                ctx,
                "soft-deny-remembered",
                `User approved "${sanitizeScope(scope)}" for this session: ${decision.reason}`,
                event.toolName,
                summary,
                logCtx,
              )
              : allow(
                ctx,
                "soft-deny-approved",
                `User approved soft-deny: ${decision.reason}`,
                event.toolName,
                summary,
                logCtx,
              );
          }
          if (outcome === "declined") {
            reason = `${base}. The user already declined "${sanitizeScope(scope)}" in this session.`;
          } else if (outcome.status === "declined") {
            reason = `${base}. User declined when asked for approval.`;
          } else if (outcome.status === "timed-out") {
            reason = `${base}. ${timedOutPhrase(outcome)} when asked for approval.`;
          } else if (outcome.status === "error") {
            reason = `${base}. Could not ask the parent session for approval: ${outcome.message}`;
          }
        }
      }
      return block(ctx, {
        timestamp: Date.now(),
        toolName: event.toolName,
        reason,
        action: summary,
        kind: "classifier",
      }, logCtx);
    }

    pi.on("tool_call", async (event, ctx) => {
      narrowedSearchInputs.delete(event.toolCallId);
      const key = HeldCalls.key(event.toolName, event.input as Record<string, unknown>, ctx.cwd);
      const held = heldCalls.claim(key);
      try {
        const result = await evaluateToolCall(event, ctx, held);
        if (result !== undefined) return result;
      } finally {
        heldCalls.release(key, held);
      }
      const revised = narrowedSearchInputs.get(event.toolCallId);
      // OMP runs the call with the returned `input`; the field is OMP-only.
      return revised
        ? ({ input: revised } as unknown as { block?: boolean })
        : undefined;
    });

    // Registered right after the enforcement handler above. Pi and OMP stop at
    // the first handler that blocks, so a call that reaches this one was
    // allowed. The paths are only recorded as created once the call's result
    // arrives without an error.
    pi.on("tool_call", (event, ctx) => {
      if (!event.toolCallId || !effectiveConfig().enabled) return undefined;
      try {
        const claims = claimsForToolCall(
          event.toolName,
          event.input as Record<string, unknown>,
          ctx.cwd,
          options.analyzeBash ?? analyzeBash,
        );
        const pending = claims && snapshotCreations(claims, Date.now());
        if (!pending) return undefined;
        if (pendingCreations.size >= MAX_PENDING_CREATIONS) {
          const [oldest] = pendingCreations.keys();
          if (oldest !== undefined) pendingCreations.delete(oldest);
        }
        pendingCreations.set(event.toolCallId, pending);
      } catch {
        // Provenance only gives the classifier more to work with. A failure
        // here leaves the paths untracked, which keeps it as strict as before.
      }
      return undefined;
    });

    pi.registerTool({
      name: INSPECT_TOOL,
      label: "Inspect Auto Mode",
      description:
        "Inspect the active pi-automode status, effective config, built-in defaults, or recent denial metadata. This tool is read-only and cannot enable, disable, reload, reset, or reconfigure auto mode. Its output is sent to the current model; denial reasons and action payloads are omitted.",
      promptSnippet:
        "Inspect active pi-automode state and diagnostic information without changing it",
      parameters: Type.Object({
        action: StringEnum(INSPECTION_ACTIONS, {
          description: "The read-only auto-mode view to return",
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (signal?.aborted) throw new Error("Auto-mode inspection cancelled");
        const result = inspectAutomode(
          // Pi validates the enum; its pi-schema `StringEnum` is opaque to TypeBox inference.
          params.action as InspectionAction,
          ctx,
          await classifierLabel(ctx),
        );
        return {
          content: [{ type: "text", text: safeJson(result, 16000) }],
          details: result,
        };
      },
    });

    function refreshConfig(ctx: ExtensionContext): void {
      loadResult = loadConfigWithDiagnostics(ctx.cwd, projectIsTrusted(ctx));
      config = loadResult.config;
      configDiagnostics = loadResult.diagnostics;
      if (sessionInit) {
        syncHubEntry(ctx);
      }
      persist();
      updateUi(ctx);
    }

    function settingsSnapshot(): SettingsSnapshot {
      return {
        config: effectiveConfig(),
        provenance: loadResult.provenance,
        sessionEnabled: enabledOverride.value,
      };
    }

    async function saveGlobalSetting(
      update: SettingUpdate,
      ctx: ExtensionCommandContext,
    ): Promise<void> {
      try {
        saveSetting(update);
      } catch (error) {
        ctx.ui.notify(
          `Failed to save ${SETTING_LABELS[update.key]}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "error",
        );
        return;
      }
      refreshConfig(ctx);
      const saved = describeSavedSetting(update, settingsSnapshot());
      ctx.ui.notify(saved.message, saved.overridden ? "warning" : "info");
    }

    async function setClassifierModel(
      selected: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> {
      const selection = await validateClassifierSelection(ctx, selected);
      if ("error" in selection) {
        ctx.ui.notify(selection.error, "error");
        return;
      }
      await saveGlobalSetting(
        { key: "classifierModel", value: selection.spec },
        ctx,
      );
    }

    async function handleAutomodeCommand(
      args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> {
      const [command = "status", ...rest] = args
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const remainder = rest.join(" ").trim();

      if (command === "status") {
        ctx.ui.notify(
          statusText(effectiveConfig(), state, await classifierLabel(ctx)),
          "info",
        );
        return;
      }
      if (command === "on") {
        enabledOverride.value = true;
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode enabled for this session and its subagents", "info");
        return;
      }
      if (command === "off") {
        enabledOverride.value = false;
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode disabled for this session and its subagents", "warning");
        return;
      }
      if (command === "reload") {
        // Also forgets rate-limit cooldowns, so the next action probes providers again.
        classifierCooldowns.clear();
        refreshConfig(ctx);
        ctx.ui.notify(
          "pi-automode config reloaded",
          configDiagnostics.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "reset") {
        state = initialState();
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode counters reset", "info");
        return;
      }
      if (command === "forget-approvals") {
        softDenyAnswers = emptyAnswers();
        persistAnswers();
        ctx.ui.notify("pi-automode forgot this session's soft-deny answers", "info");
        return;
      }
      if (command === "defaults") {
        ctx.ui.notify(
          safeJson(
            {
              environment: defaultEnvironment(locations.runtime),
              allow: DEFAULT_ALLOW,
              protectedPaths: DEFAULT_PROTECTED_PATHS,
              deniedPaths: DEFAULT_DENIED_PATHS,
              soft_deny: DEFAULT_SOFT_DENY,
              hard_deny: DEFAULT_HARD_DENY,
            },
            12000,
          ),
          "info",
        );
        return;
      }
      if (command === "config") {
        const logFile = resolveLogPath(
          ctx.sessionManager.getSessionFile?.(),
          ctx.sessionManager.getSessionDir?.() ?? "",
          ctx.sessionManager.getSessionId?.() ?? "unknown",
          ctx.cwd,
          logRoot,
          now(),
          locations.logExtension,
        );
        ctx.ui.notify(
          safeJson(
            {
              config: effectiveConfig(),
              configSources: configSourcesReport(),
              classifier: await classifierLabel(ctx),
              logFile,
              diagnostics: configDiagnostics,
            },
            16000,
          ),
          configDiagnostics.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "denials") {
        ctx.ui.notify(
          formatDenials(state),
          state.recentDenials.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "model") {
        const selected = remainder ||
          await chooseClassifierModel(ctx, effectiveConfig().classifierModel);
        if (!selected) {
          ctx.ui.notify("Classifier model unchanged", "info");
          return;
        }
        await setClassifierModel(selected, ctx);
        return;
      }
      if (command === "settings") {
        const host: SettingsMenuHost = {
          ctx,
          globalConfigPath: globalConfig.activePath,
          snapshot: settingsSnapshot,
          classifierLabel: () => classifierLabel(ctx),
          hasJudge: (await loadOmpBridge()) !== undefined,
          save: (update) => saveGlobalSetting(update, ctx),
          chooseModel: async () => {
            const selected = await chooseClassifierModel(
              ctx,
              effectiveConfig().classifierModel,
            );
            if (selected) {
              await setClassifierModel(selected, ctx);
            }
          },
        };
        if (!ctx.hasUI) {
          ctx.ui.notify(await describeSettingsWithoutUi(host), "info");
          return;
        }
        await runSettingsMenu(host);
        return;
      }

      ctx.ui.notify(
        "Usage: /automode [status|on|off|reload|reset|forget-approvals|defaults|config|denials|settings|model [provider/id|@role]]",
        "error",
      );
    }

    pi.registerCommand("automode", {
      description:
        "Control pi-automode: status, on, off, reload, reset, forget-approvals, defaults, config, denials, settings, model",
      getArgumentCompletions: (prefix) => automodeCompletions(prefix, classifierModelChoices),
      handler: handleAutomodeCommand,
    });
  };
}

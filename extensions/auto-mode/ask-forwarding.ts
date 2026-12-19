import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeScope } from "./approvals.ts";

/** Dialog title in a session that asks its own user. */
export const ASK_DIALOG_TITLE = "Auto mode permission ask";

/** Below this much of the subagent's `tool_call` budget nobody is asked: the dialog would close before it could be read. */
export const MIN_FORWARDED_ASK_MS = 2_000;

/**
 * How long an approval dialog may stay open, or `undefined` for no deadline.
 *
 * `configuredSeconds` (`askTimeoutSeconds`) wins over OMP's `ask.timeout`
 * (`ompSeconds`); 0 means none. OMP pauses a handler's `tool_call` budget
 * (`extensionHandlers.toolCallTimeoutMs`) for a dialog in its own session,
 * not for one in another session's UI. A forwarded dialog passes what the
 * subagent's handler has left as `budgetLeftMs` and ends by then: after it the
 * call has failed, and a late answer would only hold the parent's input focus.
 */
export function askDeadlineMs(
  configuredSeconds: number | undefined,
  ompSeconds: number | undefined,
  budgetLeftMs?: number,
): number | undefined {
  const seconds = configuredSeconds ?? ompSeconds;
  const configured = seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;
  if (budgetLeftMs === undefined) return configured;
  return configured === undefined ? budgetLeftMs : Math.min(configured, budgetLeftMs);
}

/** A dialog that nobody answered in time, for `timedOutPhrase`. */
export type AskTimeout = {
  /** Whole seconds the dialog stayed open; 0 when no time was left to open it. */
  seconds: number;
  /** True when the dialog was shown in an ancestor session. */
  forwarded: boolean;
};

/** The start of a block reason for a dialog that timed out. */
export function timedOutPhrase({ seconds, forwarded }: AskTimeout): string {
  if (seconds === 0) {
    return "No time was left to ask the parent session before OMP's tool_call timeout (extensionHandlers.toolCallTimeoutMs)";
  }
  return `No answer from ${forwarded ? "the parent session" : "the user"} within ${seconds}s`;
}

/** Tells a forwarded dialog's reader when the asking agent gives up. */
function waitsSentence(who: string, waitMs: number | undefined): string {
  return waitMs === undefined ? "" : `\n\n${who} waits ${Math.floor(waitMs / 1000)} seconds for an answer.`;
}

/**
 * A live session of this process. Subagents look their ancestors up here to
 * ask a question they cannot show themselves.
 */
export type SessionRecord = {
  /** `ctx.agent.id`; undefined where the host has no agent identity (Pi). */
  agentId: string | undefined;
  hasUI: boolean;
  ui: ExtensionContext["ui"];
  /** Session file or id the session header names as parent; subagents only. */
  parent: string | undefined;
};

// Module globals are shared by every session in the process, as with the
// `/automode on|off` override. A session is registered under its file and its
// id because a task subagent's header names its parent by file while a `/tan`
// clone's header names it by id.
const sessionsByKey = new Map<string, SessionRecord>();

function sessionKeys(ctx: ExtensionContext): string[] {
  const keys = [
    ctx.sessionManager.getSessionFile?.(),
    ctx.sessionManager.getSessionId?.(),
  ];
  return keys.filter((key): key is string => typeof key === "string" && key !== "");
}

function agentOf(ctx: ExtensionContext): { kind?: unknown; id?: unknown } | undefined {
  const agent = "agent" in ctx ? ctx.agent : undefined;
  return typeof agent === "object" && agent !== null ? agent : undefined;
}

/** The asking agent's name, when the host provides one. */
export function agentIdOf(ctx: ExtensionContext): string | undefined {
  const id = agentOf(ctx)?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * The parent named by the session header. Pi has no subagents and no `agent`
 * field, and forks and `/new` sessions also name a parent, so only OMP's
 * subagent marker counts.
 */
function parentOf(ctx: ExtensionContext): string | undefined {
  return agentOf(ctx)?.kind === "sub"
    ? ctx.sessionManager.getHeader?.()?.parentSession
    : undefined;
}

/** Make a starting session findable by its subagents. */
export function registerAskSession(ctx: ExtensionContext): SessionRecord {
  const record: SessionRecord = {
    agentId: agentIdOf(ctx),
    hasUI: ctx.hasUI,
    ui: ctx.ui,
    parent: parentOf(ctx),
  };
  for (const key of sessionKeys(ctx)) {
    sessionsByKey.set(key, record);
  }
  return record;
}

/** Unregister a shutting-down session so its subagents stop asking it. */
export function releaseAskSession(ctx: ExtensionContext, record: SessionRecord): void {
  for (const key of sessionKeys(ctx)) {
    // Only drop our own record; another session may have claimed this key since.
    if (sessionsByKey.get(key) === record) {
      sessionsByKey.delete(key);
    }
  }
}

/**
 * The nearest ancestor session with a UI. A parent that this process does not
 * know, or a chain that ends without a UI, yields `undefined`, and the caller
 * blocks.
 */
export function findAskingAncestor(ctx: ExtensionContext): SessionRecord | undefined {
  const visited = new Set<string>();
  let key = parentOf(ctx);
  while (key !== undefined && !visited.has(key)) {
    visited.add(key);
    const record = sessionsByKey.get(key);
    if (!record || record.hasUI) {
      return record;
    }
    key = record.parent;
  }
  return undefined;
}

/** Title of a dialog shown in an ancestor's UI on behalf of a subagent. */
export function forwardedAskTitle(agentId: string | undefined): string {
  return `${ASK_DIALOG_TITLE} from ${agentId ?? "a subagent"}`;
}

export function askDialogMessage(rule: string, action: string): string {
  return `Rule: ${rule}\n\nAction:\n${action}\n\nAllow this action to continue to auto-mode classification?`;
}

/** Message of a forwarded dialog; tells the user how long the subagent waits, when it has a deadline. */
export function forwardedAskMessage(rule: string, action: string, waitMs: number | undefined): string {
  return `${askDialogMessage(rule, action)}${waitsSentence("The asking agent", waitMs)}`;
}

/** Dialog title when the classifier soft-denied an action and the user may approve it. */
export const SOFT_DENY_DIALOG_TITLE = "Auto mode wants your approval";

/** Title of a soft-deny dialog shown in an ancestor's UI on behalf of a subagent. */
export function forwardedSoftDenyTitle(agentId: string | undefined): string {
  return `${SOFT_DENY_DIALOG_TITLE} for ${agentId ?? "a subagent"}`;
}

/** Options of the soft-deny select dialog. A confirm fallback offers only allow once or deny. */
export const SOFT_DENY_ALLOW_ONCE = "Allow this time";
export const SOFT_DENY_ALLOW_SESSION = "Allow for this session";
export const SOFT_DENY_DENY = "Deny";

/** The scope leads the dialog; the tool, the concrete action, and the classifier's reason follow as evidence. */
export function softDenyDialogMessage(scope: string, tool: string, action: string, reason: string): string {
  return `Allow auto mode to: ${sanitizeScope(scope)}?\n\nAuto mode would block this action. The classifier found a soft-deny match, not a hard deny, and you can override it.\n\nTool: ${tool}\n\nAction:\n${action}\n\nClassifier reason: ${reason}`;
}

/** Message of a forwarded soft-deny dialog; names the subagent and how long it waits. */
export function forwardedSoftDenyMessage(
  agentId: string | undefined,
  scope: string,
  tool: string,
  action: string,
  reason: string,
  waitMs: number | undefined,
): string {
  return `${softDenyDialogMessage(scope, tool, action, reason)}${waitsSentence(agentId ?? "The subagent", waitMs)}`;
}

/** Classifier note for a `permissions.ask` match that no user was asked about. */
export function headlessAskNote(rule: string): string {
  return `A permissions.ask rule (${rule}) matched this action, but this session has no interactive UI, so no user approved it. The user marked actions like this as needing approval. Block it when the policy leaves any doubt.`;
}

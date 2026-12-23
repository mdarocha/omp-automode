import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeScope } from "./approvals.ts";

/** Dialog title in a session that asks its own user. */
export const ASK_DIALOG_TITLE = "Auto mode permission ask";

/**
 * How long an approval dialog may stay open, or `undefined` for no deadline.
 * `configuredSeconds` (`askTimeoutSeconds`) wins over OMP's `ask.timeout`
 * (`ompSeconds`); 0 means none.
 */
export function askDeadlineMs(
  configuredSeconds: number | undefined,
  ompSeconds: number | undefined,
): number | undefined {
  const seconds = configuredSeconds ?? ompSeconds;
  return seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;
}

/** A dialog that nobody answered in time, for `timedOutPhrase`. */
export type AskTimeout = {
  /** Whole seconds the dialog stayed open. */
  seconds: number;
  /** True when the dialog was shown in an ancestor session. */
  forwarded: boolean;
};

/** The start of a block reason for a dialog that timed out. */
export function timedOutPhrase({ seconds, forwarded }: AskTimeout): string {
  return `No answer from ${forwarded ? "the parent session" : "the user"} within ${seconds}s`;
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

/** Title of a `permissions.ask` dialog; `from` names the subagent it is shown for. */
export function askDialogTitle(from?: string): string {
  return from === undefined ? ASK_DIALOG_TITLE : `${ASK_DIALOG_TITLE} from ${from}`;
}

/** Why a `permissions.ask` dialog opens. */
export function askReason(rule: string): string {
  return `matches permissions.ask rule ${rule}. The classifier still reviews the call after you approve it.`;
}

export function askDialogMessage(tool: string, rule: string, details: string): string {
  return `Tool: ${tool}\n${details}\n\nReason: ${askReason(rule)}`;
}

/** Dialog title when the classifier soft-denied an action and the user may approve it. */
export const SOFT_DENY_DIALOG_TITLE = "Auto mode wants your approval";

/** Title of a soft-deny dialog; `from` names the subagent it is shown for. */
export function softDenyDialogTitle(from?: string): string {
  return from === undefined ? SOFT_DENY_DIALOG_TITLE : `${SOFT_DENY_DIALOG_TITLE} for ${from}`;
}

/** Options of the soft-deny select dialog. A confirm fallback offers only allow once or deny. */
export const SOFT_DENY_ALLOW_ONCE = "Allow this time";
export const SOFT_DENY_ALLOW_SESSION = "Allow for this session";
export const SOFT_DENY_DENY = "Deny";

/** The scope leads the dialog; the call and the classifier's reason follow as evidence. */
export function softDenyDialogMessage(scope: string, tool: string, details: string, reason: string): string {
  return `Allow auto mode to: ${sanitizeScope(scope)}?\n\nTool: ${tool}\n${details}\n\nReason: ${reason}`;
}

/**
 * Label of the approval prompt's session choice. A classifier that names no
 * scope (Jev) has the action itself as the scope, which the prompt already shows.
 */
export function approveSessionLabel(approvalScope: string | undefined): string {
  return approvalScope === undefined
    ? "Approve this exact call for this session"
    : `Approve for this session: ${sanitizeScope(approvalScope)}`;
}

/** Classifier note for a `permissions.ask` match that no user was asked about. */
export function headlessAskNote(rule: string): string {
  return `A permissions.ask rule (${rule}) matched this action, but this session has no interactive UI, so no user approved it. The user marked actions like this as needing approval. Block it when the policy leaves any doubt.`;
}

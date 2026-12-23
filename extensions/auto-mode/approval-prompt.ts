import { truncateMiddle } from "./utils.ts";

/** OMP's approval prompt (`ctx.ui.approve`). Its panel draws the title's tool, the `Origin:` and `Reason:` lines, and a `bash` command each in their own style. */
export type ApprovalPrompt = {
  /** Title line, then the details. Shown on request, and by hosts without a compact view. */
  full: string;
  compact: string;
  shellCommand?: string;
  /** Label of the session-wide approval; absent when it is not on offer. */
  session?: string;
};

/** What OMP's `ctx.ui.approve` resolves to. Grants are never offered here, so any other answer is a denial. */
export type ApprovalAnswer = "once" | "session" | "deny";

export type ApprovalRequest = {
  toolName: string;
  input: Record<string, unknown>;
  /** Why auto mode asks. */
  reason: string;
  /** The subagent the dialog is shown for. */
  from?: string;
  session?: string;
};

const MAX_DETAILS_CHARS = 6000;

/** Bash inputs that do not change what the command does, so the command alone describes the call. */
const COSMETIC_BASH_INPUTS = new Set(["command", "description", "timeout"]);

/** Spell out control and format characters, which could otherwise hide or reorder what the user reads. */
function visible(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Cf}]/gu,
    (char) => char === "\n" || char === "\t" ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

function oneLine(text: string): string {
  return visible(text.replace(/\s+/g, " ").trim());
}

function detailText(value: unknown): string {
  return visible(typeof value === "string" ? value : JSON.stringify(value) ?? String(value));
}

/** The call's inputs, one per entry, each led by its name. */
function details(input: Record<string, unknown>): string[] {
  return Object.entries(input).map(([name, value]) => {
    const text = detailText(value);
    return `${name}:${text.includes("\n") ? "\n" : " "}${text}`;
  });
}

/** A detail as one row that says how many lines it leaves out. */
function summaryRow(detail: string): string {
  const [label = "", ...lines] = detail.split("\n");
  if (lines.length === 0) {
    return label;
  }
  const more = lines.length - 1;
  return `${label} ${lines[0]}${more > 0 ? ` … (+${more} ${more === 1 ? "line" : "lines"})` : ""}`;
}

/** The call's inputs as dialog text, for hosts without an approval prompt. */
export function actionDetails(input: Record<string, unknown>): string {
  return truncateMiddle(details(input).join("\n"), MAX_DETAILS_CHARS);
}

export function approvalPrompt({ toolName, input, reason, from, session }: ApprovalRequest): ApprovalPrompt {
  const header = [
    `Allow tool: ${toolName}`,
    `Origin: auto mode${from === undefined ? "" : `, asking for ${oneLine(from)}`}`,
    `Reason: ${oneLine(reason)}`,
  ];
  // The panel shows a shell command in place of the details, so other inputs would go unseen.
  const isPlainCommand = toolName === "bash" && typeof input.command === "string" &&
    Object.keys(input).every((name) => COSMETIC_BASH_INPUTS.has(name));
  return {
    full: [...header, actionDetails(input)].join("\n"),
    compact: [...header, ...details(input).map(summaryRow)].join("\n"),
    ...(isPlainCommand ? { shellCommand: visible(input.command as string) } : {}),
    ...(session === undefined ? {} : { session }),
  };
}

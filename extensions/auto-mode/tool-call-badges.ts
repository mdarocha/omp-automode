import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getOmpBridge } from "./omp.ts";
import type { DenialRecord } from "./types.ts";

/** The rest of a reason can address the model; expanding the call shows all of it. */
const SENTENCE_BREAK = /(?<=\.)\s+(?=[A-Z])/;

/** The badge already says it. */
const REASON_LEAD = /^Blocked by /;

/** How long a blocked call's card may take to appear before the user is warned another way. */
const CARD_GRACE_MS = 250;

type Span = { t: string; s?: string };

/** The part of OMP's `TranscriptBlock` read here. */
type TranscriptBlock = { type: string; id: string; args?: unknown; isError?: boolean };

/** One row, `label` or else OMP's own summary of the call, with `rows` below it. */
type Presentation = { compact: { label?: string; rows: Span[][] } } | undefined;

/** OMP-only: absent under Pi and on older OMP versions. */
type PresenterHost = {
  registerTranscriptPresenter?(presenter: (block: TranscriptBlock) => Presentation): unknown;
};
type RefreshingUi = { refreshTranscript?(ids: readonly string[]): void };

/**
 * The call with `badge` below it. OMP's summary of a bash call is the intent
 * the model wrote, so the command takes its place.
 */
function badged(block: TranscriptBlock, badge: Span[]): Presentation {
  const command = (block.args as { command?: unknown } | undefined)?.command;
  return {
    compact: {
      ...(typeof command === "string" ? { label: command.replace(/\s+/g, " ").trim() } : {}),
      rows: [badge],
    },
  };
}

export type BadgeSource = {
  icon(): string;
  /** The session's recorded denial of this call, if any. */
  denial(toolCallId: string): DenialRecord | undefined;
  /** A check that `hasUnseenCheck` counted now has its badge. */
  checkSeen(ctx: ExtensionContext): void;
};

/**
 * Marks tool calls in OMP's transcript while they are checked and when they
 * were blocked. OMP asks only while `extensionRenderers.transcriptPresenters`
 * is on, and draws a call that gets no badge as usual.
 *
 * OMP can create a call's card after its `tool_call` hook started, and calls
 * made from inside other calls have none. So a badge counts as seen only once
 * OMP asked about that call.
 */
export class ToolCallBadges {
  readonly #source: BadgeSource;
  readonly #available: boolean;
  readonly #checks = new Set<{ ctx: ExtensionContext; toolCallId: string | undefined }>();
  readonly #asked = new Set<string>();

  constructor(pi: ExtensionAPI, source: BadgeSource) {
    this.#source = source;
    const host = pi as PresenterHost;
    this.#available = host.registerTranscriptPresenter !== undefined;
    host.registerTranscriptPresenter?.((block) => this.#present(block));
  }

  /** Badge the call until the returned function runs. */
  startChecking(ctx: ExtensionContext, toolCallId: string | undefined): () => void {
    const check = { ctx, toolCallId };
    this.#checks.add(check);
    this.#refresh(ctx, toolCallId);
    return () => {
      this.#checks.delete(check);
      this.#refresh(ctx, toolCallId);
    };
  }

  /** Whether a check is running that the user sees no badge for. */
  hasUnseenCheck(): boolean {
    return [...this.#checks].some(({ toolCallId }) => !this.#seen(toolCallId));
  }

  /** Badge a call whose denial was just recorded. `warn` runs if the user gets to see no badge. */
  markBlocked(ctx: ExtensionContext, toolCallId: string | undefined, warn: () => void): void {
    this.#refresh(ctx, toolCallId);
    if (this.#seen(toolCallId)) {
      return;
    }
    if (!this.#available || !toolCallId) {
      warn();
      return;
    }
    setTimeout(() => {
      if (!this.#seen(toolCallId)) {
        warn();
      }
    }, CARD_GRACE_MS);
  }

  #refresh(ctx: ExtensionContext, toolCallId: string | undefined): void {
    if (ctx.hasUI && toolCallId) {
      (ctx.ui as RefreshingUi).refreshTranscript?.([toolCallId]);
    }
  }

  #seen(toolCallId: string | undefined): boolean {
    // OMP also asks about calls it hides.
    return toolCallId !== undefined && this.#asked.has(toolCallId) &&
      getOmpBridge()?.showsToolActivity() === true;
  }

  #present(block: TranscriptBlock): Presentation {
    if (block.type !== "toolCall") {
      return undefined;
    }
    const check = [...this.#checks].find(({ toolCallId }) => toolCallId === block.id);
    if (!this.#asked.has(block.id)) {
      this.#asked.add(block.id);
      if (check) {
        // OMP is drawing the transcript right now.
        queueMicrotask(() => this.#source.checkSeen(check.ctx));
      }
    }

    const icon = this.#source.icon();
    if (check) {
      return badged(block, [{ t: `${icon} checking…`, s: "accent" }]);
    }

    // Only a call that failed can have been blocked; never hide the output of one that ran.
    const denial = block.isError ? this.#source.denial(block.id) : undefined;
    return denial && badged(block, [
      { t: `${icon} blocked`, s: "error" },
      { t: ` · ${denial.reason.replace(REASON_LEAD, "").split(SENTENCE_BREAK, 1)[0]}`, s: "muted" },
    ]);
  }
}

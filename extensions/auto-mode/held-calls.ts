import type { ClassifyResult } from "./types.ts";

/**
 * What a tool call has asked the user so far. It outlives the `tool_call`
 * handler: OMP ends a subagent's handler at a fixed timeout, so the subagent
 * repeats the call and the repeat picks up the same questions and answers.
 */
export class HeldCall {
  /** The verdict the user is asked about; a repeat is not classified again. */
  decision?: ClassifyResult;
  /** Keep the questions for a repeat of the call instead of dropping them with this one. */
  keep = false;
  inUse = true;
  readonly #questions = new Map<string, Promise<unknown>>();

  /**
   * The answer to question `id`, opened with `open` unless an earlier call
   * did. `undefined` when `timeLeftMs` runs out first; the question then
   * stays open for the repeat.
   */
  async ask<T>(id: string, open: () => Promise<T>, timeLeftMs: number | undefined): Promise<T | undefined> {
    let question = this.#questions.get(id) as Promise<T> | undefined;
    if (!question) {
      question = open();
      // It can fail while no call is waiting on it.
      question.catch(() => undefined);
      this.#questions.set(id, question);
    }
    if (timeLeftMs === undefined) {
      return await question;
    }

    let timer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        this.keep = true;
        resolve(undefined);
      }, timeLeftMs);
    });
    try {
      return await Promise.race([question, outOfTime]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Identical calls of one session, matched by tool, input, and working directory. */
export class HeldCalls {
  readonly #calls = new Map<string, HeldCall>();

  static key(toolName: string, input: Record<string, unknown>, cwd: string): string {
    // A model may repeat the arguments in another order.
    return JSON.stringify([toolName, cwd, Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1))]);
  }

  claim(key: string): HeldCall {
    const held = this.#calls.get(key);
    // One answer covers one call, so a parallel identical call asks for itself.
    if (held && !held.inUse) {
      held.inUse = true;
      held.keep = false;
      return held;
    }
    const fresh = new HeldCall();
    this.#calls.set(key, fresh);
    return fresh;
  }

  release(key: string, held: HeldCall): void {
    held.inUse = false;
    if (!held.keep && this.#calls.get(key) === held) {
      this.#calls.delete(key);
    }
  }
}

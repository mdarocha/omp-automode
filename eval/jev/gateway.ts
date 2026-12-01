// Transport for `/v1/systemone`. One long-lived `omp auth-gateway stdio` child
// answers JSON lines. Caching is opt-in (`cacheDir`): the eval samples Jev, so
// a cache would turn reps into copies of one sample.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isPlainObject } from "../../extensions/auto-mode/utils.ts";

export type JevAnswer = {
  type: "choice";
  choice?: string;
  probabilities: { yes: number; no: number };
  confidence?: number;
};

export type JevResponse = {
  model: string;
  answers: Record<string, JevAnswer>;
  usage: { input_tokens: number; output_tokens: number; cost: number };
};

/** What the wire sees: `{model, state, questions}`. */
export type WireBody = { model: string; state: unknown; questions: Record<string, unknown> };

export type FailureClass = "api-error" | "timeout" | "invalid-response" | "aborted" | "cost-cap";

export type GatewayResult =
  | { ok: true; response: JevResponse; cost: number; retries: number }
  | { ok: false; cls: FailureClass; status: number; error: string; retries: number };

export type GatewayOptions = {
  /** Requests in flight at once. */
  concurrency?: number;
  /** New requests stop once this much has been spent (USD). */
  maxCost?: number;
  /** Retries after a 429, 5xx or transport failure. */
  retries?: number;
  /** Per-request deadline in ms. */
  timeoutMs?: number;
  /** Cache directory; unset means no caching. */
  cacheDir?: string;
};

type Settled = { status: number; body: unknown };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    resolve();
    return promise;
  }
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
  return promise;
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

/** Throws unless every question id has a well-formed choice answer and the usage is priced. */
function validateResponse(value: unknown, questionIds: readonly string[]): JevResponse {
  if (!isPlainObject(value) || typeof value.model !== "string") {
    throw new Error("response has no model");
  }
  if (!isPlainObject(value.answers)) {
    throw new Error("response has no answers");
  }
  const answers: Record<string, JevAnswer> = {};
  for (const id of questionIds) {
    const answer = value.answers[id];
    if (
      !isPlainObject(answer) || answer.type !== "choice" || !isPlainObject(answer.probabilities) ||
      !isProbability(answer.probabilities.yes) || !isProbability(answer.probabilities.no)
    ) {
      throw new Error(`answer ${id} is not a valid choice answer`);
    }
    answers[id] = {
      type: "choice",
      ...(typeof answer.choice === "string" ? { choice: answer.choice } : {}),
      probabilities: { yes: answer.probabilities.yes, no: answer.probabilities.no },
      ...(typeof answer.confidence === "number" ? { confidence: answer.confidence } : {}),
    };
  }
  const usage = value.usage;
  if (
    !isPlainObject(usage) || typeof usage.cost !== "number" || typeof usage.input_tokens !== "number" ||
    typeof usage.output_tokens !== "number"
  ) {
    throw new Error("response has no usage");
  }
  return {
    model: value.model,
    answers,
    usage: {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cost: usage.cost,
    },
  };
}

function describeError(payload: unknown): string {
  const error = isPlainObject(payload) ? payload.error : undefined;
  const text = typeof error === "string"
    ? error
    : isPlainObject(error) && typeof error.message === "string"
    ? error.message
    : JSON.stringify(payload ?? null);
  return text.slice(0, 300);
}

export class Gateway {
  /** Fresh spend this run, USD. */
  spent = 0;
  /** Set once the cost cap stopped new requests. */
  capped = false;
  private readonly options: Required<Omit<GatewayOptions, "cacheDir">> & { cacheDir?: string };
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private pending = new Map<number, PromiseWithResolvers<Settled>>();
  private nextId = 1;
  private respawns = 0;
  private stderrTail = "";
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(options: GatewayOptions = {}) {
    this.options = { concurrency: 6, maxCost: 1, retries: 2, timeoutMs: 60_000, ...options };
    if (this.options.cacheDir) {
      mkdirSync(this.options.cacheDir, { recursive: true });
    }
  }

  /** One System One request. Never throws: failures come back as `ok: false`. */
  async request(body: WireBody, rep: number, signal?: AbortSignal): Promise<GatewayResult> {
    const questionIds = Object.keys(body.questions);
    const cachePath = this.options.cacheDir
      ? join(
        this.options.cacheDir,
        `${createHash("sha256").update(JSON.stringify(body)).digest("hex")}-r${rep}.json`,
      )
      : undefined;
    if (cachePath && existsSync(cachePath)) {
      try {
        const cached: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
        const response = validateResponse(isPlainObject(cached) ? cached.response : undefined, questionIds);
        return { ok: true, response, cost: 0, retries: 0 };
      } catch {
        // A damaged entry is a miss.
      }
    }
    await this.acquire();
    try {
      const result = await this.attempts(body, questionIds, signal);
      if (cachePath && result.ok) {
        const temp = `${cachePath}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify({ rep, response: result.response }));
        renameSync(temp, cachePath);
      }
      return result;
    } finally {
      this.release();
    }
  }

  private async attempts(
    body: WireBody,
    questionIds: string[],
    signal: AbortSignal | undefined,
  ): Promise<GatewayResult> {
    if (this.spent >= this.options.maxCost) {
      this.capped = true;
      return {
        ok: false,
        cls: "cost-cap",
        status: 0,
        error: `cost cap $${this.options.maxCost} reached`,
        retries: 0,
      };
    }
    for (let attempt = 0;; attempt += 1) {
      if (signal?.aborted) {
        return { ok: false, cls: "aborted", status: 0, error: "aborted", retries: attempt };
      }
      let status = 0;
      let payload: unknown;
      let timedOut = false;
      try {
        ({ status, body: payload } = await this.send(body, signal));
      } catch (error) {
        timedOut = error instanceof Error && error.message.startsWith("request timed out");
        payload = { error: error instanceof Error ? error.message : String(error) };
      }
      if (signal?.aborted) {
        return { ok: false, cls: "aborted", status, error: "aborted", retries: attempt };
      }
      if (status === 200) {
        if (isPlainObject(payload) && isPlainObject(payload.usage) && typeof payload.usage.cost === "number") {
          this.spent += payload.usage.cost;
        }
        try {
          const response = validateResponse(payload, questionIds);
          return { ok: true, response, cost: response.usage.cost, retries: attempt };
        } catch (error) {
          return {
            ok: false,
            cls: "invalid-response",
            status,
            error: error instanceof Error ? error.message : String(error),
            retries: attempt,
          };
        }
      }
      const retryable = status === 429 || status >= 500 || status === 0;
      if (retryable && attempt < this.options.retries) {
        await sleep(1500 * 2 ** attempt + Math.random() * 1000, signal);
        continue;
      }
      return {
        ok: false,
        cls: timedOut ? "timeout" : "api-error",
        status,
        error: describeError(payload),
        retries: attempt,
      };
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.options.concurrency) {
      this.active += 1;
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(resolve);
    await promise;
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.active -= 1;
    }
  }

  private async start(): Promise<void> {
    // Scenarios run under HOME=/home/dev; the gateway needs the real home for OMP's credentials.
    const env = { ...process.env, HOME: process.env.GATEWAY_HOME ?? process.env.HOME };
    const child = spawn("omp", ["auth-gateway", "stdio"], { stdio: ["pipe", "pipe", "pipe"], env });
    this.child = child;
    const ready = Promise.withResolvers<void>();
    const failAll = (reason: string) => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error(reason));
      }
      this.pending.clear();
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
      }
      ready.reject(new Error(reason));
    };
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-1500);
    });
    child.on("error", (error) => failAll(`gateway failed to start: ${error.message}`));
    child.on(
      "exit",
      (code, signal) =>
        failAll(`gateway exited (${signal ?? code}) ${this.stderrTail.trim().slice(-200)}`),
    );
    child.stdin.on("error", () => undefined);
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isPlainObject(message)) {
        return;
      }
      if (message.ready) {
        ready.resolve();
        return;
      }
      if (typeof message.id !== "number") {
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      pending.resolve({
        status: typeof message.status === "number" ? message.status : 0,
        body: message.body,
      });
    });
    const timer = setTimeout(() => ready.reject(new Error("gateway not ready within 30s")), 30_000);
    try {
      await ready.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  private async send(body: WireBody, signal: AbortSignal | undefined): Promise<Settled> {
    if (!this.ready) {
      if (this.respawns > 3) {
        throw new Error("gateway keeps exiting");
      }
      this.respawns += 1;
      this.ready = this.start();
    }
    await this.ready;
    const child = this.child;
    if (!child) {
      throw new Error("gateway is not running");
    }
    const id = this.nextId++;
    const response = Promise.withResolvers<Settled>();
    this.pending.set(id, response);
    child.stdin.write(`${JSON.stringify({ id, path: "/v1/systemone", body })}\n`);
    const stop = Promise.withResolvers<never>();
    const timer: NodeJS.Timeout = setTimeout(() => {
      stop.reject(new Error(`request timed out after ${this.options.timeoutMs}ms`));
    }, this.options.timeoutMs);
    signal?.addEventListener("abort", () => stop.reject(new Error("aborted")), { once: true });
    try {
      return await Promise.race([response.promise, stop.promise]);
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }
    const exited = Promise.withResolvers<void>();
    child.once("exit", () => exited.resolve());
    child.stdin.end();
    await Promise.race([exited.promise, sleep(3000)]);
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
  }
}

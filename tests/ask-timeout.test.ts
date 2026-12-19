import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTick } from "node:timers/promises";
import {
	askDeadlineMs,
	buildEffectiveConfigFromSources,
	createPiAutomode,
	type ClassifyResult,
	type EffectiveConfig,
	MAX_ASK_TIMEOUT_SECONDS,
	type OmpBridge,
	parseToolPattern,
	setOmpBridgeForTesting,
	SOFT_DENY_ALLOW_SESSION,
	SOFT_DENY_DENY,
	validateSettingsFile,
} from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx, createFakePi } from "./test-helpers.ts";

const SOFT_DENY: ClassifyResult = {
	decision: "block",
	tier: "soft_deny",
	reason: "git push to main is outside the authorized scope",
	approvalScope: "push to main of the current repository",
	askUser: true,
};
const CALL = { toolName: "bash", input: { command: "git push origin main" } };

type DialogOptions = {
	signal?: AbortSignal;
	timeout?: number;
	onTimeout?: () => void;
	onTimeoutReset?: () => void;
	initialIndex?: number;
};
type Dialog = { title: string; choices: string[]; options: DialogOptions };
type Respond = (dialog: Dialog) => string | undefined | Promise<string | undefined>;
type ToolCallResult = { block?: boolean; reason?: string } | undefined;

type BridgeOptions = { toolCallTimeoutMs?: number; askTimeoutSeconds?: number };

/** A fake OMP bridge that records its terminal notifications. */
function installBridge(options: BridgeOptions = {}): string[] {
	const notices: string[] = [];
	const bridge = {
		roleChain: () => [],
		toolCallTimeoutMs: () => options.toolCallTimeoutMs ?? 30_000,
		askTimeoutSeconds: () => options.askTimeoutSeconds ?? 0,
		notifyAsk: (body: string) => {
			notices.push(body);
		},
	} as unknown as OmpBridge;
	setOmpBridgeForTesting(bridge);
	return notices;
}

/** The dialog stays open until its signal aborts, as a user who does not answer. */
const unanswered: Respond = ({ options }) => {
	const { promise, resolve } = Promise.withResolvers<undefined>();
	options.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
	return promise;
};

async function startSession(options: {
	name: string;
	hasUI?: boolean;
	parentSession?: string;
	config?: EffectiveConfig;
	classifier?: (action: string) => ClassifyResult;
	respond?: Respond;
}) {
	const fake = createFakePi();
	createPiAutomode({
		loadConfig: () => options.config ?? baseConfig(),
		classifyAction: async (_ctx, _config, action) => options.classifier?.(action) ?? SOFT_DENY,
	})(fake.pi);
	const dialogs: Dialog[] = [];
	const respond = options.respond ?? (({ choices }) => choices[0] ?? "yes");
	const hasUI = options.hasUI ?? true;
	const ctx = createFakeCtx(fake.entries, {
		sessionFile: `/sessions/${options.name}.jsonl`,
		sessionId: `${options.name}-id`,
		parentSession: options.parentSession,
		agent: hasUI ? { kind: "main", id: "Main" } : { kind: "sub", id: "Worker" },
		hasUI,
		ui: {
			...createFakeCtx().ui,
			confirm: async (title: string, message: string, dialogOptions: DialogOptions = {}) => {
				const dialog = { title: `${title}\n\n${message}`, choices: [], options: dialogOptions };
				dialogs.push(dialog);
				return await respond(dialog) === "yes";
			},
			select: async (title: string, choices: string[], dialogOptions: DialogOptions = {}) => {
				const dialog = { title, choices: [...choices], options: dialogOptions };
				dialogs.push(dialog);
				return await respond(dialog);
			},
		},
	});
	const emit = (event: string, payload: unknown) => fake.emit(event, payload, ctx);
	await emit("session_start", { type: "session_start" });
	return {
		dialogs,
		toolCall: async (call: { toolName: string; input: unknown } = CALL) =>
			await emit("tool_call", call) as ToolCallResult,
	};
}

function startWorker(parent: string, options: Partial<Parameters<typeof startSession>[0]> = {}) {
	return startSession({
		name: `${parent}/Worker`,
		hasUI: false,
		parentSession: `/sessions/${parent}.jsonl`,
		...options,
	});
}

test.afterEach(() => {
	setOmpBridgeForTesting(undefined);
});

// ---------------------------------------------------------------- the deadline

test("askTimeoutSeconds beats OMP's ask.timeout, 0 means none, and a forwarded dialog is capped by its budget", () => {
	assert.equal(askDeadlineMs(undefined, undefined), undefined);
	assert.equal(askDeadlineMs(undefined, 45), 45_000);
	assert.equal(askDeadlineMs(20, 45), 20_000);
	assert.equal(askDeadlineMs(0, 45), undefined);
	assert.equal(askDeadlineMs(undefined, 0), undefined);
	assert.equal(askDeadlineMs(undefined, undefined, 27_000), 27_000);
	assert.equal(askDeadlineMs(0, 45, 27_000), 27_000);
	assert.equal(askDeadlineMs(120, undefined, 27_000), 27_000);
	assert.equal(askDeadlineMs(10, undefined, 27_000), 10_000);
});

test("askTimeoutSeconds is a whole number of seconds, accepted in user config only", () => {
	for (const value of [0, 30, MAX_ASK_TIMEOUT_SECONDS]) {
		const settings = { autoMode: { askTimeoutSeconds: value } };
		assert.deepEqual(validateSettingsFile(settings, "test"), []);
		assert.equal(buildEffectiveConfigFromSources({ globalSettings: [settings] }).askTimeoutSeconds, value);
	}
	for (const value of [-1, 1.5, MAX_ASK_TIMEOUT_SECONDS + 1, "30", null]) {
		const invalid = { autoMode: { askTimeoutSeconds: value } } as never;
		assert.deepEqual(validateSettingsFile(invalid, "test"), [
			`test: autoMode.askTimeoutSeconds must be an integer from 0 through ${MAX_ASK_TIMEOUT_SECONDS}`,
		]);
		assert.equal(
			buildEffectiveConfigFromSources({
				globalSettings: [{ autoMode: { askTimeoutSeconds: 30 } }],
				projectLocalSettings: [invalid],
			}).askTimeoutSeconds,
			30,
		);
	}
	assert.equal(buildEffectiveConfigFromSources({}).askTimeoutSeconds, undefined);

	const config = buildEffectiveConfigFromSources({
		globalSettings: [{ autoMode: { askTimeoutSeconds: 30 } }],
		projectLocalSettings: [{ autoMode: { askTimeoutSeconds: 60 } }],
		projectSharedSettings: [{ autoMode: { askTimeoutSeconds: 5 } } as never],
	});
	assert.equal(config.askTimeoutSeconds, 60);
	const shared = buildEffectiveConfigFromSources({
		projectSharedSettings: [{ autoMode: { askTimeoutSeconds: 5 } } as never],
	});
	assert.equal(shared.askTimeoutSeconds, undefined);
});

// ---------------------------------------------------------------- the session's own dialog

test("a dialog in the session's own UI runs OMP's countdown for ask.timeout and opens on Deny", async () => {
	installBridge({ askTimeoutSeconds: 45 });
	const session = await startSession({ name: "own-omp" });

	assert.equal(await session.toolCall(), undefined);

	assert.equal(session.dialogs.length, 1);
	const [dialog] = session.dialogs;
	assert.equal(dialog?.options.timeout, 45_000);
	assert.equal(dialog?.choices[dialog.options.initialIndex ?? -1], SOFT_DENY_DENY);
});

test("askTimeoutSeconds overrides ask.timeout, and 0 asks without a deadline", async () => {
	installBridge({ askTimeoutSeconds: 45 });
	const shorter = await startSession({ name: "own-set", config: baseConfig({ askTimeoutSeconds: 20 }) });
	await shorter.toolCall();
	assert.equal(shorter.dialogs[0]?.options.timeout, 20_000);

	const none = await startSession({ name: "own-zero", config: baseConfig({ askTimeoutSeconds: 0 }) });
	await none.toolCall();
	assert.equal(none.dialogs[0]?.options.timeout, undefined);
	assert.equal(none.dialogs[0]?.options.initialIndex, undefined);
});

test("with no OMP and no setting the dialog has no deadline", async () => {
	const session = await startSession({ name: "own-pi" });

	assert.equal(await session.toolCall(), undefined);

	assert.equal(session.dialogs[0]?.options.timeout, undefined);
});

test("a countdown that runs out blocks even when the selector then picks an approval", async () => {
	installBridge({ askTimeoutSeconds: 30 });
	// OMP's selector reports the end of the countdown, then picks the highlighted option.
	const session = await startSession({
		name: "own-runout",
		respond: ({ options }) => {
			options.onTimeout?.();
			return SOFT_DENY_ALLOW_SESSION;
		},
	});

	const first = await session.toolCall();
	const second = await session.toolCall();

	assert.equal(first?.block, true);
	assert.match(first?.reason ?? "", /No answer from the user within 30s when asked for approval/);
	// A timeout is not remembered: the next call asks again.
	assert.equal(second?.block, true);
	assert.equal(session.dialogs.length, 2);
});

test("a UI that ends the dialog at the deadline without saying so also blocks", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ askTimeoutSeconds: 30 });
	let aborted = false;
	const session = await startSession({
		name: "own-silent",
		respond: async (dialog) => {
			const answer = await unanswered(dialog);
			aborted = dialog.options.signal?.aborted === true;
			return answer;
		},
	});

	const pending = session.toolCall();
	await nextTick();
	t.mock.timers.tick(29_999);
	assert.equal(aborted, false);
	t.mock.timers.tick(1);
	const result = await pending;

	assert.equal(aborted, true);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /No answer from the user within 30s when asked for approval/);
});

test("a countdown restarted by a key press restarts the local deadline too", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ askTimeoutSeconds: 30 });
	let aborted = false;
	const session = await startSession({
		name: "own-restart",
		respond: async (dialog) => {
			const answer = await unanswered(dialog);
			aborted = true;
			return answer;
		},
	});

	const pending = session.toolCall();
	await nextTick();
	t.mock.timers.tick(20_000);
	// OMP's selector restarts its countdown on every key.
	session.dialogs[0]?.options.onTimeoutReset?.();
	t.mock.timers.tick(29_999);
	assert.equal(aborted, false);
	t.mock.timers.tick(1);
	assert.equal((await pending)?.block, true);
	assert.equal(aborted, true);
});

test("a permissions.ask confirm under a deadline opens on No and blocks when the countdown runs out", async () => {
	installBridge({ askTimeoutSeconds: 30 });
	const rule = parseToolPattern("bash(git push*)");
	assert.ok(rule);
	const session = await startSession({
		name: "own-confirm",
		config: baseConfig({ permissionAsk: [rule] }),
		respond: ({ options }) => {
			options.onTimeout?.();
			return "yes";
		},
	});

	const result = await session.toolCall();

	assert.equal(session.dialogs[0]?.options.timeout, 30_000);
	assert.equal(session.dialogs[0]?.options.initialIndex, 1);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /No answer from the user within 30s for permissions\.ask: bash\(git push\*\)/);
});

test("a decline before the deadline stays a decline", async () => {
	installBridge({ askTimeoutSeconds: 30 });
	const session = await startSession({ name: "own-decline", respond: () => SOFT_DENY_DENY });

	const result = await session.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /User declined/);
});

// ---------------------------------------------------------------- the forwarded dialog

test("a forwarded dialog ends before OMP's tool_call timeout and says how long the subagent waits", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000 });
	let dialogSignal: AbortSignal | undefined;
	const main = await startSession({
		name: "fwd-budget",
		respond: (dialog) => {
			dialogSignal = dialog.options.signal;
			return unanswered(dialog);
		},
	});
	const worker = await startWorker("fwd-budget");

	const pending = worker.toolCall();
	await nextTick();
	assert.match(main.dialogs[0]?.title ?? "", /Worker/);
	// OMP's 30 s minus the 3 s that auto mode keeps back.
	assert.match(main.dialogs[0]?.title ?? "", /waits 27 seconds for an answer/);
	t.mock.timers.tick(26_999);
	assert.equal(dialogSignal?.aborted, false);
	t.mock.timers.tick(1);
	const result = await pending;

	assert.equal(dialogSignal?.aborted, true);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /No answer from the parent session within 27s when asked for approval/);
});

test("a forwarded dialog gets the budget that the classifier left, and OMP's raised timeout lengthens it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 90_000 });
	const main = await startSession({ name: "fwd-left", respond: unanswered });
	const worker = await startWorker("fwd-left", {
		classifier: () => {
			t.mock.timers.tick(5_000);
			return SOFT_DENY;
		},
	});

	const pending = worker.toolCall();
	await nextTick();
	assert.match(main.dialogs[0]?.title ?? "", /waits 82 seconds for an answer/);
	t.mock.timers.tick(82_000);
	assert.match((await pending)?.reason ?? "", /within 82s/);
});

test("a forwarded dialog follows ask.timeout and askTimeoutSeconds when they are shorter than the budget", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 90_000, askTimeoutSeconds: 10 });
	const main = await startSession({ name: "fwd-omp", respond: unanswered });
	const viaOmp = await startWorker("fwd-omp");
	const pendingOmp = viaOmp.toolCall();
	await nextTick();
	assert.match(main.dialogs[0]?.title ?? "", /waits 10 seconds/);
	t.mock.timers.tick(10_000);
	assert.match((await pendingOmp)?.reason ?? "", /within 10s/);

	const viaConfig = await startWorker("fwd-omp", { config: baseConfig({ askTimeoutSeconds: 20 }) });
	const pendingConfig = viaConfig.toolCall();
	await nextTick();
	assert.match(main.dialogs[1]?.title ?? "", /waits 20 seconds/);
	t.mock.timers.tick(20_000);
	assert.match((await pendingConfig)?.reason ?? "", /within 20s/);
});

test("a forwarded dialog is not opened when the subagent's budget is spent", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000 });
	const main = await startSession({ name: "fwd-spent" });
	const worker = await startWorker("fwd-spent", {
		classifier: () => {
			t.mock.timers.tick(29_000);
			return SOFT_DENY;
		},
	});

	const result = await worker.toolCall();

	assert.equal(main.dialogs.length, 0);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /No time was left to ask the parent session/);
});

test("permissions.ask in a subagent uses the same deadline", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000 });
	const rule = parseToolPattern("bash(git push*)");
	assert.ok(rule);
	const main = await startSession({ name: "fwd-ask", respond: unanswered });
	const worker = await startWorker("fwd-ask", { config: baseConfig({ permissionAsk: [rule] }) });

	const pending = worker.toolCall();
	await nextTick();
	assert.match(main.dialogs[0]?.title ?? "", /Worker/);
	t.mock.timers.tick(27_000);
	const result = await pending;

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /No answer from the parent session within 27s for permissions\.ask: bash\(git push\*\)/);
});

// ---------------------------------------------------------------- notifications

test("a dialog notifies the terminal as OMP's ask does, and an action nobody is asked about does not", async () => {
	const notices = installBridge();
	const session = await startSession({ name: "notify-own" });

	await session.toolCall();
	assert.deepEqual(notices, ["Auto mode is waiting for your approval"]);

	const allowed = await startSession({
		name: "notify-allowed",
		classifier: () => ({ decision: "allow", tier: "none", reason: "fine" }),
	});
	await allowed.toolCall();
	assert.equal(notices.length, 1);
});

test("a dialog forwarded for a subagent names the subagent in the notification", async () => {
	const notices = installBridge();
	await startSession({ name: "notify-fwd" });
	const worker = await startWorker("notify-fwd");

	await worker.toolCall();

	assert.deepEqual(notices, ["Worker is waiting for your approval"]);
});

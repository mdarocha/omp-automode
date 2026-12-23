import test, { type TestContext } from "node:test";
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
	SOFT_DENY_ALLOW_ONCE,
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
	onTimeoutStart?: () => void;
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
	timeoutStartsOnPresentation?: boolean;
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
			timeoutStartsOnPresentation: options.timeoutStartsOnPresentation,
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
		emit,
		state: () => fake.entries.filter((entry) => entry.customType === "pi-automode-state").at(-1)?.data,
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

test("askTimeoutSeconds beats OMP's ask.timeout, and 0 means none", () => {
	assert.equal(askDeadlineMs(undefined, undefined), undefined);
	assert.equal(askDeadlineMs(undefined, 45), 45_000);
	assert.equal(askDeadlineMs(20, 45), 20_000);
	assert.equal(askDeadlineMs(0, 45), undefined);
	assert.equal(askDeadlineMs(undefined, 0), undefined);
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

const STILL_OPEN = /dialog stays open in the parent session.*repeat exactly the same bash call/;

/** A dialog that the test answers with `answer`; it closes unanswered when its signal aborts. */
function heldDialog() {
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	const respond: Respond = ({ options }) => {
		options.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
		return promise;
	};
	return { respond, answer: resolve };
}

function askRule() {
	const rule = parseToolPattern("bash(git push*)");
	assert.ok(rule);
	return rule;
}

/** A subagent whose first call ran out of handler time while `dialog` stays open in the parent. */
async function startPending(
	t: TestContext,
	name: string,
	options: Partial<Parameters<typeof startSession>[0]> = {},
	bridge: BridgeOptions = {},
) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000, ...bridge });
	const dialog = heldDialog();
	const main = await startSession({ name, respond: dialog.respond });
	let classified = 0;
	const worker = await startWorker(name, {
		...options,
		classifier: (action) => {
			classified += 1;
			return options.classifier?.(action) ?? SOFT_DENY;
		},
	});
	const first = worker.toolCall();
	await nextTick();
	// OMP's 30 s minus the 3 s that auto mode keeps back.
	t.mock.timers.tick(27_000);
	return { main, worker, dialog, first: await first, classified: () => classified };
}

test("a forwarded dialog outlives OMP's tool_call timeout and the refusal asks for the same call again", async (t) => {
	const { main, first } = await startPending(t, "fwd-open");

	assert.equal(first?.block, true);
	assert.match(first?.reason ?? "", STILL_OPEN);
	assert.doesNotMatch(first?.reason ?? "", /Report the block/);
	assert.equal(main.dialogs[0]?.options.signal?.aborted, false);
});

test("a repeated call joins the open dialog and runs once the user approves", async (t) => {
	const { main, worker, dialog, classified } = await startPending(t, "fwd-join");

	const repeat = worker.toolCall();
	await nextTick();
	dialog.answer(SOFT_DENY_ALLOW_ONCE);

	assert.equal(await repeat, undefined);
	assert.equal(main.dialogs.length, 1);
	assert.equal(classified(), 1);
});

test("an answer given between two calls settles the next one, once", async (t) => {
	const { main, worker, dialog, classified } = await startPending(t, "fwd-between");
	dialog.answer(SOFT_DENY_ALLOW_ONCE);
	await nextTick();

	assert.equal(await worker.toolCall(), undefined);
	assert.equal(classified(), 1);

	// "Allow this time" covered that call only.
	await worker.toolCall();
	assert.equal(classified(), 2);
	assert.equal(main.dialogs.length, 2);
});

test("a late decline blocks the repeated call", async (t) => {
	const { worker, dialog } = await startPending(t, "fwd-late-deny");
	dialog.answer(SOFT_DENY_DENY);
	await nextTick();

	assert.match((await worker.toolCall())?.reason ?? "", /User declined/);
});

test("an open dialog answers for the identical call only", async (t) => {
	const { worker, dialog, classified } = await startPending(t, "fwd-other", {
		classifier: () => ({ ...SOFT_DENY, approvalScope: undefined }),
	});
	dialog.answer(SOFT_DENY_ALLOW_ONCE);
	await nextTick();

	await worker.toolCall({ toolName: "bash", input: { command: "git push --force origin main" } });
	assert.equal(classified(), 2);
});

test("ask.timeout bounds a forwarded dialog across calls, whatever OMP's tool_call timeout is", async (t) => {
	const { main, worker, first } = await startPending(t, "fwd-deadline", {}, { askTimeoutSeconds: 40 });
	assert.match(first?.reason ?? "", STILL_OPEN);
	assert.equal(main.dialogs[0]?.options.timeout, 40_000);

	const repeat = worker.toolCall();
	await nextTick();
	t.mock.timers.tick(13_000);
	const result = await repeat;

	assert.equal(main.dialogs[0]?.options.signal?.aborted, true);
	assert.match(result?.reason ?? "", /No answer from the parent session within 40s when asked for approval/);
});

test("a forwarded dialog opens even when the classifier used up the handler's time", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000 });
	const main = await startSession({ name: "fwd-spent", respond: unanswered });
	const worker = await startWorker("fwd-spent", {
		classifier: () => {
			t.mock.timers.tick(29_000);
			return SOFT_DENY;
		},
	});

	const pending = worker.toolCall();
	await nextTick();
	t.mock.timers.tick(0);

	assert.match((await pending)?.reason ?? "", STILL_OPEN);
	assert.equal(main.dialogs.length, 1);
});

test("a deadline counts from when the UI presents the dialog, not from when it was queued", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 90_000, askTimeoutSeconds: 10 });
	const main = await startSession({
		name: "fwd-queued",
		respond: unanswered,
		timeoutStartsOnPresentation: true,
	});
	const worker = await startWorker("fwd-queued");

	const pending = worker.toolCall();
	await nextTick();
	t.mock.timers.tick(20_000);
	assert.equal(main.dialogs[0]?.options.signal?.aborted, false);
	main.dialogs[0]?.options.onTimeoutStart?.();
	t.mock.timers.tick(10_000);

	assert.match((await pending)?.reason ?? "", /within 10s/);
});

test("permissions.ask in a subagent waits across calls and then goes to the classifier", async (t) => {
	const { main, worker, dialog, first, classified } = await startPending(t, "fwd-ask", {
		config: baseConfig({ permissionAsk: [askRule()] }),
		classifier: () => ({ decision: "allow", tier: "none", reason: "fine" }),
	});
	assert.match(first?.reason ?? "", STILL_OPEN);
	assert.equal(classified(), 0);
	dialog.answer("yes");
	await nextTick();

	assert.equal(await worker.toolCall(), undefined);
	assert.equal(main.dialogs.length, 1);
	assert.equal(classified(), 1);
});

test("an approved permissions.ask survives the wait for a soft-deny dialog of the same call", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	installBridge({ toolCallTimeoutMs: 30_000 });
	const softDeny = heldDialog();
	const main = await startSession({
		name: "fwd-both",
		respond: (dialog) => dialog.choices.length === 0 ? "yes" : softDeny.respond(dialog),
	});
	const worker = await startWorker("fwd-both", { config: baseConfig({ permissionAsk: [askRule()] }) });

	const first = worker.toolCall();
	await nextTick();
	t.mock.timers.tick(27_000);
	assert.match((await first)?.reason ?? "", STILL_OPEN);
	softDeny.answer(SOFT_DENY_ALLOW_ONCE);
	await nextTick();

	assert.equal(await worker.toolCall(), undefined);
	assert.equal(main.dialogs.length, 2);
});

test("a call that waits for an answer is logged as ask-pending and not counted as a denial", async (t) => {
	const { worker } = await startPending(t, "fwd-kind");

	const state = worker.state();
	assert.equal(state.lastDecisionKind, "ask-pending");
	assert.equal(state.blockedActions, 0);
	assert.equal(state.recentDenials.length, 0);
});

test("shutting down the subagent closes a dialog that no call is waiting on", async (t) => {
	const { main, worker } = await startPending(t, "fwd-shutdown");

	await worker.emit("session_shutdown", { type: "session_shutdown" });

	assert.equal(main.dialogs[0]?.options.signal?.aborted, true);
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

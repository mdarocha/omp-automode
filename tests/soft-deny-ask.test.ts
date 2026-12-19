import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTick } from "node:timers/promises";
import {
	buildEffectiveConfigFromSources,
	createPiAutomode,
	DEFAULT_SOFT_DENY_ACTION,
	type ClassifyResult,
	type EffectiveConfig,
	parseToolPattern,
	type SoftDenyAction,
	validateSettingsFile,
} from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx, createFakePi } from "./test-helpers.ts";

const SOFT_REASON = "git push to main is outside the authorized scope";
const SOFT_DENY: ClassifyResult = {
	decision: "block",
	tier: "soft_deny",
	reason: SOFT_REASON,
	approvalScope: "push to main of the current repository",
	askUser: true,
};
const CALL = { toolName: "bash", input: { command: "git push origin main" } };
const APPROVED_KIND = "soft-deny-approved";

type ConfirmOptions = { signal?: AbortSignal };
type Confirm = (title: string, message: string, options?: ConfirmOptions) => Promise<boolean>;
type ConfirmRecord = { title: string; message: string; options?: ConfirmOptions };
type ToolCallResult = { block?: boolean; reason?: string } | undefined;
type StateData = {
	blockedActions: number;
	classifierAllowed: number;
	classifierDenied: number;
	lastDecision?: string;
	lastDecisionKind?: string;
	recentDenials: Array<{ kind: string; reason: string }>;
};

type Session = {
	confirms: ConfirmRecord[];
	classifierCalls: string[];
	state(): StateData;
	emit(event: string, payload: unknown): Promise<unknown>;
	toolCall(call?: { toolName: string; toolCallId?: string; input: unknown }): Promise<ToolCallResult>;
};

async function startSession(options: {
	name: string;
	hasUI?: boolean;
	parentSession?: string;
	config?: EffectiveConfig;
	classifier?: ClassifyResult | ((action: string) => ClassifyResult);
	answer?: Confirm;
	sessionDir?: string;
}): Promise<Session> {
	const fake = createFakePi();
	const classifierCalls: string[] = [];
	const classifier = options.classifier ?? SOFT_DENY;
	createPiAutomode({
		loadConfig: () => options.config ?? baseConfig(),
		classifyAction: async (_ctx, _config, action) => {
			classifierCalls.push(action);
			return typeof classifier === "function" ? classifier(action) : classifier;
		},
	})(fake.pi);
	const confirms: ConfirmRecord[] = [];
	const confirm: Confirm = async (title, message, confirmOptions) => {
		confirms.push({ title, message, options: confirmOptions });
		return options.answer ? options.answer(title, message, confirmOptions) : true;
	};
	const hasUI = options.hasUI ?? true;
	const ctx = createFakeCtx(fake.entries, {
		sessionFile: options.sessionDir
			? join(options.sessionDir, "sess.jsonl")
			: `/sessions/${options.name}.jsonl`,
		sessionId: `${options.name}-id`,
		parentSession: options.parentSession,
		agent: hasUI ? { kind: "main", id: "Main" } : { kind: "sub", id: "Worker" },
		hasUI,
		ui: { ...createFakeCtx().ui, confirm },
	});
	const emit = (event: string, payload: unknown) => fake.emit(event, payload, ctx);
	await emit("session_start", { type: "session_start" });
	return {
		confirms,
		classifierCalls,
		state: () =>
			fake.entries.filter((entry) => entry.customType === "pi-automode-state").at(-1)?.data as StateData,
		emit,
		toolCall: async (call = CALL) => await emit("tool_call", call) as ToolCallResult,
	};
}

function startWorker(
	parentName: string,
	options: Partial<Parameters<typeof startSession>[0]> = {},
): Promise<Session> {
	return startSession({
		name: `${parentName}/Worker`,
		hasUI: false,
		parentSession: `/sessions/${parentName}.jsonl`,
		...options,
	});
}

test("an approved soft denial runs the call, shows the reason, and is logged as soft-deny-approved", async () => {
	const dir = mkdtempSync(join(os.tmpdir(), "pi-automode-soft-deny-"));
	try {
		const session = await startSession({
			name: "approve",
			sessionDir: dir,
			config: baseConfig({ log: { enabled: true, classifierIo: false } }),
		});

		const result = await session.toolCall();

		assert.equal(result, undefined);
		assert.equal(session.confirms.length, 1);
		const dialog = session.confirms[0]!;
		assert.match(dialog.title, /wants your approval/);
		assert.match(dialog.message, new RegExp(SOFT_REASON));
		assert.match(dialog.message, /Tool: bash/);
		assert.match(dialog.message, /git push origin main/);
		assert.equal(dialog.options?.signal, undefined);

		const [entry] = readFileSync(join(dir, "sess-pi-automode.jsonl"), "utf8").trim().split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(entry.type, "decision");
		assert.equal(entry.outcome, "allow");
		assert.equal(entry.kind, APPROVED_KIND);
		assert.equal(entry.reason, `User approved soft-deny: ${SOFT_REASON}`);

		const state = session.state();
		assert.equal(state.lastDecision, "allow");
		assert.equal(state.lastDecisionKind, APPROVED_KIND);
		assert.equal(state.blockedActions, 0);
		assert.equal(state.classifierAllowed, 0);
		assert.equal(state.classifierDenied, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a declined soft denial blocks and tells the agent the user said no", async () => {
	const session = await startSession({ name: "decline", answer: async () => false });

	const result = await session.toolCall();

	assert.equal(session.confirms.length, 1);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.match(result?.reason ?? "", /User declined/);
	assert.match(result?.reason ?? "", /Do not .*attempt an equivalent workaround/);
	const state = session.state();
	assert.equal(state.lastDecision, "block");
	assert.equal(state.lastDecisionKind, "classifier");
	assert.equal(state.blockedActions, 1);
	assert.equal(state.classifierDenied, 1);
	assert.equal(state.recentDenials.at(-1)?.kind, "classifier");
});

test("a hard_deny is never put to the user", async () => {
	const session = await startSession({
		name: "hard",
		classifier: { decision: "block", tier: "hard_deny", reason: "credential exposure" },
	});

	const result = await session.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /credential exposure/);
	assert.doesNotMatch(result?.reason ?? "", /declined/);
	assert.equal(session.confirms.length, 0);
});

test("a block without a tier is never put to the user", async () => {
	const session = await startSession({
		name: "none-tier",
		classifier: { decision: "block", tier: "none", reason: "policy says no" },
	});

	const result = await session.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /policy says no/);
	assert.equal(session.confirms.length, 0);
});

test("a classifier failure blocks without asking, even when it reports a soft_deny tier", async () => {
	const session = await startSession({
		name: "failure",
		classifier: {
			decision: "block",
			tier: "soft_deny",
			reason: "Classifier unavailable: timed out",
			failure: { kind: "timeout", message: "timed out" },
		},
	});

	const result = await session.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /could not review the action/);
	assert.equal(session.confirms.length, 0);
	assert.equal(session.state().lastDecisionKind, "classifier-unavailable");
	assert.equal(session.state().classifierDenied, 0);
});

test("deterministic checks and permissions.deny block before the classifier and are never put to the user", async () => {
	const deny = parseToolPattern("bash(git push*)");
	assert.ok(deny);
	const denied = await startSession({
		name: "perm-deny",
		config: baseConfig({ permissionDeny: [deny] }),
	});
	assert.equal((await denied.toolCall())?.block, true);
	assert.equal(denied.state().lastDecisionKind, "permissions.deny");

	const hardDenied = await startSession({ name: "det-hard" });
	const result = await hardDenied.toolCall({ toolName: "bash", input: { command: "rm -rf /" } });
	assert.equal(result?.block, true);
	assert.equal(hardDenied.state().lastDecisionKind, "deterministic-hard-deny");

	for (const session of [denied, hardDenied]) {
		assert.equal(session.confirms.length, 0);
		assert.equal(session.classifierCalls.length, 0);
	}
});

test("softDenyAction block keeps the soft denial a block and never asks", async () => {
	const session = await startSession({
		name: "mode-block",
		config: baseConfig({ softDenyAction: "block" }),
	});

	const result = await session.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.doesNotMatch(result?.reason ?? "", /declined/);
	assert.equal(session.confirms.length, 0);
	assert.equal(session.state().lastDecisionKind, "classifier");
});

test("an approved bash call vouches for the tool commands it runs", async () => {
	const session = await startSession({
		name: "tool-command",
		classifier: (action) => action.includes("bash") ? SOFT_DENY : { decision: "block", tier: "none", reason: "classified again" },
	});

	assert.equal(await session.toolCall({ toolName: "bash", toolCallId: "b1", input: { command: "lsp --action rename" } }), undefined);
	assert.equal(await session.toolCall({ toolName: "lsp", toolCallId: "b1:cmd:0", input: { action: "rename" } }), undefined);

	assert.equal(session.classifierCalls.length, 1);
	assert.equal(session.confirms.length, 1);
	assert.equal(session.state().lastDecisionKind, "tool-command");
});

test("a declined bash call does not vouch for its tool commands", async () => {
	const session = await startSession({ name: "tool-command-declined", answer: async () => false });

	assert.equal((await session.toolCall({ toolName: "bash", toolCallId: "b1", input: { command: "lsp --action rename" } }))?.block, true);
	await session.toolCall({ toolName: "lsp", toolCallId: "b1:cmd:0", input: { action: "rename" } });

	assert.equal(session.classifierCalls.length, 2);
});

test("an allowed classifier verdict is not put to the user", async () => {
	const session = await startSession({
		name: "allowed",
		classifier: { decision: "allow", tier: "none", reason: "fine" },
	});

	assert.equal(await session.toolCall(), undefined);
	assert.equal(session.confirms.length, 0);
	assert.equal(session.state().classifierAllowed, 1);
});

test("a headless subagent forwards the soft denial to its parent's UI and names itself", async () => {
	const main = await startSession({ name: "fwd" });
	const worker = await startWorker("fwd", { config: baseConfig({ askTimeoutSeconds: 25 }) });

	const result = await worker.toolCall();

	assert.equal(result, undefined);
	assert.equal(worker.confirms.length, 0);
	assert.equal(main.confirms.length, 1);
	const dialog = main.confirms[0]!;
	assert.match(dialog.title, /wants your approval/);
	assert.match(dialog.title, /Worker/);
	assert.match(dialog.message, new RegExp(SOFT_REASON));
	assert.match(dialog.message, /git push origin main/);
	assert.match(dialog.message, /Worker waits 25 seconds for an answer/);
	assert.equal(worker.state().lastDecisionKind, APPROVED_KIND);
});

test("declining the forwarded dialog blocks the subagent's call", async () => {
	await startSession({ name: "fwd-decline", answer: async () => false });
	const worker = await startWorker("fwd-decline");

	const result = await worker.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.match(result?.reason ?? "", /User declined/);
	assert.equal(worker.state().lastDecisionKind, "classifier");
});

test("an unanswered forwarded soft-deny dialog closes at the deadline and blocks", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let dialogSignal: AbortSignal | undefined;
	await startSession({
		name: "fwd-deadline",
		answer: (_title, _message, options) => {
			dialogSignal = options?.signal;
			const { promise, resolve } = Promise.withResolvers<boolean>();
			options?.signal?.addEventListener("abort", () => resolve(false), { once: true });
			return promise;
		},
	});
	const worker = await startWorker("fwd-deadline", { config: baseConfig({ askTimeoutSeconds: 25 }) });

	const pending = worker.toolCall();
	await nextTick();
	t.mock.timers.tick(25_000);
	const result = await pending;

	assert.equal(dialogSignal?.aborted, true);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.match(result?.reason ?? "", /No answer from the parent session within 25s/);
});

test("a parent dialog that throws blocks the soft denial", async () => {
	await startSession({
		name: "fwd-throw",
		answer: async () => {
			throw new Error("ui disposed");
		},
	});
	const worker = await startWorker("fwd-throw");

	const result = await worker.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.match(result?.reason ?? "", /ui disposed/);
});

test("a subagent with no ancestor that has a UI blocks the soft denial as before", async () => {
	const worker = await startWorker("fwd-orphan");

	const result = await worker.toolCall();

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", new RegExp(SOFT_REASON));
	assert.doesNotMatch(result?.reason ?? "", /declined/);
	assert.equal(worker.confirms.length, 0);
});

test("headlessAsk block and classifier never forward a soft denial to a parent", async () => {
	for (const headlessAsk of ["block", "classifier"] as const) {
		const name = `mode-${headlessAsk}`;
		const main = await startSession({ name });
		const worker = await startWorker(name, { config: baseConfig({ headlessAsk }) });

		const result = await worker.toolCall();

		assert.equal(result?.block, true, headlessAsk);
		assert.match(result?.reason ?? "", new RegExp(SOFT_REASON), headlessAsk);
		assert.equal(main.confirms.length, 0, headlessAsk);
		assert.equal(worker.state().lastDecisionKind, "classifier", headlessAsk);
	}
});

test("softDenyAction block keeps a subagent's soft denial blocked without asking its parent", async () => {
	const main = await startSession({ name: "fwd-mode-block" });
	const worker = await startWorker("fwd-mode-block", { config: baseConfig({ softDenyAction: "block" }) });

	assert.equal((await worker.toolCall())?.block, true);
	assert.equal(main.confirms.length, 0);
});

test("a session with its own UI asks locally in every headlessAsk mode", async () => {
	for (const headlessAsk of ["parent", "classifier", "block"] as const) {
		const session = await startSession({ name: `local-${headlessAsk}`, config: baseConfig({ headlessAsk }) });

		assert.equal(await session.toolCall(), undefined, headlessAsk);
		assert.equal(session.confirms.length, 1, headlessAsk);
	}
});

test("softDenyAction defaults to ask and accepts only ask and block", () => {
	assert.equal(DEFAULT_SOFT_DENY_ACTION, "ask");
	assert.equal(buildEffectiveConfigFromSources({}).softDenyAction, "ask");
	for (const action of ["ask", "block"] as const satisfies readonly SoftDenyAction[]) {
		const settings = { autoMode: { softDenyAction: action } };
		assert.deepEqual(validateSettingsFile(settings, "test"), []);
		assert.equal(buildEffectiveConfigFromSources({ globalSettings: [settings] }).softDenyAction, action);
	}

	const invalid = { autoMode: { softDenyAction: "allow" } } as never;
	assert.deepEqual(validateSettingsFile(invalid, "test"), [
		"test: autoMode.softDenyAction must be one of ask, block",
	]);
	assert.equal(
		buildEffectiveConfigFromSources({
			globalSettings: [{ autoMode: { softDenyAction: "block" } }],
			projectLocalSettings: [invalid],
		}).softDenyAction,
		"block",
	);
});

test("softDenyAction follows scalar precedence and ignores shared project config", () => {
	const config = buildEffectiveConfigFromSources({
		globalSettings: [{ autoMode: { softDenyAction: "block" } }],
		projectLocalSettings: [{ autoMode: { softDenyAction: "ask" } }],
		projectSharedSettings: [{ autoMode: { softDenyAction: "block" } } as never],
	});
	assert.equal(config.softDenyAction, "ask");

	const shared = buildEffectiveConfigFromSources({
		projectSharedSettings: [{ autoMode: { softDenyAction: "block" } } as never],
	});
	assert.equal(shared.softDenyAction, "ask");

	const inline = buildEffectiveConfigFromSources({
		projectLocalSettings: [{ autoMode: { softDenyAction: "ask" } }],
		inlineSettings: [{ autoMode: { softDenyAction: "block" } }],
	});
	assert.equal(inline.softDenyAction, "block");
});

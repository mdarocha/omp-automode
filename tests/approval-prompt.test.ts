import test from "node:test";
import assert from "node:assert/strict";
import {
	actionDetails,
	APPROVALS_ENTRY,
	type ApprovalPrompt,
	approvalPrompt,
	createPiAutomode,
	parseToolPattern,
	setOmpBridgeForTesting,
	type ClassifyResult,
	type EffectiveConfig,
} from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx, createFakePi } from "./test-helpers.ts";

const COMMAND = "git push --force origin feature/x";
const SCOPE = "force-push branch feature/x to origin";
const SOFT_DENY: ClassifyResult = {
	decision: "block",
	tier: "soft_deny",
	reason: "Rewrites remote history",
	approvalScope: SCOPE,
	askUser: true,
};

type DialogOptions = { signal?: AbortSignal; timeout?: number; onTimeout?: () => void; onTimeoutStart?: () => void };
type Approve = (prompt: ApprovalPrompt, options: DialogOptions) => unknown;
type ToolCallResult = { block?: boolean; reason?: string } | undefined;

async function startSession(options: {
	name: string;
	approve?: Approve;
	parentSession?: string;
	config?: EffectiveConfig;
	classified?: ClassifyResult;
}) {
	const fake = createFakePi();
	createPiAutomode({
		loadConfig: () => options.config ?? baseConfig(),
		classifyAction: async () => options.classified ?? SOFT_DENY,
	})(fake.pi);
	const prompts: ApprovalPrompt[] = [];
	const hasUI = options.parentSession === undefined;
	const unexpected = async () => assert.fail("the approval prompt replaces the other dialogs");
	const ctx = createFakeCtx(fake.entries, {
		sessionFile: `/sessions/${options.name}.jsonl`,
		sessionId: `${options.name}-id`,
		parentSession: options.parentSession,
		agent: hasUI ? { kind: "main", id: "Main" } : { kind: "sub", id: "Worker" },
		hasUI,
		ui: {
			...createFakeCtx().ui,
			select: unexpected,
			confirm: unexpected,
			approve: async (prompt: ApprovalPrompt, dialogOptions: DialogOptions = {}) => {
				prompts.push(prompt);
				return options.approve?.(prompt, dialogOptions);
			},
		},
	});
	await fake.emit("session_start", { type: "session_start" }, ctx);
	return {
		prompts,
		remembered: () => fake.entries.filter((entry) => entry.customType === APPROVALS_ENTRY).at(-1)?.data,
		toolCall: async (input: Record<string, unknown> = { command: COMMAND }) =>
			await fake.emit("tool_call", { toolName: "bash", input }, ctx) as ToolCallResult,
	};
}

test.afterEach(() => {
	setOmpBridgeForTesting(undefined);
});

// ---------------------------------------------------------------- the prompt

test("a bash call becomes a shell command under its origin and reason", () => {
	assert.deepEqual(
		approvalPrompt({ toolName: "bash", input: { command: COMMAND }, reason: "Rewrites\nhistory", session: "Approve it" }),
		{
			full: `Allow tool: bash\nOrigin: auto mode\nReason: Rewrites history\ncommand: ${COMMAND}`,
			compact: `Allow tool: bash\nOrigin: auto mode\nReason: Rewrites history\ncommand: ${COMMAND}`,
			shellCommand: COMMAND,
			session: "Approve it",
		},
	);
});

test("a bash call with inputs that change the command shows all of them instead of the command alone", () => {
	const prompt = approvalPrompt({
		toolName: "bash",
		input: { command: "npm publish", cwd: "/srv/api", env: { NPM_TOKEN: "x" } },
		reason: "r",
	});
	assert.equal(prompt.shellCommand, undefined);
	assert.match(prompt.compact, /^cwd: \/srv\/api$/m);
	assert.match(prompt.compact, /^env: \{"NPM_TOKEN":"x"\}$/m);
});

test("the compact prompt says how much of a long input it leaves out", () => {
	const prompt = approvalPrompt({ toolName: "write", input: { path: "a.sh", content: "one\ntwo\nthree" }, reason: "r" });
	assert.match(prompt.compact, /^path: a\.sh\ncontent: one … \(\+2 lines\)$/m);
	assert.match(prompt.full, /^content:\none\ntwo\nthree$/m);
});

test("control and format characters are spelled out, so they cannot hide part of a call", () => {
	const { shellCommand, full } = approvalPrompt({
		toolName: "bash",
		input: { command: "rm -rf /\r\u202Eecho ok" },
		reason: "r\u001b[2K",
		from: "Work\ner",
	});
	assert.equal(shellCommand, "rm -rf /\\u{d}\\u{202e}echo ok");
	assert.match(full, /^Origin: auto mode, asking for Work er\nReason: r\\u\{1b\}\[2K$/m);
});

test("details of a huge input are cut in the middle with a marker", () => {
	const text = actionDetails({ content: `head${"x".repeat(20_000)}tail` });
	assert.ok(text.length <= 6000);
	assert.match(text, /^content: head/);
	assert.match(text, /x… \[…\] …x+tail$/u);
});

// ---------------------------------------------------------------- the answers

test("approving once runs a soft-denied call and remembers nothing", async () => {
	const session = await startSession({ name: "prompt-once", approve: () => "once" });
	assert.equal(await session.toolCall(), undefined);
	assert.equal(session.prompts[0]?.shellCommand, COMMAND);
	assert.equal(session.prompts[0]?.session, `Approve for this session: ${SCOPE}`);
	assert.equal(await session.toolCall(), undefined);
	assert.equal(session.prompts.length, 2);
	assert.equal(session.remembered(), undefined);
});

test("approving for the session is remembered for the scope", async () => {
	const session = await startSession({ name: "prompt-session", approve: () => "session" });
	assert.equal(await session.toolCall(), undefined);
	assert.equal(await session.toolCall(), undefined);
	assert.equal(session.prompts.length, 1);
});

test("a denial blocks and is not remembered, because a steering message also denies", async () => {
	const session = await startSession({ name: "prompt-deny", approve: () => "deny" });
	assert.match((await session.toolCall())?.reason ?? "", /User declined when asked for approval/);
	assert.equal((await session.toolCall())?.block, true);
	assert.equal(session.prompts.length, 2);
	assert.equal(session.remembered(), undefined);
});

test("an answer that was not on offer blocks", async () => {
	for (const answer of [undefined, true, "yes", { grant: "folder", always: true }]) {
		const session = await startSession({ name: "prompt-odd", approve: () => answer });
		assert.equal((await session.toolCall())?.block, true, JSON.stringify(answer));
	}
	const ask = parseToolPattern("bash(git push *)")!;
	const session = await startSession({
		name: "prompt-odd-ask",
		config: baseConfig({ permissionAsk: [ask] }),
		approve: () => "session",
	});
	assert.equal((await session.toolCall())?.block, true);
});

test("a prompt that times out blocks, even when it reports an approval", async () => {
	const session = await startSession({
		name: "prompt-timeout",
		config: baseConfig({ askTimeoutSeconds: 20 }),
		approve: (_prompt, options) => {
			assert.equal(options.timeout, 20_000);
			options.onTimeoutStart?.();
			options.onTimeout?.();
			return "once";
		},
	});
	assert.match((await session.toolCall())?.reason ?? "", /No answer from the user within 20s/);
});

test("a permissions.ask match names its rule, offers no session approval, and still reaches the classifier", async () => {
	const ask = parseToolPattern("bash(git push *)")!;
	const session = await startSession({
		name: "prompt-ask",
		config: baseConfig({ permissionAsk: [ask] }),
		classified: { decision: "block", tier: "hard_deny", reason: "classifier said no" },
		approve: () => "once",
	});
	assert.match((await session.toolCall())?.reason ?? "", /classifier said no/);
	assert.equal(session.prompts.length, 1);
	assert.equal(session.prompts[0]?.session, undefined);
	assert.match(session.prompts[0]?.compact ?? "", /^Reason: .*bash\(git push \*\)/m);
});

test("a subagent's prompt opens in the parent session and names the subagent", async () => {
	const main = await startSession({ name: "prompt-parent", approve: () => "once" });
	const worker = await startSession({ name: "prompt-worker", parentSession: "/sessions/prompt-parent.jsonl" });
	assert.equal(await worker.toolCall(), undefined);
	assert.match(main.prompts[0]?.compact ?? "", /^Origin: auto mode, asking for Worker$/m);
});

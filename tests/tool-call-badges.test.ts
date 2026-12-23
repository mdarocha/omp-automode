import test, { after } from "node:test";
import assert from "node:assert/strict";
import { baseConfig, createFakeCtx, createFakePi, setupHookTest } from "./test-helpers.ts";
import { setOmpBridgeForTesting, type OmpBridge } from "../extensions/auto-mode/omp.ts";
import { FALLBACK_STATUS_ICON, parseToolPattern, statusIcon } from "../extensions/auto-mode.ts";

after(() => setOmpBridgeForTesting(undefined));

type Presenter = (block: Record<string, unknown>) => unknown;

/** A session whose host asks transcript presenters, as OMP does with `extensionRenderers.transcriptPresenters` on. */
async function setup(options: {
	presentersOn?: boolean;
	toolActivityHidden?: boolean;
	entries?: any[];
	config?: Parameters<typeof baseConfig>[0];
	classifier?: () => Promise<unknown>;
} = {}) {
	setOmpBridgeForTesting({
		showsToolActivity: () => options.toolActivityHidden !== true,
		askTimeoutSeconds: () => 0,
		notifyAsk() {},
		toolCallTimeoutMs: () => 30_000,
	} as Partial<OmpBridge> as OmpBridge);
	const pi = createFakePi();
	let presenter: Presenter | undefined;
	pi.pi.registerTranscriptPresenter = (next: Presenter) => {
		presenter = next;
		return () => {};
	};
	const refreshed: string[] = [];
	const ctx = createFakeCtx(options.entries ?? []);
	const present = (id: string, extra: Record<string, unknown> = {}) =>
		presenter?.({ type: "toolCall", id, toolName: "bash", args: {}, isError: false, isPartial: true, ...extra });
	(ctx.ui as any).refreshTranscript = (ids: string[]) => {
		refreshed.push(...ids);
		if (options.presentersOn !== false) {
			ids.forEach((id) => present(id));
		}
	};
	const harness = await setupHookTest({
		fake: pi,
		ctx,
		config: baseConfig(options.config),
		classifier: options.classifier as any,
	});
	const call = (id: string, command = "npm run build") =>
		harness.emit("tool_call", { toolName: "bash", toolCallId: id, input: { command } }, ctx);
	return { ctx, pi, call, present, refreshed };
}

const graceOver = () => new Promise((resolve) => setTimeout(resolve, 300));

const badgeText = (presentation: unknown): string =>
	((presentation as any).compact.rows as Array<Array<{ t: string }>>)
		.map((row) => row.map((span) => span.t).join(""))
		.join("\n");

const denyPush = { permissionDeny: [parseToolPattern("bash(git push*)")!] };

test("a call shows a checking badge only while the classifier reviews it", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { call, ctx, present, refreshed } = await setup({
		classifier: async () => {
			await gate;
			return { decision: "allow", tier: "none", reason: "ok" };
		},
	});
	assert.equal(present("c1"), undefined);

	const pending = call("c1");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(badgeText(present("c1")), `${FALLBACK_STATUS_ICON} checking…`);
	assert.equal(present("c2"), undefined);
	assert.doesNotMatch(ctx.statuses.at(-1)?.text ?? "", /checking/, "the badge already says it");

	release();
	await pending;
	assert.equal(present("c1", { isPartial: false }), undefined);
	assert.deepEqual(refreshed, ["c1", "c1"]);
});

test("a failed classifier run does not leave the checking badge behind", async () => {
	const { call, present } = await setup({
		classifier: async () => {
			throw new Error("boom");
		},
	});
	await call("c1").catch(() => undefined);
	assert.doesNotMatch(JSON.stringify(present("c1", { isPartial: false })) ?? "", /checking/);
});

test("a blocked call shows the reason in place of the text written for the model, without a second warning", async () => {
	const { call, ctx, present } = await setup({ config: denyPush });
	const result = await call("c1", "git push");
	assert.equal((result as any).block, true);

	const text = badgeText(present("c1", { isError: true, isPartial: false }));
	assert.match(text, new RegExp(`^${FALLBACK_STATUS_ICON} blocked · permissions\\.deny`));
	assert.doesNotMatch(text, /Do not claim success/);
	await graceOver();
	assert.deepEqual(ctx.notifications, []);
});

test("a call that did run is never drawn as blocked", async () => {
	const { call, present } = await setup({ config: denyPush });
	await call("c1", "git push");
	assert.equal(present("c1", { isError: false, isPartial: false }), undefined);
});

test("a card that OMP creates after the hook started still takes over from the status and the warning", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { call, ctx, present } = await setup({
		presentersOn: false,
		classifier: async () => {
			await gate;
			return { decision: "block", tier: "hard_deny", reason: "No" };
		},
	});
	const pending = call("c1");
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(ctx.statuses.at(-1)?.text ?? "", /checking/);
	present("c1");
	await new Promise((resolve) => setImmediate(resolve));
	assert.doesNotMatch(ctx.statuses.at(-1)?.text ?? "", /checking/);
	release();
	await pending;
	await graceOver();
	assert.deepEqual(ctx.notifications, []);
});

test("a host that draws no badges keeps the warning", async () => {
	const { call, ctx } = await setup({ config: denyPush, presentersOn: false });
	await call("c1", "git push");
	await graceOver();
	assert.equal(ctx.notifications.length, 1);
	assert.match(ctx.notifications[0].message, /^Auto mode blocked bash: /);
});

test("a badge that hidden tool activity would swallow does not replace the status or the warning", async () => {
	const { call, ctx } = await setup({ config: denyPush, toolActivityHidden: true });
	await call("c1", "git push");
	await graceOver();
	assert.equal(ctx.notifications.length, 1);
	await call("c2");
	assert.ok(ctx.statuses.some(({ text }) => text?.includes("checking")));
});

test("a blocked badge keeps to the first sentence of the reason", async () => {
	const { call, present } = await setup({
		classifier: async () => ({ decision: "block", tier: "soft_deny", reason: "Pushes to v1.2 on origin", askUser: false }),
	});
	await call("c1", "git push");
	assert.equal(
		badgeText(present("c1", { isError: true })),
		`${FALLBACK_STATUS_ICON} blocked · Pushes to v1.2 on origin.`,
	);
});

test("a resumed session still marks its recent blocked calls", async () => {
	const first = await setup({ config: denyPush });
	await first.call("c1", "git push");
	const resumed = await setup({ config: denyPush, entries: first.pi.entries });
	assert.match(badgeText(resumed.present("c1", { isError: true, isPartial: false })), /blocked · /);
});

test("a badge names the command, which OMP's own summary replaces with the model's intent", async () => {
	const { call, present } = await setup({ config: denyPush });
	await call("c1", "git push");
	const label = (args: unknown) => (present("c1", { args, isError: true }) as any).compact.label;
	assert.equal(label({ i: "Tidying up", command: "git push \\\n  --force" }), "git push \\ --force");
	assert.equal(label({ path: "/etc/hosts" }), undefined);
	assert.equal(label(undefined), undefined);
});

test("statusIcon reads the glyphs of current OMP themes", () => {
	const theme = (glyphs: Record<string, string>) => ({ symbols: { symbol: (key: string) => glyphs[key] ?? "" } });
	assert.equal(statusIcon(theme({ "cmd.shield": "S", "icon.auto": "A" })), "S");
	assert.equal(statusIcon(theme({ "icon.auto": "A" })), "A");
	assert.equal(statusIcon(theme({})), FALLBACK_STATUS_ICON);
});

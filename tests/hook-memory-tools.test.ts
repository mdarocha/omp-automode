import test from "node:test";
import assert from "node:assert/strict";
import { createPiAutomode, parseToolPattern, type EffectiveConfig } from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx, createFakePi } from "./test-helpers.ts";

const NON_MUTATING = ["recall", "reflect", "yield"];

async function setup(options: {
	config?: EffectiveConfig;
	tools?: Record<string, string>;
} = {}) {
	const fake = createFakePi();
	const tools = options.tools ?? Object.fromEntries(
		NON_MUTATING.map((name) => [name, `<builtin:${name}>`]),
	);
	fake.pi.getAllTools = () =>
		Object.entries(tools).map(([name, path]) => ({ name, sourceInfo: { path, source: "builtin" } }));
	let classifierCalls = 0;
	createPiAutomode({
		loadConfig: () => options.config ?? baseConfig({ softDenyAction: "block" }),
		classifyAction: async () => {
			classifierCalls += 1;
			return { decision: "block", tier: "soft_deny", reason: "classifier consulted" };
		},
	})(fake.pi);
	const ctx = createFakeCtx(fake.entries);
	await fake.emit("session_start", { type: "session_start" }, ctx);
	return {
		call: (toolName: string, input: Record<string, unknown>) =>
			fake.emit("tool_call", { toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>,
		get classifierCalls() { return classifierCalls; },
		get lastReason(): string { return fake.entries.at(-1)?.data.lastReason; },
	};
}

test("OMP's built-in recall, reflect and yield skip the classifier", async () => {
	const harness = await setup();

	assert.equal(await harness.call("recall", { query: "deploy notes" }), undefined);
	assert.equal(await harness.call("reflect", { query: "what did we decide?" }), undefined);
	assert.equal(await harness.call("yield", { data: { ok: true } }), undefined);
	assert.equal(harness.classifierCalls, 0);
	assert.match(harness.lastReason, /^Read-only built-in tool: yield/);
});

test("a same-named tool that is not OMP's built-in is classified", async () => {
	for (const tools of [
		{ recall: "/home/u/.omp/extensions/memory/index.ts" },
		{},
	]) {
		const harness = await setup({ tools });
		const result = await harness.call("recall", { query: "x" });
		assert.equal(result?.block, true);
		assert.equal(harness.classifierCalls, 1);
	}
});

test("classifyReadOnlyTools sends recall, reflect and yield to the classifier", async () => {
	const harness = await setup({
		config: baseConfig({ classifyReadOnlyTools: true, softDenyAction: "block" }),
	});

	for (const name of NON_MUTATING) {
		const before = harness.classifierCalls;
		const result = await harness.call(name, { query: "x" });
		assert.equal(result?.block, true, name);
		assert.equal(harness.classifierCalls, before + 1, name);
	}
});

test("permissions.deny still blocks recall before the fast path", async () => {
	const harness = await setup({
		config: baseConfig({ permissionDeny: [parseToolPattern("recall")], softDenyAction: "block" }),
	});

	const result = await harness.call("recall", { query: "x" });
	assert.equal(result?.block, true);
	assert.equal(harness.classifierCalls, 0);
	assert.equal(await harness.call("reflect", { query: "x" }), undefined);
});

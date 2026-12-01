import test from "node:test";
import assert from "node:assert/strict";
import {
	isModelChainKey,
	isWildcardChainKey,
	mergeRoleChain,
	modelChains,
} from "../extensions/auto-mode.ts";

const model = (provider: string, id: string) => ({ provider, id });
const HAIKU = model("anthropic", "claude-haiku-5-5");
const COPILOT_HAIKU = model("github-copilot", "claude-haiku-5.5");
const COPILOT_SONNET = model("github-copilot", "claude-sonnet-5.5");
const GEMINI = model("openrouter", "google/gemini-3.7-flash");
const MINI = model("openrouter", "openai/gpt-5.4-mini");
const names = (models: Array<{ provider: string; id: string }>) =>
	models.map(({ provider, id }) => `${provider}/${id}`);

test("model chain keys are the ones with a slash, and a wildcard ends in /*", () => {
	for (const key of ["anthropic/claude-haiku-5-5", "anthropic/*", "openrouter/google/*"]) {
		assert.equal(isModelChainKey(key), true, key);
	}
	for (const key of ["smol", "default", "commit"]) {
		assert.equal(isModelChainKey(key), false, key);
	}
	assert.equal(isWildcardChainKey("anthropic/*"), true);
	assert.equal(isWildcardChainKey("openrouter/google/*"), true);
	assert.equal(isWildcardChainKey("anthropic/claude-haiku-5-5"), false);
});

test("modelChains separates exact and wildcard keys and leaves role keys to OMP", () => {
	const { exact, wildcard } = modelChains({
		smol: ["github-copilot/claude-haiku-5.5"],
		default: ["github-copilot/claude-sonnet-5.5"],
		"anthropic/claude-haiku-5-5": ["openrouter/anthropic/claude-haiku-5.5"],
		"anthropic/*": ["github-copilot/*"],
		"openrouter/google/*": ["google-vertex/*"],
	});
	assert.deepEqual(exact, { "anthropic/claude-haiku-5-5": ["openrouter/anthropic/claude-haiku-5.5"] });
	assert.deepEqual(wildcard, {
		"anthropic/*": ["github-copilot/*"],
		"openrouter/google/*": ["google-vertex/*"],
	});
	assert.deepEqual(modelChains({}), { exact: {}, wildcard: {} });
});

test("a role chain lists explicit models, then configured fallbacks, then the built-in rest", () => {
	const chain = mergeRoleChain(
		[
			{ model: HAIKU, explicit: true },
			{ model: GEMINI, explicit: false },
			{ model: MINI, explicit: false },
		],
		[COPILOT_HAIKU, COPILOT_SONNET],
	);
	assert.deepEqual(names(chain), [
		"anthropic/claude-haiku-5-5",
		"github-copilot/claude-haiku-5.5",
		"github-copilot/claude-sonnet-5.5",
		"openrouter/google/gemini-3.7-flash",
		"openrouter/openai/gpt-5.4-mini",
	]);
});

test("a role's own fallback chain stays ahead of the configured model fallbacks", () => {
	const chain = mergeRoleChain(
		[{ model: HAIKU, explicit: true }, { model: GEMINI, explicit: true }],
		[COPILOT_HAIKU],
	);
	assert.deepEqual(names(chain), [
		"anthropic/claude-haiku-5-5",
		"openrouter/google/gemini-3.7-flash",
		"github-copilot/claude-haiku-5.5",
	]);
});

test("a model that appears twice keeps its first place, whichever list repeats it", () => {
	const chain = mergeRoleChain(
		[
			{ model: HAIKU, explicit: true },
			{ model: GEMINI, explicit: false },
			// The configured fallback is also in OMP's built-in rest: it moves up, not twice.
			{ model: COPILOT_HAIKU, explicit: false },
			{ model: MINI, explicit: false },
		],
		[COPILOT_HAIKU, model("github-copilot", "claude-haiku-5.5"), HAIKU],
	);
	assert.deepEqual(names(chain), [
		"anthropic/claude-haiku-5-5",
		"github-copilot/claude-haiku-5.5",
		"openrouter/google/gemini-3.7-flash",
		"openrouter/openai/gpt-5.4-mini",
	]);
});

test("without configured fallbacks OMP's order is unchanged", () => {
	const resolved = [
		{ model: HAIKU, explicit: true },
		{ model: COPILOT_HAIKU, explicit: false },
		{ model: GEMINI, explicit: false },
	];
	assert.deepEqual(mergeRoleChain(resolved, []), resolved.map(({ model }) => model));
	assert.deepEqual(mergeRoleChain([], []), []);
});

test("a role without an explicit model keeps OMP's built-in chain order", () => {
	const resolved = [
		{ model: GEMINI, explicit: false },
		{ model: HAIKU, explicit: false },
	];
	assert.deepEqual(names(mergeRoleChain(resolved, [])), [
		"openrouter/google/gemini-3.7-flash",
		"anthropic/claude-haiku-5-5",
	]);
});

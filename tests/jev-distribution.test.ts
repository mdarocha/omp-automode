import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("A marketplace copy validates native Jev answers without installed dependencies", () => {
	const directory = mkdtempSync(join(os.tmpdir(), "automode-jev-distribution-"));
	try {
		cpSync(new URL("../extensions", import.meta.url), join(directory, "extensions"), { recursive: true });
		// The published package's `"type": "module"`; without it Node 22 loads the copy as CommonJS.
		cpSync(new URL("../package.json", import.meta.url), join(directory, "package.json"));
		const jevUrl = pathToFileURL(join(directory, "extensions/auto-mode/jev.ts")).href;
		const script = `
			import { classifyWithJev } from ${JSON.stringify(jevUrl)};
			const config = { classifierModel: "typesafe/jev-latest", classifierTimeoutMs: 1000 };
			const answered = (allow, needs_user_approval, hard_deny) => ({
				outcome: { type: "choice", choice: "allow", probabilities: { allow, needs_user_approval, hard_deny }, confidence: 1 },
			});
			let response = { model: "jev-1.14.0", answers: answered(1, 0, 0), usage: { input_tokens: 500, output_tokens: 40 } };
			globalThis.fetch = async () => Response.json(response);
			const allowed = await classifyWithJev(config, "echo safe", "", "policy");
			response = { ...response, answers: answered(0, 0, 1) };
			const denied = await classifyWithJev(config, "echo unsafe", "", "policy");
			response = {};
			const malformed = await classifyWithJev(config, "echo safe", "", "policy");
			console.log(JSON.stringify({
				allowed: { decision: allowed.decision, tier: allowed.tier },
				denied: { decision: denied.decision, tier: denied.tier },
				malformed: { decision: malformed.decision, reason: malformed.reason },
			}));
		`;
		const result = spawnSync(process.execPath, [
			"--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", script,
		], {
			cwd: directory, encoding: "utf8", timeout: 10_000,
			env: { ...process.env, TYPESAFE_API_KEY: "distribution-test-key" },
		});
		assert.equal(result.status, 0, result.stderr || result.error?.message);
		assert.deepEqual(JSON.parse(result.stdout), {
			allowed: { decision: "allow", tier: "none" },
			denied: { decision: "block", tier: "hard_deny" },
			malformed: { decision: "block", reason: "Jev returned an invalid response; auto mode fails closed." },
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

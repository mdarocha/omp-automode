import os from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {
	createPiAutomode,
	DEFAULT_PI_AGENT_DIR,
	deterministicHardDeny,
	ompConfigLocations,
	piAgentDir,
	piGlobalSettingsPaths,
	piLegacyGlobalSettingsPath,
	resolveConfigLocations,
	resolveLogPath,
} from "../extensions/auto-mode.ts";
import { baseConfig, createFakeCtx, createFakePi } from "./test-helpers.ts";

const PREVIOUS_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;

async function withAgentDir<T>(
	dir: string | undefined,
	fn: () => T | Promise<T>,
): Promise<T> {
	if (dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = dir;
	try {
		return await fn();
	} finally {
		if (PREVIOUS_AGENT_DIR === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = PREVIOUS_AGENT_DIR;
		}
	}
}

function assertSafetyControl(path: string, label = path): void {
	assert.match(
		deterministicHardDeny("edit", { path }, "/tmp/project") ?? "",
		/safety-control/,
		label,
	);
}

test("the effective agent directory honours PI_CODING_AGENT_DIR at call time", async () => {
	const customDir = join(os.tmpdir(), "pi-agent-custom-config");
	await withAgentDir(customDir, () => assert.equal(piAgentDir(), customDir));
	await withAgentDir(undefined, () => assert.equal(piAgentDir(), DEFAULT_PI_AGENT_DIR));
	await withAgentDir("", () => assert.equal(piAgentDir(), DEFAULT_PI_AGENT_DIR));
	await withAgentDir("~", () => assert.equal(piAgentDir(), os.homedir()));
	await withAgentDir("~/relocated-pi-agent", () => {
		assert.equal(piAgentDir(), resolve(os.homedir(), "relocated-pi-agent"));
	});
	await withAgentDir("relative/agent/", () => {
		assert.equal(piAgentDir(), resolve("relative/agent"));
	});
});

test("the effective agent directory matches Pi's getAgentDir()", async (t) => {
	const pi = await import("@earendil-works/pi-coding-agent").catch(() => undefined);
	if (typeof pi?.getAgentDir !== "function") {
		t.skip("@earendil-works/pi-coding-agent cannot be loaded here");
		return;
	}
	for (const value of [undefined, join(os.tmpdir(), "pi-agent-parity"), "~", "~/pi-agent-parity"]) {
		await withAgentDir(value, () => {
			assert.equal(piAgentDir(), resolve(pi.getAgentDir()), String(value));
		});
	}
});

test("global settings paths follow PI_CODING_AGENT_DIR", async () => {
	const customDir = join(os.tmpdir(), "pi-agent-custom-config");
	await withAgentDir(customDir, () => {
		assert.equal(
			piGlobalSettingsPaths()[0],
			join(customDir, "extensions/pi-automode/config.json"),
		);
		assert.equal(
			piLegacyGlobalSettingsPath(),
			join(customDir, "automode.json"),
		);
		const locations = resolveConfigLocations(undefined);
		assert.equal(locations.globalConfigPath, piGlobalSettingsPaths()[0]);
		assert.deepEqual(locations.legacyGlobalConfigPaths, [
			join(customDir, "automode.json"),
		]);
	});
	await withAgentDir(undefined, () => {
		assert.equal(
			piGlobalSettingsPaths()[0],
			join(DEFAULT_PI_AGENT_DIR, "extensions/pi-automode/config.json"),
		);
	});
});

test("omp migrates from the default Pi directory whatever PI_CODING_AGENT_DIR says", async () => {
	const agentDir = "/srv/omp-profile/agent";
	const expected = ompConfigLocations(agentDir).legacyGlobalConfigPaths;
	await withAgentDir(join(os.tmpdir(), "pi-agent-custom-omp"), () => {
		assert.deepEqual(ompConfigLocations(agentDir).legacyGlobalConfigPaths, expected);
		assert.deepEqual(expected, [
			join(DEFAULT_PI_AGENT_DIR, "extensions/pi-automode/config.json"),
			join(DEFAULT_PI_AGENT_DIR, "automode.json"),
		]);
	});
});

test("deterministic hard deny follows the effective agent directory", async () => {
	const customDir = join(os.tmpdir(), "pi-agent-custom-guard");
	await withAgentDir(customDir, () => {
		assertSafetyControl(join(customDir, "settings.json"));
		assertSafetyControl(join(customDir, "settings/providers.json"));
		assertSafetyControl(join(customDir, "automode.json"));
		assertSafetyControl(join(customDir, "extensions/example.ts"));
		assertSafetyControl(join(customDir, "extensions/pi-automode/config.json"));
		// Relocating the agent directory never unprotects the default one.
		assertSafetyControl(join(DEFAULT_PI_AGENT_DIR, "settings.json"));
		assertSafetyControl(join(DEFAULT_PI_AGENT_DIR, "extensions/example.ts"));
		// Only agent-directory control files are protected, not everything below it.
		assert.equal(
			deterministicHardDeny(
				"edit",
				{ path: join(customDir, "sessions/s.jsonl") },
				"/tmp/project",
			),
			undefined,
		);
	});
	await withAgentDir(undefined, () => {
		assertSafetyControl(join(DEFAULT_PI_AGENT_DIR, "settings.json"));
	});
});

test("deterministic hard deny canonicalizes a symlinked agent directory", async () => {
	const realDir = mkdtempSync(join(os.tmpdir(), "pi-agent-real-"));
	const linkDir = join(os.tmpdir(), "pi-agent-link-canonical");
	rmSync(linkDir, { force: true });
	symlinkSync(realDir, linkDir);
	try {
		await withAgentDir(linkDir, () => {
			// The target spelled through the canonical path is still guarded.
			assertSafetyControl(join(realDir, "settings.json"));
			// The target spelled through the symlink is guarded too.
			assertSafetyControl(join(linkDir, "settings.json"));
			assertSafetyControl(join(realDir, "extensions/example.ts"));
		});
	} finally {
		rmSync(linkDir, { force: true });
		rmSync(realDir, { recursive: true, force: true });
	}
});

test("deterministic hard deny tolerates a trailing separator in the agent directory", async () => {
	const realDir = mkdtempSync(join(os.tmpdir(), "pi-agent-trailing-"));
	try {
		await withAgentDir(`${realDir}/`, () => {
			assertSafetyControl(join(realDir, "settings.json"));
			assertSafetyControl(join(realDir, "extensions/example.ts"));
		});
	} finally {
		rmSync(realDir, { recursive: true, force: true });
	}
});

test("deterministic hard deny resolves a relative agent directory", async () => {
	const baseDir = mkdtempSync(join(os.tmpdir(), "pi-agent-relative-"));
	const relativeDir = "rel-agent-dir";
	mkdirSync(join(baseDir, relativeDir), { recursive: true });
	const previousCwd = process.cwd();
	try {
		process.chdir(baseDir);
		await withAgentDir(relativeDir, () => {
			assertSafetyControl(join(baseDir, relativeDir, "settings.json"));
		});
	} finally {
		process.chdir(previousCwd);
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test("in-memory log root follows PI_CODING_AGENT_DIR", async () => {
	const customDir = join(os.tmpdir(), "pi-agent-custom-logs");
	const sessionCwd = join(os.tmpdir(), "pi-agent-log-cwd");
	const projectDir = `--${
		sessionCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")
	}--`;
	await withAgentDir(customDir, () => {
		assert.equal(
			resolveLogPath(
				undefined,
				"",
				"id",
				sessionCwd,
				undefined,
				new Date("2026-08-11T12:00:00.000Z"),
			),
			join(
				customDir,
				"extensions/pi-automode/logs",
				projectDir,
				"2026-08-11",
				"id-pi-automode.jsonl",
			),
		);
		// A relative log root falls back to the effective directory, not the default.
		assert.ok(
			resolveLogPath(undefined, "", "id", sessionCwd, "relative/logs")
				.startsWith(join(customDir, "extensions/pi-automode/logs")),
		);
	});
});

test("Pi inspection reports the global path and log root under PI_CODING_AGENT_DIR", async () => {
	const customDir = join(os.tmpdir(), "pi-agent-custom-inspect");
	await withAgentDir(customDir, async () => {
		const fake = createFakePi();
		createPiAutomode({ loadConfig: () => baseConfig() })(fake.pi);
		const ctx = createFakeCtx(fake.entries, { sessionDir: "", sessionId: "s1" });
		await fake.emit("session_start", { type: "session_start" }, ctx);
		const output = await fake.tools.get("automode_inspect")?.execute(
			"call", { action: "config" }, undefined, undefined, ctx,
		);
		assert.equal(
			output.details.configSources.global,
			join(customDir, "extensions/pi-automode/config.json"),
		);
		assert.ok(
			(output.details.logFile as string).startsWith(
				join(customDir, "extensions/pi-automode/logs"),
			),
		);
	});
});

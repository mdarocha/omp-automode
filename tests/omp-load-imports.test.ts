import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const EXTENSIONS_DIR = resolve(fileURLToPath(new URL("../extensions", import.meta.url)));

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return entry.name === "vendor" ? [] : sourceFiles(path);
		}
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

// OMP 19.4 scans every file the extension can reach, dynamic imports and
// `import type` included, and refuses to load the whole extension when one of
// them names the retired `@earendil-works/pi-tui`. Its replacement,
// `@oh-my-pi/pi-tui`, exports reactive UI nodes, and its deeper paths (such as
// `overlays/model-picker`) are internal files that move between releases. Unit
// tests never see either failure, so check the sources directly.
test("extension sources import neither pi-tui package", () => {
	const specifier = /["'](@earendil-works|@oh-my-pi)\/pi-tui[^"']*["']/;
	const offenders = sourceFiles(EXTENSIONS_DIR)
		.filter((path) => specifier.test(readFileSync(path, "utf8")))
		.map((path) => relative(EXTENSIONS_DIR, path));
	assert.deepEqual(offenders, []);
});

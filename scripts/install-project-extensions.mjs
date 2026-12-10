#!/usr/bin/env node
// Reconcile Pi's global settings with this harness checkout: its extensions load in a defined
// order, the built-in CodeMode tool is replaced by the extension's, and compaction/retry defaults
// fill only values the user has not set. Then install the pinned queue client, where this harness
// has the request queue: a deployment's checkout does, the packaged harness does not.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fail, home, immediateDirectories, isDirectory, isFile, readJson, repoRoot } from "./lib/harness.mjs";

const require = createRequire(import.meta.url);
const { reconcileExtensionSettings } = require(join(repoRoot, "src", "extension-settings.js"));

const agentDir = process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent");
const settingsFile = join(agentDir, "settings.json");
const settingsDir = join(agentDir, "extensions");

mkdirSync(settingsDir, { recursive: true });

if (!isFile(join(repoRoot, "extensions", "hermes-advisory", "index.ts"))) fail("missing extensions/hermes-advisory/index.ts");
if (!isDirectory(join(repoRoot, ".pi", "extensions"))) fail("missing .pi/extensions directory");

if (isDirectory(join(repoRoot, "src", "pi-queue"))) {
	const queue = spawnSync(process.execPath, [join(repoRoot, "scripts", "setup-pi-queue.mjs")], { stdio: "inherit", cwd: repoRoot });
	if (queue.status !== 0) fail("queue client install failed", queue.status ?? 1);
}

// The harness extensions are source-linked through Pi's global settings rather than copied into
// ~/.pi/agent/extensions.
let settings = {};
try {
	settings = readJson(settingsFile);
} catch {
	settings = {};
}
const { extensions, pruned } = reconcileExtensionSettings(settings.extensions, repoRoot);
settings.extensions = extensions;
for (const { entry, harnessRoot } of pruned) console.log(`pruned stale harness extension entry (${harnessRoot}): ${entry}`);

/** Canonical compaction/retry values are defaults, not overrides: a value already present stays. */
function withDefaults(existing, defaults) {
	const merged = { ...(existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}) };
	for (const [key, value] of Object.entries(defaults)) if (merged[key] === undefined) merged[key] = value;
	return merged;
}
settings.compaction = withDefaults(settings.compaction, { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
settings.retry = withDefaults(settings.retry, { enabled: true, maxRetries: 3, baseDelayMs: 2000 });
settings.retry.provider = withDefaults(settings.retry.provider, { maxRetries: 0, maxRetryDelayMs: 60000 });
mkdirSync(agentDir, { recursive: true });
writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);

console.log("configured Pi guarded settings and harness extensions in load order:");
for (const entry of [join(repoRoot, "extensions", "00-harness-defaults", "index.ts"), join(repoRoot, ".pi", "extensions"), join(repoRoot, "extensions"), "-builtin:codemode (disabled: extensions/codemode replaces it)"]) {
	console.log(`  - ${entry}`);
}
console.log(`settings file: ${settingsFile}`);
console.log("bundled project-local extension directories:");
for (const name of immediateDirectories(join(repoRoot, ".pi", "extensions"))) console.log(`  - ${name}`);
console.log("bundled repo extension directories:");
for (const name of immediateDirectories(join(repoRoot, "extensions"))) console.log(`  - ${name}`);
console.log("Run /reload in Pi, or restart Pi, to activate settings changes in existing sessions.");

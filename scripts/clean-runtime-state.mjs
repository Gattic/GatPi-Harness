#!/usr/bin/env node
// Removes project-local runtime state, after showing what it will remove. Global traces are
// removed only when asked for explicitly.
import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fail, home, isDirectory, isFile, removeTree, repoRoot } from "./lib/harness.mjs";

const USAGE = `Usage: scripts/clean-runtime-state.mjs [--yes] [--include-global]

Removes project-local runtime state by default:
  .pi/cognitive-automation
  .pi/session-branches
  .pi/verification-evidence
  .pi/verification-metrics.json
  .pi/trace
  .pi/traces
  .pi/cognitive-automation/reasoning-export-*.json
  .pi/hermes-advisory
  .pi/hermes-skill-candidates
  .pi/obsidian

With --include-global, also removes the explicit global trace root:
  ~/.pi/agent/traces/*`;

let yes = false;
let includeGlobal = false;
for (const arg of process.argv.slice(2)) {
	if (arg === "--yes" || arg === "-y") yes = true;
	else if (arg === "--include-global") includeGlobal = true;
	else if (arg === "--help" || arg === "-h") {
		console.log(USAGE);
		process.exit(0);
	} else fail(`unknown argument: ${arg}\n${USAGE}`, 2);
}

const targets = [
	".pi/cognitive-automation",
	".pi/session-branches",
	".pi/verification-evidence",
	".pi/verification-metrics.json",
	".pi/trace",
	".pi/traces",
	".pi/hermes-advisory",
	".pi/hermes-skill-candidates",
	".pi/obsidian",
];
const globalTraceRoot = process.env.PI_GLOBAL_TRACE_DIR || join(home(), ".pi", "agent", "traces");
if (includeGlobal) targets.push(globalTraceRoot);

console.log("Runtime state cleanup targets:");
for (const target of targets) console.log(`  ${target}`);

if (!yes) {
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	const answer = (await readline.question("Proceed? [y/N] ")).trim();
	readline.close();
	if (!/^(y|Y|yes|YES)$/.test(answer)) {
		console.log("aborted");
		process.exit(0);
	}
}

for (const target of targets) {
	const path = target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target) ? target : join(repoRoot, target);
	if (existsSync(path) && (isDirectory(path) || isFile(path))) {
		removeTree(path);
		console.log(`removed ${target}`);
	}
}
console.log("runtime state cleanup complete");

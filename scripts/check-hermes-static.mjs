#!/usr/bin/env node
// Hermes stays an advisory: no direct subprocess consumer outside the adapter, and no durable
// conversation path in the active integration.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, repoRoot, which } from "./lib/harness.mjs";

const rg = which("rg");
if (!rg) fail("rg is required for Hermes static checks");

if (!existsSync(join(repoRoot, "extensions", "hermes-advisory", "index.ts"))) fail("missing extensions/hermes-advisory/index.ts");
if (existsSync(join(repoRoot, "extensions", "hermes-memory"))) fail("extensions/hermes-memory must not exist");

function rgLines(args) {
	const result = spawnSync(rg, args, { cwd: repoRoot, encoding: "utf8" });
	if (result.status !== 0 && result.status !== 1) fail(`rg failed: ${result.stderr.trim()}`);
	return result.stdout.split(/\r?\n/).filter(Boolean);
}

const consumers = rgLines(["hermes-client\\.js|runHermesQuiet|runHermes\\(", "extensions", ".pi/extensions", "src/obsidian-adapter.js", "--glob", "*.ts", "--glob", "*.js"])
	.filter((line) => !line.startsWith("src/hermes-advisory.js:"));
if (consumers.length) {
	console.error(consumers.join("\n"));
	fail("direct Hermes subprocess consumer found outside advisory adapter");
}

const durable = rgLines(["--", "--continue|sessions rename", "src/hermes-advisory.js", "extensions/hermes-advisory", ".pi/extensions/goal", "extensions/prompt-suggestions", "src/obsidian-adapter.js"]);
if (durable.length) {
	console.error(durable.join("\n"));
	fail("durable Hermes conversation path found in active integration");
}
console.log("Hermes advisory static checks passed");

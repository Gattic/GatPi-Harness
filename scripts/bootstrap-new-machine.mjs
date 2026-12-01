#!/usr/bin/env node
// New-machine bootstrap: the prerequisites this harness needs, then the resource refresh and the
// project setup checks. Every failure is listed, not just the first.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, isFile, repoRoot, which } from "./lib/harness.mjs";

let failures = 0;
const ok = (text) => console.log(`ok - ${text}`);
const warn = (text) => console.error(`warn - ${text}`);
const notOk = (text) => {
	console.error(`not ok - ${text}`);
	failures++;
};

if (which("pi")) ok("pi CLI is available");
else notOk("pi CLI is missing");
if (which("hermes")) ok("hermes CLI is available");
else warn("hermes CLI is missing; Hermes commands will fail until installed/configured");
if (which("node")) ok(`node is available: ${process.version}`);
else notOk("node is missing");

for (const file of ["extensions/hermes-advisory/index.ts", ".pi/extensions/reasoning-runtime/index.ts", ".pi/extensions/trace-observability/index.ts"]) {
	if (!isFile(join(repoRoot, file))) notOk(`missing ${file}`);
}

if (failures > 0) fail("Fix missing prerequisites/files, then rerun this script.");

const refresh = spawnSync(process.execPath, [join(repoRoot, "scripts", "pi-harness-refresh.mjs"), "--extensions", "--skills", "--no-check"], { stdio: "inherit", cwd: repoRoot });
if (refresh.status !== 0) fail("resource refresh failed", refresh.status ?? 1);

console.log("\nRunning project setup checks...");
const setup = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-project-setup.mjs")], { stdio: "inherit", cwd: repoRoot });
if (setup.status !== 0) fail("project setup checks failed", setup.status ?? 1);

console.log("\nBootstrap complete. From this repo, run:\n  pi");
console.log("\nOptional full validation:\n  npm run refresh -- --check-only");

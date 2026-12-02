#!/usr/bin/env node
// Install the pinned Redis client for the Pi request queue. This never provisions credentials,
// contacts Redis or starts a service.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, isFile, repoRoot, run } from "./lib/harness.mjs";

const runtime = join(repoRoot, "src", "pi-queue");
const args = process.argv.slice(2);

if (args.length === 1 && args[0] === "--check") {
	if (!isFile(join(runtime, "node_modules", "ioredis", "package.json"))) fail("queue client runtime is not installed");
	const help = spawnSync(process.execPath, [join(runtime, "cli.js"), "--help"], { stdio: "ignore" });
	process.exit(help.status === 0 ? 0 : 1);
}
if (args.length) fail("Usage: scripts/setup-pi-queue.mjs [--check]", 2);

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) fail("Pi request queue requires Node >=22.19");

const install = run("npm", ["--prefix", runtime, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], { stdio: "inherit" });
if (install.status !== 0) fail(`npm ci failed in ${runtime}`, install.status ?? 1);
console.log("Pi request queue client installed. No Redis connection, credentials or containers were created.");

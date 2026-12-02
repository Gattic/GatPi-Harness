#!/usr/bin/env node
// Isolated request-queue gate: needs Docker and the pinned Redis image cached locally.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, repoRoot } from "./lib/harness.mjs";

const setup = spawnSync(process.execPath, [join(repoRoot, "scripts", "setup-pi-queue.mjs"), "--check"], { cwd: repoRoot, stdio: "inherit" });
if (setup.status !== 0) fail("queue client is not installed", setup.status ?? 1);

const tests = spawnSync(process.execPath, ["--test", "--test-concurrency=1", join(repoRoot, "src", "pi-queue", "test", "request-queue.test.js")], { cwd: repoRoot, stdio: "inherit" });
process.exit(tests.status ?? 1);

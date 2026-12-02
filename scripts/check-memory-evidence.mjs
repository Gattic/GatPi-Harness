#!/usr/bin/env node
// Strict memory-evidence gate for the passive rollout. Exits non-zero when any criterion
// (S1/R/SD/C/A) is short on count or distinct days, and prints the failing keys to stderr.
// Read-only: it forwards --json and an optional cwd.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { repoRoot } from "./lib/harness.mjs";

const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "memory-evidence-window.js"), "--strict", ...process.argv.slice(2)], { cwd: repoRoot, stdio: "inherit" });
process.exit(result.status ?? 1);

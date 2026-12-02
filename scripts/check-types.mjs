#!/usr/bin/env node
// TypeScript over the whole repository, from the local compiler when it is installed.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, repoRoot, which } from "./lib/harness.mjs";

const local = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
if (existsSync(local)) {
	process.exit(spawnSync(process.execPath, [local, "--noEmit"], { stdio: "inherit", cwd: repoRoot }).status ?? 1);
}
const tsc = which("tsc");
if (tsc) process.exit(spawnSync(tsc, ["--noEmit"], { stdio: "inherit", cwd: repoRoot }).status ?? 1);
fail("TypeScript compiler is not installed. Run: npm install --offline");

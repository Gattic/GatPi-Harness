#!/usr/bin/env node
// Link the prompt-suggestions extension into Pi's user extension directory. A link, not a copy:
// edits in this repository are what Pi loads after /reload.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fail, home, isDirectory, isFile, isLink, linkDirectory, repoRoot } from "./lib/harness.mjs";

const source = join(repoRoot, "extensions", "prompt-suggestions");
const agentDir = process.env.PI_AGENT_DIR || join(home(), ".pi", "agent");
const targetDir = join(agentDir, "extensions");
const target = join(targetDir, "prompt-suggestions");

if (!isFile(join(source, "index.ts"))) fail(`Missing extension source: ${source}`);

mkdirSync(targetDir, { recursive: true });

if (isLink(target)) {
	if (existsSync(target) && isDirectory(target) && realpathSync(target) === realpathSync(source)) {
		console.log(`Prompt suggestions extension already installed: ${target} -> ${source}`);
		process.exit(0);
	}
	console.log(`Replacing existing symlink: ${target}`);
} else if (existsSync(target)) {
	fail(`Refusing to overwrite existing non-symlink: ${target}\nRemove it manually or set PI_AGENT_DIR to another agent dir.`);
}

linkDirectory(source, target);
console.log(`Installed prompt suggestions extension: ${target} -> ${source}`);
console.log("Restart Pi or run /reload to activate it.");

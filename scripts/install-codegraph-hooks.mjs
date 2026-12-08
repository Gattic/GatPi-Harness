#!/usr/bin/env node
// Install CodeGraph sync hooks into a Git repository's .git/hooks.
//
// The hooks are thin: they delegate to scripts/codegraph-hook.sh, which syncs an
// existing index with `codegraph sync -q` and always exits 0. Initialization is
// never performed from a hook, because building an index needs the size, timeout
// and eligibility guards that only a Pi session has.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK_NAMES = Object.freeze(["post-commit", "post-merge", "post-checkout", "post-rewrite"]);
const MARKER = "pi-harness-codegraph-hook v1";
const shim = path.join(path.dirname(fileURLToPath(import.meta.url)), "codegraph-hook.sh");

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, stdio: ["ignore", "pipe", "pipe"] });
}

function parseArgs(argv) {
  const options = { root: process.cwd(), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") options.root = argv[++i] || options.root;
    else if (argv[i].startsWith("--root=")) options.root = argv[i].slice("--root=".length);
    else if (argv[i] === "--dry-run") options.dryRun = true;
    else if (argv[i] === "-h" || argv[i] === "--help") { options.help = true; }
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return options;
}

function hookScript(hookName) {
  // Single quotes keep the path literal for the shell; embedded quotes are
  // escaped so a checkout path containing an apostrophe still works.
  const quoted = `'${shim.replace(/'/g, `'\\''`)}'`;
  return [
    "#!/bin/sh",
    `# ${MARKER}`,
    "# Managed by scripts/install-codegraph-hooks.mjs. Delete this file to disable.",
    `exec sh ${quoted} '${hookName}' "$@"`,
    "",
  ].join("\n");
}

function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exit(2); }
  if (options.help) {
    console.log("Usage: node scripts/install-codegraph-hooks.mjs [--root <path>] [--dry-run]");
    return;
  }
  if (process.env.PI_CODEGRAPH_AUTO_INDEX_GIT_HOOKS === "0") {
    console.error("Hook installation disabled by PI_CODEGRAPH_AUTO_INDEX_GIT_HOOKS=0.");
    process.exit(1);
  }
  if (!fs.existsSync(shim)) {
    console.error(`Missing runtime shim: ${shim}`);
    process.exit(1);
  }
  const root = path.resolve(options.root);
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !top.stdout.trim()) {
    console.error(`${root} is not inside a Git working tree; refusing to install CodeGraph hooks.`);
    process.exit(1);
  }
  const repository = path.resolve(top.stdout.trim());
  const hooksPath = git(repository, ["rev-parse", "--git-path", "hooks"]);
  if (hooksPath.status !== 0 || !hooksPath.stdout.trim()) {
    console.error("Unable to resolve the repository hooks directory.");
    process.exit(1);
  }
  const hooksDir = path.resolve(repository, hooksPath.stdout.trim());
  if (!options.dryRun) fs.mkdirSync(hooksDir, { recursive: true });

  const installed = [];
  const conflicts = [];
  for (const name of HOOK_NAMES) {
    const target = path.join(hooksDir, name);
    const content = hookScript(name);
    let existing = null;
    try { existing = fs.readFileSync(target, "utf8"); } catch {}
    if (existing !== null && !existing.includes(MARKER)) {
      conflicts.push(name);
      continue;
    }
    if (options.dryRun) {
      installed.push({ name, action: existing === content ? "unchanged" : existing === null ? "create" : "update" });
      continue;
    }
    if (existing === content) {
      installed.push({ name, action: "unchanged" });
      continue;
    }
    fs.writeFileSync(target, content, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
    installed.push({ name, action: existing === null ? "create" : "update" });
  }

  console.log(`CodeGraph hooks for ${repository}${options.dryRun ? " (dry run)" : ""}:`);
  for (const entry of installed) console.log(`  ${entry.name}: ${entry.action}`);
  for (const name of conflicts) console.log(`  ${name}: refused (existing hook is not CodeGraph-managed; add this line manually: exec sh ${shim} ${name} "$@")`);
  if (conflicts.length) {
    console.error(`Refused ${conflicts.length} foreign hook(s); nothing was overwritten.`);
    process.exit(1);
  }
}

main();

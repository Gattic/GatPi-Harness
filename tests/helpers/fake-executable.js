"use strict";

// Fake command-line tools for tests, on every platform.
//
// POSIX: the tool is a script with a shebang and the executable bit.
// Windows: a shebang means nothing and a .cmd cannot be spawned without a shell,
// so each tool is a copy of one small Node single-executable "runner" that runs
// the script stored beside it (name.exe -> name.exe.js). The runner is built once
// per Node version (about a second, ~100 MB) and each tool is a hard link to it.
// A tool created this way runs with spawn/execFile, with or without the extension,
// and is found on PATH like any other .exe.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const WINDOWS = process.platform === "win32";

const RUNNER_SOURCE = [
  "// Runs the script that sits next to this executable (name.exe -> name.exe.js) as if `node script args...` had been run.",
  'const { createRequire } = require("node:module");',
  'if (process.env.PI_FAKE_EXECUTABLE_WARMUP === "1") process.exit(0);',
  "const script = `${process.execPath}.js`;",
  "process.argv.splice(1, 1, script);",
  "createRequire(script)(script);",
  "",
].join("\n");

let runner; // { path } on success, { error } when the runner cannot be built

function cacheDir() {
  // The runner's own source is part of the name, so changing it can never reuse a stale build.
  const version = crypto.createHash("sha1").update(RUNNER_SOURCE).digest("hex").slice(0, 8);
  return path.join(os.tmpdir(), `pi-harness-fake-runner-${process.version}-${process.arch}-${version}`);
}

/** A new executable file is scanned on its first run, which takes 0.5-1.5 s here; spend that now, not inside a test's own timeout. */
function warmUp(exe) {
  spawnSync(exe, [], { env: { ...process.env, PI_FAKE_EXECUTABLE_WARMUP: "1" }, timeout: 60000 });
}

function buildRunner() {
  const dir = cacheDir();
  const exe = path.join(dir, "runner.exe");
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(dir, { recursive: true });
  // Build in a private directory and move the result into place, so parallel test files never see a half-written runner.
  const work = fs.mkdtempSync(path.join(dir, "build-"));
  try {
    fs.writeFileSync(path.join(work, "runner.js"), RUNNER_SOURCE);
    fs.writeFileSync(path.join(work, "sea-config.json"), JSON.stringify({ main: "runner.js", output: "runner.exe", disableExperimentalSEAWarning: true }));
    const built = spawnSync(process.execPath, ["--build-sea", "sea-config.json"], { cwd: work, encoding: "utf8", timeout: 120000 });
    const output = path.join(work, "runner.exe");
    if (built.status !== 0 || !fs.existsSync(output)) {
      throw new Error(`node --build-sea failed (status ${built.status}): ${`${built.stderr || ""}${built.stdout || ""}`.trim().slice(0, 300)}`);
    }
    try { fs.renameSync(output, exe); } catch (error) { if (!fs.existsSync(exe)) throw error; }
    warmUp(exe);
    return exe;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function runnerExecutable() {
  if (!runner) {
    try { runner = { path: buildRunner() }; } catch (error) { runner = { error }; }
  }
  if (runner.error) throw runner.error;
  return runner.path;
}

/** Whether fake tools can be made here: always on POSIX, on Windows when Node can build a single executable. */
function fakeExecutablesAvailable() {
  if (!WINDOWS) return true;
  try { runnerExecutable(); return true; } catch { return false; }
}

/**
 * Create a fake tool and return the path that launches it (spawn this, not `file`).
 * `spec` is Node source, or `{ node, posix }`: where `posix` is given it is written verbatim on POSIX
 * (a shell script keeps its shebang there), while Windows always runs `node`.
 * On Windows the returned path ends in .exe, and every tool is the same file on disk unless `distinct` is set.
 */
function writeFakeExecutable(file, spec, { mode = 0o755, distinct = false } = {}) {
  const node = typeof spec === "string" ? spec : spec.node;
  const posix = typeof spec === "string" ? `#!/usr/bin/env node\n${spec}${spec.endsWith("\n") ? "" : "\n"}` : spec.posix ?? `#!/usr/bin/env node\n${node}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!WINDOWS) {
    fs.writeFileSync(file, posix, { mode });
    fs.chmodSync(file, mode);
    return file;
  }
  const launch = /\.exe$/i.test(file) ? file : `${file}.exe`;
  fs.rmSync(launch, { force: true });
  const source = runnerExecutable();
  if (distinct) {
    // A tool that identifies a binary by its bytes (a cohort hash, a fingerprint) must not see every fake as the same one.
    // Trailing bytes after the executable image do not change how it runs; the cost is a full ~100 MB copy.
    fs.copyFileSync(source, launch);
    fs.appendFileSync(launch, `\n// distinct fake: ${launch}\n${node}`);
    warmUp(launch);
  } else {
    try { fs.linkSync(source, launch); } catch { fs.copyFileSync(source, launch); }
  }
  fs.writeFileSync(`${launch}.js`, node);
  return launch;
}

module.exports = { fakeExecutablesAvailable, writeFakeExecutable };

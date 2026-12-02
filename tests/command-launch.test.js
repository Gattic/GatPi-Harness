#!/usr/bin/env node
"use strict";

// npm and npx are .cmd shims on Windows, which a spawn cannot start. The launch resolver starts the Node
// program the shim runs instead, without a shell. The decisions are tested here for the Windows case on
// every platform; the real runners then start npm for real on whichever platform runs this file.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { launchFor } = require("../src/command-launch.js");
const { createTestRunner } = require("../src/test-runner.js");
const { runBuild } = require("../src/build-runner.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

/** A directory laid out like a Node installation: npm.cmd beside node_modules/npm/bin/*-cli.js. */
function nodeInstall(prefix, { shim = true, cli = true } = {}) {
  const dir = tmpFixture(prefix);
  if (shim) fs.writeFileSync(path.join(dir, "npm.cmd"), "@echo off\r\n");
  if (shim) fs.writeFileSync(path.join(dir, "npx.cmd"), "@echo off\r\n");
  if (cli) {
    const bin = path.join(dir, "node_modules", "npm", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "npm-cli.js"), "");
    fs.writeFileSync(path.join(bin, "npx-cli.js"), "");
  }
  return dir;
}

const WINDOWS = { platform: "win32", nodePath: path.join(path.sep, "elsewhere", "node.exe") };
const pathOf = (...dirs) => ({ PATH: dirs.join(path.delimiter) });

test("outside Windows every command is returned as given", () => {
  const dir = nodeInstall("pi-launch-posix-");
  assert.deepEqual(launchFor("npm", ["test"], { platform: "linux", env: pathOf(dir) }), { file: "npm", args: ["test"] });
});

test("on Windows an npm.cmd shim is replaced by the Node program it runs", () => {
  const dir = nodeInstall("pi-launch-shim-");
  const launch = launchFor("npm", ["run", "build"], { ...WINDOWS, env: pathOf(dir) });
  assert.equal(launch.file, WINDOWS.nodePath);
  assert.deepEqual(launch.args, [path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), "run", "build"]);
});

test("npx and an explicit npm.cmd resolve the same way, whatever their case", () => {
  const dir = nodeInstall("pi-launch-npx-");
  assert.deepEqual(launchFor("npx", ["tsc"], { ...WINDOWS, env: pathOf(dir) }).args, [path.join(dir, "node_modules", "npm", "bin", "npx-cli.js"), "tsc"]);
  assert.equal(launchFor("NPM.CMD", [], { ...WINDOWS, env: pathOf(dir) }).file, WINDOWS.nodePath);
});

test("arguments reach the program untouched, with no shell to interpret them", () => {
  const dir = nodeInstall("pi-launch-args-");
  const hostile = ["test", "--", "a b", "x & echo owned", "%PATH%", 'say "hi"', "^caret", "line\nbreak"];
  assert.deepEqual(launchFor("npm", hostile, { ...WINDOWS, env: pathOf(dir) }).args.slice(1), hostile);
});

test("a native npm.exe earlier on PATH wins over a later npm.cmd", () => {
  const native = tmpFixture("pi-launch-native-");
  fs.writeFileSync(path.join(native, "npm.exe"), "");
  const shim = nodeInstall("pi-launch-later-");
  assert.deepEqual(launchFor("npm", ["test"], { ...WINDOWS, env: pathOf(native, shim) }), { file: "npm", args: ["test"] });
});

test("a shim without an npm install beside it is skipped for the next directory", () => {
  const broken = nodeInstall("pi-launch-broken-", { cli: false });
  const good = nodeInstall("pi-launch-good-");
  const launch = launchFor("npm", [], { ...WINDOWS, env: pathOf(broken, good) });
  assert.equal(launch.args[0], path.join(good, "node_modules", "npm", "bin", "npm-cli.js"));
});

test("PATH is read whatever the case of its key, and quoted entries are unquoted", () => {
  const dir = nodeInstall("pi-launch-case-");
  const launch = launchFor("npm", [], { ...WINDOWS, env: { Path: `"${dir}"` } });
  assert.equal(launch.args[0], path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
});

test("with PATH listing only Node, the npm bundled beside node is used", () => {
  const install = nodeInstall("pi-launch-bundled-", { shim: false });
  const nodePath = path.join(install, "node.exe");
  const launch = launchFor("npm", ["--version"], { platform: "win32", nodePath, env: pathOf(tmpFixture("pi-launch-empty-")) });
  assert.deepEqual(launch, { file: nodePath, args: [path.join(install, "node_modules", "npm", "bin", "npm-cli.js"), "--version"] });
});

test("when no npm is found the command is returned unchanged and fails as before", () => {
  const empty = tmpFixture("pi-launch-none-");
  assert.deepEqual(launchFor("npm", ["test"], { ...WINDOWS, env: pathOf(empty) }), { file: "npm", args: ["test"] });
});

test("other commands are never rewritten, even when an npm install is on PATH", () => {
  const dir = nodeInstall("pi-launch-other-");
  for (const command of ["node", "cmake", "pnpm", "npm-run-all", "C:\\tools\\npm.cmd"]) {
    assert.deepEqual(launchFor(command, ["x"], { ...WINDOWS, env: pathOf(dir) }), { file: command, args: ["x"] }, command);
  }
});

test("the launch for npm on this machine starts a working npm", () => {
  const launch = launchFor("npm", ["--version"]);
  const result = spawnSync(launch.file, launch.args, { encoding: "utf8" });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("the test runner runs a project's npm test script", async () => {
  const project = tmpFixture("pi-launch-test-runner-");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "node check.js" } }));
  fs.writeFileSync(path.join(project, "check.js"), "console.log('npm-test-ran');\n");
  const result = await createTestRunner({ timeoutMs: 60_000 }).run({ cwd: project }, { profile: "quick", commandId: "npm:test" });
  assert.equal(result.details.ok, true, JSON.stringify(result.details.runs?.map((run) => run.error)));
  assert.equal(result.details.runs[0].exitCode, 0);
  assert.match(result.details.runs[0].output, /npm-test-ran/);
});

test("the build runner runs a project's npm build script", async () => {
  const project = tmpFixture("pi-launch-build-runner-");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { build: "node build.js" } }));
  fs.writeFileSync(path.join(project, "build.js"), "require('node:fs').writeFileSync('built.txt', 'yes');\n");
  const result = await runBuild(project);
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 600));
  assert.equal(fs.readFileSync(path.join(project, "built.txt"), "utf8"), "yes");
});

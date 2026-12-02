"use strict";
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");

// The private-state rule: links and non-files are refused, modes are enforced
// only where they exist, and durable Windows state must sit under the profile
// or the project.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DIRECTORY_MODE, FILE_MODE, applyPrivateMode, assertPrivateStateRoot, privateModeSatisfied } = require("../src/private-state.js");
const { homeDir } = require("../src/platform-paths.js");
const { FileIntegrationStorage } = require("../src/file-integration-storage.js");
const { tmpFixture } = require("./helpers/tmp-fixture");
if (!CAPABILITIES.symlinks) skipFile("tests/private-state.test.js", "symlinks");

const WINDOWS = process.platform === "win32";
const cwd = tmpFixture("pi-private-state-");

try {
  fs.mkdirSync(cwd, { recursive: true, mode: DIRECTORY_MODE });
  const file = path.join(cwd, "state.json");
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, FILE_MODE);
  try { applyPrivateMode(fd, FILE_MODE); } finally { fs.closeSync(fd); }
  const stat = fs.statSync(file);
  if (WINDOWS) {
    assert.equal(privateModeSatisfied(stat, FILE_MODE), true, "Windows has no mode bits; the profile ACL governs");
  } else {
    assert.equal(stat.mode & 0o777, FILE_MODE, "POSIX files are 0600");
    assert.equal(privateModeSatisfied(stat, FILE_MODE), true);
    assert.equal(privateModeSatisfied({ mode: 0o644 }, FILE_MODE), false, "a world-readable file does not satisfy the rule");
  }

  assert.equal(assertPrivateStateRoot(cwd, { projectRoot: cwd }), path.resolve(cwd), "project state is allowed");
  assert.equal(assertPrivateStateRoot(path.join(homeDir(), ".pi", "state")), path.join(homeDir(), ".pi", "state"), "user state under the profile is allowed");
  if (WINDOWS) {
    const outside = path.join(path.parse(cwd).root, "pi-private-state-outside");
    assert.throws(() => assertPrivateStateRoot(outside, { projectRoot: cwd }), /outside the user profile and the project/, "Windows refuses state no ACL protects");
  } else {
    console.log("private-state Windows containment check skipped (POSIX enforces modes instead)");
  }

  // The storage module applies the same rule and refuses a linked root.
  const root = path.join(cwd, "storage");
  const storage = new FileIntegrationStorage(root, { projectRoot: cwd });
  storage.writeJson("sample", { ok: true });
  assert.deepEqual(storage.readJson("sample"), { ok: true });

  const linked = path.join(cwd, "linked-storage");
  try {
    fs.symlinkSync(root, linked, "dir");
    assert.throws(() => new FileIntegrationStorage(linked, { projectRoot: cwd }), /not a real directory/, "a linked state root is refused");
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") console.log("private-state link refusal skipped (links unavailable)");
    else if (!/not a real directory/.test(String(error?.message))) throw error;
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}

console.log("private-state tests passed");

#!/usr/bin/env node
"use strict";

// Home and filesystem-path behaviour, which must be the same code on both
// platforms: `HOME` is unset on Windows, and `/`-prefixed string comparisons do
// not identify a Windows filesystem root.
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { homeDir, expandHome, isWithinPath, isFilesystemRoot, deniedPathPrefixes } = require("../src/platform-paths");
const { evaluatePolicy } = require("../src/runtime-policy");
const { evaluateShellCommand } = require("../src/shell-policy");

test("homeDir uses the OS home directory rather than HOME", () => {
  const saved = process.env.HOME;
  delete process.env.HOME;
  try {
    assert.equal(homeDir(), os.homedir());
  } finally {
    if (saved !== undefined) process.env.HOME = saved;
  }
});

test("expandHome expands only the current user's shorthand", () => {
  assert.equal(expandHome("~"), os.homedir());
  assert.equal(expandHome("~/notes"), path.join(os.homedir(), "notes"));
  assert.equal(expandHome("~other/notes"), "~other/notes", "another user's shorthand is left as written");
  assert.equal(expandHome("/etc/passwd"), "/etc/passwd");
  assert.equal(expandHome(undefined), undefined);
});

test("isWithinPath compares path components, not string prefixes", () => {
  assert.equal(isWithinPath("/repo/sub/file", "/repo"), true);
  assert.equal(isWithinPath("/repo", "/repo"), true);
  assert.equal(isWithinPath("/repo-secrets/file", "/repo"), false);
  assert.equal(isWithinPath("/etc", "/repo"), false);
});

test("isFilesystemRoot recognises the platform root", () => {
  assert.equal(isFilesystemRoot("/"), true);
  assert.equal(isFilesystemRoot("/tmp"), false);
  assert.equal(isFilesystemRoot("."), false);
});

test("default denied prefixes keep ~/.ssh and use Windows system directories on Windows", () => {
  const posix = deniedPathPrefixes({ platform: "linux", env: {}, home: "/home/owner" });
  assert.ok(posix.includes("/etc"));
  assert.ok(posix.includes(path.posix.join("/home/owner", ".ssh")));
  assert.ok(!posix.some((prefix) => prefix.startsWith("C:")), "POSIX lists do not carry Windows directories");

  const windows = deniedPathPrefixes({ platform: "win32", env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" }, home: "C:\\Users\\owner" });
  assert.ok(windows.includes("C:\\Windows"));
  assert.ok(windows.includes("C:\\Program Files"));
  assert.ok(windows.includes(path.win32.join("C:\\Users\\owner", ".ssh")));
  assert.ok(!windows.includes("/etc"), "POSIX system trees do not exist on Windows");
});

test("a policy with HOME unset still denies a read of ~/.ssh", () => {
  const saved = process.env.HOME;
  delete process.env.HOME;
  try {
    const result = evaluatePolicy({ kind: "read", path: "~/.ssh/id_rsa" }, { cwd: process.cwd() });
    assert.equal(result.ok, false);
    assert.ok(result.denialCodes.includes("denied-path"), result.reasons.join("; "));

    const shell = evaluateShellCommand("cat notes > ~/.ssh/authorized_keys", { cwd: process.cwd(), denyPathPrefixes: deniedPathPrefixes() });
    assert.equal(shell.ok, false, "the shell policy resolves ~ in redirect targets without HOME too");
  } finally {
    if (saved !== undefined) process.env.HOME = saved;
  }
});

test("a policy denies the Windows system directory on Windows", { skip: process.platform !== "win32" ? "needs Windows: %SystemRoot% is only defined there" : false }, () => {
  const result = evaluatePolicy({ kind: "read", path: path.join(process.env.SystemRoot, "System32", "config", "SAM") }, { cwd: process.cwd() });
  assert.equal(result.ok, false);
  assert.ok(result.denialCodes.includes("denied-path"), result.reasons.join("; "));
});

console.log("platform path tests passed");

#!/usr/bin/env node
"use strict";

// check-all resolves the linked runtime through `npm root -g`. On a machine whose
// npm reports a root that holds no linked runtime — or that has no npm at all —
// the preflight used to fail on a raw ENOENT stack before any test ran. It now
// reports the reason the tests' own locator gives, and skips when
// PI_TEST_ALLOW_MISSING_PI=1 allows a machine without Pi. These tests drive
// check-all's preflight alone, with a stand-in npm on PATH.
//
// This file supplies its own npm and runtime, so it does not read this machine's
// Pi and is not swept by tests/pi-install-required.test.js.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");

const repo = path.resolve(__dirname, "..");
const checkAll = path.join(repo, "scripts", "check-all.mjs");

/**
 * A directory that stands in for npm on PATH: `npm root -g` prints `output`, or
 * exits 1 when `output` is null. Both platform forms are written because the
 * locator runs the command through the platform shell.
 */
function standInNpm(output) {
  const dir = tmpFixture("check-all-preflight-npm-");
  const print = output === null ? "exit 1\n" : `printf '%s\\n' ${JSON.stringify(output)}\n`;
  fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\n${print}`, { mode: 0o755 });
  const line = output === null ? "exit /b 1" : `echo ${output}`;
  fs.writeFileSync(path.join(dir, "npm.cmd"), `@echo off\r\n${line}\r\n`);
  return dir;
}

function runPreflight({ npmDir, env = {} }) {
  return spawnSync(process.execPath, [checkAll, "--preflight-only"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: `${npmDir}${path.delimiter}${process.env.PATH ?? ""}`,
      ...env,
    },
  });
}

function text(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

test("a global root without the linked runtime is named, and no test runs", () => {
  const result = runPreflight({
    npmDir: standInNpm(tmpFixture("check-all-preflight-empty-")),
  });
  assert.equal(result.status, 1, text(result));
  assert.match(text(result), /preflight failed/);
  assert.match(text(result), /@earendil-works[/\\]pi-coding-agent does not exist/);
  assert.doesNotMatch(text(result), /^== tests\//m);
});

test("a machine whose npm fails reports the failure, not a raw path error", () => {
  const result = runPreflight({ npmDir: standInNpm(null) });
  assert.equal(result.status, 1, text(result));
  assert.match(text(result), /preflight failed/);
  assert.match(text(result), /npm root -g/);
  assert.doesNotMatch(text(result), /ENOENT: no such file or directory, lstat/);
});

test("PI_TEST_ALLOW_MISSING_PI=1 skips the preflight instead of failing it", () => {
  const result = runPreflight({
    npmDir: standInNpm(tmpFixture("check-all-preflight-skip-")),
    env: { PI_TEST_ALLOW_MISSING_PI: "1" },
  });
  assert.equal(result.status, 0, text(result));
  assert.match(result.stdout, /== preflight skipped \(/);
  assert.match(result.stdout, /== preflight only/);
});

test("a linked runtime is probed from the directory the tests import from", () => {
  const modules = path.join(
    tmpFixture("check-all-preflight-linked-"),
    "node_modules",
  );
  const agent = path.join(modules, "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(
    path.join(agent, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "0.0.0",
      type: "module",
    }),
  );
  const mcp = path.join(modules, "@earendil-works", "pi-mcp");
  fs.mkdirSync(mcp, { recursive: true });
  fs.writeFileSync(
    path.join(mcp, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-mcp",
      version: "0.0.0",
      type: "module",
      exports: "./index.js",
    }),
  );
  fs.writeFileSync(
    path.join(mcp, "index.js"),
    "export const isMcpInputSchemaDeclarable = () => true;\n",
  );

  const result = runPreflight({ npmDir: standInNpm(modules) });
  assert.equal(result.status, 0, text(result));
  assert.match(
    result.stdout,
    /== preflight @earendil-works\/pi-mcp exports isMcpInputSchemaDeclarable/,
  );
  assert.match(result.stdout, /== preflight only/);
});

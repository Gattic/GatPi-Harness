#!/usr/bin/env node
"use strict";

// The fleet retention sweep keeps the newest runs of fleet-update artifacts on a
// host and deletes the rest. A run is its staging directory together with the
// AGENTS.md backup that run wrote, so keeping a run keeps both. These tests
// drive the script against a fixture HOME: a dry run deletes nothing, --apply
// deletes exactly the runs beyond the newest N, a candidate that resolves
// elsewhere stops the sweep instead of being followed, and a candidate a live
// process references is left alone.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");

const repo = path.resolve(__dirname, "..");
const script = path.join(repo, "scripts", "fleet-retention-sweep.sh");
const skip = process.platform === "win32" ? "bash is unavailable on Windows" : false;

/** The fleet artifact directories of a fixture home, staging and backups together. */
function artifactNames(home) {
  const names = [];
  for (const dir of [home, path.join(home, ".pi", "agent", "backups")]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(".pi-fleet-update-") || name.startsWith("fleet-update-")) names.push(name);
    }
  }
  return names;
}

/**
 * A fixture home holding one staging directory and one AGENTS.md backup per run,
 * oldest first: every run after the first gets a later mtime than the one before.
 */
function homeWithRuns(runs) {
  const home = tmpFixture("fleet-retention-home-");
  fs.mkdirSync(path.join(home, ".pi", "agent", "backups"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "AGENTS.md"), "current\n");
  runs.forEach((run, index) => {
    const stamp = `2026010${index + 1}T000000Z`;
    const staging = path.join(home, `.pi-fleet-update-${run}`);
    const backup = path.join(home, ".pi", "agent", "backups", `fleet-update-${run}-${stamp}`);
    fs.mkdirSync(staging);
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(staging, "payload.txt"), `${run}\n`);
    fs.writeFileSync(path.join(backup, "AGENTS.md"), `${run}\n`);
    const time = new Date(Date.UTC(2026, 0, index + 1));
    fs.utimesSync(staging, time, time);
    fs.utimesSync(backup, time, time);
  });
  return home;
}

function sweep(home, args = []) {
  return spawnSync("bash", [script, ...args], {
    cwd: repo,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, HOME: home, LC_ALL: "C" },
  });
}

test("a dry run reports the older runs and deletes nothing", { skip }, () => {
  const home = homeWithRuns(["runA", "runB", "runC", "runD"]);
  const result = sweep(home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /KEEP_RUNS: runD runC runB/);
  assert.equal((result.stdout.match(/^WOULD_REMOVE /gm) || []).length, 2);
  assert.match(result.stdout, /RETENTION_OK/);
  assert.equal(artifactNames(home).length, 8, "a dry run keeps every directory");
});

test("--apply keeps the newest three runs whole and deletes the rest", { skip }, () => {
  const home = homeWithRuns(["runA", "runB", "runC", "runD"]);
  const result = sweep(home, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REMOVED=2 /);
  assert.deepEqual(artifactNames(home), [
    ".pi-fleet-update-runB",
    ".pi-fleet-update-runC",
    ".pi-fleet-update-runD",
    "fleet-update-runB-20260102T000000Z",
    "fleet-update-runC-20260103T000000Z",
    "fleet-update-runD-20260104T000000Z",
  ]);
});

test("--keep 1 leaves only the newest run", { skip }, () => {
  const home = homeWithRuns(["runA", "runB", "runC"]);
  const result = sweep(home, ["--keep", "1", "--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(artifactNames(home), [
    ".pi-fleet-update-runC",
    "fleet-update-runC-20260103T000000Z",
  ]);
});

test("a candidate that resolves elsewhere stops the sweep", { skip }, () => {
  const home = homeWithRuns(["runA", "runB", "runC", "runD"]);
  const elsewhere = tmpFixture("fleet-retention-elsewhere-");
  fs.mkdirSync(path.join(elsewhere, "keep"));
  const staging = path.join(home, ".pi-fleet-update-runA");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.symlinkSync(elsewhere, staging);
  // The link is the oldest artifact, so the sweep must reach it as a candidate.
  const old = new Date(Date.UTC(2020, 0, 1));
  fs.utimesSync(elsewhere, old, old);
  fs.lutimesSync(staging, old, old);

  const result = sweep(home, ["--apply"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /resolves elsewhere/);
  assert.ok(fs.existsSync(path.join(elsewhere, "keep")), "the link target is untouched");
  assert.equal(artifactNames(home).length, 8, "nothing was deleted before the refusal");
});

test("a candidate a live process references is left alone", { skip }, async () => {
  const home = homeWithRuns(["runA", "runB", "runC", "runD"]);
  const staging = path.join(home, ".pi-fleet-update-runA");
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", staging], {
    stdio: "ignore",
  });
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      const listing = spawnSync("ps", ["-eo", "args", "--no-headers"], { encoding: "utf8" });
      if ((listing.stdout || "").includes(staging)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = sweep(home, ["--apply"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /live process references/);
    assert.ok(fs.existsSync(staging), "the referenced directory is untouched");
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a file that only matches the pattern is ignored", { skip }, () => {
  const home = homeWithRuns(["runA"]);
  const file = path.join(home, ".pi-fleet-update-notes.txt");
  fs.writeFileSync(file, "not an artifact directory\n");
  const result = sweep(home, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(file));
});

test("an invalid --keep is rejected", { skip }, () => {
  const home = homeWithRuns(["runA"]);
  assert.equal(sweep(home, ["--keep", "0"]).status, 2);
  assert.equal(sweep(home, ["--keep", "abc"]).status, 2);
  assert.equal(artifactNames(home).length, 2);
});

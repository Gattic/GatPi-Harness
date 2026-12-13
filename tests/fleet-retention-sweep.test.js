#!/usr/bin/env node
"use strict";

// The fleet retention sweep keeps the newest runs of fleet-update artifacts and
// deletes the rest. A run is kept whole: its staging directory, the AGENTS.md
// backup it wrote, and the evidence directory the roll left in this checkout.
// These tests drive the script against a fixture home and a fixture checkout —
// each fixture gets its own copy of the script, so the evidence root under test
// is never this repository. They cover the dry run, --apply, --keep, runs whose
// members span both locations, the refusals, and evidence directories git does
// not ignore.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");

const repo = path.resolve(__dirname, "..");
const scriptSource = path.join(repo, "scripts", "fleet-retention-sweep.sh");
const skipBash = process.platform === "win32" ? "bash is unavailable on Windows" : false;
const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

/** A fixture checkout holding a copy of the script, so its evidence root is the fixture. */
function fixtureCheckout() {
  const checkout = tmpFixture("fleet-retention-repo-");
  fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true });
  const script = path.join(checkout, "scripts", "fleet-retention-sweep.sh");
  fs.copyFileSync(scriptSource, script);
  fs.chmodSync(script, 0o755);
  return checkout;
}

/**
 * A fixture home and checkout holding one member set per run, oldest first.
 * `where` is "home" (staging directory and AGENTS.md backup), "evidence" (the
 * checkout's .pi/fleet-update-<run>), or "both".
 */
function makeFixture(entries) {
  const home = tmpFixture("fleet-retention-home-");
  const checkout = fixtureCheckout();
  fs.mkdirSync(path.join(home, ".pi", "agent", "backups"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "AGENTS.md"), "current\n");
  entries.forEach((entry, index) => {
    const where = entry.where || "home";
    const stamp = `2026010${index + 1}T000000Z`;
    const time = new Date(Date.UTC(2026, 0, index + 1));
    if (where === "home" || where === "both") {
      const staging = path.join(home, `.pi-fleet-update-${entry.run}`);
      const backup = path.join(home, ".pi", "agent", "backups", `fleet-update-${entry.run}-${stamp}`);
      fs.mkdirSync(staging);
      fs.mkdirSync(backup);
      fs.writeFileSync(path.join(staging, "payload.txt"), `${entry.run}\n`);
      fs.writeFileSync(path.join(backup, "AGENTS.md"), `${entry.run}\n`);
      fs.utimesSync(staging, time, time);
      fs.utimesSync(backup, time, time);
    }
    if (where === "evidence" || where === "both") {
      const evidence = path.join(checkout, ".pi", `fleet-update-${entry.run}`);
      fs.mkdirSync(evidence, { recursive: true });
      fs.writeFileSync(path.join(evidence, "summary.txt"), `${entry.run}\n`);
      fs.utimesSync(evidence, time, time);
    }
  });
  return { home, checkout };
}

/** Every fleet artifact of a fixture, evidence prefixed `.pi/` as the script reports it. */
function artifacts({ home, checkout }) {
  const names = [];
  const scan = (dir, prefix) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(".pi-fleet-update-") || name.startsWith("fleet-update-")) {
        names.push(prefix + name);
      }
    }
  };
  scan(home, "");
  scan(path.join(home, ".pi", "agent", "backups"), "");
  scan(path.join(checkout, ".pi"), ".pi/");
  return names;
}

function sweep(fixture, args = []) {
  return spawnSync("bash", [path.join(fixture.checkout, "scripts", "fleet-retention-sweep.sh"), ...args], {
    cwd: fixture.checkout,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, HOME: fixture.home, LC_ALL: "C" },
  });
}

const homeRuns = ["runA", "runB", "runC", "runD"].map((run) => ({ run }));

test("a dry run reports the older runs and deletes nothing", { skip: skipBash }, () => {
  const fixture = makeFixture(homeRuns);
  const result = sweep(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /KEEP_RUNS: runD runC runB/);
  assert.equal((result.stdout.match(/^WOULD_REMOVE /gm) || []).length, 2);
  assert.match(result.stdout, /RETENTION_OK/);
  assert.equal(artifacts(fixture).length, 8, "a dry run keeps every directory");
});

test("--apply keeps the newest three runs whole and deletes the rest", { skip: skipBash }, () => {
  const fixture = makeFixture(homeRuns);
  const result = sweep(fixture, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REMOVED=2 /);
  assert.deepEqual(artifacts(fixture), [
    ".pi-fleet-update-runB",
    ".pi-fleet-update-runC",
    ".pi-fleet-update-runD",
    "fleet-update-runB-20260102T000000Z",
    "fleet-update-runC-20260103T000000Z",
    "fleet-update-runD-20260104T000000Z",
  ]);
});

test("--keep 1 leaves only the newest run", { skip: skipBash }, () => {
  const fixture = makeFixture(homeRuns.slice(0, 3));
  const result = sweep(fixture, ["--keep", "1", "--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(artifacts(fixture), [
    ".pi-fleet-update-runC",
    "fleet-update-runC-20260103T000000Z",
  ]);
});

test("an evidence directory is kept whole with the run it belongs to", { skip: skipBash }, () => {
  const fixture = makeFixture([{ run: "runA", where: "both" }, ...homeRuns.slice(1)]);
  const result = sweep(fixture, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /KEEP_RUNS: runD runC runB/);
  assert.match(result.stdout, /REMOVE \.pi\/fleet-update-runA /);
  assert.match(result.stdout, /REMOVED=3 /, "staging, backup, and evidence go together");
  assert.deepEqual(artifacts(fixture), [
    ".pi-fleet-update-runB",
    ".pi-fleet-update-runC",
    ".pi-fleet-update-runD",
    "fleet-update-runB-20260102T000000Z",
    "fleet-update-runC-20260103T000000Z",
    "fleet-update-runD-20260104T000000Z",
  ]);
});

test("an evidence-only run counts toward the kept runs", { skip: skipBash }, () => {
  const fixture = makeFixture([{ run: "runA", where: "evidence" }, ...homeRuns.slice(1)]);
  const result = sweep(fixture, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /BEFORE dirs=7 size_kb=[0-9]+ home=6 evidence=1/);
  assert.match(result.stdout, /AFTER dirs=6 size_kb=[0-9]+ home=6 evidence=0/);
  assert.equal(fs.existsSync(path.join(fixture.checkout, ".pi", "fleet-update-runA")), false);
});

test("a dry run lists the evidence directory it would delete", { skip: skipBash }, () => {
  const fixture = makeFixture([{ run: "runA", where: "evidence" }, ...homeRuns.slice(1)]);
  const result = sweep(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^WOULD_REMOVE \.pi\/fleet-update-runA /m);
  assert.ok(fs.existsSync(path.join(fixture.checkout, ".pi", "fleet-update-runA")));
});

test("an evidence directory git does not ignore stops the sweep", { skip: skipBash || (hasGit ? false : "git is unavailable") }, () => {
  const fixture = makeFixture([{ run: "runA", where: "evidence" }, ...homeRuns.slice(1)]);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: fixture.checkout }).status, 0);
  const result = sweep(fixture, ["--apply"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /git does not ignore/);
  assert.equal(artifacts(fixture).length, 7, "nothing was deleted before the refusal");
});

test("an evidence directory git ignores is swept", { skip: skipBash || (hasGit ? false : "git is unavailable") }, () => {
  const fixture = makeFixture([{ run: "runA", where: "evidence" }, ...homeRuns.slice(1)]);
  fs.writeFileSync(path.join(fixture.checkout, ".gitignore"), ".pi/\n");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: fixture.checkout }).status, 0);
  const result = sweep(fixture, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REMOVE \.pi\/fleet-update-runA /);
  assert.deepEqual(artifacts(fixture), [
    ".pi-fleet-update-runB",
    ".pi-fleet-update-runC",
    ".pi-fleet-update-runD",
    "fleet-update-runB-20260102T000000Z",
    "fleet-update-runC-20260103T000000Z",
    "fleet-update-runD-20260104T000000Z",
  ]);
});

test("a candidate that resolves elsewhere stops the sweep", { skip: skipBash }, () => {
  const fixture = makeFixture(homeRuns);
  const elsewhere = tmpFixture("fleet-retention-elsewhere-");
  fs.mkdirSync(path.join(elsewhere, "keep"));
  const staging = path.join(fixture.home, ".pi-fleet-update-runA");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.symlinkSync(elsewhere, staging);
  // The link is the oldest artifact, so the sweep must reach it as a candidate.
  const old = new Date(Date.UTC(2020, 0, 1));
  fs.utimesSync(elsewhere, old, old);
  fs.lutimesSync(staging, old, old);

  const result = sweep(fixture, ["--apply"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /resolves elsewhere/);
  assert.ok(fs.existsSync(path.join(elsewhere, "keep")), "the link target is untouched");
  assert.equal(artifacts(fixture).length, 8, "nothing was deleted before the refusal");
});

test("a candidate a live process references is left alone", { skip: skipBash }, async () => {
  const fixture = makeFixture(homeRuns);
  const staging = path.join(fixture.home, ".pi-fleet-update-runA");
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", staging], {
    stdio: "ignore",
  });
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      const listing = spawnSync("ps", ["-eo", "args", "--no-headers"], { encoding: "utf8" });
      if ((listing.stdout || "").includes(staging)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = sweep(fixture, ["--apply"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /live process references/);
    assert.ok(fs.existsSync(staging), "the referenced directory is untouched");
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a file that only matches the pattern is ignored", { skip: skipBash }, () => {
  const fixture = makeFixture([{ run: "runA" }]);
  const file = path.join(fixture.home, ".pi-fleet-update-notes.txt");
  fs.writeFileSync(file, "not an artifact directory\n");
  const result = sweep(fixture, ["--apply"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(file));
});

test("an invalid --keep is rejected", { skip: skipBash }, () => {
  const fixture = makeFixture([{ run: "runA" }]);
  assert.equal(sweep(fixture, ["--keep", "0"]).status, 2);
  assert.equal(sweep(fixture, ["--keep", "abc"]).status, 2);
  assert.equal(artifacts(fixture).length, 2);
});

"use strict";

// The deterministic-suite record the rollout gate `D` reads. check-all runs every
// test file, so a record is always a full-suite result. Records are keyed by
// the memory implementation revision and kept in Pi's agent directory, so a run
// in any checkout (a task worktree, then main after a merge of the same code)
// vouches for every project whose sessions load that revision.

const fs = require("node:fs");
const path = require("node:path");
const { agentDir } = require("./platform-paths");
const { writePrivateJson } = require("./project-memory-decisions");

const REVISION = /^content:([a-f0-9]{64})$/;
const KEEP_RECORDS = 50;

function suiteRecordDir(env = process.env) { return path.join(agentDir(env), "memory-rollout", "suite-records"); }
function recordFile(dir, revision) {
  const match = REVISION.exec(String(revision || ""));
  if (!match) throw new Error(`invalid implementation revision: ${revision}`);
  return path.join(dir, `${match[1]}.json`);
}

/** Write the newest result for a revision and keep only the most recent records. */
function writeSuiteRecord({ dir = suiteRecordDir(), revision, failed, testFiles, now = Date.now() } = {}) {
  const record = { schemaVersion: 1, kind: "full-suite-record", revision, generatedAt: new Date(now).toISOString(), ok: failed === 0, failed, testFiles };
  writePrivateJson(recordFile(dir, revision), record);
  const files = fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    .map((name) => ({ file: path.join(dir, name), mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const stale of files.slice(KEEP_RECORDS)) fs.rmSync(stale.file, { force: true });
  return record;
}

function readSuiteRecord({ dir = suiteRecordDir(), revision } = {}) {
  if (!REVISION.test(String(revision || ""))) return null;
  try { return JSON.parse(fs.readFileSync(recordFile(dir, revision), "utf8")); } catch { return null; }
}

module.exports = { KEEP_RECORDS, suiteRecordDir, writeSuiteRecord, readSuiteRecord };

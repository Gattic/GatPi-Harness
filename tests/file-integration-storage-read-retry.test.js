#!/usr/bin/env node
"use strict";

// A store is replaced, never edited in place, so a read that has opened it can
// find another session's replacement in its place before the read is done. That
// is the store working as designed, not damage. These tests replace the store
// while it is being read: the read must be taken again on the replacement, and
// must stop after a bounded number of attempts when the replacement never stops.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const {
  FileIntegrationStorage,
  READ_ATTEMPTS,
} = require("../src/file-integration-storage");
const { tmpFixture } = require("./helpers/tmp-fixture");

const realOpenSync = fs.openSync;

/** Installs a new file at `file`, the way every writer does: a rename into place. */
function replaceWith(file, content) {
  const next = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.next`;
  fs.writeFileSync(next, content, { mode: 0o600 });
  fs.renameSync(next, file);
}

/**
 * Runs `read` with `fs.openSync` armed: once the real open of `file` returns,
 * `payload(attempt)` replaces the file, so the read holds the handle of the file
 * that was just replaced. `once` replaces on the first open; `always` replaces
 * on every open, which is the read that never stops losing the race.
 */
function whileReplaced(file, mode, payload, read) {
  let replacements = 0;
  fs.openSync = function (target, ...rest) {
    const fd = realOpenSync.call(this, target, ...rest);
    if (String(target) === file && (mode === "always" || replacements === 0)) {
      replacements++;
      replaceWith(file, payload(replacements));
    }
    return fd;
  };
  try {
    return { result: read(), replacements };
  } finally {
    fs.openSync = realOpenSync;
  }
}

test("a store replaced while it is read is read again", () => {
  const storage = new FileIntegrationStorage(tmpFixture("storage-read-retry-"));
  storage.writeJson("probe", { value: "original" });
  const file = storage.jsonPath("probe");

  const { result, replacements } = whileReplaced(
    file,
    "once",
    () => JSON.stringify({ value: "replacement" }),
    () => storage.readJson("probe"),
  );
  assert.deepEqual(result, { value: "replacement" });
  assert.equal(replacements, 1);
});

test("the revision of a store replaced while it is read is taken again", () => {
  const storage = new FileIntegrationStorage(tmpFixture("storage-read-retry-rev-"));
  storage.writeJson("probe", { value: "original" });
  const file = storage.jsonPath("probe");
  const before = storage.revision("probe");

  const { result } = whileReplaced(
    file,
    "once",
    () => JSON.stringify({ value: "replacement" }),
    () => storage.revision("probe"),
  );
  assert.match(result, /^file:/);
  assert.notEqual(result, before, "the token covers the replacement");
});

test("a parts store replaced while it is read is read again", () => {
  const storage = new FileIntegrationStorage(
    tmpFixture("storage-read-retry-parts-"),
    { chunkBytes: 2048 },
  );
  const value = { value: "x".repeat(4096) };
  storage.writeJson("probe", value);
  const manifest = storage.chunkManifestPath("probe");
  assert.ok(fs.existsSync(manifest), "the store is kept in parts");
  const manifestBytes = fs.readFileSync(manifest);
  const before = storage.revision("probe");

  const read = whileReplaced(
    manifest,
    "once",
    () => manifestBytes,
    () => storage.readJson("probe"),
  );
  assert.deepEqual(read.result, value);
  assert.equal(read.replacements, 1);

  const revision = whileReplaced(
    manifest,
    "once",
    () => manifestBytes,
    () => storage.revision("probe"),
  );
  assert.equal(revision.result, before);
});

test("a read that keeps losing the race stops after a bounded number of attempts", () => {
  const storage = new FileIntegrationStorage(
    tmpFixture("storage-read-retry-bounded-"),
  );
  storage.writeJson("probe", { value: "original" });
  const file = storage.jsonPath("probe");

  const { result, replacements } = whileReplaced(
    file,
    "always",
    (attempt) => JSON.stringify({ value: attempt }),
    () => {
      try {
        return storage.revision("probe");
      } catch (error) {
        return error;
      }
    },
  );
  assert.ok(result instanceof Error, "the read is reported, not retried forever");
  assert.match(result.message, /changed while open/);
  assert.equal(replacements, READ_ATTEMPTS, `bounded to ${READ_ATTEMPTS} attempts`);
});

test("a read that cannot be completed answers with the fallback", () => {
  const storage = new FileIntegrationStorage(
    tmpFixture("storage-read-retry-fallback-"),
  );
  storage.writeJson("probe", { value: "original" });
  const file = storage.jsonPath("probe");
  const fallback = { missing: true };

  const { result, replacements } = whileReplaced(
    file,
    "always",
    (attempt) => JSON.stringify({ value: attempt }),
    () => storage.readJson("probe", fallback),
  );
  assert.deepEqual(result, fallback);
  assert.equal(replacements, READ_ATTEMPTS);
});

test("an absent store still reads as absent", () => {
  const storage = new FileIntegrationStorage(
    tmpFixture("storage-read-retry-absent-"),
  );
  assert.equal(storage.readJson("probe"), null);
  assert.equal(storage.revision("probe"), null);
});

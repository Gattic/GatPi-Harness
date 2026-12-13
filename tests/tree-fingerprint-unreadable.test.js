#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { captureTreeFingerprint } = require("../src/tree-fingerprint.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

// Root reads every file, so the unreadable case cannot be built.
if (process.getuid?.() === 0) {
  console.log("tree fingerprint unreadable-file test skipped (running as root)");
  process.exit(0);
}

// Outside a git checkout the fingerprint walks the filesystem and hashes each file.
const tmp = tmpFixture("pi-tree-fingerprint-unreadable-");
fs.writeFileSync(path.join(tmp, "readable.txt"), "readable\n");

const complete = captureTreeFingerprint(tmp);
assert.equal(complete.revision.source, "filesystem-fallback");
assert.equal(complete.revision.unhashable, 0);
assert.equal(complete.gatingSafe, true);

const owned = path.join(tmp, "owned-by-another-user.blk");
fs.writeFileSync(owned, "spill block\n");
fs.chmodSync(owned, 0o000);

const partial = captureTreeFingerprint(tmp);
assert.equal(partial.revision.unhashable, 1, "an unreadable file is counted, not fatal");
assert.equal(partial.gatingSafe, false, "a fingerprint that skipped a file's content is not gating-safe");
assert.notEqual(partial.fingerprint, complete.fingerprint, "the unreadable file still shows up in the fingerprint");

console.log("tree fingerprint unreadable-file test passed");

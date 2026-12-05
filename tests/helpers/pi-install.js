"use strict";

// The extension, provider and session tests load the globally linked Pi coding
// agent. Without it they cannot run, and a test that exits 0 without running
// proves nothing, so a missing Pi fails the test. Only an explicit
// PI_TEST_ALLOW_MISSING_PI=1 turns it into a skip, reported in the form
// scripts/check-all.mjs counts, for a machine that is meant to run without Pi.
const fs = require("node:fs");
const path = require("node:path");
const { globalNpmRoot } = require("./global-root");

const ALLOW_MISSING_PI = "PI_TEST_ALLOW_MISSING_PI";

/**
 * The real path of the linked `@earendil-works/pi-coding-agent`. Without it this
 * throws, unless PI_TEST_ALLOW_MISSING_PI=1 allows `what` to be skipped: it then
 * reports `<what> skipped (…)` and returns undefined, and the caller skips `what`.
 */
function requirePiPackageRoot(what) {
  const candidate = path.join(globalNpmRoot(), "@earendil-works", "pi-coding-agent");
  if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
  if (process.env[ALLOW_MISSING_PI] === "1") {
    console.log(`${what} skipped (global pi install not found; allowed by ${ALLOW_MISSING_PI}=1)`);
    return undefined;
  }
  throw new Error(
    `${what} need the globally linked Pi coding agent, and ${candidate} does not exist. ` +
      `Link it (npm link in GatPi/packages/coding-agent), or set ${ALLOW_MISSING_PI}=1 to skip these tests.`,
  );
}

module.exports = { ALLOW_MISSING_PI, requirePiPackageRoot };

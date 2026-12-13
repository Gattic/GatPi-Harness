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
 * Where the linked Pi is, or why it cannot be found. Without a working npm
 * there is no global root to look in, which is the same as no Pi.
 */
function locatePi() {
  let globalRoot;
  try {
    globalRoot = globalNpmRoot();
  } catch (error) {
    const reason = String(error?.message ?? error).split(/\r?\n/u)[0];
    return { missing: `\`npm root -g\` failed (${reason}), so there is no global npm root to look in` };
  }
  const candidate = path.join(globalRoot, "@earendil-works", "pi-coding-agent");
  if (fs.existsSync(candidate)) return { root: fs.realpathSync(candidate) };
  return { missing: `${candidate} does not exist` };
}

/**
 * The real path of the linked `@earendil-works/pi-coding-agent`. Without it this
 * throws, unless PI_TEST_ALLOW_MISSING_PI=1 allows `what` to be skipped: it then
 * reports `<what> skipped (…)` and returns undefined, and the caller skips `what`.
 */
function requirePiPackageRoot(what) {
  const located = locatePi();
  if (located.root) return located.root;
  if (process.env[ALLOW_MISSING_PI] === "1") {
    console.log(`${what} skipped (global pi install not found; allowed by ${ALLOW_MISSING_PI}=1)`);
    return undefined;
  }
  throw new Error(
    `${what} need the globally linked Pi coding agent, and ${located.missing}. ` +
      `Link it (npm link in GatPi/packages/coding-agent), or set ${ALLOW_MISSING_PI}=1 to skip these tests.`,
  );
}

module.exports = { ALLOW_MISSING_PI, locatePi, requirePiPackageRoot };

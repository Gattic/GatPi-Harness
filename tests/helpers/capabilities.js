"use strict";

// Capability probes for tests. A test that needs symlinks, POSIX modes, /proc,
// a shell, pgrep or bwrap asks here and reports itself skipped with the reason
// instead of failing on a platform that cannot provide the capability.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { executable } = require("../../src/specialist-primitives.js");

function probeSymlinks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cap-symlink-"));
  try {
    fs.symlinkSync(dir, path.join(dir, "link"), "dir");
    return fs.lstatSync(path.join(dir, "link")).isSymbolicLink();
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CAPABILITIES = Object.freeze({
  /** Symbolic links: Windows needs Developer Mode or an elevated process. */
  symlinks: probeSymlinks(),
  /** POSIX permission bits: Windows has none; the profile ACL governs instead. */
  posixModes: process.platform !== "win32",
  /** Linux /proc, used for process identity and memory sampling. */
  proc: fs.existsSync("/proc/self/stat"),
  /** bubblewrap containment. */
  bwrap: Boolean(executable("bwrap")),
  /** pgrep, used by a few process-verification tests. */
  pgrep: Boolean(executable("pgrep")),
});

/** Skip the whole test file, naming the missing capability. */
function skipFile(name, capability) {
  console.log(`${name} skipped (${capability} unavailable)`);
  process.exit(0);
}

/** Assert a POSIX private mode where modes exist; on Windows the profile ACL governs. */
function assertPrivateMode(target, mode, message) {
  if (!CAPABILITIES.posixModes) return;
  assert.equal(fs.statSync(target).mode & 0o777, mode, message);
}

/** Assert that group and other have no access, where that is meaningful. */
function assertNoGroupAccess(target, message) {
  if (!CAPABILITIES.posixModes) return;
  assert.equal(fs.statSync(target).mode & 0o077, 0, message);
}

module.exports = { CAPABILITIES, assertNoGroupAccess, assertPrivateMode, skipFile };

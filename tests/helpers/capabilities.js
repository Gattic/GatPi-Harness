"use strict";

// Capability probes for tests. A test that needs symlinks, POSIX modes, /proc,
// a shell, pgrep or bwrap asks here and reports itself skipped with the reason
// instead of failing on a platform that cannot provide the capability.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { executable } = require("../../src/specialist-primitives.js");
const { fakeExecutablesAvailable } = require("./fake-executable");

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

let pythonProbe;
/** A python3 that runs. On Windows "python3" is often only the Microsoft Store shortcut, which exits non-zero. */
function probePython() {
  if (pythonProbe === undefined) {
    const result = require("node:child_process").spawnSync("python3", ["-c", "pass"], { stdio: "ignore", timeout: 15000 });
    pythonProbe = result.status === 0;
  }
  return pythonProbe;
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
  /** A working python3, for the few tests that run the bundled Python tools; probed on first use. */
  get python() { return probePython(); },
  /** Fake command-line tools (see fake-executable.js); probed on first use because Windows has to build a runner. */
  get fakeExecutables() { return fakeExecutablesAvailable(); },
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

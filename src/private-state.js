"use strict";

// One private-state rule, stated here and used by every module that hardens
// state:
// - A state path must be a real directory or file, never a link.
// - On POSIX, directories are 0700 and files 0600; the mode is enforced.
// - On Windows there are no mode bits, so privacy comes from the profile's ACL
//   and mode checks are skipped. Durable state outside the user profile and
//   outside the project is refused, because neither ACL covers it.
const fs = require("node:fs");
const path = require("node:path");
const { WINDOWS, homeDir, isWithinPath } = require("./platform-paths");

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/** Apply a private mode where modes exist. On Windows this is a no-op. */
function applyPrivateMode(fd, mode) {
  if (!WINDOWS) fs.fchmodSync(fd, mode);
}

/** Whether the mode already satisfies the rule; always true on Windows. */
function privateModeSatisfied(stat, mode) {
  return WINDOWS || (Number(stat?.mode || 0) & 0o777) === mode;
}

/**
 * Refuse a durable private-state root that no ACL protects. Project state lives
 * under the project; user-wide state lives under the profile.
 */
function assertPrivateStateRoot(target, { projectRoot = process.cwd() } = {}) {
  if (!WINDOWS) return path.resolve(target);
  const resolved = path.resolve(target);
  if (isWithinPath(resolved, homeDir())) return resolved;
  if (projectRoot && isWithinPath(resolved, path.resolve(projectRoot))) return resolved;
  throw new Error(`private state is outside the user profile and the project: ${resolved}`);
}

module.exports = { DIRECTORY_MODE, FILE_MODE, applyPrivateMode, assertPrivateStateRoot, privateModeSatisfied };

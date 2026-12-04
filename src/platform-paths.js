"use strict";

// One place for the home directory and for filesystem-path questions, because the
// same code runs where `HOME` is set and where only `USERPROFILE` is.
const os = require("node:os");
const path = require("node:path");

const WINDOWS = process.platform === "win32";
const POSIX_DENIED_PREFIXES = Object.freeze(["/etc", "/usr", "/bin", "/sbin", "/var"]);
const WINDOWS_SYSTEM_DIRECTORIES = Object.freeze(["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]);

/** The current user's home directory. `os.homedir()` reads USERPROFILE on Windows, where HOME is unset. */
function homeDir() {
  return os.homedir();
}

/** Pi's agent directory: `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`. */
function agentDir(env = process.env) {
  return path.resolve(expandHome(env.PI_CODING_AGENT_DIR) || path.join(homeDir(), ".pi", "agent"));
}

/** Expand `~` and `~/...`; `~user` is left as written, since Node has no cross-platform resolver for it. */
function expandHome(value) {
  if (typeof value !== "string" || !/^~(?=$|[\\/])/.test(value)) return value;
  const home = homeDir();
  if (value === "~") return home;
  return path.join(home, value.slice(2));
}

/** Whether `target` is `base` or inside it, by path components rather than string prefix. */
function isWithinPath(target, base) {
  const relative = path.relative(base, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Whether `value` names a filesystem root: `/` on POSIX, `C:\` on Windows. */
function isFilesystemRoot(value) {
  const resolved = path.resolve(String(value));
  return path.parse(resolved).root === resolved;
}

/**
 * Directories a policy refuses by default. The POSIX system trees do not exist on
 * Windows, where the equivalent refusal is the Windows and program directories.
 */
function deniedPathPrefixes({ platform = process.platform, env = process.env, home = homeDir() } = {}) {
  const pathFor = platform === "win32" ? path.win32 : path.posix;
  const prefixes = platform === "win32" ? [] : [...POSIX_DENIED_PREFIXES];
  prefixes.push(pathFor.join(home, ".ssh"));
  if (platform === "win32") {
    for (const key of WINDOWS_SYSTEM_DIRECTORIES) {
      if (env[key]) prefixes.push(env[key]);
    }
  }
  return prefixes;
}

module.exports = { WINDOWS, POSIX_DENIED_PREFIXES, WINDOWS_SYSTEM_DIRECTORIES, homeDir, agentDir, expandHome, isWithinPath, isFilesystemRoot, deniedPathPrefixes };

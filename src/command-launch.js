"use strict";

// How a bare command name becomes a process.
//
// On Windows `npm` and `npx` are `.cmd` shims. A spawn cannot start a `.cmd` file without a shell
// (Node refuses it), and a shell would have to quote every argument for cmd.exe, which still expands
// %VARIABLES% inside quotes while the arguments here come from tool calls. The shim does nothing
// but run `node <dir>/node_modules/npm/bin/npm-cli.js %*`, so the same program is started directly:
// no shell, no quoting, and the child is the process whose tree is stopped on a deadline.
const fs = require("node:fs");
const path = require("node:path");

const CLI_SCRIPTS = Object.freeze({ npm: "npm-cli.js", npx: "npx-cli.js" });

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** The PATH of an environment, whatever the case of its key: Windows environments are case-insensitive. */
function pathEntries(env) {
  const key = Object.keys(env || {}).find((name) => name.toLowerCase() === "path");
  const value = key ? String(env[key] || "") : "";
  return value.split(path.delimiter).map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
}

/**
 * The npm CLI script that the shim in `directory` runs, or null. The shim sits beside
 * `node_modules/npm`, in the Node installer's layout and in nvm-windows' linked one.
 */
function cliBesideShim(directory, script) {
  const cli = path.join(directory, "node_modules", "npm", "bin", script);
  return isFile(cli) ? cli : null;
}

/**
 * The file and arguments that start `command`. Everything but npm and npx on Windows is returned as
 * given. The search follows Windows' own: a native `npm.exe` or `npm.com` earlier on PATH wins, and
 * an `npm.cmd` is replaced by the Node program it runs. When nothing is found the command is
 * returned unchanged, so the spawn fails as it would have without this module.
 */
function launchFor(command, args = [], { platform = process.platform, env = process.env, nodePath = process.execPath } = {}) {
  const unchanged = { file: command, args: [...args] };
  if (platform !== "win32") return unchanged;
  const match = /^(npm|npx)(?:\.cmd)?$/i.exec(String(command));
  if (!match) return unchanged;
  const name = match[1].toLowerCase();
  const script = CLI_SCRIPTS[name];

  for (const directory of pathEntries(env)) {
    if (isFile(path.join(directory, `${name}.exe`)) || isFile(path.join(directory, `${name}.com`))) return unchanged;
    if (isFile(path.join(directory, `${name}.cmd`))) {
      const cli = cliBesideShim(directory, script);
      if (cli) return { file: nodePath, args: [cli, ...args] };
    }
  }
  // Node's own directory holds the npm it shipped with, which is what a bare `npm` ends up running
  // when PATH lists only Node itself.
  const bundled = cliBesideShim(path.dirname(nodePath), script);
  return bundled ? { file: nodePath, args: [bundled, ...args] } : unchanged;
}

module.exports = { launchFor };

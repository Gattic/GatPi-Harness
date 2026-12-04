"use strict";

// Where a bare command name resolves, for the places that look a program up on PATH themselves.
//
// POSIX asks the file system: the file is there and has an executable bit. Windows differs in two ways that made
// every PATH search come back empty. A program is `name.exe`, never `name`, so the search has to add the extension;
// and the variable is `Path` in an environment copied from process.env, so PATH has to be found whatever its case.
// Only `.exe` and `.com` are tried: a spawn without a shell cannot start a `.cmd` or `.bat` file.
const path = require("node:path");

const WINDOWS_PROGRAM_EXTENSIONS = Object.freeze([".exe", ".com"]);

/** The PATH of an environment object, whatever the case of its key on Windows. */
function pathValue(env = process.env, platform = process.platform) {
  if (platform !== "win32") return String(env.PATH || "");
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path");
  return String(key ? env[key] : "");
}

/** `candidates` with the extensions Windows needs: unchanged elsewhere, and for a name that already has one. */
function withProgramExtensions(candidates, platform = process.platform) {
  if (platform !== "win32") return candidates;
  return candidates.flatMap((file) => (/\.(?:exe|com)$/i.test(file) ? [file] : WINDOWS_PROGRAM_EXTENSIONS.map((extension) => `${file}${extension}`)));
}

/** The program a command names, as a lower-case bare name: `C:\Program Files\CMake\bin\cmake.exe` is `cmake` on Windows. */
function programName(command, platform = process.platform) {
  // The target platform's separators decide the basename: a Windows command
  // spelled with backslashes is still split correctly on a POSIX host.
  const name = (platform === "win32" ? path.win32 : path.posix).basename(String(command || "")).toLowerCase();
  return platform === "win32" ? name.replace(/\.(?:exe|com|cmd|bat)$/, "") : name;
}

module.exports = { pathValue, programName, withProgramExtensions };

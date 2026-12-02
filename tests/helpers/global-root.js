"use strict";

const { execSync } = require("node:child_process");

/**
 * The global npm `node_modules` directory, where the linked coding agent lives. `npm` is a
 * `.cmd` shim on Windows, which a direct spawn cannot start, so the command line goes through
 * the platform shell on every platform.
 */
function globalNpmRoot() {
  return execSync("npm root -g", { encoding: "utf8" }).trim();
}

module.exports = { globalNpmRoot };

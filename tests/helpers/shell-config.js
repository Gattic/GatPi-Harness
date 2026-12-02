"use strict";

// Tests configure the shell exactly as an extension does: by handing the harness
// module a concrete shell configuration. Pi supplies this at runtime through
// getShellConfig(); outside Pi the package may not resolve, so a POSIX shell is
// used and a Windows host without either reports the test as not applicable.
const fs = require("node:fs");
const { configureShell } = require("../../src/shell-runtime.js");

function configureTestShell() {
  try {
    configureShell(require("@earendil-works/pi-coding-agent").getShellConfig());
    return true;
  } catch {}
  if (process.platform !== "win32" && fs.existsSync("/bin/sh")) {
    configureShell({ shell: "/bin/sh", args: ["-c"] });
    return true;
  }
  return false;
}

module.exports = { configureTestShell };

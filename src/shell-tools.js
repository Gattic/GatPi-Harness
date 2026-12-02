"use strict";

// Shell tools, named once. `bash` runs the POSIX shell Pi resolves on every
// platform; `powershell` runs PowerShell on Windows. Both execute a command, so
// policy, trace, staleness and role tool lists classify them together.
const SHELL_TOOLS = Object.freeze(["bash", "powershell", "user_bash"]);

// PowerShell syntax is not parsed by the POSIX shell parser, so a powershell
// command is unclassified: it is reported as requiring approval instead of
// being silently treated as safe.
const UNSTRUCTURED_SHELL_TOOLS = Object.freeze(["powershell"]);

function isShellTool(toolName) {
  return SHELL_TOOLS.includes(String(toolName || ""));
}

function isUnstructuredShellTool(toolName) {
  return UNSTRUCTURED_SHELL_TOOLS.includes(String(toolName || ""));
}

module.exports = { SHELL_TOOLS, UNSTRUCTURED_SHELL_TOOLS, isShellTool, isUnstructuredShellTool };

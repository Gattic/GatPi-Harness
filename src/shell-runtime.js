"use strict";

// One module for shell launch and process-tree stop. Shell discovery is Pi's:
// an extension passes the result of getShellConfig() to configureShell(), and
// nothing here searches PATH for a shell. Stopping a tree uses taskkill /T /F
// on Windows, where there are no process groups, and the process group on POSIX.
const { spawn, spawnSync } = require("node:child_process");
const { join } = require("node:path");

const WINDOWS = process.platform === "win32";
const DEFAULT_STOP_TIMEOUT_MS = 2_000;

let configured = null;

/** Adopt Pi's shell configuration. Called by extensions at load, and by a supervisor from its launch record. */
function configureShell(shellConfig) {
  if (!shellConfig || typeof shellConfig.shell !== "string" || !shellConfig.shell) {
    throw new Error("configureShell requires Pi's getShellConfig() result");
  }
  configured = Object.freeze({ shell: shellConfig.shell, args: Object.freeze([...(shellConfig.args || [])]) });
  return configured;
}

function currentShell() {
  if (!configured) throw new Error("shell configuration is not set; call configureShell with Pi's getShellConfig() result");
  return configured;
}

function shellInvocation(command, shellConfig = currentShell()) {
  return { file: shellConfig.shell, args: [...shellConfig.args, String(command)] };
}

/** Start `command` in the configured shell. The caller owns the returned child. */
function spawnShell(command, options = {}) {
  const invocation = shellInvocation(command, options.shell ? configureShell(options.shell) : currentShell());
  return spawn(invocation.file, invocation.args, { ...options, shell: false });
}

/** The Windows tree stop. taskkill has no graceful signal, so both paths force the tree. */
function taskkillTree(pid) {
  const result = spawnSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
    timeout: DEFAULT_STOP_TIMEOUT_MS,
  });
  return { sent: result.status === 0, exited: result.status === 0, method: "taskkill" };
}

/**
 * Signal a process and its descendants. On Windows the tree is force-terminated
 * and reported as exited; on POSIX the caller polls treeAlive() for the grace period.
 */
function stopProcessTree(pid, signal = "SIGTERM") {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return { sent: false, exited: false, method: "none" };
  if (WINDOWS) return taskkillTree(target);
  try {
    process.kill(-target, signal);
    return { sent: true, exited: false, method: "process-group" };
  } catch {
    // A child that is not a group leader has no group to signal.
  }
  try {
    process.kill(target, signal);
    return { sent: true, exited: false, method: "process" };
  } catch {
    return { sent: false, exited: false, method: "none" };
  }
}

/** Whether the process tree is still running. Windows asks the process table. */
function treeAlive(pid) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return false;
  if (WINDOWS) {
    const result = spawnSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "tasklist.exe"), ["/FI", `PID eq ${target}`, "/NH", "/FO", "CSV"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: DEFAULT_STOP_TIMEOUT_MS,
    });
    return result.status === 0 && new RegExp(`,"${target}"`).test(result.stdout || "");
  }
  try {
    process.kill(-target, 0);
    return true;
  } catch {}
  try {
    process.kill(target, 0);
    return true;
  } catch {
    return false;
  }
}

module.exports = { WINDOWS, configureShell, currentShell, shellInvocation, spawnShell, stopProcessTree, treeAlive };

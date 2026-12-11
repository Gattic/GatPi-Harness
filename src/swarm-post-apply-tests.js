"use strict";

/**
 * Post-apply tests for a swarm candidate.
 *
 * Once the run worktree holds a verified candidate, the verifier's declared test
 * commands run there in Pi's shell, one after another, until one does not pass.
 * Each command is bounded by a timeout and stops with the run's abort signal;
 * the whole process group is stopped, so a build's compiler children do not
 * outlive the command. Only a bounded tail of the output is kept.
 *
 * A command passes when it exits 0 and fails when it exits otherwise or runs out
 * of time. A command stopped by the abort signal is `interrupted`, and one that
 * could not start is an `error`: neither says anything about the candidate.
 */

const { spawn } = require("node:child_process");
const { WINDOWS, shellInvocation, stopProcessTree } = require("./shell-runtime");

const OUTPUT_TAIL_CHARS = 4000;
const KILL_GRACE_MS = 5000;
const PIPE_CLOSE_GRACE_MS = 1000;

function runCommand({ cwd, command, shell, timeoutMs, signal }) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let output = "";
    let exitCode = null;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let deadline = null;
    let forceKill = null;
    let pipeClose = null;
    let child = null;
    const append = (chunk) => {
      output += chunk.toString("utf8");
      if (output.length > OUTPUT_TAIL_CHARS * 2) output = output.slice(-OUTPUT_TAIL_CHARS);
    };
    const stop = () => {
      if (!child?.pid || forceKill) return;
      stopProcessTree(child.pid, "SIGTERM");
      forceKill = setTimeout(() => stopProcessTree(child.pid, "SIGKILL"), KILL_GRACE_MS);
      forceKill.unref?.();
    };
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      stop();
    };
    const finish = (spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(forceKill);
      clearTimeout(pipeClose);
      signal?.removeEventListener?.("abort", onAbort);
      const status = spawnError ? "error" : aborted ? "interrupted" : timedOut || exitCode !== 0 ? "failed" : "passed";
      resolve({
        command,
        status,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        outputTail: output.slice(-OUTPUT_TAIL_CHARS),
        error: spawnError ? String(spawnError.message || spawnError) : aborted ? "stopped by the run" : null,
      });
    };
    if (signal?.aborted) {
      aborted = true;
      finish();
      return;
    }
    try {
      const invocation = shellInvocation(command, shell);
      // A detached POSIX child leads its own process group, so stopping it also
      // stops whatever the command started.
      child = spawn(invocation.file, invocation.args, { cwd, env: process.env, detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      finish(error);
      return;
    }
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => {
      exitCode = code;
      // A grandchild that inherited the pipes must not hold the result open.
      pipeClose = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish();
      }, PIPE_CLOSE_GRACE_MS);
      pipeClose.unref?.();
    });
    child.on("close", (code) => {
      if (exitCode === null) exitCode = code;
      finish();
    });
    deadline = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    deadline.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * Run `commands` in order in `cwd` and stop at the first one that does not pass.
 * The result is `passed` only when every command passed; otherwise it carries the
 * status of the command that stopped the run.
 */
async function runPostApplyTests({ cwd, commands, shell, timeoutMs, signal = null }) {
  if (!shell || typeof shell.shell !== "string") throw new Error("post-apply tests require Pi's shell configuration");
  if (!Array.isArray(commands) || !commands.length) throw new Error("post-apply tests require at least one command");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("post-apply tests require a positive timeout");
  const tests = [];
  for (const command of commands) {
    const result = await runCommand({ cwd, command, shell, timeoutMs, signal });
    tests.push(result);
    if (result.status !== "passed") return { status: result.status, tests };
  }
  return { status: "passed", tests };
}

module.exports = { runPostApplyTests, OUTPUT_TAIL_CHARS };

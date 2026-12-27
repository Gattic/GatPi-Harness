"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WINDOWS, stopProcessTree, treeAlive } = require("./shell-runtime.js");
const { processGroupRss, processIdentity } = require("./process-data.js");
const { acquireWorkerSlot, releaseWorkerSlot, verifyWorkerSlot } = require("./worker-lock.js");
const WORKER_ROOT = path.join(os.tmpdir(), `pi-managed-workers-${process.getuid?.() ?? "user"}`);
let inheritedWorkerBusy = false;

const DEFAULT_RSS_LIMIT_MB = 6 * 1024;
const DEFAULT_RSS_POLL_MS = 2_000;
const DEFAULT_TERM_GRACE_MS = 5_000;
const OWNED_GROUP = Symbol("pi-harness-owned-process-group");

function positiveInteger(value, fallback, minimum = 1) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback;
}

function resourceGuardConfig(overrides = {}, env = process.env) {
  const rssLimitMb = positiveInteger(overrides.rssLimitMb ?? env.PI_MANAGED_PROCESS_MAX_RSS_MB, DEFAULT_RSS_LIMIT_MB);
  return {
    rssLimitMb,
    rssLimitBytes: rssLimitMb * 1024 * 1024,
    rssPollMs: positiveInteger(overrides.rssPollMs ?? env.PI_MANAGED_PROCESS_RSS_POLL_MS, DEFAULT_RSS_POLL_MS, 10),
    termGraceMs: positiveInteger(overrides.termGraceMs ?? env.PI_MANAGED_PROCESS_TERM_GRACE_MS, DEFAULT_TERM_GRACE_MS, 10),
  };
}

function waitDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processGroupAlive(processGroupId) {
  // Windows has no process groups; the job tree is identified by its leader pid.
  if (WINDOWS) return treeAlive(processGroupId);
  return processGroupRss(processGroupId).members > 0;
}

function ownProcessGroup(child) {
  const pgid = Number(child?.pid);
  if (!Number.isInteger(pgid) || pgid <= 0) throw new Error("owned process group requires a spawned child pid");
  // Windows stops a job with taskkill /T from the leader pid, so there is no group to verify.
  if (WINDOWS) return Object.freeze({ [OWNED_GROUP]: true, processGroupId: pgid, startTime: null });
  // A short command can exit before this runs. Until its parent reaps it the pid
  // is still its own, and its group can hold what the command left running.
  const identity = processIdentity(pgid, { unreaped: true });
  if (!identity || identity.processGroupId !== pgid) throw new Error("owned process group requires a detached group-leader child");
  return Object.freeze({ [OWNED_GROUP]: true, processGroupId: pgid, startTime: identity.startTime });
}

function requireOwnedGroup(ownership) {
  if (!ownership || ownership[OWNED_GROUP] !== true) throw new Error("process-group operation requires harness ownership");
  return ownership.processGroupId;
}

async function terminateOwnedProcessGroup(ownership, options = {}) {
  const pgid = requireOwnedGroup(ownership);
  const graceMs = positiveInteger(options.graceMs, DEFAULT_TERM_GRACE_MS, 0);
  const pollMs = positiveInteger(options.pollMs, Math.min(100, Math.max(10, graceMs)), 5);
  const signals = [];
  let termSent = false;
  let killSent = false;
  if (WINDOWS) {
    // taskkill has no graceful signal: the whole tree is force-terminated once.
    const stopped = stopProcessTree(pgid, "SIGKILL");
    if (stopped.sent) signals.push("SIGKILL");
    return { processGroupId: pgid, termSent: false, killSent: stopped.sent, signals, exited: stopped.exited, graceMs };
  }
  const term = stopProcessTree(pgid, "SIGTERM");
  termSent = term.sent;
  if (termSent) signals.push("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (processGroupAlive(pgid) && Date.now() < deadline) await waitDelay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  if (processGroupAlive(pgid)) {
    const kill = stopProcessTree(pgid, "SIGKILL");
    killSent = kill.sent;
    if (killSent) signals.push("SIGKILL");
  }
  const killDeadline = Date.now() + Math.max(100, pollMs * 4);
  while (processGroupAlive(pgid) && Date.now() < killDeadline) await waitDelay(pollMs);
  return { processGroupId: pgid, termSent, killSent, signals, exited: !processGroupAlive(pgid), graceMs };
}

function watchOwnedProcessGroupRss(ownership, options = {}) {
  const pgid = requireOwnedGroup(ownership);
  const limitBytes = positiveInteger(options.limitBytes, DEFAULT_RSS_LIMIT_MB * 1024 * 1024);
  const pollMs = positiveInteger(options.pollMs, DEFAULT_RSS_POLL_MS, 10);
  let stopped = false;
  let exceeded = false;
  let peakRssBytes = 0;
  const sample = () => {
    if (stopped) return { ...processGroupRss(pgid), peakRssBytes, exceeded };
    const usage = processGroupRss(pgid, { includeDescendants: options.includeDescendants === true });
    peakRssBytes = Math.max(peakRssBytes, usage.rssBytes);
    options.onSample?.({ ...usage, peakRssBytes, limitBytes });
    if (!exceeded && usage.rssBytes > limitBytes) {
      exceeded = true;
      options.onExceeded?.({ ...usage, peakRssBytes, limitBytes });
    }
    return { ...usage, peakRssBytes, exceeded };
  };
  const timer = setInterval(sample, pollMs);
  timer.unref?.();
  setImmediate(sample).unref?.();
  return {
    sample,
    stop() { stopped = true; clearInterval(timer); return { peakRssBytes, exceeded }; },
  };
}

async function acquireManagedWorker({ root = WORKER_ROOT, limit = 2 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 2) throw new Error("managed worker limit must be 1 or 2");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(root);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("unsafe managed worker directory");
  // Windows has no mode bits or uid; the directory ACL governs access there.
  if (!WINDOWS && (directory.uid !== process.getuid?.() || (directory.mode & 0o077))) throw new Error("unsafe managed worker directory");
  if (root === WORKER_ROOT && process.env.PI_ROLE_SIDECAR === "1" && process.env.PI_MANAGED_WORKER_TOKEN) {
    const slot = process.env.PI_MANAGED_WORKER_SLOT;
    if (!/^[01]$/.test(slot || "")) throw new Error("invalid inherited managed worker slot");
    verifyWorkerSlot(root, Number(slot), process.env.PI_MANAGED_WORKER_TOKEN);
    if (inheritedWorkerBusy) throw Object.assign(new Error("inherited managed worker is busy"), { code: "MANAGED_WORKER_CAPACITY" });
    inheritedWorkerBusy = true;
    let released = false;
    return { release() { if (released) return; released = true; inheritedWorkerBusy = false; } };
  }
  const slot = acquireWorkerSlot(root, limit);
  if (!slot) throw Object.assign(new Error("user-wide managed worker capacity exhausted"), { code: "MANAGED_WORKER_CAPACITY" });
  return {
    environment: { PI_MANAGED_WORKER_SLOT: String(slot.index), PI_MANAGED_WORKER_TOKEN: slot.token },
    async release() { releaseWorkerSlot(slot); },
  };
}

module.exports = {
  acquireManagedWorker,
  DEFAULT_RSS_LIMIT_MB,
  DEFAULT_RSS_POLL_MS,
  DEFAULT_TERM_GRACE_MS,
  ownProcessGroup,
  processGroupAlive,
  processGroupRss,
  processIdentity,
  resourceGuardConfig,
  terminateOwnedProcessGroup,
  watchOwnedProcessGroupRss,
};

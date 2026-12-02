"use strict";

// Portable worker-slot lease. POSIX previously relied on flock; Windows has no
// such interface, so one mechanism serves both: an exclusively created record
// file naming the owning pid, its creation time and a random token. A record
// whose process is gone is stale and is reclaimed by the next acquirer.
const crypto = require("node:crypto");
const fs = require("node:fs");
const { join } = require("node:path");
const { WINDOWS, processIdentity } = require("./process-data.js");

const RECORD_LIMIT_BYTES = 4096;

function lockPath(root, index) {
  return join(root, `worker-${index}.lock`);
}

function readRecord(fd) {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) throw new Error("unsafe managed worker lock");
  if (!WINDOWS && (stat.uid !== process.getuid?.() || (stat.mode & 0o077))) throw new Error("unsafe managed worker lock");
  if (stat.size > RECORD_LIMIT_BYTES) throw new Error("unsafe managed worker lock");
  // Read from the start: writing through the descriptor leaves its position at the end.
  const buffer = Buffer.alloc(stat.size);
  const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
  let record;
  try { record = JSON.parse(buffer.subarray(0, bytes).toString("utf8")); } catch { record = null; }
  if (!record || typeof record.token !== "string" || !Number.isInteger(record.pid) || typeof record.startTime !== "string") return null;
  return record;
}

function recordIsLive(record) {
  const identity = processIdentity(record.pid);
  return Boolean(identity) && String(identity.startTime) === record.startTime;
}

function currentRecord(token) {
  const identity = processIdentity(process.pid);
  return { token, pid: process.pid, startTime: String(identity?.startTime ?? "") };
}

function openExisting(file) {
  try {
    return fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
  } catch {
    return null;
  }
}

/** Remove a record whose owner is gone. Returns true when the slot may be retried. */
function reclaimStale(file) {
  const fd = openExisting(file);
  if (fd === null) return true;
  try {
    const record = readRecord(fd);
    if (record && recordIsLive(record)) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function createSlot(root, index, token, attempts = 2) {
  const file = lockPath(root, index);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return reclaimStale(file) && attempts > 1 ? createSlot(root, index, token, attempts - 1) : null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("unsafe managed worker lock");
    if (!WINDOWS && (stat.uid !== process.getuid?.() || (stat.mode & 0o077))) throw new Error("unsafe managed worker lock");
    fs.writeFileSync(fd, JSON.stringify(currentRecord(token)));
    return { index, token, fd, file };
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(file); } catch {}
    throw error;
  }
}

/** Take one of `limit` worker slots under `root`, or null when all are held by live processes. */
function acquireWorkerSlot(root, limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("managed worker limit must be a positive integer");
  for (let index = 0; index < limit; index++) {
    const slot = createSlot(root, index, crypto.randomBytes(24).toString("hex"));
    if (slot) return slot;
  }
  return null;
}

/**
 * Re-check an inherited slot by token. The acquiring process is not always
 * observable here: a contained sidecar runs in its own pid namespace, where the
 * parent's pid does not exist. A released or reclaimed record has no matching
 * token, which is the condition that matters.
 */
function verifyWorkerSlot(root, index, token) {
  const fd = openExisting(lockPath(root, index));
  if (fd === null) throw new Error("inherited managed worker lease is no longer owned");
  try {
    const record = readRecord(fd);
    if (!record || record.token !== token) throw new Error("inherited managed worker lease is no longer owned");
    return { index, token };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function releaseWorkerSlot(slot) {
  try {
    const record = readRecord(slot.fd);
    if (record?.token === slot.token) fs.unlinkSync(slot.file);
  } catch {
    // A slot already reclaimed by another process needs no cleanup.
  } finally {
    try { fs.closeSync(slot.fd); } catch {}
  }
}

module.exports = { acquireWorkerSlot, lockPath, releaseWorkerSlot, verifyWorkerSlot };

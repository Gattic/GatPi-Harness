"use strict";

// Process data for both platforms. POSIX reads /proc directly; Windows has no
// such interface, so one PowerShell query returns the Win32_Process rows and
// every accessor reads that snapshot. Creation time is the identity: a reused
// pid does not share it.
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");

const WINDOWS = process.platform === "win32";
const SNAPSHOT_TTL_MS = 500;
const POWERSHELL = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

// One JSON array per line: an array literal is built by hand, because
// ConvertTo-Json unwraps a one-row array.
const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$rows = foreach ($p in Get-CimInstance -ClassName Win32_Process) {",
  "  $created = if ($p.CreationDate) { [int64]$p.CreationDate.ToFileTimeUtc() } else { [int64]0 }",
  "  [pscustomobject]@{ pid=[int]$p.ProcessId; ppid=[int]$p.ParentProcessId; name=[string]$p.Name; cmd=[string]$p.CommandLine; rss=[int64]$p.WorkingSetSize; created=$created } | ConvertTo-Json -Compress",
  "}",
  "Write-Output ('[' + ($rows -join ',') + ']')",
].join("; ");

let snapshot = { at: 0, rows: [] };

/** Windows FILETIME (100 ns since 1601) to epoch milliseconds. */
function fileTimeToEpochMs(value) {
  return value > 0 ? value / 10_000 - 11_644_473_600_000 : 0;
}

function normalizeRow(value) {
  const pid = Number(value?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return {
    pid,
    ppid: Number(value.ppid) || 0,
    name: typeof value.name === "string" ? value.name : "",
    commandLine: typeof value.cmd === "string" ? value.cmd : "",
    rssBytes: Number(value.rss) || 0,
    startedAt: fileTimeToEpochMs(Number(value.created)),
  };
}

function windowsSnapshot() {
  const now = Date.now();
  if (now - snapshot.at < SNAPSHOT_TTL_MS) return snapshot.rows;
  const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", SNAPSHOT_SCRIPT], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  let rows = [];
  if (result.status === 0 && String(result.stdout || "").trim()) {
    try { rows = JSON.parse(String(result.stdout).trim()); } catch {}
  }
  snapshot = { at: now, rows: Array.isArray(rows) ? rows.map(normalizeRow).filter(Boolean) : [] };
  return snapshot.rows;
}

function parseProcStat(text) {
  const end = String(text || "").lastIndexOf(")");
  if (end < 0) return null;
  const fields = String(text).slice(end + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  return { state: fields[0], parentPid: Number(fields[1]), processGroupId: Number(fields[2]), startTime: String(fields[19]) };
}

function numericPid(pid) {
  const value = Number(pid);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Identity of a live process, or null when it is gone. With `unreaped`, a process
 * that has exited but that its parent has not reaped yet is returned too.
 */
function processIdentity(pid, { unreaped = false } = {}) {
  const target = numericPid(pid);
  if (!target) return null;
  if (WINDOWS) {
    const row = windowsSnapshot().find((item) => item.pid === target);
    if (!row) return null;
    return { pid: target, startTime: String(row.startedAt), state: "", processGroupId: target };
  }
  try {
    const parsed = parseProcStat(fs.readFileSync(`/proc/${target}/stat`, "utf8"));
    // A zombie has exited; it holds no address space and cannot be signalled,
    // so it is not a live identity. It still holds its pid and its group.
    if (!parsed || (parsed.state === "Z" && !unreaped)) return null;
    return { pid: target, startTime: parsed.startTime, state: parsed.state, processGroupId: parsed.processGroupId };
  } catch {
    return null;
  }
}

function processAlive(pid) {
  const identity = processIdentity(pid);
  return Boolean(identity) && identity.state !== "Z";
}

/** Summed resident memory of a process group (POSIX) or a pid tree (Windows). */
function processGroupRss(processGroupId, { includeDescendants = false } = {}) {
  const pgid = numericPid(processGroupId);
  if (!pgid) return { processGroupId: pgid, rssBytes: 0, members: 0 };
  if (WINDOWS) {
    const rows = windowsSnapshot();
    const members = new Set([pgid]);
    if (includeDescendants) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of rows) if (!members.has(row.pid) && members.has(row.ppid)) { members.add(row.pid); changed = true; }
      }
    }
    let rssBytes = 0;
    let count = 0;
    for (const row of rows) {
      if (!members.has(row.pid)) continue;
      rssBytes += row.rssBytes;
      count += 1;
    }
    return { processGroupId: pgid, rssBytes, members: count };
  }
  let names = [];
  try { names = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch {}
  const identities = [];
  for (const name of names) {
    try { identities.push({ pid: Number(name), ...parseProcStat(fs.readFileSync(`/proc/${name}/stat`, "utf8")) }); } catch {}
  }
  const descendants = new Set([pgid]);
  if (includeDescendants) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const item of identities) if (!descendants.has(item.pid) && descendants.has(item.parentPid)) { descendants.add(item.pid); changed = true; }
    }
  }
  let rssBytes = 0;
  let members = 0;
  for (const item of identities) {
    if (!item || item.state === "Z" || (item.processGroupId !== pgid && !(includeDescendants && descendants.has(item.pid)))) continue;
    try {
      const status = fs.readFileSync(`/proc/${item.pid}/status`, "utf8");
      rssBytes += Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1] || 0) * 1024;
      members += 1;
    } catch {}
  }
  return { processGroupId: pgid, rssBytes, members };
}

/** Pids whose command line matches an extended regular expression (pgrep -f). */
function findProcesses(pattern) {
  const source = String(pattern || "");
  if (!source) return [];
  if (WINDOWS) {
    let matcher;
    try { matcher = new RegExp(source); } catch { return []; }
    return windowsSnapshot().filter((row) => matcher.test(row.commandLine)).map((row) => row.pid);
  }
  const result = spawnSync("pgrep", ["-f", source], { encoding: "utf8", timeout: 3000 });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout || "").split(/\s+/).filter(Boolean).map(Number).filter((pid) => pid > 0);
}

/** Pids whose executable has exactly this name (pgrep -x). */
function processesByName(name) {
  const source = String(name || "").trim();
  if (!source) return [];
  if (WINDOWS) {
    const executable = `${source}.exe`;
    return windowsSnapshot().filter((row) => row.name === source || row.name === executable).map((row) => row.pid);
  }
  const result = spawnSync("pgrep", ["-x", source], { encoding: "utf8", timeout: 3000 });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout || "").split(/\s+/).filter(Boolean).map(Number).filter((pid) => pid > 0);
}

module.exports = { WINDOWS, fileTimeToEpochMs, findProcesses, processAlive, processGroupRss, processIdentity, processesByName };

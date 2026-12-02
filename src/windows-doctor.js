"use strict";

// Windows facts a runtime doctor can state without guessing: where Git Bash
// lives (Pi's bash tool needs it), whether PowerShell runs, its execution
// policy for pi.ps1, long-path support, Developer Mode, Windows Terminal for
// local sessions, and the WSL distributions that can host contained roles.
// Everything is read-only and bounded by a short timeout.
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

const TIMEOUT_MS = 4000;

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: TIMEOUT_MS, ...options });
  if (result.error) return { ok: false, stdout: "", stderr: String(result.error.message || result.error) };
  return { ok: result.status === 0, stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

function bashCandidates(env) {
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const localAppData = env.LOCALAPPDATA || join(env.USERPROFILE || "C:\\Users\\Default", "AppData", "Local");
  return [
    join(programFiles, "Git", "bin", "bash.exe"),
    join(programFiles, "Git", "usr", "bin", "bash.exe"),
    join(localAppData, "Programs", "Git", "bin", "bash.exe"),
  ];
}

/** The Git Bash Pi's bash tool would use, from PATH or a default install location. */
function findBash(run, env) {
  const onPath = run("bash", ["--version"]);
  if (onPath.ok) {
    const version = (onPath.stdout.split("\n")[0] || "").trim();
    return { found: true, path: "bash (PATH)", version };
  }
  for (const candidate of bashCandidates(env)) {
    if (!existsSync(candidate)) continue;
    const result = run(candidate, ["--version"]);
    if (!result.ok) continue;
    return { found: true, path: candidate, version: (result.stdout.split("\n")[0] || "").trim() };
  }
  return { found: false, path: null, version: null };
}

/** PowerShell 7 (`pwsh`) if present, else Windows PowerShell, with its version. */
function findPowerShell(run) {
  for (const program of ["pwsh", "powershell"]) {
    const result = run(program, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"]);
    if (result.ok) return { found: true, program, version: result.stdout.trim() };
  }
  return { found: false, program: null, version: null };
}

/** The execution policy that decides whether `pi.ps1` may run for the current user. */
function executionPolicy(run, program) {
  if (!program) return { scope: "CurrentUser", policy: null, runsPiScript: false };
  const result = run(program, ["-NoProfile", "-Command", "Get-ExecutionPolicy -Scope CurrentUser"]);
  const policy = result.ok ? result.stdout.trim() : null;
  const runsPiScript = policy === null ? false : !["Restricted", "AllSigned"].includes(policy);
  return { scope: "CurrentUser", policy, runsPiScript };
}

/** A DWORD registry value, or null when the key or value is absent. */
function registryDword(run, key, name) {
  const result = run("reg", ["query", key, "/v", name]);
  if (!result.ok) return null;
  const match = /REG_DWORD\s+0x([0-9a-f]+)/i.exec(result.stdout);
  return match ? parseInt(match[1], 16) : null;
}

function wslDistros(run) {
  const result = run("wsl.exe", ["-l", "-q"]);
  if (!result.ok) return { available: false, distros: [] };
  // `wsl.exe -l -q` writes UTF-16LE, so NUL bytes separate the characters.
  const text = result.stdout.replace(/\0/g, "");
  const distros = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { available: distros.length > 0, distros };
}

/**
 * The Windows facts and what each one means. `applicable` is false on other
 * platforms, so a POSIX doctor report says nothing about Windows instead of
 * listing checks that cannot run.
 */
function windowsDoctorReport(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  if (platform !== "win32") return { applicable: false, platform, facts: [], implications: [] };
  const run = options.run || defaultRun;

  const bash = findBash(run, env);
  const powershell = findPowerShell(run);
  const policy = executionPolicy(run, powershell.program);
  const longPaths = registryDword(run, "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "LongPathsEnabled");
  const developerMode = registryDword(run, "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock", "AllowDevelopmentWithoutDevLicense");
  const localAppData = env.LOCALAPPDATA || join(env.USERPROFILE || "C:\\Users\\Default", "AppData", "Local");
  const terminalCandidates = [join(localAppData, "Microsoft", "WindowsApps", "wt.exe"), join(env.ProgramFiles || "C:\\Program Files", "WindowsApps", "wt.exe")];
  const windowsTerminal = terminalCandidates.some((candidate) => existsSync(candidate)) || run("where", ["wt.exe"]).ok;
  const wsl = wslDistros(run);

  const facts = [
    { id: "git-bash", ok: bash.found, detail: bash.found ? `${bash.version} at ${bash.path}` : "Git Bash not found; install Git for Windows and let Pi find it" },
    { id: "powershell", ok: powershell.found, detail: powershell.found ? `${powershell.version} (${powershell.program})` : "no PowerShell; the powershell tool stays unavailable" },
    { id: "execution-policy", ok: policy.runsPiScript, detail: policy.policy === null ? "could not read the CurrentUser execution policy" : `${policy.policy}; ${policy.runsPiScript ? "pi.ps1 runs" : "pi.ps1 is blocked, use pi.cmd or Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"}` },
    { id: "long-paths", ok: longPaths === 1, detail: longPaths === 1 ? "enabled" : "not enabled; deep paths may fail (EnableLongPaths policy)" },
    { id: "developer-mode", ok: developerMode === 1, detail: developerMode === 1 ? "enabled" : "off; not needed, workspace modules are junctions" },
    { id: "windows-terminal", ok: windowsTerminal, detail: windowsTerminal ? "present; local sessions open in a tab" : "not installed; local sessions cannot open a tab (attach and peek stay unavailable)" },
    { id: "wsl", ok: wsl.available, detail: wsl.available ? `distributions: ${wsl.distros.join(", ")}` : "no distribution; contained specialist roles are refused on native Windows" },
  ];

  const implications = [
    bash.found
      ? "Pi's bash tool runs in Git Bash."
      : "Pi's bash tool has no shell: install Git for Windows before using bash, and run PowerShell install scripts with node directly.",
    policy.runsPiScript ? "`pi` starts through pi.ps1." : "`pi` starts through pi.cmd; set the CurrentUser execution policy to RemoteSigned to use pi.ps1.",
    longPaths === 1 ? "Deep checkout paths work." : "Enable the LongPathsEnabled policy before nesting deep worktree paths.",
    windowsTerminal ? "Local sessions open a Windows Terminal tab; attach and peek remain unavailable there." : "Install Windows Terminal to open local sessions in a tab.",
    wsl.available ? "Contained specialist roles can run inside a WSL distribution." : "Contained specialist roles refuse on native Windows; use WSL2 for containment.",
  ];

  return { applicable: true, platform, facts, implications };
}

function formatWindowsReport(report) {
  if (!report.applicable) return "Windows checks: not applicable on this platform.";
  const lines = ["Windows checks:"];
  for (const fact of report.facts) lines.push(`${fact.ok ? "ok  " : "warn"} ${fact.id}: ${fact.detail}`);
  lines.push("", "What this means:", ...report.implications.map((line) => `- ${line}`));
  return lines.join("\n");
}

module.exports = { windowsDoctorReport, formatWindowsReport };

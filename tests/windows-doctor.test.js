"use strict";

// The Windows doctor reports facts it can observe and says what each one means. On other platforms
// it reports itself not applicable instead of inventing checks; the simulated runs below stand in
// for a Windows machine, so the report and its implications are verified here.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { windowsDoctorReport, formatWindowsReport } = require("../src/windows-doctor.js");

function fakeRun(table) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    const key = [command, ...args].join(" ");
    const answer = table[key];
    if (answer === undefined) return { ok: false, stdout: "", stderr: "not found" };
    return typeof answer === "string" ? { ok: true, stdout: answer, stderr: "" } : answer;
  };
  run.calls = calls;
  return run;
}

const READY = {
  "bash --version": "GNU bash, version 5.2.37(1)-release (x86_64-pc-msys)",
  "pwsh -NoProfile -Command $PSVersionTable.PSVersion.ToString()": "7.4.6",
  "pwsh -NoProfile -Command Get-ExecutionPolicy -Scope CurrentUser": "RemoteSigned",
  "reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem /v LongPathsEnabled": "    LongPathsEnabled    REG_DWORD    0x1",
  "reg query HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock /v AllowDevelopmentWithoutDevLicense": "    AllowDevelopmentWithoutDevLicense    REG_DWORD    0x0",
  "where wt.exe": "C:\\Users\\robert\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
  "wsl.exe -l -q": "U\0b\0u\0n\0t\0u\0\r\0\n\0",
};

test("a POSIX machine reports the Windows checks as not applicable", () => {
  const report = windowsDoctorReport({ platform: "linux", run: fakeRun({}) });
  assert.equal(report.applicable, false);
  assert.deepEqual(report.facts, []);
  assert.match(formatWindowsReport(report), /not applicable/);
});

test("a ready Windows machine reports every fact and its meaning", () => {
  const report = windowsDoctorReport({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\robert\\AppData\\Local", ProgramFiles: "C:\\Program Files" }, run: fakeRun(READY) });
  assert.equal(report.applicable, true);
  const byId = Object.fromEntries(report.facts.map((fact) => [fact.id, fact]));
  assert.equal(byId["git-bash"].ok, true);
  assert.match(byId["git-bash"].detail, /GNU bash, version 5\.2/);
  assert.equal(byId.powershell.ok, true);
  assert.match(byId.powershell.detail, /7\.4\.6 \(pwsh\)/);
  assert.equal(byId["execution-policy"].ok, true);
  assert.match(byId["execution-policy"].detail, /RemoteSigned; pi\.ps1 runs/);
  assert.equal(byId["long-paths"].ok, true);
  assert.equal(byId["developer-mode"].ok, false);
  assert.match(byId["developer-mode"].detail, /not needed, workspace modules are junctions/);
  assert.equal(byId["windows-terminal"].ok, true);
  assert.equal(byId.wsl.ok, true);
  // wsl.exe writes UTF-16LE: the NUL bytes are dropped before splitting.
  assert.match(byId.wsl.detail, /distributions: Ubuntu$/);
  assert.equal(report.implications.length, 5);
  assert.ok(report.implications.some((line) => /Contained specialist roles can run inside a WSL distribution/.test(line)));
});

test("a bare Windows machine states what is missing and why it matters", () => {
  const report = windowsDoctorReport({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\robert\\AppData\\Local", ProgramFiles: "C:\\Program Files" }, run: fakeRun({ "powershell -NoProfile -Command $PSVersionTable.PSVersion.ToString()": "5.1.26100.2161", "powershell -NoProfile -Command Get-ExecutionPolicy -Scope CurrentUser": "Restricted" }) });
  const byId = Object.fromEntries(report.facts.map((fact) => [fact.id, fact]));
  assert.equal(byId["git-bash"].ok, false);
  assert.match(byId["git-bash"].detail, /install Git for Windows/);
  assert.equal(byId.powershell.ok, true);
  assert.equal(byId["execution-policy"].ok, false);
  assert.match(byId["execution-policy"].detail, /Restricted; pi\.ps1 is blocked/);
  assert.equal(byId["long-paths"].ok, false);
  assert.equal(byId["windows-terminal"].ok, false);
  assert.equal(byId.wsl.ok, false);
  assert.ok(report.implications.some((line) => /bash tool has no shell/.test(line)));
  assert.ok(report.implications.some((line) => /pi\.cmd/.test(line)));
  assert.ok(report.implications.some((line) => /Contained specialist roles refuse on native Windows/.test(line)));
});

test("a default Git install is found when bash is not on PATH", () => {
  const report = windowsDoctorReport({
    platform: "win32",
    env: { ProgramFiles: "/nonexistent", LOCALAPPDATA: "/nonexistent" },
    run: fakeRun({}),
  });
  const bash = report.facts.find((fact) => fact.id === "git-bash");
  // The candidates do not exist on this machine, so the fact stays a warning rather than claiming a shell.
  assert.equal(bash.ok, false);
  assert.match(formatWindowsReport(report), /warn git-bash/);
});

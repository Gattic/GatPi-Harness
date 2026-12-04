"use strict";

// Behavioral tests for the run-monitor extension: loads index.ts through Pi's
// jiti loader against a stub Pi API and drives the real timer, session-restore,
// slash-command, and tool paths over repository-local jobs. Matched and settled
// edges must arrive as one persistent session alert that never starts a turn.

const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// The extension imports execFile at module load. Wrap it so a test can
// simulate a script failure without renaming the shared checker file.
const realExecFile = childProcess.execFile;
let failScriptChecks = false;
let scriptCalls = 0;
let scriptDelayMs = 0;
childProcess.execFile = (...args) => {
  scriptCalls += 1;
  if (failScriptChecks) {
    const callback = args[args.length - 1];
    if (typeof callback === "function") process.nextTick(() => callback(new Error("simulated script check failure"), "", ""));
    return undefined;
  }
  const invoke = () => realExecFile(...args);
  if (scriptDelayMs > 0) {
    setTimeout(invoke, scriptDelayMs);
    return undefined;
  }
  return invoke();
};

// Telemetry stays on so edge signals are checked; it writes only into each
// fixture's own .pi directory.
process.env.PI_EXTENSION_TELEMETRY = "1";
process.env.PI_RUN_MONITOR_INTENT_TELEMETRY = "1";

let piPackageRoot;
try {
  const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
  const candidate = path.join(globalRoot, "@earendil-works", "pi-coding-agent");
  if (fs.existsSync(candidate)) piPackageRoot = fs.realpathSync(candidate);
} catch {}
if (!piPackageRoot) {
  console.log("run-monitor extension behavior skipped (global pi install not found)");
  process.exit(0);
}

function runtimePackage(packageName, workspaceName) {
  const installed = path.join(piPackageRoot, "node_modules", "@earendil-works", packageName);
  if (fs.existsSync(path.join(installed, "package.json"))) return fs.realpathSync(installed);
  return fs.realpathSync(path.resolve(piPackageRoot, "..", workspaceName));
}

const { readMonitor, listMonitors } = require("../src/run-monitor.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const SESSION_ID = "session-run-monitor-script";
const fixtureDirs = [];

function writeJob(cwd, jobId, options = {}) {
  const dir = path.join(cwd, ".pi", "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${jobId}.json`), JSON.stringify({
    jobId,
    name: "script check test job",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    managedUsage: { eligible: true, starts: 1 },
  }));
  if (options.log) fs.writeFileSync(path.join(dir, `${jobId}.log`), options.log);
  if (options.exitCode !== undefined) settleJob(cwd, jobId, options.exitCode);
}

function settleJob(cwd, jobId, exitCode = 0) {
  fs.writeFileSync(path.join(cwd, ".pi", "jobs", `${jobId}.exit`), `${exitCode}\n`);
}

function setup(options = {}) {
  const cwd = tmpFixture("pi-run-monitor-ext-");
  fixtureDirs.push(cwd);
  const notifications = [];
  const ctx = {
    cwd,
    hasUI: options.hasUI !== false,
    mode: options.hasUI === false ? "print" : "tui",
    ui: { notify(message, level) { notifications.push({ message, level }); }, setStatus() {} },
    sessionManager: { getSessionId: () => SESSION_ID },
  };
  return { cwd, ctx, notifications };
}

function featureActions(cwd) {
  const file = path.join(cwd, ".pi", "extension-telemetry", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((event) => event.kind === "feature-signal" && event.feature === "run-monitor")
    .map((event) => event.action);
}

function managedUsage(cwd, jobId) {
  return JSON.parse(fs.readFileSync(path.join(cwd, ".pi", "jobs", `${jobId}.json`), "utf8")).managedUsage;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

(async () => {
  const aiRoot = runtimePackage("pi-ai", "ai");
  const jitiModule = require(require.resolve("jiti", { paths: [piPackageRoot] }));
  const createJiti = jitiModule.createJiti || jitiModule;
  const extensionFile = path.resolve("extensions/run-monitor/index.ts");
  const jiti = createJiti(extensionFile, {
    interopDefault: true,
    alias: {
      typebox: require.resolve("typebox", { paths: [piPackageRoot] }),
      "@earendil-works/pi-coding-agent": piPackageRoot,
      "@earendil-works/pi-ai/compat": path.join(aiRoot, "dist", "compat.js"),
      "@earendil-works/pi-ai": aiRoot,
    },
  });
  const mod = await jiti.import(extensionFile);
  const factory = mod.default || mod;

  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const sent = [];
  const alerts = [];
  factory({
    on(name, handler) { handlers.set(name, handler); },
    registerCommand(name, definition) { commands.set(name, definition); },
    registerTool(definition) { tools.set(definition.name, definition); },
    sendUserMessage(content, options) { sent.push({ content, options }); },
    sendMessage(message, options) { alerts.push({ message, options }); },
  });
  const alertsFor = (monitorId) => alerts.filter((alert) => alert.message.details?.monitorId === monitorId);
  const notifiedAbout = (notifications, monitorId) => notifications.filter((item) => item.message.includes(monitorId));
  const tool = (ctx, params) => tools.get("run_monitor").execute("call", params, undefined, undefined, ctx);
  const command = (ctx, name, args) => commands.get(name).handler(args, ctx);
  const restore = (ctx) => handlers.get("session_start")({ reason: "reload" }, ctx);
  const shutdown = (ctx) => handlers.get("session_shutdown")({ reason: "quit" }, ctx);

  // A background timer observes settlement, runs the script checker, and posts
  // one persistent alert with the fresh probe. It never starts a model turn, and
  // the edge telemetry and managed-process settlement record are unchanged.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-timer");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-timer", intervalMs: 1_000 });
    const monitorId = started.details.monitorId;
    assert.equal(started.details.status, "active");
    assert.equal(alertsFor(monitorId).length, 0, "an active monitor posts no alert");
    settleJob(cwd, "job-timer", 0);
    await waitFor(() => alertsFor(monitorId).length > 0, "the settlement alert");

    const [alert] = alertsFor(monitorId);
    assert.deepEqual(alert.options, { triggerTurn: false }, "the alert never starts a model turn");
    assert.equal(alert.message.customType, "run-monitor-alert");
    assert.equal(alert.message.display, true, "the alert stays visible in the transcript");
    assert.match(alert.message.content, new RegExp(`^${monitorId} \\[settled\\] bg_run:job-timer .*reason=target is exited \\(exit 0\\) script-check=exited \\(exit 0\\)`));
    assert.deepEqual(
      { kind: alert.message.details.kind, targetId: alert.message.details.targetId, status: alert.message.details.status, scriptExit: alert.message.details.scriptCheck.exitCode },
      { kind: "bg_run", targetId: "job-timer", status: "settled", scriptExit: 0 },
    );
    assert.equal(notifiedAbout(notifications, monitorId).length, 0, "the edge is not a transient status notification");
    assert.equal(sent.length, 0, "the timer edge never sends a user message");
    assert.equal(readMonitor(cwd, monitorId).scriptCheck.exitCode, 0);
    assert.equal(readMonitor(cwd, monitorId).wake, undefined, "no wake claim is recorded");
    assert.deepEqual(featureActions(cwd), ["started", "settled", "settlement-notified"]);
    assert.equal(managedUsage(cwd, "job-timer").settlementNotifications, 1);
    assert.deepEqual(managedUsage(cwd, "job-timer").eventKeys["settlement-notified"], [monitorId]);

    await command(ctx, "monitor-check", monitorId);
    assert(notifiedAbout(notifications, monitorId).some((item) => item.message.includes("[settled]")), "a later check answers as a command result");
    await restore(ctx);
    await tool(ctx, { operation: "check", monitorId });
    assert.equal(alertsFor(monitorId).length, 1, "later checks and session restore never repeat the alert");
    assert.equal(sent.length, 0, "later checks and session restore never send");
    await shutdown(ctx);
  }

  // Session restore polls every active monitor; each terminal monitor gets its
  // own script probe and its own alert, and no monitor sends a user message.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-shared");
    const first = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-shared" });
    const second = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-shared" });
    settleJob(cwd, "job-shared", 3);
    await restore(ctx);
    await waitFor(
      () => alertsFor(first.details.monitorId).length === 1 && alertsFor(second.details.monitorId).length === 1,
      "both settlement alerts",
    );
    for (const { details } of [first, second]) {
      assert.match(alertsFor(details.monitorId)[0].message.content, /\[settled\].*script-check=exited \(exit 3\)/);
      assert.equal(notifiedAbout(notifications, details.monitorId).length, 0);
    }
    assert.equal(sent.length, 0);
    const monitors = listMonitors(cwd, { ownerSessionId: SESSION_ID });
    assert.equal(monitors.length, 2);
    for (const monitor of monitors) {
      assert.equal(monitor.scriptCheck.exitCode, 3);
      assert.equal(monitor.wake, undefined);
    }
    await shutdown(ctx);
  }

  // Tool results carry the script probe directly; immediate terminal starts are
  // checked before the tool returns.
  {
    const { cwd, ctx } = setup();
    writeJob(cwd, "job-tool-check");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-tool-check" });
    settleJob(cwd, "job-tool-check", 0);
    const checked = await tool(ctx, { operation: "check", monitorId: started.details.monitorId });
    assert.equal(checked.details.status, "settled");
    assert.match(checked.content[0].text, /script-check=exited \(exit 0\)/);
    writeJob(cwd, "job-tool-done", { exitCode: 0 });
    const immediate = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-tool-done" });
    assert.equal(immediate.details.status, "settled");
    assert.match(immediate.content[0].text, /script-check=exited \(exit 0\)/);
    assert.equal(alertsFor(started.details.monitorId).length + alertsFor(immediate.details.monitorId).length, 0, "a tool result already carries the edge to the model");
    assert.equal(sent.length, 0, "run_monitor tool results never send");
    await shutdown(ctx);
  }

  // Slash commands run the same script check; a matched or settled edge they
  // observe is posted as the alert instead of a repeated notification.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-command-done", { exitCode: 0 });
    await command(ctx, "monitor-start", "bg_run job-command-done");
    const settledAlerts = alerts.filter((alert) => alert.message.details.targetId === "job-command-done");
    assert.equal(settledAlerts.length, 1);
    assert.deepEqual(settledAlerts[0].options, { triggerTurn: false });
    assert.match(settledAlerts[0].message.content, /\[settled\] bg_run:job-command-done.*script-check=exited \(exit 0\)/);
    assert.equal(notifiedAbout(notifications, "job-command-done").length, 0, "the command does not repeat its alert");

    writeJob(cwd, "job-pattern", { log: "warming up\n" });
    await command(ctx, "monitor-start", "bg_run job-pattern 60 600 :: READY");
    const activeAck = notifiedAbout(notifications, "job-pattern");
    assert.equal(activeAck.length, 1, "an active start is acknowledged as a command result");
    assert.match(activeAck[0].message, /\[active\]/);
    const monitorId = activeAck[0].message.split(" ")[0];
    fs.appendFileSync(path.join(cwd, ".pi", "jobs", "job-pattern.log"), "READY\n");
    await command(ctx, "monitor-check", monitorId);
    assert.equal(alertsFor(monitorId).length, 1);
    assert.match(alertsFor(monitorId)[0].message.content, /\[matched\] bg_run:job-pattern.*pattern="READY".*script-check=running/);
    assert.equal(notifiedAbout(notifications, monitorId).length, 1, "the matched check is not repeated as a notification");
    assert.deepEqual(featureActions(cwd).filter((action) => action === "matched"), ["matched"]);
    assert.equal(sent.length, 0, "a command-observed milestone never sends a user message");
    await shutdown(ctx);
  }

  // A timeout says nothing about the work, so it stays a background warning
  // and posts no alert.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-slow");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-slow", intervalMs: 1_000, timeoutMs: 1_000 });
    const monitorId = started.details.monitorId;
    await waitFor(() => notifiedAbout(notifications, monitorId).length > 0, "the timeout warning");
    const [warning] = notifiedAbout(notifications, monitorId);
    assert.equal(warning.level, "warning");
    assert.match(warning.message, /\[timed_out\].*script-check=running/);
    assert.equal(alertsFor(monitorId).length, 0);
    assert.deepEqual(featureActions(cwd), ["started", "timed-out"]);
    await shutdown(ctx);
  }

  // An edge whose script check finishes after the session shut down posts
  // nothing: the captured pi and ctx belong to a stale session.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-stale");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-stale", intervalMs: 1_000 });
    const monitorId = started.details.monitorId;
    scriptCalls = 0;
    scriptDelayMs = 500;
    try {
      settleJob(cwd, "job-stale", 0);
      await waitFor(() => scriptCalls > 0, "the background script check");
      await shutdown(ctx);
      await waitFor(() => readMonitor(cwd, monitorId).scriptCheck, "the late script check");
      await sleep(100);
    } finally {
      scriptDelayMs = 0;
    }
    assert.equal(alertsFor(monitorId).length, 0, "a stale session gets no alert");
    assert.equal(notifiedAbout(notifications, monitorId).length, 0);
  }

  // Headless runs post the same alert and also print it, because print mode
  // renders no custom messages. No user message is sent.
  {
    const { cwd, ctx } = setup({ hasUI: false });
    writeJob(cwd, "job-headless");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-headless" });
    settleJob(cwd, "job-headless", 0);
    const log = console.log;
    const printed = [];
    console.log = (message) => printed.push(String(message));
    try { await restore(ctx); } finally { console.log = log; }
    assert.equal(sent.length, 0);
    assert.equal(alertsFor(started.details.monitorId).length, 1, "headless sessions still receive the alert");
    assert(printed.some((line) => line.includes(`${started.details.monitorId} [settled]`) && line.includes("script-check=exited")), "headless alert is also printed");
    assert.equal(readMonitor(cwd, started.details.monitorId).scriptCheck.exitCode, 0);
    await shutdown(ctx);
  }

  // Overlapping checks for one monitor share a single script run instead of
  // starting concurrent probes.
  {
    const { cwd, ctx } = setup();
    writeJob(cwd, "job-overlap");
    const started = await tool(ctx, { operation: "start", kind: "bg_run", targetId: "job-overlap" });
    settleJob(cwd, "job-overlap", 0);
    scriptCalls = 0;
    scriptDelayMs = 200;
    try {
      const [first, second] = await Promise.all([
        tool(ctx, { operation: "check", monitorId: started.details.monitorId }),
        tool(ctx, { operation: "check", monitorId: started.details.monitorId }),
      ]);
      assert.equal(first.details.status, "settled");
      assert.equal(second.details.status, "settled");
      assert.equal(scriptCalls, 1, "overlapping checks share one script run");
      assert.equal(readMonitor(cwd, started.details.monitorId).scriptCheck.exitCode, 0);
    } finally {
      scriptDelayMs = 0;
    }
    await shutdown(ctx);
  }

  // A script failure is reported as a warning; the terminal monitor still
  // posts its alert and no user message is sent.
  {
    const { cwd, ctx, notifications } = setup();
    writeJob(cwd, "job-script-failure", { exitCode: 0 });
    failScriptChecks = true;
    try {
      await command(ctx, "monitor-start", "bg_run job-script-failure");
      assert(notifications.some((item) => item.level === "warning" && item.message.includes("script check failed")), "a script failure is reported as a warning");
      const failedAlerts = alerts.filter((alert) => alert.message.details.targetId === "job-script-failure");
      assert.equal(failedAlerts.length, 1, "the settled edge is still posted");
      assert.doesNotMatch(failedAlerts[0].message.content, /script-check=/);
      assert.equal(failedAlerts[0].message.details.scriptCheck, null);
      assert.equal(sent.length, 0);
    } finally {
      failScriptChecks = false;
    }
    await shutdown(ctx);
  }

  // Failures keep their fixtures for inspection; successful runs leave none.
  for (const dir of fixtureDirs) fs.rmSync(dir, { recursive: true, force: true });
  console.log("run-monitor extension script-check checks passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

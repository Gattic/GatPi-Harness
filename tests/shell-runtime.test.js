"use strict";

// The shared shell module: configuration is Pi's, and stopping a tree kills the
// descendants a bare child.kill() would leave behind.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { configureShell, currentShell, shellInvocation, spawnShell, stopProcessTree, treeAlive } = require("../src/shell-runtime.js");
const { configureTestShell } = require("./helpers/shell-config");

assert.throws(() => configureShell({}), /getShellConfig/, "a bare object is not a shell configuration");
assert.throws(() => currentShell(), /not set/, "currentShell fails closed before configuration");

if (!configureTestShell()) {
  console.log("shell-runtime tests skipped (no shell configuration available)");
  process.exit(0);
}

const shell = currentShell();
assert.equal(typeof shell.shell, "string");
assert.ok(Array.isArray(shell.args), "args is always an array");
assert.deepEqual(shellInvocation("echo hi", { shell: "S", args: ["-c"] }), { file: "S", args: ["-c", "echo hi"] });

function waitFor(predicate, timeoutMs = 5000, intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); }
      else if (Date.now() - startedAt > timeoutMs) { clearInterval(timer); reject(new Error("waitFor timeout")); }
    }, intervalMs);
  });
}

(async () => {
  const echoed = await new Promise((resolve, reject) => {
    const child = spawnShell("printf shell-runtime-ok");
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
  assert.equal(echoed, "shell-runtime-ok");

  // A detached leader whose descendant outlives a direct kill: stopping the
  // tree must remove both the leader and the descendant.
  const pidFile = `${process.env.TMPDIR || "/tmp"}/shell-runtime-tree-${process.pid}.pid`;
  const child = spawnShell(`sleep 30 & echo $! > ${pidFile}; wait`, { detached: true, stdio: "ignore" });
  child.unref();
  assert.equal(treeAlive(child.pid), true, "the spawned tree is alive");
  await waitFor(() => require("node:fs").existsSync(pidFile));
  const descendant = Number(require("node:fs").readFileSync(pidFile, "utf8").trim());
  assert.ok(descendant > 0, "descendant pid recorded");

  const stopped = stopProcessTree(child.pid, "SIGTERM");
  assert.equal(stopped.sent, true, "a signal reached the tree");
  await waitFor(() => !treeAlive(child.pid));
  await waitFor(() => !treeAlive(descendant));
  assert.equal(treeAlive(child.pid), false);
  assert.equal(treeAlive(descendant), false, "the descendant is gone, not orphaned");

  console.log("shell-runtime tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

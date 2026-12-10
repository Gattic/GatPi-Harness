"use strict";

// The post-apply test runner: the verifier's commands run in order in Pi's
// shell, the first one that does not pass stops the run, and a deadline or the
// run's abort signal stops the command's whole process tree.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { currentShell, treeAlive } = require("../src/shell-runtime.js");
const { runPostApplyTests, OUTPUT_TAIL_CHARS } = require("../src/swarm-post-apply-tests.js");
const { configureTestShell } = require("./helpers/shell-config");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (process.platform === "win32" || !configureTestShell()) {
  console.log("swarm-post-apply-tests skipped (no POSIX shell available)");
  process.exit(0);
}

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
  const shell = currentShell();
  const cwd = fs.realpathSync(tmpFixture("pi-swarm-post-apply-"));
  const run = (commands, options = {}) => runPostApplyTests({ cwd, commands, shell, timeoutMs: 10_000, ...options });

  await assert.rejects(runPostApplyTests({ cwd, commands: ["true"], shell: null, timeoutMs: 1000 }), /Pi's shell configuration/);
  await assert.rejects(run([]), /at least one command/);

  // Every command runs in order in the parent root.
  const passed = await run(["pwd > where.txt", "echo second >> where.txt"]);
  assert.equal(passed.status, "passed");
  assert.deepEqual(passed.tests.map((test) => [test.status, test.exitCode]), [["passed", 0], ["passed", 0]]);
  assert.equal(fs.readFileSync(path.join(cwd, "where.txt"), "utf8"), `${cwd}\nsecond\n`, "the commands run in order in the given directory");

  // The first command that fails stops the run, and its output tail is kept.
  const failed = await run(["true", "echo building; echo 'expected 2, got 3' >&2; exit 3", "touch never-ran"]);
  assert.equal(failed.status, "failed");
  assert.equal(failed.tests.length, 2, "no command runs after a failure");
  assert.equal(failed.tests[1].exitCode, 3);
  assert.match(failed.tests[1].outputTail, /building[\s\S]*expected 2, got 3/, "stdout and stderr are both kept");
  assert.equal(fs.existsSync(path.join(cwd, "never-ran")), false);

  // Long output keeps only its end, where a build or test failure is reported.
  const noisy = await run([`i=0; while [ $i -lt 2000 ]; do echo "line $i of noisy build output"; i=$((i+1)); done; echo FINAL-FAILURE; exit 1`]);
  assert.equal(noisy.status, "failed");
  assert.ok(noisy.tests[0].outputTail.length <= OUTPUT_TAIL_CHARS);
  assert.match(noisy.tests[0].outputTail, /FINAL-FAILURE\n$/);

  // A deadline fails the command and stops its whole process tree.
  const pidFile = path.join(cwd, "descendant.pid");
  const startedAt = Date.now();
  const timedOut = await run([`sleep 30 & echo $! > ${pidFile}; wait`], { timeoutMs: 500 });
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.tests[0].timedOut, true);
  assert.ok(Date.now() - startedAt < 10_000, "the deadline does not wait for the command");
  const descendant = Number(fs.readFileSync(pidFile, "utf8").trim());
  await waitFor(() => !treeAlive(descendant));

  // The run's abort signal interrupts the command: that says nothing about the candidate.
  const controller = new AbortController();
  const interrupted = run(["sleep 30", "touch never-ran"], { signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  const stopped = await interrupted;
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.tests.length, 1);
  assert.equal(stopped.tests[0].error, "stopped by the run");
  assert.equal(fs.existsSync(path.join(cwd, "never-ran")), false);

  // A shell that cannot start is an error, not a failing test.
  const missing = await runPostApplyTests({ cwd, commands: ["true"], shell: { shell: path.join(cwd, "no-such-shell"), args: ["-c"] }, timeoutMs: 1000 });
  assert.equal(missing.status, "error");
  assert.match(missing.tests[0].error, /ENOENT/);

  console.log("swarm-post-apply-tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

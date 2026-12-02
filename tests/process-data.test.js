"use strict";

// Process data on both platforms: identity is the creation time, so a reused pid
// does not inherit another process's ownership.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { findProcesses, processAlive, processGroupRss, processIdentity, processesByName } = require("../src/process-data.js");
const { ownProcessGroup } = require("../src/resource-guard.js");
const { configureTestShell } = require("./helpers/shell-config");
const { stopProcessTree } = require("../src/shell-runtime.js");

const self = processIdentity(process.pid);
assert.ok(self, "the current process has an identity");
assert.equal(self.pid, process.pid);
assert.equal(typeof self.startTime, "string");
assert.ok(self.startTime.length > 0, "identity carries a creation time");
assert.equal(processIdentity(999_999_999), null, "an absent pid has no identity");
assert.equal(processAlive(process.pid), true);

const usage = processGroupRss(self.processGroupId);
assert.equal(typeof usage.rssBytes, "number");
assert.ok(usage.rssBytes > 0, "resident memory of the current process group is reported");

assert.deepEqual(findProcesses(""), [], "an empty pattern matches nothing");
assert.ok(findProcesses(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).length > 0, "the running interpreter is found by command line");

if (!configureTestShell()) {
  console.log("process-data descendant tests skipped (no shell configuration available)");
  process.exit(0);
}

(async () => {
  // A detached leader with a child exercises the descendant walk.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
  child.unref();
  try {
    const ownership = ownProcessGroup(child);
    const tree = processGroupRss(ownership.processGroupId, { includeDescendants: true });
    assert.ok(tree.members >= 1, "the tree has at least the leader");
    assert.ok(tree.rssBytes > 0, "the tree reports resident memory");
  } finally {
    stopProcessTree(child.pid, "SIGKILL");
  }
  console.log("process-data tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

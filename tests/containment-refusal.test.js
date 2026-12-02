"use strict";

// Containment refusal: a contained role on Windows is refused with a reason a
// user can act on. POSIX keeps its existing bwrap reason.
const assert = require("node:assert/strict");
const { CONTAINMENT_WINDOWS_REASON, containmentProbe, containmentRefusal } = require("../src/specialist-primitives.js");
const { diagnosticCapabilities } = require("../src/specialist-diagnostics.js");

assert.match(CONTAINMENT_WINDOWS_REASON, /does not exist on Windows/, "the Windows reason names the platform limit");
assert.match(CONTAINMENT_WINDOWS_REASON, /uncontained/, "the reason offers the uncontained path");
assert.match(CONTAINMENT_WINDOWS_REASON, /WSL/, "the reason offers the WSL path");
assert.equal(containmentRefusal("win32"), CONTAINMENT_WINDOWS_REASON);
assert.equal(containmentRefusal("linux"), "bwrap-unavailable");

const probe = containmentProbe();
assert.equal(typeof probe.available, "boolean");
if (process.platform === "win32") {
  assert.equal(probe.available, false, "Windows refuses containment");
  assert.equal(probe.reason, CONTAINMENT_WINDOWS_REASON);
  const capabilities = diagnosticCapabilities({});
  for (const capability of Object.values(capabilities)) {
    assert.equal(capability.available, false);
    assert(capability.reasons.includes(CONTAINMENT_WINDOWS_REASON), "diagnostic capabilities carry the actionable reason");
  }
} else {
  assert.notEqual(probe.reason, CONTAINMENT_WINDOWS_REASON, "POSIX never reports the Windows reason");
  if (!probe.available) assert.equal(probe.reason, "bwrap-unavailable");
}

console.log("containment refusal tests passed");

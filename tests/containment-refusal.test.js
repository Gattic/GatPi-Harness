"use strict";

// Containment refusal: a contained role on Windows is refused with a reason a
// user can act on. POSIX reports one of its two bwrap reasons: bubblewrap is
// missing, or bubblewrap is present but cannot create a namespace.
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
  if (!probe.available) {
    // Two diagnoses mean unavailable on POSIX: no bubblewrap binary, or a
    // bubblewrap that cannot create a namespace — a host with restricted
    // unprivileged user namespaces reports the second as `bwrap-unusable: …`.
    assert.ok(
      probe.reason === "bwrap-unavailable" || probe.reason.startsWith("bwrap-unusable"),
      `POSIX reports bwrap-unavailable or bwrap-unusable when containment is unavailable, got ${probe.reason}`,
    );
  }
}

console.log("containment refusal tests passed");

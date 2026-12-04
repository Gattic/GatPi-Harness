"use strict";

// The grandfather baseline for the passive privacy gate. Findings are content
// handles only: the scan walks runtime-state roots and never records paths.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { writePrivateJson } = require("./project-memory-decisions");

// The raw-session permission finding is the permission gate's (P) concern; it
// is never a record-format high and is never grandfathered.
const PERMISSION_FINDING = "unsafe-session-permissions";

function handleOf(value) { return `project-state:${crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12)}`; }
function baselineFile(cwd) { return path.join(cwd, ".pi", "privacy-guard", "privacy-baseline.json"); }

function buildPrivacyBaseline(scanResult = {}, { sourceRevision = null, now = Date.now() } = {}) {
  const findings = (Array.isArray(scanResult.findings) ? scanResult.findings : []).filter((row) => row.pattern !== PERMISSION_FINDING);
  const high = findings.filter((row) => row.severity === "high");
  const medium = findings.filter((row) => row.severity === "medium");
  return {
    schemaVersion: 1,
    kind: "privacy-baseline",
    baselineAt: new Date(now).toISOString(),
    sourceRevision,
    counts: { actionable: findings.length, high: high.length, medium: medium.length },
    // A finding's `file` is already a content handle. Grandfathering is keyed by
    // that handle, so a remediated file stops matching without a re-review.
    recordFileHashes: [...new Set(high.map((row) => String(row.file || "")).filter(Boolean))].sort(),
    codeHighHandles: [],
    permissionPostureCompliant: scanResult.permissionPosture?.compliant === true,
    note: "Pre-instrumentation findings are grandfathered; only new record-format highs gate.",
  };
}

/** Write the baseline, keeping any previous one as `privacy-baseline-<timestamp>.json`. */
function writePrivacyBaseline(cwd, baseline) {
  const file = baselineFile(cwd);
  if (fs.existsSync(file)) fs.renameSync(file, path.join(path.dirname(file), `privacy-baseline-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
  writePrivateJson(file, baseline);
  return baseline;
}

module.exports = { PERMISSION_FINDING, handleOf, baselineFile, buildPrivacyBaseline, writePrivacyBaseline };

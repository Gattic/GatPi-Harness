#!/usr/bin/env node
"use strict";

// Rewrites the grandfather baseline for the passive privacy gate. The runtime
// writes the first baseline itself on a project's first complete scan; this is
// for a deliberate re-baseline after reviewing a finding. Only record-format
// highs present at baseline are grandfathered; later highs gate.

const path = require("node:path");
const { scan } = require("../src/privacy-guard-scan");
const { baselineFile, buildPrivacyBaseline, writePrivacyBaseline } = require("../src/privacy-baseline");
const { currentMemorySourceEvidence } = require("../src/memory-effectiveness-source");

const root = path.resolve(__dirname, "..");
const cwd = path.resolve(process.env.PI_AUDIT_CWD || process.cwd());
const configuredDeadline = Number(process.env.PI_PROJECT_MEMORY_SCAN_DEADLINE_MS);
const deadlineMs = Number.isFinite(configuredDeadline) && configuredDeadline > 0 ? configuredDeadline : 10000;
// The scanner already enforces count and byte budgets; the writer exposes them so
// an operator can bound a scan deterministically instead of racing a millisecond
// deadline, and so the refusal path is testable without timing.
const configuredMaxFiles = Number(process.env.PI_PROJECT_MEMORY_SCAN_MAX_FILES);
const configuredMaxBytes = Number(process.env.PI_PROJECT_MEMORY_SCAN_MAX_BYTES);
const budgets = {};
if (Number.isFinite(configuredMaxFiles) && configuredMaxFiles > 0) budgets.maxFiles = Math.floor(configuredMaxFiles);
if (Number.isFinite(configuredMaxBytes) && configuredMaxBytes > 0) budgets.maxBytes = Math.floor(configuredMaxBytes);

const result = scan(cwd, undefined, { rawSessionPermissions: true, deadlineMs, ...budgets });
if (result.coverage?.complete !== true) {
  process.stderr.write(`refusing to write an incomplete baseline: coverage ${JSON.stringify(result.coverage?.complete)}\n`);
  process.exit(1);
}
const sourceRevision = currentMemorySourceEvidence({ implementationRoot: root }).revision;
const baseline = writePrivacyBaseline(cwd, buildPrivacyBaseline(result, { sourceRevision }));
process.stdout.write(`${JSON.stringify({ ok: true, baselineFile: path.relative(cwd, baselineFile(cwd)), counts: baseline.counts, recordFileHashes: baseline.recordFileHashes.length, permissionPostureCompliant: baseline.permissionPostureCompliant }, null, 2)}\n`);

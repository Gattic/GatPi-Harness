"use strict";

// Rollout gate evidence lives in one small per-project log next to the decision
// ledger. Session traces rotate, are size-capped and are expensive to read in
// bulk, so gate inputs read from them were silently dropped. Rows carry hashes,
// counts and reason codes only.

const path = require("node:path");
const { appendBoundedJsonl, DIAGNOSTIC_POLICIES } = require("./file-integration-storage");
const { sanitizeManagedStateValue } = require("./managed-state-sanitizer");
const { readJsonl } = require("./project-memory-decisions");

const GATE_EVENTS_FILE = "gate-events.jsonl";
const GATE_EVENT_NAMES = Object.freeze(["recall.completed", "capture.completed", "curation.completed", "rollout.evaluated"]);

function gateEventsFile(stateDir) { return path.join(stateDir, GATE_EVENTS_FILE); }

function appendGateEvent(stateDir, event, { now = Date.now() } = {}) {
  if (!GATE_EVENT_NAMES.includes(event?.name)) throw new Error(`unknown gate event: ${event?.name}`);
  const row = sanitizeManagedStateValue({ schemaVersion: 1, at: new Date(now).toISOString(), ...event });
  appendBoundedJsonl(gateEventsFile(stateDir), row, DIAGNOSTIC_POLICIES.gate, now);
  return row;
}

function readGateEvents(stateDir) { return readJsonl(gateEventsFile(stateDir)); }

module.exports = { appendGateEvent, readGateEvents };

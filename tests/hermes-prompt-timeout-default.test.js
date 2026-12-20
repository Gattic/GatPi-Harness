#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const {
  DEFAULT_HERMES_READINESS_POLICY,
  policyFromEnv,
  timeoutFor,
} = require("../src/hermes-readiness.js");

const defaultPolicy = policyFromEnv({});
assert.equal(DEFAULT_HERMES_READINESS_POLICY.promptTimeoutMs, 60_000, "Hermes advisory prompt timeout defaults to 60 seconds");
assert.equal(defaultPolicy.promptTimeoutMs, 60_000, "unconfigured Hermes readiness policy uses the 60-second prompt default");
assert.notEqual(defaultPolicy.promptTimeoutMs, 10_000, "Hermes advisory prompt timeout must not fall back to the old 10-second default");
assert.equal(timeoutFor("prompt", 600_000, defaultPolicy), 60_000, "unconfigured prompt calls use the 60-second default ceiling");

console.log("hermes prompt timeout default checks passed");

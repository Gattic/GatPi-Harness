"use strict";

const assert = require("node:assert/strict");
const { classifyProviderFailure, providerFailureMessage } = require("../src/provider-failures");
const { validateRpcCompletion, errorFromValidation } = require("../src/subagent-result-validator");

// The messages Pi records for each fault, as observed from a real child against
// an OpenAI-compatible endpoint, plus common provider wording.
const table = [
  ["Connection error.: connect ECONNREFUSED 192.168.50.160:8888", "provider-unreachable"],
  ["Connection error.: getaddrinfo ENOTFOUND sparky0.local", "provider-unreachable"],
  ["terminated: other side closed (UND_ERR_SOCKET)", "provider-unreachable"],
  // The live M7 outage: the connection closed in the middle of a response.
  ["Stream ended without finish_reason", "provider-unreachable"],
  ["503: {\"message\":\"stub service unavailable\",\"type\":\"server_error\"}", "provider-unreachable"],
  ["502 Bad Gateway", "provider-unreachable"],
  ["Request timed out.", "provider-unreachable"],
  ["fetch failed", "provider-unreachable"],
  ["429 Too Many Requests", "provider-limit"],
  ["Rate limit reached for requests", "provider-limit"],
  ["You exceeded your current quota: insufficient_quota", "provider-limit"],
  ["RingFailed: kv cache slot unavailable", "provider-error"],
  ["400 This model's maximum context length is 131072 tokens", "provider-error"],
  ["request id 5030021 failed validation", "provider-error"],
  ["", "provider-error"],
];
for (const [message, expected] of table) assert.equal(classifyProviderFailure(message), expected, message);

assert.equal(providerFailureMessage("line one\n  line two"), "line one line two", "the message is one line");
assert.equal(providerFailureMessage("x".repeat(1000)).length, 400, "the message is bounded");
assert.doesNotMatch(providerFailureMessage("401 Incorrect API key provided: sk-Q7fL2mZ9xR4tY8nB3vC6kD1sH5jG0pWa"), /sk-Q7fL/, "credential patterns are removed");

// A failed model request keeps its message and class through the validator,
// and the class picks the error code the swarm acts on.
const terminal = (errorMessage) => ({ role: "assistant", content: [], stopReason: "error", errorMessage, provider: "sparky0", model: "DeepSeek-V4.1-Flash-1017", timestamp: Date.now() });
const unreachable = validateRpcCompletion({ agentEnd: {}, messages: [terminal("Connection error.: connect ECONNREFUSED 192.168.50.160:8888")] });
assert.equal(unreachable.termination.code, "provider_error", "the termination code is unchanged");
assert.equal(unreachable.termination.message, "model request to sparky0/DeepSeek-V4.1-Flash-1017 failed (provider-unreachable): Connection error.: connect ECONNREFUSED 192.168.50.160:8888");
assert.deepEqual(unreachable.termination.providerFailure, { failureClass: "provider-unreachable", model: "sparky0/DeepSeek-V4.1-Flash-1017" });
assert.equal(errorFromValidation(unreachable).code, "SUBAGENT_PROVIDER_UNREACHABLE");
assert.equal(errorFromValidation(validateRpcCompletion({ agentEnd: {}, messages: [terminal("429 Too Many Requests")] })).code, "SUBAGENT_PROVIDER_LIMIT");
assert.equal(errorFromValidation(validateRpcCompletion({ agentEnd: {}, messages: [terminal("RingFailed")] })).code, "SUBAGENT_PROVIDER_ERROR");

console.log("provider failure tests passed");

"use strict";

/**
 * Classification of a failed model request, from the error message Pi records
 * on the terminal assistant message.
 *
 * - `provider-unreachable`: the endpoint could not be reached or dropped the
 *   connection (refused, DNS, timeout, a cut stream, 502/503/504). Waiting and
 *   retrying is the remedy.
 * - `provider-limit`: the provider refused on a rate, quota or usage limit.
 *   Waiting is the remedy, but probing the endpoint proves nothing.
 * - `provider-error`: any other failure, such as a malformed request or a model
 *   error. Retrying the same work may not help.
 */
const { SECRET_PATTERNS } = require("./privacy-guard-scan");

const PROVIDER_FAILURE_CLASSES = Object.freeze(["provider-unreachable", "provider-limit", "provider-error"]);
const MAX_MESSAGE_CHARS = 400;

const LIMIT_PATTERN = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|insufficient_quota|quota exceeded|usage limit|out of budget|billing/i;
const UNREACHABLE_PATTERN = new RegExp([
  "(?<![a-z0-9_])(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_SOCKET)(?![a-z0-9_])",
  "connection.?(?:error|refused|reset|closed|lost)",
  "fetch failed",
  "network.?error",
  "socket hang up",
  "socket connection was closed",
  "other side closed",
  "^terminated",
  // A response stream the connection ended early, as Pi's own transient
  // stream-termination classifier names it (pi-ai utils/retry.ts).
  "stream ended (?:without|before)",
  "stream was interrupted",
  "stream disconnected before completion",
  "timed? ?out",
  "(?<![a-z0-9])(?:502|503|504)(?![a-z0-9])",
  "bad gateway",
  "service.?(?:is.?)?(?:temporarily.?)?unavailable",
  "gateway.?time-?out",
].join("|"), "i");

const REDACTIONS = SECRET_PATTERNS.filter((spec) => spec.severity === "high").map((spec) => new RegExp(spec.re.source, spec.re.flags.includes("g") ? spec.re.flags : `${spec.re.flags}g`));

/** The provider's message on one line, bounded, with credential-like text removed. */
function providerFailureMessage(text) {
  let message = String(text || "").replace(/\s+/g, " ").trim();
  for (const pattern of REDACTIONS) message = message.replace(pattern, "[redacted]");
  return message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS - 1)}…` : message;
}

function classifyProviderFailure(text) {
  const message = String(text || "");
  if (LIMIT_PATTERN.test(message)) return "provider-limit";
  if (UNREACHABLE_PATTERN.test(message)) return "provider-unreachable";
  return "provider-error";
}

module.exports = { PROVIDER_FAILURE_CLASSES, classifyProviderFailure, providerFailureMessage };

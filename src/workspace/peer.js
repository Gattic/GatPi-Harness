"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { check, directory, fields, hostId, publicKey, read, load, workspace } = require("./registry");
const { query, execute, safe, validate } = require("./query");
const { relation } = require("./resolve");

const WORKSPACE_VERSION = 2;
function bytes(kind, body) { return Buffer.from(`gatpi-workspace/${WORKSPACE_VERSION}/${kind}\n${JSON.stringify(body)}`); }
function sign(kind, body) {
  const { secret } = read("identity.json");
  return { body, signature: crypto.sign(null, bytes(kind, body), secret).toString("base64url") };
}
function authenticate(kind, key, frame) {
  fields(frame, ["body", "signature"]);
  check(crypto.verify(null, bytes(kind, frame.body), publicKey(key), Buffer.from(frame.signature, "base64url")), "Peer identity mismatch");
  return frame.body;
}
function audit(peer, op, result, start) {
  const file = path.join(directory(), "requests.jsonl");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  check(!stat || stat.isFile());
  if (stat?.size > 512 * 1024) fs.renameSync(file, `${file}.1`);
  const decision = ["complete", "denied", "partial", "stale", "unavailable", "not-run"].includes(result.status) ? result.status : "invalid";
  // Count only returned projections, never raw provider output, terms or topic keys.
  const counts = {};
  for (const field of ["items", "paths", "scanned", "sessions", "tests"]) {
    counts[field] = Array.isArray(result[field]) ? Math.min(result[field].length, 65536) : 0;
  }
  fs.appendFileSync(file, `${JSON.stringify({ time: start, peer, op, decision, ms: Date.now() - start, counts })}\n`, { mode: 0o600 });
}
function hello(version) {
  check(version === WORKSPACE_VERSION);
  return sign("hello", { host: load().host, nonce: crypto.randomBytes(32).toString("hex"), version, operations: ["inventory", "presence", "search", "graph", "scan", "recall"] });
}
function authorize(config, peer, request) {
  fields(request, ["from", "to", "workspace", "audience", "project", "op", "query", "mode", "limit", "files", "library", "dependency", "branch", "sourceVersion", "permissions", "topicHashes"]);
  check(Array.isArray(request.permissions) && request.permissions.every(p => typeof p === "string"));
  validate(request);
  safe(request);
  const source = peer.checkouts.find(c => c.id === request.from);
  const binding = config.local.find(c => c.id === request.to);
  check(source && binding && source.project === request.audience && binding.project === request.project);
  const route = peer.routes.find(r => r.there === source.id && r.here === binding.id);
  check(route && route.receive.includes(request.op));
  const w = workspace(config, source, request.workspace);
  check(w.projects.includes(binding.project));
  const link = relation(w, source.project, binding.project);
  check(link);
  if (request.dependency) {
    fields(request.dependency, ["package", "subpath", "kind", "match", "requested", "resolved", "commit", "location"]);
    check(link.kind === "dependencies" && request.dependency.package === config.catalog.projects.find(p => p.id === binding.project).package);
  }
  if (request.library) {
    fields(request.library, ["head", "dirty", "version"]);
    check(link.kind === "consumers");
  }
  return { binding, link, allowed: route.receive };
}
async function answer(greeting, frame, signal) {
  const started = Date.now();
  const config = load();
  const { nonce, host } = greeting.body;
  const peer = config.peers.find(p => hostId(p.publicKey) === frame?.body?.host);
  if (!peer) { audit("unknown", "unknown", { status: "denied" }, started); throw new Error("Unpaired peer"); }
  const peerId = hostId(peer.publicKey);
  let operation = "unknown";
  let result = { status: "denied" };
  try {
    const body = authenticate("request", peer.publicKey, frame);
    check(body.nonce === nonce && body.toHost === host && host === config.host);
    const { binding, link, allowed } = authorize(config, peer, body.request);
    operation = body.request.op;
    const reply = await execute(config, binding.authority, binding, link, body.request, allowed, signal);
    safe(reply);
    check(load().revision === config.revision);
    result = reply;
  } catch (error) {
    if (signal.aborted) throw error;
    // No exception detail, local paths or provider output crosses the policy boundary.
    if (operation !== "unknown") result = { status: "unavailable" };
  } finally { audit(peerId, operation, result, started); }
  return sign("response", { nonce, result });
}
async function fetchPeer(peer, request, signal) {
  const start = Date.now();
  const config = load();
  const { fleet } = read("runtime.json");
  check(path.isAbsolute(fleet));
  const { workspaceClient } = await import(pathToFileURL(fleet).href);
  const remote = hostId(peer.publicKey);
  let nonce;
  let result = { status: "unavailable" };
  try {
    const frame = await workspaceClient(peer.alias, request.op, greeting => {
      const body = authenticate("hello", peer.publicKey, greeting);
      check(body.host === remote && body.version === WORKSPACE_VERSION && /^[a-f0-9]{64}$/.test(body.nonce));
      check(load().revision === config.revision);
      nonce = body.nonce;
      return sign("request", { nonce, host: config.host, toHost: remote, request });
    }, signal);
    const reply = authenticate("response", peer.publicKey, frame);
    check(nonce && reply.nonce === nonce && load().revision === config.revision);
    safe(reply.result);
    check(reply.result && typeof reply.result.status === "string");
    result = reply.result;
    return result;
  } finally { audit(remote, request.op, result, start); }
}
function presence(cwd, signal) {
  return query(cwd, "presence", { targets: "copies", workspace: process.env.GATPI_WORKSPACE }, { signal });
}
module.exports = { hello, answer, fetchPeer, presence };

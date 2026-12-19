"use strict";

const { sha256 } = require("../code-context-revision");
const { check, load, verify, active, workspace } = require("./registry");
const { resolve, describe, compare, snapshot, visibleChange } = require("./resolve");
const { evidence, publicEntry } = require("./npm");
const providers = require("./providers");
const { scanMemoryContent } = require("../memory-content-scanner");

const statuses = ["complete", "partial", "stale", "denied", "unavailable", "not-run"];
function safe(value) {
  const text = JSON.stringify(value);
  check(Buffer.byteLength(text) <= 65536 && !/\\u00(?:0[0-8bcef]|1[\da-f])|\\u007f/i.test(text) && !scanMemoryContent(text, { maxChars: 65536 }).findings.length, "Unsafe workspace payload");
}
function validTopicHashes(keys) {
  return Array.isArray(keys) && keys.length <= 50 && keys.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key));
}
function validate(request) {
  check(["inventory", "presence", "search", "graph", "scan", "recall"].includes(request.op));
  check(Number.isInteger(request.limit) && request.limit > 0 && request.limit <= 50);
  if (["search", "graph", "recall"].includes(request.op)) {
    check(typeof request.query === "string" && request.query.trim() && request.query.length <= 256 && !/[\x00-\x1f]/.test(request.query));
    if (request.op === "graph") check(!request.query.startsWith("-"));
  }
  check(["identifier", "fixed", "regex"].includes(request.mode));
  if (request.topicHashes !== undefined) check(request.op === "recall" && validTopicHashes(request.topicHashes));
  if (request.files !== undefined) check(request.op === "scan" && Array.isArray(request.files) && request.files.length <= 80 && request.files.every(f => typeof f === "string" && f.length <= 500));
}
function bounded(row) {
  const size = () => Buffer.byteLength(JSON.stringify(row));
  for (const key of ["otherTopics", "items", "paths", "tests", "scanned"]) {
    if (!Array.isArray(row[key])) continue;
    while (size() > 7600 && row[key].length) {
      row[key].pop(); row.truncated = true;
      if (row.status === "complete") row.status = "partial";
    }
  }
  check(size() <= 8000);
  return row;
}
// This is the only execution path, including for the restricted Fleet relay.
async function execute(config, cwd, binding, link, request, allowed, signal) {
  validate(request);
  verify(cwd, binding);
  const ops = binding.ops.filter(o => allowed.includes(o) && (!request.permissions || request.permissions.includes(o)));
  if (!ops.includes("inventory") || !ops.includes(request.op)) return { status: "denied" };
  const w = workspace(config, binding, request.workspace);
  const before = snapshot(config, cwd, binding, w);
  const { paths, revision } = before;
  const local = describe(config, binding, before);
  let dep;
  if (link.kind === "consumers") dep = compare(evidence(before, link.edge, request.localSource), request.library);
  if (link.kind === "dependencies") dep = compare(request.dependency, local);
  const result = { snapshot: { ...revision }, version: local.version, dependency: dep, status: "complete", operations: ops, provider: "workspace", providerVersion: 1 };
  if (!ops.includes("presence")) delete result.snapshot.branch;
  const scoped = { ...binding, ops };
  let response;
  switch (request.op) {
    case "presence": {
      const visible = [];
      for (const file of paths) {
        if (visibleChange(config, binding.root, file)) visible.push(file);
        if (visible.length > 100) break;
      }
      response = { paths: visible.slice(0, 100), ...require("./presence").observation(binding), truncated: visible.length > 100 };
      break;
    }
    case "search": response = await providers.lexical(config, scoped, request, signal, ops.includes("snippets")); break;
    case "graph": response = await providers.graphLookup(config, scoped, ops.includes("search") && link.kind === "consumers" ? dep : null, request, signal); break;
    case "scan": response = await providers.scan(config, scoped, before, request, signal); break;
    case "recall": response = require("./sharing").recall(scoped, { ...request, dependency: dep }, link); break;
  }
  if (response) {
    const { version, ...rest } = response;
    Object.assign(result, rest, { providerVersion: version || 1 });
  }
  signal.throwIfAborted();
  check(load().revision === config.revision, "Workspace changed");
  verify(cwd, binding);
  if (sha256(snapshot(config, cwd, binding, w)) !== sha256(before)) result.status = "stale";
  else if ((!revision.digest || result.truncated) && result.status === "complete") result.status = "partial";
  return bounded(result);
}
function sameHits(rows) {
  const hits = new Map();
  for (const row of rows) {
    if (!row.snapshot?.digest || row.status !== "complete") continue;
    for (const item of row.items || []) {
      if (!item.path) continue;
      const k = sha256([row.project, row.snapshot.head, row.snapshot.digest, row.provider, row.providerVersion, row.ruleset, item]);
      if (!hits.has(k)) hits.set(k, { path: item.path, range: item.range, locations: [] });
      hits.get(k).locations.push(row.key);
    }
  }
  return [...hits.values()].filter(group => group.locations.length > 1).slice(0, 12);
}
function overlaps(rows) {
  return rows.flatMap((a, i) => rows.slice(i + 1).flatMap(b => {
    if (!a.paths || !b.paths || a.project !== b.project) return [];
    const paths = a.paths.filter(p => b.paths.includes(p));
    return paths.length ? [{ copies: [a.key, b.key], paths: paths.slice(0, 10) }] : [];
  }));
}
async function query(cwd, op, input, options = {}) {
  check(!input.path && !input.scanAll && !input.config && !input.configs && !input.files && !input.paths, "Use a selector and filesByTarget, not paths, scanAll or config");
  check(op !== "recall" || input.shared === true, "Explicit shared=true required");
  const config = load();
  const plan = resolve(config, cwd, input);
  const { source, sourceState, w, rows } = plan;
  const sourceKey = `${config.host}:${source.id}`;
  const moved = (key, digest) => input.snapshots && Object.hasOwn(input.snapshots, key) && input.snapshots[key] !== digest;
  const sharing = op === "recall" && require("./sharing");
  const local = sharing && sharing.local(source, input.query);
  if (sharing && local.status !== "complete") return { local, complete: false, results: [], reason: "local-memory-disabled-or-invalid" };
  const publicationRevision = sharing && sha256(sharing.publications());
  if (input.filesByTarget) check(op === "scan" && Object.keys(input.filesByTarget).every(key => rows.some(row => row.item.key === key)), "Re-resolve files for this page");
  const base = { op, workspace: w.id, from: source.id, audience: source.project, limit: input.limit ?? 15, mode: input.mode || "fixed" };
  if (["graph", "search", "recall"].includes(op)) base.query = op === "graph" ? input.search : input.query;
  validate(base);
  const results = [];
  async function one(row, topicHashes) {
    const { item, peer, binding, link } = row;
    if (item.status) return item;
    if (!item.operations.includes(op)) return { ...item, status: "denied" };
    if (!row.signal) {
      const timeout = AbortSignal.timeout(op === "scan" ? 40000 : 18000);
      row.signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    }
    const signal = row.signal;
    const request = { ...base, to: binding.id, project: binding.project };
    if (input.filesByTarget) {
      if (!Object.hasOwn(input.filesByTarget, item.key)) return { ...item, status: "not-run", reason: "no-files-selected" };
      request.files = input.filesByTarget[item.key];
    }
    if (link.kind === "consumers") request.library = describe(config, source, sourceState);
    if (link.kind === "dependencies") request.dependency = item.dependency;
    if (op === "recall") {
      request.branch = sourceState.revision.branch;
      request.sourceVersion = describe(config, source, sourceState).version;
      if (rows.some(other => other !== row && other.item.project === item.project)) request.topicHashes = topicHashes || [];
    }
    try {
      signal.throwIfAborted();
      let response;
      if (peer) {
        request.permissions = item.operations;
        safe(request);
        response = await require("./peer").fetchPeer(peer, request, signal);
        safe(response);
      } else {
        request.localSource = source;
        response = await execute(config, cwd, binding, link, request, item.operations, signal);
      }
      signal.throwIfAborted();
      check(statuses.includes(response.status));
      if (sharing && (response.status === "complete" || response.status === "partial")) {
        check(Array.isArray(response.items));
        if (request.topicHashes?.length === 0) check(validTopicHashes(response.otherTopics));
      }
      const result = { ...item, ...response, key: item.key, project: item.project, host: item.host, checkout: item.checkout };
      if (request.topicHashes?.length !== 0) delete result.otherTopics;
      if (result.dependency) result.dependency.consumerSnapshot = link.kind === "consumers" ? result.snapshot?.digest : sourceState.revision.digest;
      if (result.dependency?.versionMismatch) result.assessment = "linked-version-conflict";
      else if (result.dependency?.match === "mismatch") result.assessment = "upgrade-risk-not-current-break";
      if (result.snapshot && moved(item.key, result.snapshot.digest)) result.status = "stale";
      return result;
    } catch (error) {
      return { ...item, status: "unavailable", reason: signal.aborted ? "cancelled-or-timeout" : error.code === "PROJECT_SCOPE_DENIED" ? "scope-denied" : "provider-or-peer-unavailable" };
    }
  }
  // A consumer import alone does not identify the export. Resolve the source
  // once and join only a unique, fresh export to matching package bindings.
  const needsExport = op === "graph" && rows.some(row => row.link?.kind === "consumers") && source.ops.includes("graph");
  const origin = needsExport && { key: sourceKey, project: source.project, host: config.host, checkout: source.id, operations: source.ops, relationship: "copies" };
  const existing = origin && rows.find(r => r.item.key === origin.key);
  if (origin && !existing) rows.push({ binding: source, item: origin, link: { kind: "copies" } });
  async function run(batch, topics) {
    const groups = Map.groupBy(batch, r => r.item.host);
    async function worker(queue) {
      while (queue.length) {
        const row = queue.shift();
        const index = rows.indexOf(row);
        const result = await one(row, topics?.get(row.item.key));
        if (topics && results[index].truncated) {
          result.truncated = true;
          if (result.status === "complete") result.status = "partial";
        }
        results[index] = result;
        if (!sharing && !row.peer && load().revision === config.revision) options.progress?.(result);
      }
    }
    await Promise.all([...groups.values()].flatMap(queue => [worker(queue), worker(queue)]));
  }
  await run(rows);
  if (sharing) {
    const topics = sharing.followups(results, base.query);
    if (topics.size) {
      check(load().revision === config.revision && active(config, cwd).id === source.id, "Authorization changed; resolve again");
      await run(rows.filter(row => topics.has(row.item.key)), topics);
    }
  }
  check(load().revision === config.revision && active(config, cwd).id === source.id, "Authorization changed; resolve again");
  for (const [i, row] of rows.entries()) {
    if (!row.peer && row.binding && results[i].snapshot) verify(cwd, row.binding);
  }
  if (moved(sourceKey, sourceState.revision.digest) || sha256(sourceState) !== sha256(snapshot(config, cwd, source, w))) {
    for (const result of results) if (result.snapshot) result.status = "stale";
  }
  const reply = { workspace: w.id, source: sourceKey, results, remaining: plan.remainder, remainingCount: plan.count, next: plan.next };
  if (origin) {
    const originRow = existing ? results[rows.indexOf(existing)] : results.pop();
    const definitions = originRow.items?.filter(i => i.evidence === "export") || [];
    const unique = originRow.status === "complete" && definitions.length === 1 && definitions[0].named;
    reply.exportLookup = { origin: origin.key, status: originRow.status, snapshot: originRow.snapshot, definitions, providerVersion: originRow.providerVersion };
    for (const row of results) {
      if (row.relationship !== "consumers" || !row.items?.some(i => i.evidence === "named-import")) continue;
      // An unindexed consumer still has current static import evidence. A stale
      // snapshot or a declaration/lock alone cannot establish a live binding.
      const current = row.snapshot?.digest && !row.truncated && (row.status === "complete" || (row.status === "partial" && row.reason === "missing-local-index"));
      const dep = row.dependency;
      if (unique && current && dep?.kind === "installed-link" && dep.match === "linked" && !dep.versionMismatch &&
          publicEntry(sourceState.npm, dep) === definitions[0].path) row.assessment = "matched-export-and-import";
      else row.assessment ||= "candidate-import";
    }
  }
  if (sharing) {
    check(sha256(sharing.publications()) === publicationRevision, "Publications changed; refresh");
    reply.local = local;
    sharing.combine(reply, Boolean(input.after || plan.count));
  }
  else if (op === "presence") reply.overlaps = overlaps(results);
  else reply.identical = sameHits(results);
  reply.complete = !reply.remaining.length && !(sharing && input.after) && results.every(r => r.status === "complete") && (!origin || reply.exportLookup.status === "complete");
  return reply;
}
module.exports = { query, execute, validate, safe };

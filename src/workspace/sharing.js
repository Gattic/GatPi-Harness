"use strict";

const { workspaceMemory } = require("../integration-boundary");
const { sha256 } = require("../code-context-revision");
const { check, fields, id, unique, active, load, locked, read, write, workspace } = require("./registry");
const { relation } = require("./resolve");
const { scanMemoryContent } = require("../memory-content-scanner");

const publications = () => read("publications.json", []);
function review(cwd, command, input, apply) {
  return locked(() => {
    const config = load();
    const owner = active(config, cwd);
    fields(input, ["workspace", "entry", "topic", "audience", "version", "branch"]);
    const w = workspace(config, owner, input.workspace);
    const current = publications();
    const key = sha256([config.host, owner.id, owner.identity, owner.project, w.id, id(input.entry)]);
    const previous = current.find(p => p.key === key);
    const next = current.filter(p => p.key !== key);
    let entry;
    let publication;
    if (command === "publish") {
      check(owner.ops.includes("recall"), "Sharing disabled for this owner");
      const service = workspaceMemory(owner.root);
      const candidates = service.publicationCandidates();
      entry = candidates.entries.find(e => e.id === input.entry);
      check(service.store?.writeEnabled && entry, `Entry ineligible or posture disabled (${candidates.outcome})`);
      const audience = unique(input.audience, x => id(x));
      check(audience.length && audience.every(p => w.projects.includes(p) && ["copies", "consumers"].includes(relation(w, owner.project, p)?.kind)), "Only the owner and named direct consumers can receive this fact");
      if (input.version !== undefined) check(typeof input.version === "string" && /^\d+(?:\.\d+\.\d+)?$/.test(input.version), "Use a major or exact version");
      if (input.branch !== undefined) check(typeof input.branch === "string" && /^[\w./-]{1,120}$/.test(input.branch));
      publication = { key, owner: owner.identity, project: owner.project, checkout: owner.id, workspace: w.id, entry: entry.id, hash: sha256(entry), topic: id(input.topic), audience, version: input.version, branch: input.branch };
      next.push(publication);
    } else check(command === "withdraw" && previous, "Unknown publication");
    const digest = sha256(JSON.parse(JSON.stringify({ command, previous, publication, revision: config.revision })));
    if (apply) { check(digest === apply, "Publication changed; review again"); write("publications.json", next); }
    return { command, entry, previous, publication, digest, applied: Boolean(apply), notice: "Withdrawal prevents future reads; it cannot erase previously seen or adopted facts." };
  });
}
function applies(policy, request) {
  const installed = request.audience === policy.project ? request.sourceVersion
    : request.dependency?.versionMismatch ? undefined : request.dependency?.resolved;
  return (!policy.branch || policy.branch === request.branch) && (!policy.version || Boolean(installed && (policy.version === installed || policy.version === installed.split(".")[0])));
}
function topicKey(project, query, topic) { return sha256([project, query, topic]); }
function recall(owner, request, link) {
  if (link.kind === "consumers") return { status: "denied", items: [] };
  const candidates = workspaceMemory(owner.root).publicationCandidates();
  if (candidates.outcome !== "ready") return { status: "unavailable", reason: candidates.outcome, items: [] };
  const eligible = [];
  const matches = new Set();
  const terms = request.query.toLowerCase().split(/\s+/);
  for (const policy of publications()) {
    if (policy.workspace !== request.workspace || policy.owner !== owner.identity || policy.project !== owner.project || policy.checkout !== owner.id || !policy.audience.includes(request.audience) || !applies(policy, request)) continue;
    const entry = candidates.entries.find(e => e.id === policy.entry);
    if (!entry || sha256(entry) !== policy.hash) continue;
    const text = `${entry.title} ${entry.content} ${policy.topic}`.toLowerCase();
    const matched = terms.every(term => text.includes(term));
    const key = topicKey(owner.project, request.query, policy.topic);
    if (matched) matches.add(key);
    eligible.push({ key, matched, entry, policy });
  }
  // Only the configured audience's eligible topics participate. Never send an
  // unrelated fact body or pass one owner's text to another owner as a query.
  const selected = new Set([...matches, ...(request.topicHashes || [])]);
  const related = eligible.filter(row => selected.has(row.key));
  const items = related.sort((a, b) => Number(b.matched) - Number(a.matched)).slice(0, request.limit).map(({ entry, policy }) => ({
    ...entry, hash: policy.hash, topic: policy.topic, version: policy.version, branch: policy.branch,
    why: link.kind === "copies" ? "same project" : "named consumer", evidence: "owner-reviewed, not locally verified",
  }));
  const result = { provider: "publication", status: "complete", items, truncated: related.length > request.limit };
  if (request.topicHashes?.length === 0) {
    const others = [...new Set(eligible.map(row => row.key).filter(key => !matches.has(key)))];
    result.otherTopics = others.slice(0, 50);
    result.truncated ||= others.length > 50;
  }
  return result;
}
function followups(rows, query) {
  const matched = new Set();
  for (const row of rows) {
    if (row.status !== "complete" && row.status !== "partial") continue;
    for (const item of row.items || []) matched.add(topicKey(row.project, query, item.topic));
  }
  const requests = new Map();
  for (const row of rows) {
    const { otherTopics } = row;
    delete row.otherTopics;
    if (!otherTopics || (row.status !== "complete" && row.status !== "partial")) continue;
    // Echo only keys this owner advertised, scoped to this project and query.
    const keys = otherTopics.filter(key => matched.has(key));
    if (keys.length) requests.set(row.key, keys);
  }
  return requests;
}
function local(source, query) {
  const adapter = workspaceMemory(source.root);
  if (!source.ops.includes("recall") || !adapter.enabled || adapter.publicationCandidates().outcome !== "ready") return { status: "unavailable", items: [] };
  const result = adapter.recall(query, { limit: 5 });
  return { status: "complete", items: result.items.map(({ id, title, content, verification }) => ({ id, title, content, verification })) };
}
function combine(reply, paged) {
  const groups = new Map();
  const incomplete = new Set(reply.results.filter(row => row.status !== "complete" || row.truncated).map(row => row.project));
  for (const row of reply.results) {
    if (row.status !== "complete" && row.status !== "partial") { delete row.items; continue; }
    for (const entry of row.items || []) {
      const { id: entryId, kind, title, content, verification, expiresAt, updatedAt } = entry;
      const ok = ["verified", "corroborated"].includes(verification) && (!expiresAt || Date.parse(expiresAt) > Date.now())
        && !scanMemoryContent(`${title}\n${content}`).findings.length && sha256({ id: entryId, kind, title, content, verification, expiresAt, updatedAt }) === entry.hash;
      check(ok, "Invalid fact projection");
      const key = `${row.project}:${entry.topic}`;
      if (!groups.has(key)) groups.set(key, { project: row.project, variants: new Map() });
      const { variants } = groups.get(key);
      const hash = sha256(content.trim());
      if (!variants.has(hash)) variants.set(hash, []);
      variants.get(hash).push({ origin: row.key, id: entryId });
    }
  }
  reply.shared = [...groups].map(([topic, { project, variants }]) => {
    const covered = !paged && !incomplete.has(project);
    return { topic, coverage: covered ? "complete" : "incomplete", reviewRequired: !covered || variants.size > 1, claims: [...variants.values()] };
  });
}
module.exports = { review, recall, local, followups, combine, publications };

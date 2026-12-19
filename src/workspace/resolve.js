"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { sha256, readChangeSet, runGit } = require("../code-context-revision");
const { npmState, evidence } = require("./npm");
const { check, active, workspace, hostId, verify, contains } = require("./registry");

function snapshot(config, cwd, binding, w) {
  const { root } = binding;
  const npm = npmState(config, cwd, binding, w);
  const changes = readChangeSet(root);
  const branch = runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  // A porcelain XY pair alone cannot distinguish two different staged blobs.
  const index = changes.available && runGit(root, ["ls-files", "--stage", "-z", "--", "."]);
  const complete = Boolean(index?.ok && changes.changes.every(c => c.path && c.kind !== "malformed" && c.contentHash !== "directory" && (c.contentHash !== "missing" || c.kind === "deleted")));
  const revision = {
    head: changes.head, branch: branch.ok ? branch.stdout.trim() : null,
    dirty: complete ? changes.dirty : null,
    digest: complete ? sha256([changes.head, changes.statusFingerprint, index.stdout, npm]) : null,
  };
  return { revision, paths: changes.changedPaths, npm };
}
function relation(w, from, to) {
  if (from === to) return { kind: "copies" };
  const forward = w.edges.find(e => e.from === from && e.to === to);
  if (forward) return { kind: "dependencies", edge: forward };
  const reverse = w.edges.find(e => e.to === from && e.from === to);
  if (reverse) return { kind: "consumers", edge: reverse };
  return null;
}
function packageInfo(config, project) { return config.catalog.projects.find(p => p.id === project); }
function compare(info, library) {
  if (!info) return info;
  if (info.match === "linked") {
    // Physical selection and agreement with the consumer's lock are separate evidence.
    if (info.resolved && library.version && info.resolved !== library.version) {
      return { ...info, checkoutVersion: library.version, versionMismatch: true };
    }
    return info.kind === "installed-link" ? { ...info, resolved: library.version } : info;
  }
  let match = info.match;
  if (info.commit && library.head) match = info.commit === library.head && library.dirty === false ? "commit" : "mismatch";
  else if (info.resolved && library.version) match = info.resolved === library.version ? "candidate" : "mismatch";
  return { ...info, match };
}
function describe(config, binding, state) {
  const { revision, npm } = state;
  return { head: revision.head, dirty: revision.dirty, version: npm.name === packageInfo(config, binding.project).package ? npm.version : undefined };
}
function resolve(config, cwd, input) {
  check(input.path === undefined, "Choose path or targets, not both");
  const source = active(config, cwd);
  const w = workspace(config, source, input.workspace);
  const sourceState = snapshot(config, cwd, source, w);
  const selectors = Array.isArray(input.targets) ? input.targets : [input.targets || "self"];
  check(selectors.length && selectors.length <= 128 && selectors.every(x => typeof x === "string"));
  const choices = [];
  const seen = new Set();
  const add = (binding, peer) => {
    if (!w.projects.includes(binding.project)) return;
    const link = relation(w, source.project, binding.project);
    if (!link) return;
    const host = peer ? hostId(peer.publicKey) : config.host;
    const key = `${host}:${binding.id}`;
    const self = !peer && binding.id === source.id;
    if (!selectors.includes(link.kind) && !selectors.includes(key) && !(self && selectors.includes("self"))) return;
    seen.add(key); seen.add(binding.project);
    const route = peer?.routes.find(r => r.here === source.id && r.there === binding.id);
    const ops = peer ? route?.send || [] : binding.ops;
    const item = { key, project: binding.project, host, checkout: binding.id, label: binding.label, relationship: link.kind, operations: ops };
    try {
      check(ops.includes("inventory"));
      if (!peer) verify(cwd, binding);
      if (link.kind === "dependencies") item.dependency = evidence(sourceState, link.edge, peer ? null : binding);
      choices.push({ binding, peer, item, link });
    } catch { choices.push({ item: { ...item, status: "denied" } }); }
  };
  config.local.forEach(b => add(b));
  for (const peer of config.peers) peer.checkouts.forEach(b => add(b, peer));
  for (const selector of selectors) check(["dependencies", "consumers", "copies", "self"].includes(selector) || seen.has(selector) && selector.includes(":"), "Unknown or unrelated checkout; resolve again");
  for (const project of w.projects) {
    const link = relation(w, source.project, project);
    if (!seen.has(project) && link && selectors.includes(link.kind)) choices.push({ item: { key: `unbound:${project}`, project, relationship: link.kind, status: "unavailable" } });
  }
  const selected = choices.filter(c => c.item.relationship === "dependencies");
  for (const c of selected) {
    const copies = selected.filter(other => other.item.project === c.item.project);
    if (copies.length < 2 || selectors.includes(c.item.key)) continue;
    const linked = copies.filter(other => other.item.dependency?.match === "linked");
    if (linked.length === 1 && linked[0] === c) continue;
    c.item.status = "not-run";
    c.item.reason = linked.length === 1 ? "preferred-local-link" : "select-explicit-copy";
  }
  const page = sha256([config.revision, source.id, w.id, selectors, choices.map(c => c.item.key)]);
  const offset = input.after ? choices.findIndex(c => `${page}:${c.item.key}` === input.after) + 1 : 0;
  check(!input.after || offset > 0, "Stale selection; resolve again");
  const rows = choices.slice(offset, offset + 8);
  const pending = choices.slice(offset + rows.length);
  const remainder = pending.slice(0, 8).map(c => c.item.key);
  return { source, sourceState, w, rows, remainder, count: pending.length, next: remainder.length ? `${page}:${rows.at(-1).item.key}` : undefined };
}
function nestedRoot(config, dir) {
  return config.local.some(binding => binding.root === dir) || fs.existsSync(path.join(dir, ".git"));
}
function visibleChange(config, root, file) {
  // Deleted files still participate in overlap. Check each surviving ancestor
  // without following a redirected path or entering a separate binding.
  let dir = root;
  for (const part of file.split("/")) {
    if (!part || part.startsWith(".") || part === "node_modules" || /[\x00-\x1f\\:]/.test(part)) return false;
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || nestedRoot(config, dir)) return false;
  }
  return true;
}
function safeFile(root, file, config) {
  check(typeof file === "string" && file.length > 0 && file.length <= 500 && !path.isAbsolute(file) && !file.startsWith("-") && !/[\x00-\x1f\\:]/.test(file));
  const parts = file.split("/");
  let dir = root;
  for (const part of parts) {
    check(part && !part.startsWith(".") && part !== "node_modules");
    dir = path.join(dir, part);
    check(!fs.lstatSync(dir).isSymbolicLink() && !nestedRoot(config, dir));
  }
  check(contains(root, dir) && fs.statSync(dir).isFile());
  return dir;
}
module.exports = { snapshot, relation, describe, compare, resolve, nestedRoot, visibleChange, safeFile };

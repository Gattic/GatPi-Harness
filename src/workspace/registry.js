"use strict";

// Operator-owned configuration, never discovered by walking a checkout.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { assertProjectScope, projectScope } = require("../project-scope");
const { sha256, runGit } = require("../code-context-revision");

const operations = ["inventory", "presence", "search", "graph", "scan", "snippets", "recall"];
const directory = () => path.join(os.homedir(), ".config", "gatpi-workspace");
function check(condition, message = "Invalid workspace request") {
  if (!condition) throw new Error(message);
}
function fields(object, names) {
  check(object && Object.getPrototypeOf(object) === Object.prototype && Object.keys(object).every(k => names.includes(k)), `Expected fields: ${names.join(", ")}`);
}
function id(value) {
  check(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value), "Invalid opaque ID");
  return value;
}
function label(value) {
  check(typeof value === "string" && /^[\p{L}\p{N} _.-]{1,80}$/u.test(value), "Invalid display name");
  return value;
}
function unique(rows, key = x => x, max = 128) {
  check(Array.isArray(rows) && rows.length <= max && new Set(rows.map(key)).size === rows.length, "Missing, duplicate or excessive entries");
  return rows;
}
function read(name, missing) {
  const file = path.join(directory(), name);
  try {
    const st = fs.lstatSync(file);
    check(st.isFile() && st.size <= 1024 * 1024 && (process.platform === "win32" || !(st.mode & 0o077)), "Unsafe workspace state");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) { if (e.code === "ENOENT" && missing !== undefined) return missing; throw e; }
}
function write(name, value) {
  const file = path.join(directory(), name);
  const tmp = `${file}.${crypto.randomUUID()}`;
  const json = JSON.stringify(value, null, 2);
  check(Buffer.byteLength(json) <= 1024 * 1024, "Workspace state too large");
  fs.writeFileSync(tmp, json, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
function locked(fn) {
  const dir = directory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  check(st.isDirectory() && (process.platform === "win32" || !(st.mode & 0o077)), "Unsafe workspace directory");
  const lock = path.join(dir, "operator.lock");
  fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try { return fn(); } finally { fs.unlinkSync(lock); }
}
function publicKey(key) {
  check(typeof key === "string" && /^[\w-]{59}$/.test(key), "Expected Ed25519 public key");
  const value = crypto.createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" });
  check(value.asymmetricKeyType === "ed25519" && value.export({ format: "der", type: "spki" }).toString("base64url") === key);
  return value;
}
function hostId(key) { publicKey(key); return sha256(key).slice(0, 24); }
function init() {
  return locked(() => {
    if (!read("identity.json", null)) {
      const pair = crypto.generateKeyPairSync("ed25519");
      const pub = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
      write("identity.json", { host: hostId(pub), publicKey: pub, secret: pair.privateKey.export({ format: "pem", type: "pkcs8" }) });
    }
    const { host, publicKey: key } = read("identity.json");
    return { host, publicKey: key };
  });
}
function validateCatalog(catalog) {
  fields(catalog, ["projects", "workspaces"]);
  const ids = unique(catalog.projects, p => id(p.id)).map(p => {
    fields(p, ["id", "name", "package"]); label(p.name);
    if (p.package !== undefined) check(typeof p.package === "string" && /^(?:@[\w-]+\/)?[\w-][\w.-]{0,120}$/.test(p.package));
    return p.id;
  });
  for (const w of unique(catalog.workspaces, x => id(x.id))) {
    fields(w, ["id", "name", "projects", "edges"]); label(w.name);
    check(unique(w.projects).every(p => ids.includes(p)));
    for (const e of unique(w.edges, x => `${x.from}:${x.to}`)) {
      fields(e, ["from", "to", "subpath"]);
      check(e.from !== e.to && w.projects.includes(e.from) && w.projects.includes(e.to));
      if (e.subpath !== undefined) check(typeof e.subpath === "string" && /^[\w-]+(?:\/[\w-]+)*$/.test(e.subpath));
    }
  }
  return ids;
}
function fingerprint(root) {
  const st = fs.statSync(root, { bigint: true });
  check(st.isDirectory() && fs.realpathSync(root) === root, "Reconfirm moved or redirected checkout");
  return sha256([root, String(st.dev), String(st.ino), String(st.birthtimeNs)]);
}
function verify(cwd, binding) {
  assertProjectScope(cwd, binding.root, { label: "workspace" });
  check(binding.identity === fingerprint(binding.root), "Checkout replaced; confirm binding again");
}
function allowed(ops) { check(unique(ops).every(op => operations.includes(op)), "Unknown operation"); return ops; }
function configure(cwd, input, apply, importing = false) {
  return locked(() => {
    const { host } = read("identity.json");
    const previous = read("workspace.json", { catalog: { projects: [], workspaces: [] }, local: [], peers: [] });
    const plan = importing ? { ...previous, catalog: input } : input;
    fields(plan, ["catalog", "local", "peers"]);
    const ids = validateCatalog(plan.catalog);
    const target = row => { check(ids.includes(row.project)); label(row.label); return id(row.id); };
    const local = unique(plan.local, target).map(row => {
      if (importing) return row;
      fields(row, ["id", "project", "label", "root", "ops", "rules"]);
      const root = fs.realpathSync(path.resolve(cwd, row.root));
      assertProjectScope(cwd, root, { label: "workspace setup" });
      const binding = { ...row, root, identity: fingerprint(root), authority: fs.realpathSync(cwd), ops: allowed(row.ops) };
      if (row.rules !== undefined) {
        check(typeof row.rules === "string" && /^[\w.-]+\.ya?ml$/.test(row.rules));
        const rule = path.join(root, row.rules);
        check(fs.lstatSync(rule).isFile());
        binding.ruleHash = sha256(fs.readFileSync(rule));
      }
      return binding;
    });
    unique(local, x => x.root);
    for (const peer of unique(plan.peers, x => hostId(x.publicKey), 32)) {
      fields(peer, ["publicKey", "alias", "checkouts", "routes"]);
      check(hostId(peer.publicKey) !== host && typeof peer.alias === "string" && /^[\w][\w.-]{0,100}$/.test(peer.alias));
      unique(peer.checkouts, target).forEach(c => fields(c, ["id", "project", "label"]));
      for (const route of unique(peer.routes, r => `${r.here}:${r.there}`)) {
        fields(route, ["here", "there", "send", "receive"]);
        check(local.some(c => c.id === route.here) && peer.checkouts.some(c => c.id === route.there));
        allowed(route.send); allowed(route.receive);
      }
    }
    unique(plan.peers, x => x.alias);
    const next = { ...plan, local };
    const digest = sha256({ host, previous, next });
    if (apply) { check(digest === apply, "Preview changed; review again"); write("workspace.json", next); }
    return { previous, next, digest, applied: Boolean(apply) };
  });
}
function suggestions(cwd) {
  return projectScope(cwd).paths.map(root => {
    const pkg = path.join(root, "package.json");
    const git = runGit(root, ["rev-parse", "--git-common-dir"]);
    const remote = runGit(root, ["config", "--get", "remote.origin.url"]);
    let name;
    if (fs.lstatSync(pkg, { throwIfNoEntry: false })?.isFile()) name = JSON.parse(fs.readFileSync(pkg, "utf8")).name;
    return { root, package: name, worktreeGroup: git.ok ? sha256(path.resolve(root, git.stdout.trim())) : undefined, originHint: remote.ok ? sha256(remote.stdout.trim()) : undefined };
  });
}
function editable(config) {
  const { catalog, local, peers } = config;
  return { catalog, local: local.map(({ id, project, label, root, ops, rules }) => ({ id, project, label, root, ops, rules })), peers };
}
function load() {
  const config = read("workspace.json");
  const { host } = read("identity.json");
  return { ...config, host, revision: sha256(config) };
}
function contains(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}
function active(config, cwd) {
  const here = fs.realpathSync(cwd);
  const source = config.local.filter(c => contains(c.root, here)).sort((a, b) => b.root.length - a.root.length)[0];
  check(source, "No workspace binding for this session");
  for (let dir = here; dir !== source.root; dir = path.dirname(dir)) {
    check(!fs.existsSync(path.join(dir, ".git")), "Register the nested checkout separately");
  }
  verify(cwd, source);
  return source;
}
function workspace(config, source, name) {
  const choices = config.catalog.workspaces.filter(w => w.projects.includes(source.project) && (!name || w.id === name));
  check(choices.length === 1, "Choose one workspace containing this checkout");
  return choices[0];
}
module.exports = { operations, editable, directory, check, fields, id, unique, read, write, locked, init, configure, suggestions, publicKey, hostId, load, contains, active, workspace, verify };

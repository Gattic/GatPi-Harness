"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { sha256 } = require("../code-context-revision");
const { projectScope } = require("../project-scope");
const { check, contains } = require("./registry");

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function manifest(root, file = "package.json") {
  const full = path.join(root, file);
  const info = stat(full);
  if (!info) return {};
  check(info.isFile() && info.size < 16 * 1024 * 1024, "Unsafe npm metadata");
  return JSON.parse(fs.readFileSync(full, "utf8"));
}
function version(v) { return typeof v === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(v) ? v : undefined; }

// Never follow an installation link to read another checkout. Only compare its
// destination with an independently verified binding. A redirected container
// shadows outer installations but supplies no evidence about its contents.
function installation(config, dir, pkg, location) {
  let current = dir;
  for (const part of ["node_modules", ...pkg.split("/")]) {
    current = path.join(current, part);
    const info = stat(current);
    if (!info) return undefined;
    if (info.isSymbolicLink() && current === path.join(dir, "node_modules", pkg)) {
      const link = fs.readlinkSync(current);
      // Collapsing `redirect/..` would assume that redirect is not itself
      // a link. Decline ambiguous spellings rather than walking the target.
      if (path.normalize(link) !== link) return { kind: "unverified-installation", location };
      return { kind: "installed-link", location, target: path.resolve(path.dirname(current), link) };
    }
    if (!info.isDirectory() || config.local.some(b => b.root === current) || stat(path.join(current, ".git"))) {
      return { kind: "unverified-installation", location };
    }
  }
  const data = manifest(current);
  return { kind: "installed-copy", location: `${location}/package.json`, version: data.name === pkg ? version(data.version) : undefined };
}

function lockedPackage(lock, dir, relative, pkg) {
  if (relative && !Object.hasOwn(lock.packages || {}, relative)) return;
  const nested = `${relative}/node_modules/${pkg}`;
  const key = lock.packages?.[nested] ? nested : `node_modules/${pkg}`;
  const entry = lock.packages?.[key] || lock.dependencies?.[pkg];
  if (!entry) return;
  const link = entry.link && typeof entry.resolved === "string" ? entry.resolved : undefined;
  return {
    location: `${relative ? "workspace/" : ""}package-lock.json#${key}`,
    target: link && path.resolve(dir, link),
    version: version(link && lock.packages?.[link]?.version) || version(entry.version),
    commit: /#([a-f0-9]{40,64})$/i.exec(entry.resolved || "")?.[1],
  };
}

// Read the evidence once per snapshot. The raw inputs stay local: they may
// contain absolute paths, registry URLs or credentials. Only evidence() below
// produces a projection for display or transport.
function npmState(config, cwd, binding, workspace) {
  const { root, project } = binding;
  const data = manifest(root);
  const dependencies = Object.create(null);
  for (const edge of workspace.edges) {
    if (edge.from !== project) continue;
    const pkg = config.catalog.projects.find(p => p.id === edge.to).package;
    if (!pkg) continue;
    const spec = data.dependencies?.[pkg] ?? data.devDependencies?.[pkg] ?? data.peerDependencies?.[pkg] ?? data.optionalDependencies?.[pkg];
    dependencies[edge.to] = { pkg, spec: typeof spec === "string" ? spec : "" };
  }
  const inputs = Object.values(dependencies);
  const locks = [];
  if (inputs.length) {
    const scope = projectScope(cwd);
    // The cwd is itself a scope root. That must neither hide a separately
    // approved workspace ancestor nor authorize a parent on its own.
    for (let dir = root; scope.roots.some(r => contains(r.path, dir)); dir = path.dirname(dir)) {
      const relative = path.relative(dir, root).split(path.sep).join("/");
      const lock = manifest(dir, "package-lock.json");
      let used = false;
      for (const input of inputs) {
        const { pkg } = input;
        input.installed ??= installation(config, dir, pkg, `${relative ? "workspace/" : ""}node_modules/${pkg}`);
        if (!input.locked) {
          input.locked = lockedPackage(lock, dir, relative, pkg);
          if (input.locked) used = true;
        }
      }
      if (used) locks.push(sha256(lock));
      if (stat(path.join(dir, ".git")) || path.dirname(dir) === dir) break;
    }
  }
  return { name: data.name, version: version(data.version), main: data.main, exports: data.exports, dependencies, locks };
}

function evidence(state, edge, library) {
  const input = state.npm.dependencies[edge.to];
  const base = { package: input?.pkg, subpath: edge.subpath, kind: "manual", location: "workspace", match: "unknown" };
  if (!input) return base;
  const { spec, installed, locked } = input;
  const declaredLink = spec.startsWith("file:") || spec.startsWith("workspace:");
  const requested = declaredLink ? spec.split(":")[0] : /^[0-9a-zA-Z~^><=.+*| -]{1,96}$/.test(spec) ? spec : undefined;
  const info = { ...base, requested };
  if (installed) {
    const result = { ...info, kind: installed.kind, location: installed.location, match: "candidate" };
    if (installed.kind === "installed-copy") {
      result.resolved = installed.version;
      if (library && locked?.version) result.lockedVersion = locked.version;
    } else if (installed.target && installed.target === library?.root) {
      result.match = "linked";
      if (locked?.target === installed.target) result.resolved = locked.version;
    }
    return result;
  }
  if (locked) {
    const kind = locked.target ? "locked-link" : locked.commit ? "git" : "registry";
    const match = locked.target ? (locked.target === library?.root ? "linked" : "candidate") : "unknown";
    return { ...info, kind, match, resolved: locked.version, commit: locked.commit, location: locked.location };
  }
  if (!spec) return base;
  return { ...info, location: "package.json", kind: declaredLink ? "declared-link" : "proposed", match: declaredLink ? "candidate" : "unknown" };
}

// Only direct, unconditional file entries are proof. Conditional exports,
// patterns and re-exports require further resolution and stay advisory.
function publicEntry(npm, dep) {
  if (npm.name !== dep.package) return;
  const key = dep.subpath ? `./${dep.subpath}` : ".";
  if (npm.exports !== undefined) {
    const entry = typeof npm.exports === "string" && key === "." ? npm.exports : npm.exports?.[key];
    if (typeof entry === "string" && entry.startsWith("./")) return entry.slice(2);
    return;
  }
  if (!dep.subpath && (npm.main === undefined || typeof npm.main === "string")) return (npm.main || "index.js").replace(/^\.\//, "");
}

module.exports = { manifest, npmState, evidence, publicEntry };

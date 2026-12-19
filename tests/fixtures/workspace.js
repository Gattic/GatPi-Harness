"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const registry = require("../../src/workspace/registry");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function put(root, file, data) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof data === "string" ? data : JSON.stringify(data));
}
const rules = `rules:
- id: fixture-numeric
  pattern: $FUNC(123)
  message: Synthetic fixture
  languages: [javascript]
  severity: WARNING
`;
function create(root, name) {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-b", "main");
  const lib = name === "money";
  const linked = name === "shop";
  put(root, ".gitignore", ".pi/\n.codegraph/\nnode_modules/\n");
  put(root, "package.json", { name, main: "./src/main.js", version: lib ? "2.0.0" : "1.0.0", dependencies: lib ? {} : { money: linked ? "file:../money" : "^1.0.0" } });
  if (!lib && !linked) put(root, "package-lock.json", { packages: { "node_modules/money": { version: "1.0.0" } } });
  put(root, "src/main.js", lib ? "export function roundTax(x) { return Math.round(x); }\n" : `import { roundTax as cents } from 'money';\ncents(123);\n`);
  put(root, "rules.yml", rules);
  git(root, "add", "."); git(root, "commit", "-m", "fixture");
  return root;
}
function projects(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workspaces-"));
  const prior = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
    Object.assign(process.env, prior);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.HOME = tmp;
  process.env.CODEGRAPH_TELEMETRY = "0";
  process.env.USERPROFILE = tmp;
  process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
  process.env.PI_PROJECT_MEMORY_POSTURE = "env";
  process.env.PI_PROJECT_MEMORY = "1";
  process.env.PI_PROJECT_MEMORY_STAGE = "M1";
  process.env.PI_PROJECT_MEMORY_WRITES = "1";
  process.env.PI_OBSIDIAN_VAULT = path.join(tmp, "vault");
  fs.mkdirSync(process.env.PI_OBSIDIAN_VAULT);
  const names = ["shop", "billing", "money"];
  const [shop, billing, money] = names.map(n => create(path.join(tmp, n), n));
  fs.mkdirSync(path.join(shop, "node_modules"));
  fs.symlinkSync(money, path.join(shop, "node_modules/money"), "junction");
  const catalog = { projects: names.map(n => ({ id: n, name: n, package: n })), workspaces: [{ id: "commerce", name: "Commerce", projects: names, edges: names.slice(0, 2).map(n => ({ from: n, to: "money" })) }] };
  const local = names.map(n => ({ id: n, project: n, label: n, root: path.join(tmp, n), ops: registry.operations, rules: "rules.yml" }));
  const input = { catalog, local, peers: [] };
  return { tmp, local, shop, billing, money, input };
}
function setup(t) {
  const fixture = projects(t);
  const { local, money, input } = fixture;
  const { host } = registry.init();
  function apply() {
    process.env.PI_HARNESS_PROJECT_DIRS = local.map(b => b.root).join(path.delimiter);
    const { digest } = registry.configure(money, input);
    registry.configure(money, input, digest);
  }
  apply();
  return { ...fixture, host, apply };
}
module.exports = { projects, setup, create, git, put };

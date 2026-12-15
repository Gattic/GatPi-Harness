"use strict";

// The harness as the @gattic/gatpi npm package carries it: the files
// package-files.json names, in a directory that is not a Git checkout, under
// node_modules, read-only, and without this deployment's own configuration.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { CAPABILITIES } = require("./helpers/capabilities");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package-files.json"), "utf8"));
const tmp = tmpFixture("pi-packaged-harness-");

// A session's own role and harness settings must not decide what a fresh machine sees.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PI_(ROLE|HARNESS|QUEUE|CODING_AGENT)/.test(key)));
env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");

/** Tracked and new files under the manifest's paths, the way the package assembler takes them from a commit. */
function shippedFiles() {
  const listed = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...manifest.files], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(listed.status, 0, listed.stderr);
  const excluded = (file) => manifest.exclude.some((entry) => file === entry || file.startsWith(`${entry}/`));
  return listed.stdout.split("\0").filter((file) => file && !excluded(file) && fs.existsSync(path.join(root, file)));
}

function packagedTree(name) {
  const tree = path.join(tmp, name, "node_modules", "@gattic", "gatpi", "harness");
  for (const file of shippedFiles()) {
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(tree, file));
  }
  return tree;
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
}

// --- The manifest names what exists, and nothing a running harness does not need.
for (const file of [...manifest.files, ...manifest.exclude]) assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
for (const file of manifest.files) assert.doesNotMatch(file, /^(tests|docs|patches|wiki|examples|types|config\/site)(\/|$)/, `${file} is not development or deployment material`);
for (const entry of manifest.exclude) assert.ok(manifest.files.some((file) => entry.startsWith(`${file}/`)), `${entry} is inside a shipped path`);

const tree = packagedTree("first");
assert.ok(!fs.existsSync(path.join(tree, "config", "site")), "the deployment's configuration is not shipped");
assert.ok(!fs.existsSync(path.join(tree, "extensions", "pi-queue")) && !fs.existsSync(path.join(tree, "src", "pi-queue")), "the request queue is not shipped");

// --- The shipped defaults name no model deployment and no account.
const { readHarnessEnvironment } = require(path.join(tree, "src", "harness-environment.js"));
const shipped = readHarnessEnvironment({ root: tree, env });
assert.equal(shipped.siteFile, undefined);
assert.deepEqual(Object.keys(shipped.values).filter((key) => /^PI_ROLE_MODEL_|^PI_ROLE_DELEGATE_MODEL$|^PI_QUEUE$/.test(key)), []);
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tree, "config", "multi-login.json"), "utf8")), { accounts: {}, priority: [], cooldownMinutes: 60 });

// What this deployment calls its models appears in no shipped file.
const site = readHarnessEnvironment({ root, env });
assert.ok(site.siteFile, "this checkout has a deployment configuration to compare with");
const deploymentModels = [...new Set(Object.entries(site.values).filter(([key]) => /^PI_ROLE_(MODEL_|DELEGATE_MODEL$)/.test(key)).map(([, value]) => value))];
assert.ok(deploymentModels.length > 0);
for (const file of filesUnder(tree)) {
  const text = fs.readFileSync(file, "utf8");
  for (const model of deploymentModels) assert.ok(!text.includes(model), `${path.relative(tree, file)} names the deployment's model ${model}`);
}

// --- Without a deployment, every role runs on the model it inherits.
const roles = spawnSync(process.execPath, ["-e", `
  const contracts = require(${JSON.stringify(path.join(tree, "src", "role-contracts.js"))});
  const profiles = contracts.DEFAULT_ROLE_CONTRACTS.map((role) => {
    const profile = contracts.selectRoleInferenceProfile(role.modelPolicy, { inheritedModel: "session/model", inheritedThinkingLevel: "medium", roleId: role.roleId });
    return [role.roleId, role.modelPolicy.preference, profile.selectedModel, profile.modelPolicySource];
  });
  console.log(JSON.stringify({ delegate: contracts.DEFAULT_DELEGATE_MODEL, profiles }));
`], { encoding: "utf8", env });
assert.equal(roles.status, 0, roles.stderr);
const { delegate, profiles } = JSON.parse(roles.stdout);
assert.equal(delegate, null);
assert.ok(profiles.length >= 20);
for (const [roleId, preference, model, source] of profiles) assert.deepEqual([preference, model, source], [null, "session/model", "inherit"], roleId);

// The same module in this checkout still takes the deployment's delegate model.
const checkout = spawnSync(process.execPath, ["-p", `require(${JSON.stringify(path.join(root, "src", "role-contracts.js"))}).DEFAULT_DELEGATE_MODEL`], { encoding: "utf8", env });
assert.equal(checkout.stdout.trim(), site.values.PI_ROLE_DELEGATE_MODEL);

// --- The settings installer works from a tree that is not a checkout, and a second version replaces the first.
const agentDir = env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
const settingsFile = path.join(agentDir, "settings.json");
const unrelated = path.join(tmp, "someone-elses-extension.ts");
fs.writeFileSync(unrelated, "export default function () {}\n");
const primary = { defaultProvider: "other", defaultModel: "chat" };
fs.writeFileSync(settingsFile, `${JSON.stringify({ ...primary, theme: "dark", extensions: [unrelated] })}\n`);
function install(harness, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(harness, "scripts", "install-project-extensions.mjs")], { encoding: "utf8", env: { ...env, PI_CODING_AGENT_DIR: agentDir, ...extraEnv } });
}
const entries = (harness) => [path.join(harness, "extensions", "00-harness-defaults", "index.ts"), path.join(harness, ".pi", "extensions"), path.join(harness, "extensions"), "-builtin:codemode", unrelated];
const settings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));

const first = install(tree);
assert.equal(first.status, 0, first.stderr);
assert.doesNotMatch(`${first.stdout}${first.stderr}`, /queue/i, "a harness without the request queue installs no queue client");
assert.deepEqual(settings().extensions, entries(tree));
assert.equal(settings().theme, "dark");

// Machine configuration belongs to the agent directory, not the replaced package.
fs.writeFileSync(path.join(agentDir, "delegate-model.json"), JSON.stringify({ provider: "worker", idPrefix: "local-" }));
fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { worker: { models: [{ id: "local-2" }] } } }));
const next = packagedTree("second");
assert.equal(install(next).status, 0);
assert.deepEqual(settings().extensions, entries(next), "the first version's entries are replaced, not kept beside the second's");
assert.equal(settings().defaultProvider, primary.defaultProvider);
assert.equal(settings().defaultModel, primary.defaultModel);
const installed = spawnSync(process.execPath, ["-p", `require(${JSON.stringify(path.join(next, "src", "role-contracts.js"))}).DEFAULT_DELEGATE_MODEL`], { encoding: "utf8", env });
assert.equal(installed.status, 0, installed.stderr);
assert.equal(installed.stdout.trim(), "local-2", "the new package resolves the user delegate before loading any extensions");

if (CAPABILITIES.symlinks) {
  // An installer names the harness by a link that follows the current version.
  const current = path.join(tmp, "current");
  fs.symlinkSync(tree, current, "dir");
  assert.equal(install(tree, { PI_HARNESS_ROOT: current }).status, 0);
  assert.deepEqual(settings().extensions, entries(current));
  fs.rmSync(current);
  fs.symlinkSync(next, current, "dir");
  const before = fs.readFileSync(settingsFile, "utf8");
  assert.equal(install(next, { PI_HARNESS_ROOT: current }).status, 0);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), before, "moving the link to the next version leaves the settings as they are");
  // The name must be one for this harness: the scripts act on their own tree.
  const wrong = install(tree, { PI_HARNESS_ROOT: current });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /PI_HARNESS_ROOT .* does not name this harness/);
} else {
  console.log("packaged harness link tests skipped (symbolic links are unavailable)");
}

// --- Pi loads the harness from a read-only tree and writes its record where the installer says.
const piRoot = requirePiPackageRoot("packaged harness load probes");
(async () => {
  if (piRoot) {
    const cli = path.join(piRoot, JSON.parse(fs.readFileSync(path.join(piRoot, "package.json"), "utf8")).bin.pi);
    const stateDir = path.join(tmp, "state");
    const work = path.join(tmp, "work");
    fs.mkdirSync(work);
    const before = filesUnder(tree);
    const lock = (mode) => { for (const entry of fs.readdirSync(tree, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), mode); fs.chmodSync(tree, mode); };
    if (CAPABILITIES.posixModes) lock(0o555);
    try {
      const { runRpcProbe, extensionSmokeEnv } = require(path.join(tree, "scripts", "extension-smoke-runner.js"));
      const probeEnv = extensionSmokeEnv({ ...env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: path.join(tmp, "probe-agent"), PI_HARNESS_STATE_DIR: stateDir }, path.join(tmp, "probe-traces"));
      for (const entry of ["extensions/00-harness-defaults/index.ts", "extensions/multi-login/index.ts", ".pi/extensions/reasoning-runtime/index.ts"]) {
        const result = await runRpcProbe(path.join(tree, entry), { command: process.execPath, commandArgsPrefix: [cli], cwd: work, env: probeEnv, timeoutMs: 60_000 });
        assert.ok(result.commandCount > 0, `${entry} registers its commands`);
      }
    } finally {
      if (CAPABILITIES.posixModes) lock(0o755);
    }
    assert.ok(fs.existsSync(path.join(stateDir, "harness-defaults", "posture.json")), "the posture record is in PI_HARNESS_STATE_DIR");
    assert.deepEqual(filesUnder(tree), before, "nothing was written into the packaged harness");
  }
  console.log("packaged harness tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

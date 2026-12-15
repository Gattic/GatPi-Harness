import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpFixture } from "./helpers/tmp-fixture.js";

// Guards the fleet update tooling's host layout. Every fleet host keeps the
// Gattic/GatPi fork at ~/GatPi and the harness at ~/GatPi-Harness; the payload
// defaults, the driver's guidance and config/pi-fork.env must all agree, and the
// payload preflight must find both checkouts under those defaults.

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const payload = fs.readFileSync(path.join(root, "scripts", "fleet-host-update.sh"), "utf8");
const driver = fs.readFileSync(path.join(root, "scripts", "update-fleet.sh"), "utf8");
const config = fs.readFileSync(path.join(root, "config", "pi-fork.env"), "utf8");

assert.match(
  payload,
  /^harness="\$\{HARNESS_DIR:-\$HOME\/GatPi-Harness\}"$/m,
  "payload must default the harness checkout to ~/GatPi-Harness",
);
assert.match(payload, /^pi_source="\$\{PI_DIR:-\$HOME\/GatPi\}"$/m, "payload must default the Pi fork checkout to ~/GatPi");
assert.doesNotMatch(payload, /\$\{PI_DIR:-\$HOME\/pi\}/, "payload must not default to the legacy ~/pi checkout");
assert.doesNotMatch(payload, /~\/pi\b/, "payload must not reference the legacy ~/pi checkout");

assert.doesNotMatch(driver, /~\/pi\b/, "driver must not reference the legacy ~/pi checkout");
assert.match(
  driver,
  /git -C \$PI_SOURCE_ROOT fetch --unshallow/,
  "driver's shallow-clone guidance must name the configured Pi checkout",
);
assert.match(
  driver,
  /^Host layout: [\s\S]*~\/GatPi-Harness[\s\S]*~\/GatPi/m,
  "driver help must document the host layout",
);

assert.match(config, /^PI_SOURCE_ROOT_DEFAULT="\.\.\/GatPi"$/m, "config must resolve the Pi checkout as ../GatPi");
assert.match(config, /^PI_FORK_URL="git@github\.com:Gattic\/GatPi\.git"$/m, "config must target the Gattic/GatPi fork");
assert.match(
  config,
  /^PI_HARNESS_URL="git@github\.com:Gattic\/GatPi-Harness\.git"$/m,
  "config must target the Gattic/GatPi-Harness repository",
);

// Everything above is text checks. The preflight below runs the payload with a POSIX shell, POSIX paths and
// a POSIX PATH: it is the script a Linux or macOS fleet host receives over ssh, and a Windows machine is not one.
if (process.platform === "win32") {
  console.log("fleet update script payload preflight skipped (the payload runs on POSIX fleet hosts)");
  process.exit(0);
}

function git(args, cwd, extra = []) {
  const result = spawnSync("git", [...extra, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(dir, bareRemote, upstreamRemote) {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "fixture"], dir, [
    "-c",
    "user.name=Fleet Test",
    "-c",
    "user.email=fleet@example.invalid",
  ]);
  git(["remote", "add", "origin", bareRemote], dir);
  git(["push", "-q", "origin", "main"], dir);
  if (upstreamRemote) git(["remote", "add", "upstream", upstreamRemote], dir);
  return git(["rev-parse", "HEAD"], dir);
}

const tmp = tmpFixture("fleet-update-paths-");
const home = path.join(tmp, "home");
const remotes = path.join(tmp, "remotes");
fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
for (const name of ["GatPi", "GatPi-Harness", "upstream"]) {
  git(["init", "-q", "--bare", path.join(remotes, `${name}.git`)], tmp);
}
const piHead = initRepo(
  path.join(home, "GatPi"),
  path.join(remotes, "GatPi.git"),
  path.join(remotes, "upstream.git"),
);
initRepo(path.join(home, "GatPi-Harness"), path.join(remotes, "GatPi-Harness.git"));
fs.writeFileSync(
  path.join(home, ".pi", "agent", "settings.json"),
  `${JSON.stringify({ extensions: [] }, null, 2)}\n`,
);

const script = [
  "export MODE=preflight",
  `export PI_PATCH_COMMIT=${piHead}`,
  `export PI_UPSTREAM_URL=${path.join(remotes, "upstream.git")}`,
  payload,
].join("\n");
const preflight = spawnSync("bash", ["-s"], {
  input: script,
  encoding: "utf8",
  env: {
    ...process.env,
    HOME: home,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  },
});
assert.equal(preflight.status, 0, `payload preflight failed:\n${preflight.stdout}\n${preflight.stderr}`);

const fields = new Map(
  preflight.stdout
    .split("\n")
    .filter((line) => line.includes("="))
    .map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
);
assert.equal(fields.get("PREFLIGHT_OK"), "yes", preflight.stdout);
assert.equal(fields.get("HARNESS_EXISTS"), "yes", "payload must find the harness at ~/GatPi-Harness");
assert.equal(fields.get("HARNESS_ORIGIN"), path.join(remotes, "GatPi-Harness.git"));
assert.equal(fields.get("PI_EXISTS"), "yes", "payload must find the Pi fork at ~/GatPi");
assert.equal(fields.get("PI_ORIGIN"), path.join(remotes, "GatPi.git"));
assert.equal(fields.get("PI_HEAD"), piHead);
assert.equal(fields.get("PI_UPSTREAM"), path.join(remotes, "upstream.git"));
assert.equal(fields.get("PI_PATCH_PRESENT"), "yes");

// The memory posture gate must take its expected values from the declaration:
// a gate pinned to one stage failed every host once the declared posture moved.
const postureStatusFunction = payload.match(/^posture_status\(\) \{\n[\s\S]*?\n\}$/m)?.[0];
assert.ok(postureStatusFunction, "payload must define posture_status()");
function postureStatus(postureRoot) {
  const result = spawnSync("bash", ["-c", `${postureStatusFunction}\nposture_status "$1"`, "posture-status", postureRoot], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function postureFixture(name, posture, postureModule) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "memory-posture.json"), `${JSON.stringify({ schemaVersion: 1, ...posture })}\n`);
  if (postureModule) {
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "project-memory-posture.js"), postureModule);
  } else {
    fs.symlinkSync(path.join(root, "src"), path.join(dir, "src"));
  }
  return dir;
}
assert.equal(postureStatus(root), "ok", "the repository's declared posture must pass the gate");
assert.equal(postureStatus(postureFixture("posture-m1", { stage: "M1", writes: true, autoSave: false })), "ok", "the gate must follow whichever stage is declared");
assert.equal(postureStatus(postureFixture("posture-invalid", { stage: "M9" })), "invalid:invalid-stage");
const ignoringModule = [
  `const real = require(${JSON.stringify(path.join(root, "src", "project-memory-posture.js"))});`,
  "module.exports = { ...real, applyProjectMemoryPosture: (env) => ({ env }) };",
].join("\n");
assert.equal(
  postureStatus(postureFixture("posture-ignored", { stage: "M5", autoSave: true }, ignoringModule)),
  "not-applied:PI_PROJECT_MEMORY_STAGE,PI_PROJECT_MEMORY_AUTO_SAVE",
  "the gate must fail when the declared posture does not outrank stale exports",
);

// A fresh host has none of the skill directories yet, and update mode runs under
// `set -euo pipefail`: counting them must not abort on a missing root.
const freshHostHelpers = ["count_matches", "expected_agents_mode"]
  .map((name) => {
    const helper = payload.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"))?.[0];
    assert.ok(helper, `payload must define ${name}()`);
    return helper;
  })
  .join("\n");
function freshHostShell(script, env = {}) {
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n${freshHostHelpers}\n${script}`], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, `payload helper failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}
const freshSkills = path.join(tmp, "fresh-skills");
fs.mkdirSync(path.join(freshSkills, "one"), { recursive: true });
fs.writeFileSync(path.join(freshSkills, "one", "SKILL.md"), "name: one\n");
fs.mkdirSync(path.join(freshSkills, "two"), { recursive: true });
fs.writeFileSync(path.join(freshSkills, "two", "SKILL.md"), "name: two\n");
const missingSkills = path.join(tmp, "missing-skills");
assert.equal(
  freshHostShell('count_matches "$ROOT" -mindepth 2 -maxdepth 2 -name SKILL.md', { ROOT: missingSkills }),
  "0",
  "a missing skill root counts as zero instead of failing under set -euo pipefail",
);
assert.equal(
  freshHostShell('count_matches "$ROOT" -mindepth 2 -maxdepth 2 -name SKILL.md', { ROOT: freshSkills }),
  "2",
  "an existing skill root still counts its skills",
);
assert.equal(freshHostShell('expected_agents_mode "$MODE"', { MODE: "absent" }), "644", "an absent AGENTS.md is created at 644");
assert.equal(freshHostShell('expected_agents_mode "$MODE"', { MODE: "600" }), "600", "an existing AGENTS.md keeps its mode");
assert.match(
  payload,
  /\[\[ "\$\(file_mode "\$dest"\)" == "\$\(expected_agents_mode "\$agents_mode_before"\)" \]\]/,
  "the update mode gate must accept the mode a fresh host receives",
);
assert.match(
  payload,
  /check agents_mode "\$\(file_mode "\$agent_dir\/AGENTS\.md"\)" "\$\(expected_agents_mode "\$AGENTS_MODE"\)"/,
  "verification must accept an absent pre-update AGENTS.md mode",
);

// Host selection runs the real driver from a copy outside any Git checkout: a run
// that gets past host selection stops at the first repository check, before it
// writes evidence or contacts a host. The no-hosts check once ran before the
// options were parsed, so --hosts (and --help) failed without PI_FLEET_HOSTS.
const driverCopy = path.join(tmp, "driver");
for (const file of ["scripts/update-fleet.sh", "scripts/fleet-host-update.sh", "config/pi-fork.env"]) {
  fs.mkdirSync(path.dirname(path.join(driverCopy, file)), { recursive: true });
  fs.copyFileSync(path.join(root, file), path.join(driverCopy, file));
}
function runDriver(args, fleetHosts) {
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: tmp };
  delete env.PI_FLEET_HOSTS;
  if (fleetHosts !== undefined) env.PI_FLEET_HOSTS = fleetHosts;
  return spawnSync("bash", [path.join(driverCopy, "scripts", "update-fleet.sh"), ...args], { encoding: "utf8", env });
}
const pastHostSelection = `ERROR: pi-harness is not a Git checkout: ${fs.realpathSync(driverCopy)}\n`;
for (const [args, fleetHosts, why] of [
  [["--hosts", "host-a host-b"], undefined, "--hosts alone names the hosts"],
  [["--preflight-only", "--hosts", "host-a"], undefined, "--hosts is read after other options"],
  [[], "host-a", "PI_FLEET_HOSTS alone names the hosts"],
  [["--hosts", "host-b"], "host-a", "--hosts and PI_FLEET_HOSTS may be given together"],
]) {
  const run = runDriver(args, fleetHosts);
  assert.deepEqual([run.status, run.stderr], [1, pastHostSelection], `${why}:\n${run.stdout}\n${run.stderr}`);
}
for (const [args, fleetHosts, why] of [
  [[], undefined, "no hosts at all"],
  [["--preflight-only"], undefined, "options that name no hosts"],
  [["--hosts", "  "], undefined, "blank --hosts"],
  [[], "  ", "blank PI_FLEET_HOSTS"],
]) {
  const run = runDriver(args, fleetHosts);
  assert.deepEqual(
    [run.status, run.stdout, run.stderr],
    [2, "", "no fleet hosts configured: pass --hosts or set PI_FLEET_HOSTS\n"],
    `${why} is a usage error:\n${run.stdout}\n${run.stderr}`,
  );
}
const emptyHosts = runDriver(["--hosts", ""], "host-a");
assert.deepEqual(
  [emptyHosts.status, emptyHosts.stderr],
  [1, "ERROR: --hosts needs a value\n"],
  "an empty --hosts must not fall back to PI_FLEET_HOSTS",
);
for (const flag of ["--help", "-h"]) {
  const help = runDriver([flag]);
  assert.equal(help.status, 0, `${flag} must not need PI_FLEET_HOSTS:\n${help.stderr}`);
  assert.match(help.stdout, /^Usage: scripts\/update-fleet\.sh \[options\]$/m);
  assert.match(help.stdout, /^ {2}--hosts "a b c" +Hosts to update \(default: \$PI_FLEET_HOSTS;/m, `${flag} must say how to name the hosts`);
}
assert.deepEqual(fs.readdirSync(driverCopy).sort(), ["config", "scripts"], "host selection must not write evidence");

console.log("fleet-update-script tests passed");

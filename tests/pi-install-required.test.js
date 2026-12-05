"use strict";

// A test that needs the globally linked Pi must not pass without it. A missing
// Pi fails the test; only PI_TEST_ALLOW_MISSING_PI=1 turns that into a skip
// that check-all.mjs reports. Every test file that locates the global Pi is run
// here against a global npm root without Pi, so no file can exit 0 silently.
const assert = require("node:assert/strict");
const { execSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { ALLOW_MISSING_PI } = require("./helpers/pi-install");
const { tmpFixture } = require("./helpers/tmp-fixture");

const ROOT = path.resolve(__dirname, "..");
const HELPER = path.join(__dirname, "helpers", "pi-install.js");
// scripts/check-all.mjs reports every output line that matches this as a skip.
const SKIP_PATTERN = /\bskipped \(/;
const PI_SKIP = `skipped (global pi install not found; allowed by ${ALLOW_MISSING_PI}=1)`;
// How capabilities.skipFile reports a file skipped for a capability the machine lacks.
const CAPABILITY_SKIP = /\bskipped \([^()]* unavailable\)$/u;

/** The environment of a machine whose global npm root is `prefix`'s, with the opt-in only when given. */
function machine(prefix, optIn) {
  const env = { ...process.env, npm_config_prefix: prefix };
  delete env.NPM_CONFIG_PREFIX;
  delete env[ALLOW_MISSING_PI];
  if (optIn !== undefined) env[ALLOW_MISSING_PI] = optIn;
  return env;
}

function run(args, env) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", timeout: 120_000 });
  assert.equal(result.error, undefined, `${args.join(" ")}: ${result.error?.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const skipLines = (output) => output.split(/\r?\n/).filter((line) => SKIP_PATTERN.test(line));

// The global npm root of a fresh prefix holds no Pi.
const noPi = tmpFixture("pi-install-none-");
const noPiPackage = path.join(execSync("npm root -g", { env: machine(noPi), encoding: "utf8" }).trim(), "@earendil-works", "pi-coding-agent");
assert(noPiPackage.startsWith(noPi), "the fixture prefix moves the global npm root");
assert(!fs.existsSync(noPiPackage));

// The helper itself, as a test file calls it.
const probe = (env) =>
  run(
    ["-e", `const root = require(${JSON.stringify(HELPER)}).requirePiPackageRoot("fixture tests"); console.log(JSON.stringify({ root: root ?? null }));`],
    env,
  );

const missing = probe(machine(noPi));
assert.equal(missing.status, 1, "a missing Pi fails the test");
assert.match(missing.stderr, /fixture tests need the globally linked Pi coding agent/u);
assert(missing.stderr.includes(noPiPackage), "the failure names where Pi was looked for");
assert(missing.stderr.includes(`${ALLOW_MISSING_PI}=1`), "and how to skip instead");
assert.deepEqual(skipLines(missing.stdout), [], "a failing test reports no skip");

for (const value of ["0", "true", ""]) {
  assert.equal(probe(machine(noPi, value)).status, 1, `${ALLOW_MISSING_PI}=${JSON.stringify(value)} is not the opt-in`);
}

const allowed = probe(machine(noPi, "1"));
assert.equal(allowed.status, 0, "the opt-in allows the skip");
assert.deepEqual(
  allowed.stdout.trim().split(/\r?\n/),
  [`fixture tests ${PI_SKIP}`, JSON.stringify({ root: null })],
  "the skip is reported in check-all's form, and the caller learns there is no Pi",
);

// A linked Pi is used, whether or not skipping is allowed.
const withPi = tmpFixture("pi-install-present-");
const linked = path.join(execSync("npm root -g", { env: machine(withPi), encoding: "utf8" }).trim(), "@earendil-works", "pi-coding-agent");
fs.mkdirSync(linked, { recursive: true });
for (const optIn of [undefined, "1"]) {
  const present = probe(machine(withPi, optIn));
  assert.equal(present.status, 0, present.stderr);
  assert.deepEqual(present.stdout.trim().split(/\r?\n/), [JSON.stringify({ root: fs.realpathSync(linked) })], "Pi present is never skipped");
}

// Every test file that locates the global Pi, run on a machine without one.
const thisFile = path.basename(__filename);
const testFiles = fs
  .readdirSync(__dirname)
  .filter((name) => name.endsWith(".test.js") && name !== thisFile)
  .map((name) => ({ name, source: fs.readFileSync(path.join(__dirname, name), "utf8") }));
const locatesPi = testFiles.filter(({ source }) => /npm root -g|globalNpmRoot\(|requirePiPackageRoot\(/u.test(source));
const helperUsers = locatesPi.filter(({ source }) => source.includes("requirePiPackageRoot("));
assert(helperUsers.length > 0, "the test files that need Pi are found");

for (const { name } of locatesPi) {
  const result = run([path.join("tests", name)], machine(noPi));
  const output = `${result.stdout}\n${result.stderr}`;
  assert(!output.includes(PI_SKIP), `${name} skips without the opt-in`);
  // A file may stop earlier for a capability the machine lacks; any other
  // exit 0, including a skip of its own for the missing Pi, is a silent pass.
  assert(
    result.status !== 0 || skipLines(output).some((line) => CAPABILITY_SKIP.test(line.trim())),
    `${name} passed without Pi:\n${output.slice(-2000)}`,
  );
  if (result.status !== 0 && helperUsers.some((user) => user.name === name)) {
    assert(result.stderr.includes(`${ALLOW_MISSING_PI}=1`), `${name} fails for the missing Pi:\n${result.stderr.slice(-2000)}`);
  }
}

for (const { name } of helperUsers) {
  const result = run([path.join("tests", name)], machine(noPi, "1"));
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, `${name} with ${ALLOW_MISSING_PI}=1:\n${output.slice(-2000)}`);
  assert(skipLines(output).length > 0, `${name} reports what it skipped`);
}

console.log(`pi-install-required tests passed (${locatesPi.length} files locate Pi, ${helperUsers.length} may skip with ${ALLOW_MISSING_PI}=1)`);

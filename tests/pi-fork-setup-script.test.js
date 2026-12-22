import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpFixture } from "./helpers/tmp-fixture.js";
import { CAPABILITIES, skipFile } from "./helpers/capabilities.js";
import { writeFakeExecutable } from "./helpers/fake-executable.js";
import { getPath, mergeEnv } from "./helpers/env.js";

if (!CAPABILITIES.fakeExecutables) skipFile("pi fork setup script tests", "single-executable build");

const setupScript = fileURLToPath(new URL("../scripts/setup-pi-fork.mjs", import.meta.url));
const driftScript = fileURLToPath(new URL("../scripts/check-pi-drift.mjs", import.meta.url));
const libraryPath = fileURLToPath(new URL("../scripts/lib/harness.mjs", import.meta.url));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result;
}

const syntax = spawnSync(process.execPath, ["--check", setupScript], { encoding: "utf8" });
assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);
const help = spawnSync(process.execPath, [setupScript, "--help"], { encoding: "utf8" });
assert.equal(help.status, 0, help.stderr || help.stdout);
assert.match(help.stdout, /--check/);
assert.match(help.stdout, /--skip-deps/);

const tmp = tmpFixture("pi-fork-setup-");
try {
  const sourceSeed = path.join(tmp, "source-seed");
  const sourceRemote = path.join(tmp, "pi.git");
  const harnessRoot = path.join(tmp, "pi-harness");
  const harnessRemote = path.join(tmp, "pi-standard.git");
  const sourceRoot = path.join(tmp, "pi");
  const fakeBin = path.join(tmp, "bin");
  const fakeNpmPrefix = path.join(tmp, "npm-prefix");
  const fakeNpmLog = path.join(tmp, "npm.log");
  fs.mkdirSync(path.join(sourceSeed, "packages", "coding-agent"), { recursive: true });
  for (const packageName of ["tui", "ai", "agent"]) {
    fs.mkdirSync(path.join(sourceSeed, "packages", packageName), { recursive: true });
  }
  fs.writeFileSync(path.join(sourceSeed, ".gitignore"), "node_modules/\ndist/\n");
  fs.writeFileSync(path.join(sourceSeed, "package.json"), JSON.stringify({ private: true }));
  fs.writeFileSync(path.join(sourceSeed, "packages", "coding-agent", "package.json"), JSON.stringify({ version: "0.80.6", bin: { pi: "dist/bundle/cli.js" } }));
  run("git", ["init", "-b", "main"], { cwd: sourceSeed });
  run("git", ["add", "."], { cwd: sourceSeed });
  run("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fixture"], {
    cwd: sourceSeed,
  });
  const patchCommit = run("git", ["rev-parse", "HEAD"], { cwd: sourceSeed }).stdout.trim();
  run("git", ["clone", "--bare", sourceSeed, sourceRemote]);

  fs.mkdirSync(path.join(harnessRoot, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(harnessRoot, "config"), { recursive: true });
  fs.mkdirSync(path.join(harnessRoot, "scripts", "lib"), { recursive: true });
  fs.copyFileSync(libraryPath, path.join(harnessRoot, "scripts", "lib", "harness.mjs"));
  fs.copyFileSync(setupScript, path.join(harnessRoot, "scripts", "setup-pi-fork.mjs"));
  fs.copyFileSync(driftScript, path.join(harnessRoot, "scripts", "check-pi-drift.mjs"));
  fs.writeFileSync(
    path.join(harnessRoot, "config", "pi-fork.env"),
    [
      `PI_HARNESS_URL="${harnessRemote}"`,
      'PI_HARNESS_BRANCH="main"',
      `PI_FORK_URL="${sourceRemote}"`,
      'PI_FORK_BRANCH="main"',
      `PI_FORK_PATCH_COMMIT="${patchCommit}"`,
      `PI_UPSTREAM_URL="${sourceRemote}-upstream"`,
      'PI_SOURCE_ROOT_DEFAULT="../pi"',
      'PI_MIN_NODE_VERSION="22.19.0"',
      "",
    ].join("\n"),
  );
  run("git", ["init", "-b", "main"], { cwd: harnessRoot });
  run("git", ["add", "."], { cwd: harnessRoot });
  run("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fixture"], {
    cwd: harnessRoot,
  });
  run("git", ["clone", "--bare", harnessRoot, harnessRemote]);
  run("git", ["remote", "add", "origin", harnessRemote], { cwd: harnessRoot });
  run("git", ["fetch", "origin", "main"], { cwd: harnessRoot });

  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(fakeNpmPrefix, { recursive: true });
  writeFakeExecutable(path.join(fakeBin, "npm"), {
    node: `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.FAKE_NPM_LOG, args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("10.9.7"); process.exit(0); }
if (args[0] === "prefix" && args[1] === "-g") { console.log(env.FAKE_NPM_PREFIX); process.exit(0); }
if (args[0] === "ci") {
  fs.mkdirSync(path.join("node_modules", ".bin"), { recursive: true });
  for (const tool of ["tsc", "shx"]) fs.writeFileSync(path.join("node_modules", ".bin", tool), "#!/usr/bin/env bash\\nexit 0\\n", { mode: 0o755 });
  process.exit(0);
}
if (args[0] === "--prefix" && args[2] === "run" && args[3] === "hydrate:model-data") {
  if (env.FAKE_NPM_FAIL_HYDRATE === "1") { console.error("simulated model-data hydration failure"); process.exit(42); }
  process.exit(0);
}
if (args[0] === "--prefix" && args[1] === env.FAKE_SOURCE_ROOT && args[2] === "run" && args[3] === "build:offline") {
  // Like the real bundler: empty the directory, then emit this build's chunks.
  const bundle = path.join(env.FAKE_SOURCE_ROOT, "packages", "coding-agent", "dist", "bundle");
  fs.rmSync(bundle, { recursive: true, force: true });
  if (env.FAKE_NPM_FAIL_BUILD === "1") { console.error("simulated build failure"); process.exit(43); }
  fs.mkdirSync(path.join(bundle, "chunks"), { recursive: true });
  for (const chunk of (env.FAKE_BUILD_CHUNKS || "").split(" ").filter(Boolean)) {
    const [name, content] = chunk.split("=");
    fs.writeFileSync(path.join(bundle, "chunks", name), content);
  }
  fs.writeFileSync(path.join(bundle, "cli.js"), '#!/usr/bin/env node\\nconsole.log("0.80.6");\\n', { mode: 0o755 });
  process.exit(0);
}
if (args[0] === "link") {
  if (process.platform === "win32") {
    // What npm does on Windows: the package is linked into the global prefix (a junction needs no privilege)
    // and a launcher is written beside it in the prefix itself.
    const linked = path.join(env.FAKE_NPM_PREFIX, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.rmSync(linked, { recursive: true, force: true });
    fs.symlinkSync(process.cwd(), linked, "junction");
    require(env.FAKE_EXECUTABLE_HELPER).writeFakeExecutable(env.FAKE_PI_BIN, 'console.log("0.80.6");');
    process.exit(0);
  }
  fs.rmSync(env.FAKE_PI_BIN, { force: true });
  fs.symlinkSync(path.join(process.cwd(), "dist", "bundle", "cli.js"), env.FAKE_PI_BIN);
  process.exit(0);
}
console.error("unexpected fake npm invocation: " + args.join(" "));
process.exit(2);
`,
    posix: `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
if [[ "\${1:-}" == "--version" ]]; then echo 10.9.7; exit 0; fi
if [[ "\${1:-}" == "prefix" && "\${2:-}" == "-g" ]]; then echo "$FAKE_NPM_PREFIX"; exit 0; fi
if [[ "\${1:-}" == "ci" ]]; then
  mkdir -p node_modules/.bin
  for tool in tsc shx; do
    printf '#!/usr/bin/env bash\\nexit 0\\n' > "node_modules/.bin/$tool"
    chmod +x "node_modules/.bin/$tool"
  done
  exit 0
fi
if [[ "\${1:-}" == "--prefix" && "\${3:-}" == "run" && "\${4:-}" == "hydrate:model-data" ]]; then
  if [[ "\${FAKE_NPM_FAIL_HYDRATE:-0}" == "1" ]]; then
    echo "simulated model-data hydration failure" >&2
    exit 42
  fi
  exit 0
fi
if [[ "\${1:-}" == "--prefix" && "\${2:-}" == "$FAKE_SOURCE_ROOT" && "\${3:-}" == "run" && "\${4:-}" == "build:offline" ]]; then
  coding_agent_root="$FAKE_SOURCE_ROOT/packages/coding-agent"
  rm -rf "$coding_agent_root/dist/bundle"
  if [[ "\${FAKE_NPM_FAIL_BUILD:-0}" == "1" ]]; then
    echo "simulated build failure" >&2
    exit 43
  fi
  mkdir -p "$coding_agent_root/dist/bundle/chunks"
  for chunk in \${FAKE_BUILD_CHUNKS:-}; do
    printf '%s' "\${chunk#*=}" > "$coding_agent_root/dist/bundle/chunks/\${chunk%%=*}"
  done
  printf '#!/usr/bin/env node\\nconsole.log("0.80.6");\\n' > "$coding_agent_root/dist/bundle/cli.js"
  chmod +x "$coding_agent_root/dist/bundle/cli.js"
  exit 0
fi
if [[ "\${1:-}" == "link" ]]; then
  ln -sfn "$PWD/dist/bundle/cli.js" "$FAKE_PI_BIN"
  exit 0
fi
echo "unexpected fake npm invocation: $*" >&2
exit 2
`,
  });

  // Windows has no /usr/bin: git and the rest of the toolchain come from the real PATH there.
  const systemPath = process.platform === "win32" ? getPath(process.env) : "/usr/bin:/bin";
  const env = mergeEnv(process.env, {
    // npm's global prefix is on PATH on Windows, which is where its launcher lives.
    PATH: [fakeBin, ...(process.platform === "win32" ? [fakeNpmPrefix] : []), path.dirname(process.execPath), systemPath].join(path.delimiter),
    FAKE_NPM_PREFIX: fakeNpmPrefix,
    FAKE_NPM_LOG: fakeNpmLog,
    FAKE_PI_BIN: path.join(process.platform === "win32" ? fakeNpmPrefix : fakeBin, "pi"),
    FAKE_EXECUTABLE_HELPER: fileURLToPath(new URL("./helpers/fake-executable.js", import.meta.url)),
    FAKE_SOURCE_ROOT: sourceRoot,
    PI_SOURCE_ROOT: "",
    PI_SETUP_CONFIG_FILE: "",
  });
  const script = path.join(harnessRoot, "scripts", "setup-pi-fork.mjs");
  const nodeWithoutZstdBin = path.join(tmp, "node-without-zstd", "bin");
  fs.mkdirSync(nodeWithoutZstdBin, { recursive: true });
  writeFakeExecutable(path.join(nodeWithoutZstdBin, "node"), {
    posix: `#!/usr/bin/env bash
if [[ "\${1:-}" == "--version" ]]; then
  echo "v23.7.0"
  exit 0
fi
if [[ "\${1:-}" == "-e" && "\${2:-}" == *"process.versions.node"* ]]; then
  exit 0
fi
exit 1
`,
    node: `
if (process.argv[2] === "--version") { console.log("v23.7.0"); process.exit(0); }
process.exit(process.argv[2] === "-e" && String(process.argv[3]).includes("process.versions.node") ? 0 : 1);
`,
  });
  const zstdPreflight = spawnSync(process.execPath, [script, "--check"], {
    cwd: harnessRoot,
    env: mergeEnv(env, { PATH: `${nodeWithoutZstdBin}${path.delimiter}${getPath(env)}` }),
    encoding: "utf8",
  });
  assert.equal(zstdPreflight.status, 1);
  assert.match(zstdPreflight.stderr, /Node v23\.7\.0 lacks zlib\.createZstdDecompress required by Pi/);

  const hydrationFailure = spawnSync(process.execPath, [script], {
    cwd: harnessRoot,
    env: { ...env, FAKE_NPM_FAIL_HYDRATE: "1" },
    encoding: "utf8",
  });
  assert.equal(
    hydrationFailure.status,
    42,
    `model-data hydration failure should stop setup:\n${hydrationFailure.stdout}\n${hydrationFailure.stderr}`,
  );
  assert.match(hydrationFailure.stderr, /simulated model-data hydration failure/);
  const failedCalls = fs.readFileSync(fakeNpmLog, "utf8");
  assert.match(failedCalls, /run hydrate:model-data/);
  assert.doesNotMatch(failedCalls, /run build:offline/);

  fs.writeFileSync(fakeNpmLog, "");
  const apply = spawnSync(process.execPath, [script], { cwd: harnessRoot, env, encoding: "utf8" });
  assert.equal(apply.status, 0, `setup should succeed:\n${apply.stdout}\n${apply.stderr}`);
  assert.match(apply.stdout, /Hydrating generated Pi model data/);
  assert.match(apply.stdout, /Pi fork setup complete/);
  const successfulCalls = fs.readFileSync(fakeNpmLog, "utf8").trim().split("\n");
  const hydrateCall = `--prefix ${sourceRoot} run hydrate:model-data`;
  const buildCall = `--prefix ${sourceRoot} run build:offline`;
  assert.ok(successfulCalls.includes(hydrateCall), `missing npm call: ${hydrateCall}`);
  assert.ok(successfulCalls.includes(buildCall), `missing npm call: ${buildCall}`);
  assert.ok(successfulCalls.indexOf(hydrateCall) < successfulCalls.indexOf(buildCall), "model data must precede build");
  assert.doesNotMatch(successfulCalls.join("\n"), /packages\/orchestrator/);
  const linkedCli = path.join(sourceRoot, "packages", "coding-agent", "dist", "bundle", "cli.js");
  // npm links the package into the prefix on Windows; elsewhere the launcher itself is the link.
  const linkedPackageCli = path.join(fakeNpmPrefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  assert.equal(fs.realpathSync(process.platform === "win32" ? linkedPackageCli : path.join(fakeBin, "pi")), linkedCli);
  assert.equal(run("git", ["remote", "get-url", "origin"], { cwd: sourceRoot }).stdout.trim(), sourceRemote);
  assert.equal(run("git", ["remote", "get-url", "upstream"], { cwd: sourceRoot }).stdout.trim(), `${sourceRemote}-upstream`);

  run("git", ["remote", "add", "origin", sourceRemote], { cwd: sourceSeed });
  fs.writeFileSync(path.join(sourceSeed, "fork-update.txt"), "updated\n");
  run("git", ["add", "fork-update.txt"], { cwd: sourceSeed });
  run("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fork update"], {
    cwd: sourceSeed,
  });
  run("git", ["push", "origin", "main"], { cwd: sourceSeed });

  const harnessUpdater = path.join(tmp, "harness-updater");
  run("git", ["clone", harnessRemote, harnessUpdater]);
  fs.writeFileSync(path.join(harnessUpdater, "harness-update.txt"), "updated\n");
  run("git", ["add", "harness-update.txt"], { cwd: harnessUpdater });
  run("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "harness update"], {
    cwd: harnessUpdater,
  });
  run("git", ["push", "origin", "main"], { cwd: harnessUpdater });

  const update = spawnSync(process.execPath, [script, "--skip-deps"], { cwd: harnessRoot, env, encoding: "utf8" });
  assert.equal(update.status, 0, `update should succeed:\n${update.stdout}\n${update.stderr}`);
  assert.match(update.stdout, /Fast-forwarding pi-harness/);
  assert.match(update.stdout, /Restarting the updated setup script/);
  assert.match(update.stdout, /Fast-forwarding Pi fork/);
  assert.equal(fs.existsSync(path.join(harnessRoot, "harness-update.txt")), true);
  assert.equal(fs.existsSync(path.join(sourceRoot, "fork-update.txt")), true);

  const skipDepsTool = path.join(sourceRoot, "node_modules", ".bin", "tsc");
  const skipDepsToolBody = fs.readFileSync(skipDepsTool);
  fs.rmSync(skipDepsTool);
  const missingDeps = spawnSync(process.execPath, [script, "--skip-deps"], { cwd: harnessRoot, env, encoding: "utf8" });
  assert.equal(missingDeps.status, 1, `missing dependencies should be rejected:\n${missingDeps.stdout}\n${missingDeps.stderr}`);
  // The script names the missing file with the platform's own separator.
  assert.match(missingDeps.stderr, /--skip-deps requested but Pi dependencies are missing: node_modules[\\/]\.bin[\\/]tsc/);
  fs.writeFileSync(skipDepsTool, skipDepsToolBody);
  fs.chmodSync(skipDepsTool, 0o755);

  const check = spawnSync(process.execPath, [script, "--check"], { cwd: harnessRoot, env, encoding: "utf8" });
  assert.equal(check.status, 0, `check should succeed:\n${check.stdout}\n${check.stderr}`);
  assert.match(check.stdout, /Pi fork setup check passed/);

  // A running session imports its build's chunks on demand, so an update must leave them importable.
  const dist = path.join(sourceRoot, "packages", "coding-agent", "dist");
  const chunks = () => Object.fromEntries(fs.readdirSync(path.join(dist, "bundle", "chunks")).sort().map(
    (name) => [name, fs.readFileSync(path.join(dist, "bundle", "chunks", name), "utf8")],
  ));
  const build = (emitted, { status = 0, ...extraEnv } = {}) => {
    const result = spawnSync(process.execPath, [script, "--skip-deps"], { cwd: harnessRoot, env: { ...env, FAKE_BUILD_CHUNKS: emitted, ...extraEnv }, encoding: "utf8" });
    assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
  };
  build("a-1.js=a shared-1.js=shared worker.js=old");
  build("b-1.js=b shared-1.js=shared worker.js=new");
  assert.deepEqual(chunks(), { "a-1.js": "a", "b-1.js": "b", "shared-1.js": "shared", "worker.js": "new" }, "the replaced build's chunks return without overwriting the new build's");
  build("", { status: 43, FAKE_NPM_FAIL_BUILD: "1" });
  assert.deepEqual(chunks(), { "a-1.js": "a", "b-1.js": "b", "shared-1.js": "shared", "worker.js": "new" }, "a failed build leaves running sessions their chunks");
  build("c-1.js=c worker.js=newer");
  assert.deepEqual(chunks(), { "a-1.js": "a", "b-1.js": "b", "c-1.js": "c", "shared-1.js": "shared", "worker.js": "newer" }, "chunks outlive more than one update");
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(dist, "superseded-chunks", "a-1.js"), fifteenDaysAgo, fifteenDaysAgo);
  build("d-1.js=d worker.js=newest");
  assert.deepEqual(chunks(), { "b-1.js": "b", "c-1.js": "c", "d-1.js": "d", "shared-1.js": "shared", "worker.js": "newest" }, "chunks superseded over 14 days ago are dropped");
  assert.deepEqual(fs.readdirSync(path.join(dist, "superseded-chunks")).sort(), ["b-1.js", "c-1.js", "shared-1.js"], "only superseded chunks are kept aside");

  fs.writeFileSync(path.join(sourceRoot, "dirty.txt"), "dirty\n");
  const dirty = spawnSync(process.execPath, [script, "--check"], { cwd: harnessRoot, env, encoding: "utf8" });
  assert.equal(dirty.status, 1, `dirty checkout should be rejected:\n${dirty.stdout}\n${dirty.stderr}`);
  assert.match(dirty.stderr, /Pi fork has uncommitted files/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("pi-fork-setup-script tests passed");

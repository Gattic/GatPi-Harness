"use strict";

// The fake-tool helper itself: a tool it creates must run with arguments and an exit code,
// be found on PATH by its bare name, and be replaceable, on every platform.
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const path = require("node:path");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (!CAPABILITIES.fakeExecutables) skipFile("fake executable tests", "single-executable build");

const dir = tmpFixture("fake-executable-");

const tool = writeFakeExecutable(path.join(dir, "tool"), `
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
process.exit(process.argv[2] === "fail" ? 3 : 0);
`);
const ok = JSON.parse(execFileSync(tool, ["one", "two words"], { encoding: "utf8", cwd: dir }));
assert.deepEqual(ok.args, ["one", "two words"], "arguments reach the script unsplit");
assert.equal(spawnSync(tool, ["fail"], { encoding: "utf8" }).status, 3, "the exit status is the script's");

const onPath = spawnSync("tool", ["x"], { encoding: "utf8", env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } });
assert.equal(onPath.status, 0, `a bare name resolves through PATH: ${onPath.error?.message ?? onPath.stderr}`);
assert.deepEqual(JSON.parse(onPath.stdout).args, ["x"]);

// Writing the same name again replaces the script, even after it has run.
writeFakeExecutable(path.join(dir, "tool"), "console.log('second'); process.exit(0);");
assert.equal(execFileSync(tool, [], { encoding: "utf8" }).trim(), "second");

// A shell script keeps its own text on POSIX; Windows runs the Node equivalent.
const sh = writeFakeExecutable(path.join(dir, "exits"), { posix: "#!/bin/sh\nexit 7\n", node: "process.exit(7);" });
assert.equal(spawnSync(sh, [], { encoding: "utf8" }).status, 7);

console.log("fake executable tests passed");

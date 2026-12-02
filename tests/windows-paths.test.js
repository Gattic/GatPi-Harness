"use strict";

// Path and program-name handling that has to give the same answer for a Windows-style input as for a POSIX one.
// Every case here is pure string logic, so it runs on every platform (the Linux job proves the POSIX side unchanged).
const assert = require("node:assert/strict");
const { pathValue, programName, withProgramExtensions } = require("../src/executable-lookup.js");
const { sourceKindForPath } = require("../src/code-context-contracts.js");
const { normalizeRepositoryPath } = require("../src/code-context-revision.js");
const { isTestPath } = require("../src/test-paths.js");
const { isHarnessRuntimeState } = require("../src/commit-plan.js");
const { applyBuildParallelism } = require("../src/build-runner.js");
const { extractAffectedTestsFromOutput } = require("../src/codegraph-adapter.js");

// Program lookup: Windows adds the extension and finds `Path` whatever its case; POSIX is untouched.
assert.equal(pathValue({ Path: "C:\\bin" }, "win32"), "C:\\bin");
assert.equal(pathValue({ PATH: "/usr/bin" }, "linux"), "/usr/bin");
assert.equal(pathValue({ Path: "C:\\bin" }, "linux"), "", "POSIX environments are case sensitive");
assert.deepEqual(withProgramExtensions(["C:\\bin\\git"], "win32"), ["C:\\bin\\git.exe", "C:\\bin\\git.com"]);
assert.deepEqual(withProgramExtensions(["C:\\bin\\git.exe"], "win32"), ["C:\\bin\\git.exe"]);
assert.deepEqual(withProgramExtensions(["/usr/bin/git"], "linux"), ["/usr/bin/git"]);

// A command is compared by the program it names, not by its spelling.
assert.equal(programName("C:\\Program Files\\CMake\\bin\\cmake.EXE", "win32"), "cmake");
assert.equal(programName("cmake.exe", "win32"), "cmake");
assert.equal(programName("cmake", "win32"), "cmake");
assert.equal(programName("/usr/bin/cmake", "linux"), "cmake");
assert.equal(programName("cmake.exe", "linux"), "cmake.exe", "a POSIX command keeps its extension");
assert.equal(programName(undefined, "win32"), "");
assert.deepEqual(
  applyBuildParallelism(process.platform === "win32" ? "C:\\Program Files\\CMake\\bin\\cmake.exe" : "cmake", ["--build", "build", "--parallel"], 2),
  ["--build", "build", "--parallel", "2"],
  "a full path to cmake.exe is still recognised as cmake",
);

// Repository-relative paths keep their meaning whichever separator they arrive with.
for (const [windows, posix] of [["node_modules\\left-pad\\index.js", "node_modules/left-pad/index.js"], ["build\\out.js", "build/out.js"], ["src\\gen\\a.js", "src/gen/a.js"]]) {
  assert.equal(sourceKindForPath(windows), sourceKindForPath(posix), windows);
}
assert.equal(sourceKindForPath("node_modules\\a\\b.js"), "vendored");
for (const [windows, posix] of [["tests\\unit\\a.js", "tests/unit/a.js"], ["src\\__tests__\\a.js", "src/__tests__/a.js"], ["pkg\\test_a.py", "pkg/test_a.py"], ["docs\\tests\\a.md", "docs/tests/a.md"]]) {
  assert.equal(isTestPath(windows), isTestPath(posix), windows);
}
assert.equal(isTestPath("tests\\unit\\a.js"), true);
assert.equal(isHarnessRuntimeState(".pi\\sessions\\a.json"), true);
assert.equal(isHarnessRuntimeState(".pi\\extensions\\goal\\a.js"), false);
assert.equal(normalizeRepositoryPath("/repo", "src\\a\\b.js"), "src/a/b.js");
assert.equal(normalizeRepositoryPath("/repo", ".\\src\\a.js"), "src/a.js");
assert.throws(() => normalizeRepositoryPath("/repo", "..\\outside.js"), /inside repository/);

// A codegraph tool that prints plain lines gets the same path normalisation as one that prints JSON.
const plain = extractAffectedTestsFromOutput("tests\\unit\\a.js\r\nsrc\\not-a-test.js\r\nsrc\\__tests__\\helper.js\r\n");
assert.deepEqual(plain.tests, ["tests/unit/a.js", "src/__tests__/helper.js"]);
const json = extractAffectedTestsFromOutput(JSON.stringify({ affectedTests: ["tests\\unit\\a.js", "src\\__tests__\\helper.js"] }));
assert.deepEqual(json.tests, plain.tests);

console.log("windows path handling tests passed");

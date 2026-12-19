"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const manifest = require("../../package-files.json");

/** Tracked and new files under the manifest's paths, the way the package assembler takes them from a commit. */
function packagedTree(directory) {
  const tree = path.join(directory, "node_modules", "@gattic", "gatpi", "harness");
  const listed = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...manifest.files], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  for (const file of listed.split("\0")) {
    if (!file || manifest.exclude.some(entry => file === entry || file.startsWith(`${entry}/`))) continue;
    const source = path.join(root, file);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.copyFileSync(source, path.join(tree, file));
  }
  return tree;
}

module.exports = { packagedTree };

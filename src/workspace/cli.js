"use strict";

// This operator interface is deliberately not registered as a model tool.
const fs = require("node:fs");
const path = require("node:path");
const { init, suggestions, configure, check, load, locked, write, editable } = require("./registry");

async function run(cwd, [command, digest]) {
  if (command === "init") return init();
  if (command === "link") {
    const fleet = fs.realpathSync(digest);
    check(/[\\/]manager[\\/]remote[\\/]workspace\.(ts|js)$/.test(fleet), "Select the trusted Fleet workspace module");
    const runtime = { harness: path.join(__dirname, "peer.js"), fleet };
    locked(() => write("runtime.json", runtime));
    return runtime;
  }
  if (command === "suggest") return suggestions(cwd);
  if (command === "export") return load().catalog;
  if (command === "show") return editable(load());
  const raw = fs.readFileSync(0, "utf8");
  check(Buffer.byteLength(raw) <= 1024 * 1024);
  const input = JSON.parse(raw);
  if (["configure", "import"].includes(command)) return configure(cwd, input, digest, command === "import");
  if (["publish", "withdraw"].includes(command)) return require("./sharing").review(cwd, command, input, digest);
  if (["inventory", "presence", "search", "graph", "scan", "recall"].includes(command)) return require("./query").query(cwd, command, input);
  throw new Error("Use init, link, suggest, show, export, configure, import, publish, withdraw, inventory, presence, search, graph, scan or recall");
}
if (require.main === module) run(process.cwd(), process.argv.slice(2)).then(
  result => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`),
  error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
);

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { active, directory, load, read, write } = require("./registry");
const { randomUUID } = require("node:crypto");

const interval = 15000;
const expires = interval * 3;
function observation(binding, now = Date.now()) {
  let lastSeen = null;
  const sessions = [];
  for (const name of fs.readdirSync(directory())) {
    if (!/^presence-[a-f0-9-]{36}\.json$/.test(name)) continue;
    const beat = read(name, null);
    if (beat?.identity !== binding.identity || beat.t > now) continue;
    lastSeen = Math.max(lastSeen || 0, beat.t);
    if (beat.t + expires > now) sessions.push({ id: name.slice(9, 17), observedAt: beat.t });
  }
  return { lastSeen, sessions: sessions.slice(0, 20), presence: sessions.length ? "active" : "unknown" };
}
function heartbeat(cwd) {
  if (!fs.existsSync(path.join(directory(), "workspace.json"))) return;
  const name = `presence-${randomUUID()}.json`;
  let timer;
  function stop() {
    clearInterval(timer);
    fs.rmSync(path.join(directory(), name), { force: true });
  }
  function pulse() {
    let binding;
    try { binding = active(load(), cwd); }
    catch { stop(); return; } // unbound session, moved root or revoked configuration
    if (!binding.ops.includes("presence")) { stop(); return; }
    write(name, { identity: binding.identity, t: Date.now() });
  }
  // Only expire this service's ephemeral, abandoned leases.
  for (const lease of fs.readdirSync(directory())) {
    if (/^presence-[a-f0-9-]{36}\.json$/.test(lease) && read(lease, null)?.t < Date.now() - 86400000) fs.rmSync(path.join(directory(), lease), { force: true });
  }
  timer = setInterval(pulse, interval);
  timer.unref();
  pulse();
  return stop;
}
module.exports = { heartbeat, observation };

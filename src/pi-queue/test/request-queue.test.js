"use strict";

// Runs against an exclusively owned, loopback-only Redis container with the same
// persistence settings as the broker. Never discovers production credentials.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { createServer, createConnection } = require("node:net");
const { setTimeout: sleep } = require("node:timers/promises");
const { QUEUE_USER_PERMISSIONS } = require("../acl.js");

// The queue module needs an installed Redis client. Report the whole file as
// skipped when that optional dependency is missing, but never swallow a real
// load failure: a syntax error or broken module must still fail the suite.
let createRequestQueue = null;
try {
  ({ createRequestQueue } = require("../request-queue.js"));
} catch (error) {
  if (error?.code !== "MODULE_NOT_FOUND" || !/ioredis/.test(String(error?.message || ""))) throw error;
}

const image = "redis@sha256:0bf6577d7774e592b29d093e3ac9390eb91e13d72c21e506afce736de5e0eeb0";
const name = `pi-queue-test-${randomBytes(4).toString("hex")}`;
const dockerAvailable = !createRequestQueue ? false : (() => { try { execFileSync("docker", ["version"], { stdio: "ignore", timeout: 10000 }); return true; } catch { return false; } })();
const skipReason = !createRequestQueue
  ? "redis client dependency (ioredis) is not installed: pi-queue integration tests are skipped"
  : !dockerAvailable
    ? "docker unavailable: pi-queue integration tests require a local docker daemon"
    : null;
const testCase = skipReason ? (title, fn) => test(title, { skip: skipReason }, fn) : test;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let port;
const queues = [];
// Clients authenticate as a user with the broker's exact queue ACL.
const password = randomBytes(16).toString("hex");
const connection = () => ({ host: "127.0.0.1", port, username: "queue", password });
const open = (options = {}, redisOptions = {}) => {
  const queue = createRequestQueue({ ...connection(), ...redisOptions }, { prefix: "piq:test", pollMs: 20, ...options });
  queues.push(queue);
  return queue;
};
// Drop only a test client's connections; Redis and the other clients stay live.
async function networkLink(t) {
  let online = true;
  let silent = false;
  const sockets = new Set();
  const server = createServer((socket) => {
    if (!online) return socket.destroy();
    const upstream = createConnection({ host: "127.0.0.1", port });
    for (const stream of [socket, upstream]) {
      sockets.add(stream);
      stream.on("error", () => { socket.destroy(); upstream.destroy(); });
      stream.on("close", () => { sockets.delete(stream); socket.destroy(); upstream.destroy(); });
    }
    socket.pipe(upstream).pipe(socket);
    if (silent) { socket.pause(); upstream.pause(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return {
    port: server.address().port,
    setOnline(value) {
      online = value;
      if (!online) for (const socket of sockets) socket.destroy();
    },
    setSilent(value) {
      silent = value;
      for (const socket of sockets) {
        if (silent) socket.pause(); else socket.resume();
      }
    },
  };
}

async function waitUntil(check) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("Queue did not recover within five seconds");
}

async function waitForRedis() {
  // A restart can publish the container on a different ephemeral host port.
  port = Number(docker("port", name, "6379/tcp").split(":").pop());
  for (let i = 0; i < 100; i++) {
    try { if (docker("exec", name, "redis-cli", "ping") === "PONG") return; } catch {}
    await sleep(100);
  }
  throw new Error("Redis test container did not become ready");
}

test.before(async () => {
  if (!createRequestQueue || !dockerAvailable) return;
  docker("run", "-d", "--name", name, "--label", "pi-queue-test=1", "-p", "127.0.0.1::6379", "--entrypoint", "redis-server", image,
    "--appendonly", "yes", "--appendfsync", "always", "--save", "", "--user", "queue", "on", `>${password}`, ...QUEUE_USER_PERMISSIONS.split(" "));
  await waitForRedis();
});

test.after(async () => {
  if (!createRequestQueue || !dockerAvailable) return;
  await Promise.all(queues.map((queue) => queue.close()));
  try { docker("container", "stop", name); } finally { docker("container", "rm", name); }
});

testCase("requests beyond the limit wait in FIFO order and start as slots free", async () => {
  const queue = open();
  await queue.setLimit(1);
  const first = await queue.acquire({ host: "a", model: "m" });
  const order = [];
  const second = queue.acquire({ host: "b" }).then((ticket) => { order.push("second"); return ticket; });
  await sleep(60);
  const third = queue.acquire({ host: "c" }).then((ticket) => { order.push("third"); return ticket; });
  await sleep(100);
  let status = await queue.status();
  assert.equal(status.counts.running, 1);
  assert.deepEqual(status.waiting.map((entry) => [entry.position, entry.host]), [[1, "b"], [2, "c"]]);
  await first.finish("completed", { inputTokens: 10, outputTokens: 5 });
  const secondTicket = await second;
  await sleep(100);
  assert.deepEqual(order, ["second"], "only one request runs at limit 1");
  await secondTicket.finish("completed");
  await (await third).finish("failed", { error: "model error" });
  assert.deepEqual(order, ["second", "third"]);
  status = await queue.status();
  assert.equal(status.counts.running + status.counts.waiting, 0);
  const done = await queue.show(first.id);
  assert.equal(done.state, "completed");
  assert.equal(done.inputTokens, 10);
  assert.ok(done.runMs >= 0 && done.waitMs >= 0);
  assert.equal((await queue.show(secondTicket.id)).waitMs > 0, true, "the queued request recorded its wait");
});

testCase("a higher limit runs requests concurrently", async () => {
  const queue = open();
  await queue.setLimit(3);
  const tickets = await Promise.all([1, 2, 3].map(() => queue.acquire({})));
  assert.equal((await queue.status()).counts.running, 3);
  await Promise.all(tickets.map((ticket) => ticket.finish("completed")));
});

testCase("cancelling while waiting removes the request and records it", async () => {
  const queue = open();
  await queue.setLimit(1);
  const holder = await queue.acquire({});
  const controller = new AbortController();
  const waiting = queue.acquire({ host: "cancel-me" }, { signal: controller.signal });
  await sleep(80);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  const [cancelled] = await queue.list({ limit: 1, state: "cancelled" });
  assert.equal(cancelled.host, "cancel-me");
  assert.equal((await queue.status()).counts.waiting, 0);
  await holder.finish("completed");
});

testCase("a requester that stops renewing its lease frees its slot", async () => {
  const dying = createRequestQueue(connection(), { prefix: "piq:test", leaseMs: 300, heartbeatMs: 60_000 });
  const survivor = open();
  await survivor.setLimit(1);
  const lost = await dying.acquire({ host: "dead" });
  dying.close(); // disconnect without finishing, like a killed Pi process
  const ticket = await survivor.acquire({ host: "next" });
  assert.equal((await survivor.show(lost.id)).state, "abandoned");
  await ticket.finish("completed");
  assert.ok((await survivor.status()).counts.abandoned >= 1);
});

testCase("a waiting requester renews after a pause longer than its lease", async (t) => {
  const prefix = "piq:paused-waiter";
  const observer = open({ prefix });
  const paused = open({ prefix, leaseMs: 150, pollMs: 400 });
  await observer.setLimit(1);
  const holder = await observer.acquire({});
  const controller = new AbortController();
  t.after(() => controller.abort());
  let id;
  const waiting = paused.acquire({}, { signal: controller.signal, onWaiting: (entry) => { id = entry.id; } })
    .then((ticket) => ({ ticket }), (error) => ({ error }));
  await waitUntil(() => Boolean(id));
  await sleep(500);
  await holder.finish("completed");
  const result = await waiting;
  assert.ifError(result.error);
  assert.equal(result.ticket.id, id, "renewal preserves the queued request identity");
  await result.ticket.finish("completed");
  assert.equal((await observer.status()).counts.abandoned, 0);
});

for (const outage of ["disconnected", "silent"]) {
  testCase(`a ${outage} queued requester recovers its reaped lease and FIFO position`, async (t) => {
    const prefix = `piq:${outage}-waiter`;
    const link = await networkLink(t);
    const observer = open({ prefix });
    const reconnecting = open({ prefix, leaseMs: 300 }, { port: link.port, socketTimeout: 150 });
    await observer.setLimit(1);
    const holder = await observer.acquire({});
    const controller = new AbortController();
    t.after(() => controller.abort());
    let id;
    let nextId;
    const waiting = reconnecting.acquire({}, { signal: controller.signal, onWaiting: (entry) => { id = entry.id; } })
      .then((ticket) => ({ ticket }), (error) => ({ error }));
    await waitUntil(() => Boolean(id));
    const next = observer.acquire({}, { signal: controller.signal, onWaiting: (entry) => { nextId = entry.id; } })
      .then((ticket) => ({ ticket }), (error) => ({ error }));
    await waitUntil(() => Boolean(nextId));
    if (outage === "silent") link.setSilent(true); else link.setOnline(false);
    await sleep(1_000);
    assert.equal((await observer.status()).counts.abandoned, 1);
    assert.equal((await observer.show(id)).state, "abandoned");
    link.setSilent(false);
    link.setOnline(true);
    await waitUntil(async () => (await observer.show(id)).state !== "abandoned");
    const status = await observer.status();
    assert.deepEqual(status.waiting.map((entry) => entry.id), [id, nextId]);
    assert.equal(status.counts.abandoned, 0, "recovery reconciles the abandoned total");
    const recovered = await observer.show(id);
    assert.equal(recovered.finishedAt, undefined);
    assert.equal(recovered.error, undefined);
    assert.equal(status.counts.running, 1, "recovery does not bypass the occupied slot");
    await holder.finish("completed");
    const result = await waiting;
    assert.ifError(result.error);
    assert.equal(result.ticket.id, id);
    await result.ticket.finish("completed");
    const nextResult = await next;
    assert.ifError(nextResult.error);
    await nextResult.ticket.finish("completed");
  });
}

testCase("a delayed running heartbeat renews before reaping its own lease", async () => {
  const prefix = "piq:delayed-heartbeat";
  const observer = open({ prefix });
  const delayed = open({ prefix, leaseMs: 500, heartbeatMs: 700 });
  const ticket = await delayed.acquire({});
  await sleep(850);
  assert.equal((await observer.status()).running[0]?.id, ticket.id);
  await ticket.finish("completed");
  assert.equal((await observer.status()).counts.abandoned, 0);
});

testCase("reconnecting heartbeats do not revive a reaped running request", async (t) => {
  const prefix = "piq:lost-running";
  const link = await networkLink(t);
  const observer = open({ prefix });
  const disconnected = open({ prefix, leaseMs: 150, heartbeatMs: 40 }, { port: link.port });
  await observer.setLimit(1);
  const lost = await disconnected.acquire({});
  link.setOnline(false);
  await sleep(300);
  assert.equal((await observer.status()).counts.abandoned, 1);
  const replacement = await observer.acquire({});
  link.setOnline(true);
  await sleep(1_200);
  const status = await observer.status();
  assert.deepEqual(status.running.map((entry) => entry.id), [replacement.id]);
  assert.equal((await observer.show(lost.id)).state, "abandoned");
  await lost.finish("cancelled");
  await replacement.finish("completed");
});

testCase("cancelling during reconnect never grants a model slot", async (t) => {
  const prefix = "piq:cancel-reconnect";
  const link = await networkLink(t);
  const observer = open({ prefix });
  const reconnecting = open({ prefix }, { port: link.port });
  await observer.setLimit(1);
  const holder = await observer.acquire({});
  const controller = new AbortController();
  t.after(() => controller.abort());
  let id;
  const waiting = reconnecting.acquire({}, { signal: controller.signal, onWaiting: (entry) => { id = entry.id; } })
    .then((ticket) => ({ ticket }), (error) => ({ error }));
  await waitUntil(() => Boolean(id));
  link.setOnline(false);
  await sleep(100);
  controller.abort();
  await holder.finish("completed");
  link.setOnline(true);
  const result = await waiting;
  assert.equal(result.error?.name, "AbortError");
  assert.equal(result.ticket, undefined);
  assert.equal((await observer.show(id)).state, "cancelled");
  const status = await observer.status();
  assert.equal(status.counts.running + status.counts.waiting, 0);
});

testCase("records and totals persist across a Redis restart", async () => {
  const queue = open();
  const before = await queue.list({ limit: 50 });
  const totals = (await queue.status()).counts;
  await queue.close();
  docker("restart", name);
  await waitForRedis();
  const reopened = open();
  assert.deepEqual(await reopened.list({ limit: 50 }), before);
  assert.deepEqual((await reopened.status()).counts, totals);
  assert.equal((await reopened.status()).limit, 1);
});

testCase("retention caps the number of stored records", async () => {
  const queue = open({ prefix: "piq:cap", maxRecords: 3 });
  for (let i = 0; i < 5; i++) await (await queue.acquire({ n: i })).finish("completed");
  assert.deepEqual((await queue.list({ limit: 10 })).map((row) => row.n), ["4", "3", "2"]);
});

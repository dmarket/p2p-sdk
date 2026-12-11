import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AuthGate } from "./api/auth.js";
import { V2Router } from "./api/v2.js";
import { SecurityCounters } from "./health/pool-health.js";
import { Log } from "./log.js";
import { ManagementServer } from "./server.js";
import { composerOver, heldAccount, NOW, READ, WRITE } from "./test-support/v2-fixture.js";

const NO_PUSH = { applyPush: () => Promise.resolve([]) };
const NO_REMOVAL = { removeAccount: () => Promise.resolve({ ok: false as const, error: "ACCOUNT_NOT_FOUND" as const }) };

function build(limits?: { headersTimeoutMs?: number; requestTimeoutMs?: number; maxConnections?: number }) {
  const counters = new SecurityCounters(() => NOW);
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => { counters.recordUnauthorized(); });
  const v2 = new V2Router({ gate, pool: composerOver([heldAccount("bot-001")], counters), push: NO_PUSH, removal: NO_REMOVAL });
  return new ManagementServer(new Log(() => undefined), { v2, limits });
}

const get = (url: string, headers: Record<string, string> = {}) => fetch(url, { headers });

test("/v2 is served over TCP with the gate in front, unknown paths without a secret are 401", async () => {
  const server = build();
  await server.listen("127.0.0.1", 0);
  try {
    const base = `http://127.0.0.1:${String(server.boundPort())}`;
    assert.equal((await get(`${base}/v2/live`)).status, 200);
    assert.equal((await get(`${base}/v2/health`)).status, 401);
    assert.equal((await get(`${base}/v2/health`, { authorization: `Bearer ${READ}` })).status, 200);
    assert.equal((await get(`${base}/v2/whatever`)).status, 401);
  } finally {
    server.close();
  }
});

test("the Unix socket is mode 0660, serves the same routes and gate, replaces a stale file and is removed on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sap-sock-"));
  const path = join(dir, "m.sock");
  writeFileSync(path, "stale");
  const server = build();
  try {
    await server.listenSocket(path);
    assert.equal(statSync(path).mode & 0o777, 0o660);
    const call = (url: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        request({ socketPath: path, path: url, headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on("error", reject)
          .end();
      });
    assert.equal(await call("/v2/live", {}), 200);
    assert.equal(await call("/v2/health", {}), 401);
    assert.equal(await call("/v2/health", { authorization: `Bearer ${READ}` }), 200);
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(path), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unauthenticated 4 MiB body is refused from the headers, the connection closed, no body byte read", async () => {
  const server = build();
  await server.listen("127.0.0.1", 0);
  try {
    const port = server.boundPort();
    const outcome = await new Promise<{ head: string; closed: boolean; sent: number }>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let head = "";
      let sent = 0;
      socket.on("data", (d) => (head += d.toString()));
      socket.on("close", () => {
        clearInterval(timer);
        resolve({ head, closed: true, sent });
      });
      socket.on("error", () => undefined);
      socket.write(`POST /v2/accounts HTTP/1.1\r\nHost: x\r\nContent-Length: 4194304\r\n\r\n`);
      const timer = setInterval(() => {
        sent += 1024;
        socket.write("a".repeat(1024));
      }, 5);
      setTimeout(() => socket.destroy(), 3000).unref();
    });
    assert.match(outcome.head, /^HTTP\/1\.1 401 /);
    assert.match(outcome.head, /connection: close/i);
    assert.equal(outcome.closed, true);
    assert.ok(outcome.sent < 1024 * 1024, "the server closed long before the body was sent");
  } finally {
    server.close();
  }
});

test("headers trickled past headersTimeout drop the connection", async () => {
  const server = build({ headersTimeoutMs: 200, requestTimeoutMs: 1000 });
  await server.listen("127.0.0.1", 0);
  try {
    const closedMs = await new Promise<number>((resolve) => {
      const socket = connect(server.boundPort(), "127.0.0.1");
      const start = Date.now();
      socket.on("error", () => undefined);
      // The server's 408 and FIN are only seen by a socket that is reading.
      socket.resume();
      socket.on("close", () => { resolve(Date.now() - start); });
      socket.write("GET /v2/health HTTP/1.1\r\nHost: x\r\n");
      setTimeout(() => socket.destroy(), 5000).unref();
    });
    assert.ok(closedMs < 3000, `dropped after ${String(closedMs)} ms`);
  } finally {
    server.close();
  }
});

test("connections past maxConnections are refused", async () => {
  const server = build({ maxConnections: 2 });
  await server.listen("127.0.0.1", 0);
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const port = server.boundPort();
    for (let i = 0; i < 2; i++) {
      const s = connect(port, "127.0.0.1");
      s.on("error", () => undefined);
      sockets.push(s);
      await new Promise((r) => s.once("connect", r));
    }
    const third = await new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1");
      sockets.push(s);
      s.on("error", () => { resolve(true); });
      s.on("close", () => { resolve(true); });
      s.on("data", () => { resolve(false); });
      setTimeout(() => { resolve(false); }, 1000).unref();
    });
    assert.equal(third, true);
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("maxConnections counts both listeners together: a TCP connection past the cap is refused while the socket holds one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sap-cap-"));
  const path = join(dir, "m.sock");
  const server = build({ maxConnections: 2 });
  await server.listen("127.0.0.1", 0);
  await server.listenSocket(path);
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    const port = server.boundPort();
    const unix = connect(path);
    unix.on("error", () => undefined);
    sockets.push(unix);
    await new Promise((r) => unix.once("connect", r));
    const tcp = connect(port, "127.0.0.1");
    tcp.on("error", () => undefined);
    sockets.push(tcp);
    await new Promise((r) => tcp.once("connect", r));
    await new Promise((r) => setTimeout(r, 50));
    const third = await new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1");
      sockets.push(s);
      s.on("error", () => { resolve(true); });
      s.on("close", () => { resolve(true); });
      s.on("data", () => { resolve(false); });
      setTimeout(() => { resolve(false); }, 1000).unref();
    });
    assert.equal(third, true, "one socket and one TCP connection fill a cap of 2");
    unix.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const answered = await get(`http://127.0.0.1:${String(port)}/v2/live`);
    assert.equal(answered.status, 200, "a closed connection frees its place");
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildCounted() {
  let unauthorized = 0;
  const counters = new SecurityCounters(() => NOW);
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => {
    unauthorized += 1;
    counters.recordUnauthorized();
  });
  const v2 = new V2Router({ gate, pool: composerOver([heldAccount("bot-001")], counters), push: NO_PUSH, removal: NO_REMOVAL });
  return { server: new ManagementServer(new Log(() => undefined), { v2 }), unauthorized: () => unauthorized };
}

test("a path outside the routers is refused from the headers without a secret: 401, closed, counted, no body read", async () => {
  const { server, unauthorized } = buildCounted();
  await server.listen("127.0.0.1", 0);
  try {
    const port = server.boundPort();
    const outcome = await new Promise<{ head: string; closed: boolean; sent: number }>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let head = "";
      let sent = 0;
      socket.on("data", (d) => (head += d.toString()));
      socket.on("close", () => {
        clearInterval(timer);
        resolve({ head, closed: true, sent });
      });
      socket.on("error", () => undefined);
      socket.write(`POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1048576\r\n\r\n`);
      const timer = setInterval(() => {
        sent += 1024;
        socket.write("a".repeat(1024));
      }, 5);
      setTimeout(() => socket.destroy(), 3000).unref();
    });
    assert.match(outcome.head, /^HTTP\/1\.1 401 /);
    assert.match(outcome.head, /connection: close/i);
    assert.equal(outcome.closed, true);
    assert.ok(outcome.sent < 512 * 1024, "the server closed before the body was sent");
    assert.equal(unauthorized(), 1);
  } finally {
    server.close();
  }
});

test("a path outside the routers with a valid secret is 404, and the read secret is honoured there", async () => {
  const { server, unauthorized } = buildCounted();
  await server.listen("127.0.0.1", 0);
  try {
    const base = `http://127.0.0.1:${String(server.boundPort())}`;
    assert.equal((await fetch(`${base}/x`, { headers: { authorization: `Bearer ${READ}` } })).status, 404);
    assert.equal((await fetch(`${base}/x`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${WRITE}` } })).status, 404);
    assert.equal((await fetch(`${base}/x`)).status, 401);
    assert.equal(unauthorized(), 1);
  } finally {
    server.close();
  }
});

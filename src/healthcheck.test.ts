import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AuthGate } from "./api/auth.js";
import { V2Router } from "./api/v2.js";
import { parseConfig } from "./config.js";
import { SecurityCounters } from "./health/pool-health.js";
import { isHealthy } from "./healthcheck.js";
import { Log } from "./log.js";
import { ManagementServer } from "./server.js";
import { composerOver, heldAccount, NOW, READ, WRITE } from "./test-support/v2-fixture.js";

const SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
const config = (extra: object = {}) =>
  parseConfig(JSON.stringify({ managementSecret: SECRET, dataDir: "/data", ...extra }));

/** A real listener (TCP on loopback and a Unix socket) over a pool holding `accounts`. */
async function withServer(
  accounts: ReturnType<typeof heldAccount>[],
  fn: (port: number, socketPath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "hc-"));
  const socketPath = join(dir, "m.sock");
  const counters = new SecurityCounters(() => NOW);
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => undefined);
  const v2 = new V2Router({
    gate,
    pool: composerOver(accounts, counters),
    push: { applyPush: () => Promise.resolve([]) },
    removal: { removeAccount: () => Promise.reject(new Error("unused")) },
  });
  const server = new ManagementServer(new Log(() => undefined), { v2 });
  await server.listen("127.0.0.1", 0);
  await server.listenSocket(socketPath);
  try {
    await fn(server.boundPort(), socketPath);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function unusedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const address = s.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => s.close(() => { resolve(); }));
  return port;
}

test("a container with no account yet is healthy, over loopback", async () => {
  await withServer([], async (port) => {
    assert.equal(await isHealthy(config({ listenHost: "127.0.0.1", listenPort: port })), true);
  });
});

test("a container whose one account is down is still healthy: the check asks Liveness, not /v1/health", async () => {
  await withServer([heldAccount("default", ["DMARKET_KEY_MISSING"])], async (port) => {
    assert.equal(await isHealthy(config({ listenHost: "127.0.0.1", listenPort: port })), true);
  });
});

test("a wildcard bind is asked on 127.0.0.1", async () => {
  await withServer([], async (port) => {
    assert.equal(await isHealthy(config({ listenHost: "0.0.0.0", listenPort: port })), true);
  });
});

test("with management.socketPath set the check goes over the Unix socket, not the TCP port", async () => {
  await withServer([heldAccount("default", ["DMARKET_KEY_MISSING"])], async (_port, socketPath) => {
    const dead = await unusedPort();
    assert.equal(await isHealthy(config({ listenPort: dead, management: { socketPath } })), true);
  });
});

test("the check sends no secret: a config whose secret the server does not know still passes", async () => {
  await withServer([], async (port) => {
    assert.equal(await isHealthy(config({ managementSecret: "9876543210987654321098765432109876543210987654321098765432109876", listenHost: "127.0.0.1", listenPort: port })), true);
  });
});

test("it fails only when nothing answers 200", async () => {
  assert.equal(await isHealthy(config({ listenHost: "127.0.0.1", listenPort: await unusedPort() })), false);
  const dir = mkdtempSync(join(tmpdir(), "hc-"));
  try {
    assert.equal(await isHealthy(config({ listenPort: await unusedPort(), management: { socketPath: join(dir, "none.sock") } })), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a listener on ::1 is asked on ::1", async (t) => {
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/v2/live" ? 200 : 404;
    res.end();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", resolve);
    });
  } catch {
    t.skip("IPv6 loopback is not available here");
    return;
  }
  try {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    assert.equal(await isHealthy(config({ listenHost: "::1", listenPort: port })), true);
  } finally {
    server.close();
  }
});

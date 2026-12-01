import assert from "node:assert/strict";
import { test } from "node:test";

import { parseConfig } from "./config.js";
import { isHealthy } from "./healthcheck.js";

const SECRET = "s".repeat(32);
const config = (extra: object = {}) =>
  parseConfig(JSON.stringify({ managementSecret: SECRET, dataDir: "/data", ...extra }));

const answering = (status: number, seen: { url?: string; auth?: string | undefined } = {}): typeof fetch =>
  ((input: URL, init?: RequestInit) => {
    seen.url = input.toString();
    seen.auth = new Headers(init?.headers).get("authorization") ?? undefined;
    return Promise.resolve(new Response("{}", { status }));
  }) as unknown as typeof fetch;

test("healthy on 200, unhealthy on the 503 a down SDK answers", async () => {
  assert.equal(await isHealthy(config(), answering(200)), true);
  assert.equal(await isHealthy(config(), answering(503)), false);
  assert.equal(await isHealthy(config(), answering(401)), false);
});

test("an unreachable SDK is unhealthy", async () => {
  const refuse = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
  assert.equal(await isHealthy(config(), refuse), false);
});

test("asks loopback on the configured port with the management bearer", async () => {
  const seen: { url?: string; auth?: string | undefined } = {};
  await isHealthy(config({ listenHost: "0.0.0.0", listenPort: 9001 }), answering(200, seen));
  assert.deepEqual(seen, { url: "http://127.0.0.1:9001/v1/health", auth: `Bearer ${SECRET}` });
});

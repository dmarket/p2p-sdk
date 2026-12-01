import { MANAGEMENT_SECRET, withRuntime } from "./test-support/runtime-harness.js";

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { ManagementApi } from "./api.js";
import { Log } from "./log.js";
import { proxyPinPath } from "./proxy-pin.js";
import { ManagementServer } from "./server.js";
import {
  OTHER_PUBLIC_KEY,
  OTHER_SECRET_KEY,
  OTHER_STEAM_ID,
  PUBLIC_KEY,
  SECRET_KEY,
  steamToken,
  T0,
  tokenPayload,
} from "./test-support/dmarket-stub.js";

const PROXY_USER = "trader-proxy-user";
const PROXY_PASSWORD = "proxy-pass-7f3a";
const PROXY_HOST = "203.0.113.7";
const PROXY = `http://${PROXY_USER}:${PROXY_PASSWORD}@${PROXY_HOST}:3128`;

test("no secret pushed through the api reaches a log line, an answer or health", () =>
  withRuntime(async ({ sdk, stub, lines, clock, settle, dataDir }) => {
    const server = new ManagementServer(new ManagementApi(MANAGEMENT_SECRET, sdk), new Log((line) => lines.push(line)));
    await server.listen("127.0.0.1", 0);
    const base = `http://127.0.0.1:${String(server.boundPort())}`;
    const tokens = [
      steamToken(),
      steamToken({ sub: OTHER_STEAM_ID }),
      steamToken({ aud: ["web", "renew"] }),
      steamToken({ expiresAtMs: T0 + 60 * 60_000 }),
    ];
    const answers: string[] = [];
    const call = async (method: string, path: string, body?: string, bearer = MANAGEMENT_SECRET) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}` },
        ...(body === undefined ? {} : { body }),
      });
      answers.push(`${String(response.status)} ${await response.text()}`);
      return response.status;
    };
    const key = (publicKey: string, secretKey: string) => JSON.stringify({ publicKey, secretKey });
    const token = (accessToken: string | undefined) => JSON.stringify({ accessToken });
    try {
      assert.equal(await call("PUT", "/v1/dmarket/key", key(PUBLIC_KEY, SECRET_KEY)), 204);
      assert.equal(await call("PUT", "/v1/steam/session", token(tokens[0])), 204);
      await settle();
      assert.equal(await call("PUT", "/v1/steam/session", token(tokens[1])), 409);
      assert.equal(await call("PUT", "/v1/steam/session", token(tokens[2])), 400);
      stub.otherKeyHeartbeat = { linkedSteamId: OTHER_STEAM_ID };
      assert.equal(await call("PUT", "/v1/dmarket/key", key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY)), 409);
      stub.otherKeyHeartbeat = { status: 502 };
      assert.equal(await call("PUT", "/v1/dmarket/key", key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY)), 503);
      assert.equal(await call("PUT", "/v1/dmarket/key", key(PUBLIC_KEY, `${SECRET_KEY}zz`)), 400);
      assert.equal(await call("PUT", "/v1/dmarket/key", `{"publicKey":"${PUBLIC_KEY}","secretKey":"${SECRET_KEY}`), 400);
      assert.equal(await call("PUT", "/v1/steam/session", token(tokens[0]), "wrong-bearer"), 401);
      const malformed = JSON.stringify({ accessToken: tokens[3], proxy: PROXY.replace("http:", "socks5:") });
      assert.equal(await call("PUT", "/v1/steam/session", malformed), 400);
      const proxied = JSON.stringify({ accessToken: tokens[3], proxy: PROXY });
      assert.equal(await call("PUT", "/v1/steam/session", proxied), 204);
      // Pinned now: the proxy cannot be dropped.
      assert.equal(await call("PUT", "/v1/steam/session", JSON.stringify({ accessToken: tokens[3], proxy: null })), 400);
      assert.equal(await call("PUT", "/v1/steam/session", token(tokens[3])), 204);
      clock.now += 2 * 60 * 60_000;
      await settle();
      assert.equal(await call("GET", "/v1/health"), 200);
    } finally {
      server.close();
    }

    const health = JSON.stringify(sdk.health());
    assert.ok(health.includes("STEAM_TOKEN_EXPIRED"), health);
    const proxy = [PROXY_USER, PROXY_PASSWORD, PROXY_HOST];
    const secrets = [SECRET_KEY, OTHER_SECRET_KEY, MANAGEMENT_SECRET, ...proxy, ...tokens.map(tokenPayload)];
    const pin = await readFile(proxyPinPath(dataDir), "utf8");
    for (const text of [...lines, ...answers, health, pin]) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `a secret leaked: ${text}`);
    }
    assert.ok(lines.length > 10 && answers.length === 14, `${String(lines.length)} lines, ${String(answers.length)} answers`);
  }));

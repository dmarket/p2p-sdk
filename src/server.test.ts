import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";

import { DEFAULT_BODY_LIMIT, AuthGate } from "./api/auth.js";
import { V1Router } from "./api/v1.js";
import { V2Router } from "./api/v2.js";
import { Log } from "./log.js";
import type { AccountPushResult, PushEntry } from "./pool/push.js";
import { ManagementServer } from "./server.js";
import { composerOver, READ, WRITE } from "./test-support/v2-fixture.js";

const AUTH = { authorization: `Bearer ${WRITE}` };

/** The push the routers hand to: records each token and answers every steam part accepted, or throws `fails`. */
function pushing(fails: Error | null = null) {
  const tokens: string[] = [];
  return {
    tokens,
    applyPush: (entries: readonly PushEntry[]): Promise<AccountPushResult[]> => {
      if (fails !== null) return Promise.reject(fails);
      for (const entry of entries) if (entry.steam?.accessToken !== undefined) tokens.push(entry.steam.accessToken);
      return Promise.resolve(
        entries.map((entry, index) => ({ index, accountId: String(entry.accountId), refusal: null, parts: { steam: { outcome: "accepted" as const } } })),
      );
    },
  };
}

/** A listener on loopback over both routers and one gate, the log lines it writes, and its address. */
async function serving(push: ReturnType<typeof pushing>, run: (base: string, lines: string[]) => Promise<void>): Promise<void> {
  const lines: string[] = [];
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => undefined);
  const pool = composerOver([]);
  const removal = { removeAccount: () => Promise.reject(new Error("unused")) };
  const server = new ManagementServer(new Log((line) => lines.push(line)), {
    v2: new V2Router({ gate, pool, push, removal }),
    v1: new V1Router({ gate, pool, push }),
  });
  await server.listen("127.0.0.1", 0);
  try {
    await run(`http://127.0.0.1:${String(server.boundPort())}`, lines);
  } finally {
    server.close();
  }
}

const fields = (line: string | undefined) => {
  const { ts, ...rest } = JSON.parse(line ?? "{}") as Record<string, unknown>;
  assert.equal(typeof ts, "string");
  return rest;
};

test("the management listener serves /v1 on loopback, behind the gate", async () => {
  const push = pushing();
  await serving(push, async (base, lines) => {
    const health = await fetch(`${base}/v1/health`, { headers: AUTH });
    assert.equal(health.status, 503);
    assert.ok((await health.text()).includes("DMARKET_KEY_MISSING"));

    const pushed = await fetch(`${base}/v1/steam/session`, {
      method: "PUT",
      headers: AUTH,
      body: '{"accessToken":"eyJ.secret.token"}',
    });
    assert.equal(pushed.status, 204);
    assert.deepEqual(push.tokens, ["eyJ.secret.token"]);

    assert.equal((await fetch(`${base}/v1/health`)).status, 401);
    assert.ok(
      lines.every((line) => !line.includes("eyJ.secret.token") && !line.includes(WRITE)),
      "a request log never carries a header or a body",
    );
  });
});

test("each request is logged by method, route without its query, and status only", async () => {
  await serving(pushing(), async (base, lines) => {
    await (await fetch(`${base}/v1/health?token=eyJ.query`, { headers: AUTH })).text();
    await (await fetch(`${base}/v1/steam/session`, { method: "PUT", body: "{}" })).text();
    await (await fetch(`${base}/elsewhere?token=eyJ.query`)).text();
    assert.deepEqual(lines.map(fields), [
      { level: "info", msg: "management request", method: "GET", route: "/v1/health", status: "503" },
      { level: "info", msg: "management request", method: "PUT", route: "/v1/steam/session", status: "401" },
      { level: "info", msg: "management request", method: "GET", route: "/elsewhere", status: "401" },
    ]);
  });
});

test("every answer is json and never cached", async () => {
  await serving(pushing(), async (base) => {
    for (const response of [
      await fetch(`${base}/v1/health`, { headers: AUTH }),
      await fetch(`${base}/v1/steam/session`, { method: "PUT", headers: AUTH, body: '{"accessToken":"t"}' }),
      await fetch(`${base}/v1/nowhere`, { headers: AUTH }),
      await fetch(`${base}/v1/health`),
      await fetch(`${base}/elsewhere`),
    ]) {
      assert.equal(response.headers.get("content-type"), "application/json", String(response.status));
      assert.equal(response.headers.get("cache-control"), "no-store", String(response.status));
    }
  });
});

test("no path reads a body before the gate: a body without a bearer is refused from the headers, a large one with it never reaches the push", async () => {
  const push = pushing();
  await serving(push, async (base, lines) => {
    const large = JSON.stringify({ accessToken: "a".repeat(DEFAULT_BODY_LIMIT) });
    for (const path of ["/v1/steam/session", "/v1/dmarket/key", "/v2/push", "/elsewhere"]) {
      const answer = await put(`${base}${path}`, large);
      assert.equal(answer.status, 401, path);
    }
    const tooLarge = await fetch(`${base}/v1/steam/session`, { method: "PUT", headers: AUTH, body: large });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(push.tokens, [], "no body reached the push");
    assert.ok(!lines.join("").includes("aaaa"));
  });
});

test("a handler that throws answers 500 without its error", async () => {
  await serving(pushing(new Error("boom eyJ.secret.token")), async (base, lines) => {
    const response = await fetch(`${base}/v1/steam/session`, {
      method: "PUT",
      headers: AUTH,
      body: '{"accessToken":"eyJ.secret.token"}',
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "INTERNAL", reason: "the request could not be handled" });
    assert.deepEqual(fields(lines[0]), {
      level: "info",
      msg: "management request",
      method: "PUT",
      route: "/v1/steam/session",
      status: "500",
    });
    assert.ok(!lines.join("").includes("boom"));
  });
});

/** A PUT with no bearer through `node:http`: the answer to a body the server stops reading, or the socket error. */
function put(url: string, body: string): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { method: "PUT" }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => {
        resolve({ status: response.statusCode, body: text });
      });
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

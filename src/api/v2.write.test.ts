import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SecurityCounters } from "../health/pool-health.js";
import { Log } from "../log.js";
import type { AccountPushResult, PushEntry } from "../pool/push.js";
import type { RemovalOutcome } from "../pool/removal.js";
import { ManagementServer } from "../server.js";
import { composerOver, heldAccount, NOW, READ, WRITE } from "../test-support/v2-fixture.js";
import { AuthGate } from "./auth.js";
import { V2Router } from "./v2.js";

const SECRET_KEY = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const TOKEN = "eyJ-secret-token-value";
const PROXY = "socks5://user:hunter2@203.0.113.7:1080";

interface Fakes {
  pushCalls: { entries: readonly PushEntry[]; peer: string }[];
  removeCalls: { accountId: string; force: boolean; peer: string }[];
  pushGate: Promise<void> | null;
  pushThrows: Error | null;
  removal: RemovalOutcome;
  lines: string[];
}

function resultFor(entry: PushEntry, index: number): AccountPushResult {
  const id = typeof entry.accountId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(entry.accountId) ? entry.accountId : null;
  return id === null
    ? { index, accountId: null, refusal: { error: "INVALID_ACCOUNT_ID", reason: "bad id" }, parts: {} }
    : { index, accountId: id, refusal: null, parts: entry.steam ? { steam: { outcome: "accepted" } } : {} };
}

async function withServer(fn: (base: string, f: Fakes, server: ManagementServer) => Promise<void>): Promise<void> {
  const f: Fakes = {
    pushCalls: [],
    removeCalls: [],
    pushGate: null,
    pushThrows: null,
    removal: { ok: true, result: { accountId: "bot-001", forced: false, affectedDeals: [] } },
    lines: [],
  };
  const counters = new SecurityCounters(() => NOW);
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => { counters.recordUnauthorized(); });
  const deps = {
    gate,
    pool: composerOver([heldAccount("bot-001")], counters),
    push: {
      applyPush: async (entries: readonly PushEntry[], context: { peer: string }) => {
        f.pushCalls.push({ entries, peer: context.peer });
        if (f.pushGate !== null) await f.pushGate;
        if (f.pushThrows !== null) throw f.pushThrows;
        return entries.map(resultFor);
      },
    },
    removal: {
      removeAccount: (accountId: string, force: boolean, context: { peer: string }) => {
        f.removeCalls.push({ accountId, force, peer: context.peer });
        return Promise.resolve(f.removal);
      },
    },
  };
  const v2 = new V2Router(deps);
  const server = new ManagementServer(new Log((line) => f.lines.push(line)), { v2 });
  await server.listen("127.0.0.1", 0);
  try {
    await fn(`http://127.0.0.1:${String(server.boundPort())}`, f, server);
  } finally {
    server.close();
  }
}

const call = (base: string, method: string, path: string, secret: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(secret === null ? {} : { authorization: `Bearer ${secret}` }), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });

const account = (id: string, extra: object = {}) => ({ accountId: id, ...extra });

test("a batch answers 200 with one result per entry in request order; a bad id is accountId null and never echoed", async () => {
  await withServer(async (base, f) => {
    const answer = await call(base, "POST", "/v2/push", WRITE, {
      accounts: [account("a", { steam: { accessToken: TOKEN } }), account("bad id!"), account("c")],
    });
    assert.equal(answer.status, 200);
    const text = await answer.text();
    const body = JSON.parse(text) as { results: AccountPushResult[] };
    assert.deepEqual(body.results.map((r) => r.index), [0, 1, 2]);
    assert.equal(body.results[1]?.accountId, null);
    assert.equal(body.results[1].refusal?.error, "INVALID_ACCOUNT_ID");
    assert.ok(!text.includes("bad id!") && !text.includes(TOKEN));
    assert.equal(f.pushCalls.length, 1);
    assert.equal(f.pushCalls[0]?.entries.length, 3);
  });
});

test("POST /v2/push: bodies that are not {accounts:[1..1000]} are 400 INVALID_BODY and apply nothing", async () => {
  await withServer(async (base, f) => {
    const many = Array.from({ length: 1001 }, (_, i) => account(`a${String(i)}`));
    for (const body of [{ accounts: [] }, { accounts: many }, { nope: 1 }, "not json", "[]", { accounts: "x" }]) {
      const answer = await call(base, "POST", "/v2/push", WRITE, body);
      assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 30));
      assert.equal(((await answer.json()) as { error: string }).error, "INVALID_BODY");
    }
    assert.equal(f.pushCalls.length, 0);
  });
});

test("POST /v2/push: exactly 1000 entries is a well-formed batch", async () => {
  await withServer(async (base) => {
    const accounts = Array.from({ length: 1000 }, (_, i) => account(`a${String(i)}`));
    assert.equal((await call(base, "POST", "/v2/push", WRITE, { accounts })).status, 200);
  });
});

test("edge: 4 MiB + 1 on /v2/push and 16 KiB + 1 on PATCH are 413 BODY_TOO_LARGE with nothing applied", async () => {
  await withServer(async (base, f) => {
    const big = await call(base, "POST", "/v2/push", WRITE, " ".repeat(4 * 1024 * 1024 + 1));
    assert.equal(big.status, 413);
    assert.equal(((await big.json()) as { error: string }).error, "BODY_TOO_LARGE");
    const patch = await call(base, "PATCH", "/v2/accounts/bot-001", WRITE, " ".repeat(16 * 1024 + 1));
    assert.equal(patch.status, 413);
    assert.equal(f.pushCalls.length, 0);
  });
});

test("every write route refuses no secret and the read secret with 401, before the body is read", async () => {
  await withServer(async (base, f) => {
    for (const secret of [null, "wrong", READ]) {
      for (const [method, path] of [["POST", "/v2/push"], ["PATCH", "/v2/accounts/bot-001"], ["DELETE", "/v2/accounts/bot-001"]] as const) {
        const answer = await call(base, method, path, secret, method === "DELETE" ? undefined : { accounts: [account("a")] });
        assert.equal(answer.status, 401, `${method} ${path} ${String(secret)}`);
        assert.equal(((await answer.json()) as { error: string }).error, "UNAUTHORIZED");
      }
    }
    // No bearer + oversized body: 401 first.
    const oversized = await call(base, "POST", "/v2/push", null, " ".repeat(4 * 1024 * 1024 + 1)).catch(() => null);
    if (oversized !== null) assert.equal(oversized.status, 401);
    assert.equal(f.pushCalls.length + f.removeCalls.length, 0);
  });
});

test("a second concurrent POST /v2/push is 429 PUSH_IN_PROGRESS with Retry-After, the first is unaffected, a later push is served", async () => {
  await withServer(async (base, f) => {
    let release: () => void = () => undefined;
    f.pushGate = new Promise<void>((r) => { release = r; });
    const first = call(base, "POST", "/v2/push", WRITE, { accounts: [account("a")] });
    for (let i = 0; i < 100 && f.pushCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.pushCalls.length, 1, "the first push is in flight");

    const second = await call(base, "POST", "/v2/push", WRITE, { accounts: [account("b")] });
    assert.equal(second.status, 429);
    assert.ok(second.headers.get("retry-after") !== null, "Retry-After");
    assert.equal(((await second.json()) as { error: string }).error, "PUSH_IN_PROGRESS");
    assert.equal(f.pushCalls.length, 1, "the second body was never applied");

    release();
    assert.equal((await first).status, 200);
    f.pushGate = null;
    assert.equal((await call(base, "POST", "/v2/push", WRITE, { accounts: [account("c")] })).status, 200);
  });
});

test("a push whose connection drops mid-body releases the gate", async () => {
  await withServer(async (base, f, server) => {
    await new Promise<void>((resolve) => {
      const req = request(`${base}/v2/push`, { method: "POST", headers: { authorization: `Bearer ${WRITE}`, "content-length": "100000" } });
      req.on("error", () => undefined);
      req.write('{"accounts":[');
      setTimeout(() => { req.destroy(); setTimeout(resolve, 100); }, 50);
    });
    assert.equal(server.boundPort() > 0, true);
    const next = await call(base, "POST", "/v2/push", WRITE, { accounts: [account("a")] });
    assert.equal(next.status, 200);
    assert.equal(f.pushCalls.length, 1);
  });
});

test("the audit peer reaches applyPush and removeAccount over TCP and names unix over the socket", async () => {
  await withServer(async (base, f, server) => {
    await call(base, "POST", "/v2/push", WRITE, { accounts: [account("a")] });
    await call(base, "DELETE", "/v2/accounts/bot-001", WRITE);
    assert.match(f.pushCalls[0]?.peer ?? "", /127\.0\.0\.1/);
    assert.match(f.removeCalls[0]?.peer ?? "", /127\.0\.0\.1/);

    const dir = mkdtempSync(join(tmpdir(), "sap-w-"));
    try {
      await server.listenSocket(join(dir, "m.sock"));
      const status = await new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ accounts: [account("s")] });
        request({ socketPath: join(dir, "m.sock"), path: "/v2/push", method: "POST", headers: { authorization: `Bearer ${WRITE}`, "content-length": String(Buffer.byteLength(body)) } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject).end(body);
      });
      assert.equal(status, 200);
      assert.ok((f.pushCalls[1]?.peer ?? "").startsWith("unix"), `peer ${String(f.pushCalls[1]?.peer)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("PATCH pushes one entry for the path id and answers its AccountPushResult with index 0", async () => {
  await withServer(async (base, f) => {
    const answer = await call(base, "PATCH", "/v2/accounts/bot-001", WRITE, { steam: { proxy: PROXY } });
    assert.equal(answer.status, 200);
    const body = (await answer.json()) as AccountPushResult;
    assert.equal(body.index, 0);
    assert.equal(body.accountId, "bot-001");
    assert.equal(f.pushCalls[0]?.entries.length, 1);
    const entry = f.pushCalls.at(0)?.entries.at(0);
    assert.ok(entry);
    assert.equal(entry.accountId, "bot-001");
    assert.deepEqual(entry.steam, { proxy: PROXY });
  });
});

test("PATCH: an empty body, no parts, or an invalid account id is 400 and nothing is applied", async () => {
  await withServer(async (base, f) => {
    for (const body of [{}, "nope", { unknown: 1 }]) {
      const answer = await call(base, "PATCH", "/v2/accounts/bot-001", WRITE, body);
      assert.equal(answer.status, 400);
      assert.equal(((await answer.json()) as { error: string }).error, "INVALID_BODY");
    }
    const badId = await call(base, "PATCH", "/v2/accounts/a%20b", WRITE, { steamWrites: false });
    assert.equal(badId.status, 400);
    const text = await badId.text();
    assert.equal((JSON.parse(text) as { error: string }).error, "INVALID_ACCOUNT_ID");
    assert.ok(!text.includes("a b") && !text.includes("a%20b"));
    assert.equal(f.pushCalls.length, 0);
  });
});

test("DELETE: 200 RemovalResult, force parsed as true|false, anything else 400 INVALID_QUERY", async () => {
  await withServer(async (base, f) => {
    f.removal = { ok: true, result: { accountId: "bot-001", forced: true, affectedDeals: [{ dealId: "d1", deadline: null }] } };
    const forced = await call(base, "DELETE", "/v2/accounts/bot-001?force=true", WRITE);
    assert.equal(forced.status, 200);
    assert.deepEqual(await forced.json(), { accountId: "bot-001", forced: true, affectedDeals: [{ dealId: "d1", deadline: null }] });
    await call(base, "DELETE", "/v2/accounts/bot-001", WRITE);
    await call(base, "DELETE", "/v2/accounts/bot-001?force=false", WRITE);
    assert.deepEqual(f.removeCalls.map((c) => c.force), [true, false, false]);

    const bad = await call(base, "DELETE", "/v2/accounts/bot-001?force=yes", WRITE);
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, "INVALID_QUERY");
    const badId = await call(base, "DELETE", "/v2/accounts/a%20b", WRITE);
    assert.equal(badId.status, 400);
    assert.equal(f.removeCalls.length, 3);
  });
});

test("DELETE: 404 ACCOUNT_NOT_FOUND, and 409 ACCOUNT_HAS_OPEN_DEALS names the open deals", async () => {
  await withServer(async (base, f) => {
    f.removal = { ok: false, error: "ACCOUNT_NOT_FOUND" };
    const missing = await call(base, "DELETE", "/v2/accounts/nope", WRITE);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: string }).error, "ACCOUNT_NOT_FOUND");

    f.removal = { ok: false, error: "ACCOUNT_HAS_OPEN_DEALS", details: { openDeals: [{ dealId: "d9", deadline: "2026-12-10T00:00:00.000Z" }] } };
    const open = await call(base, "DELETE", "/v2/accounts/bot-001", WRITE);
    assert.equal(open.status, 409);
    const body = (await open.json()) as { error: string; details: { openDeals: { dealId: string }[] } };
    assert.equal(body.error, "ACCOUNT_HAS_OPEN_DEALS");
    assert.deepEqual(body.details.openDeals.map((d) => d.dealId), ["d9"]);
  });
});

test("a push service that throws with a credential is 500 INTERNAL, and neither answer nor log holds it", async () => {
  await withServer(async (base, f) => {
    f.pushThrows = new Error(`boom ${SECRET_KEY} ${TOKEN} ${PROXY}`);
    const answer = await call(base, "POST", "/v2/push", WRITE, { accounts: [account("a", { steam: { accessToken: TOKEN, proxy: PROXY } })] });
    assert.equal(answer.status, 500);
    const text = await answer.text();
    assert.equal((JSON.parse(text) as { error: string }).error, "INTERNAL");
    const everything = [text, ...f.lines].join("\n");
    for (const secret of [SECRET_KEY, TOKEN, PROXY, "hunter2", "203.0.113.7"]) assert.ok(!everything.includes(secret), `leaked ${secret}`);

    const patch = await call(base, "PATCH", "/v2/accounts/bot-001", WRITE, { steam: { accessToken: TOKEN } });
    assert.equal(patch.status, 500);
    assert.ok(![await patch.text(), ...f.lines].join("\n").includes(TOKEN));
  });
});

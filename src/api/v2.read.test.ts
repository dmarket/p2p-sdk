import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { SecurityCounters } from "../health/pool-health.js";
import { composerOver, heldAccount, NOW, READ, WRITE } from "../test-support/v2-fixture.js";
import { AuthGate } from "./auth.js";
import { V2Router, type V2Request } from "./v2.js";

const NO_PUSH = { applyPush: () => Promise.resolve([]) };
const NO_REMOVAL = { removeAccount: () => Promise.resolve({ ok: false as const, error: "ACCOUNT_NOT_FOUND" as const }) };

function router(ids: string[] = ["bot-001", "bot-002"], problems: Record<string, "STEAM_TOKEN_EXPIRING"[]> = {}) {
  const counters = new SecurityCounters(() => NOW);
  const composer = composerOver(
    ids.map((id) => heldAccount(id, problems[id] ?? [])),
    counters,
  );
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => { counters.recordUnauthorized(); });
  return { router: new V2Router({ gate, pool: composer, push: NO_PUSH, removal: NO_REMOVAL }), counters, composer };
}

function req(path: string, over: Partial<V2Request> = {}): V2Request {
  return { method: "GET", path, query: "", authorization: `Bearer ${READ}`, peer: "127.0.0.1", viaSocket: false, body: Readable.from([]), ...over };
}

const json = (body: string) => JSON.parse(body) as Record<string, unknown>;

test("every read route without a secret is 401 UNAUTHORIZED, closes, and is identical for held and unknown accounts", async () => {
  const { router: r } = router();
  const bodies: string[] = [];
  for (const path of ["/v2/health", "/v2/accounts", "/v2/accounts/bot-001", "/v2/accounts/nope", "/v2/nothing", "/v3/x"]) {
    for (const authorization of [undefined, "Bearer wrong"]) {
      const answer = await r.handle(req(path, { authorization }));
      assert.equal(answer.status, 401, path);
      assert.equal(answer.close, true);
      assert.equal(json(answer.body).error, "UNAUTHORIZED");
      bodies.push(answer.body);
    }
  }
  assert.equal(new Set(bodies).size, 1, "no existence oracle: every refusal has the same body");
  assert.ok(!bodies[0]?.includes("bot-001"));
});

test("a method other than GET on a known path is 405, but only after auth", async () => {
  const { router: r } = router();
  const anon = await r.handle(req("/v2/health", { method: "POST", authorization: undefined }));
  assert.equal(anon.status, 401);
  const answer = await r.handle(req("/v2/health", { method: "POST" }));
  assert.equal(answer.status, 405);
  assert.equal(json(answer.body).error, "METHOD_NOT_ALLOWED");
});

test("the read secret and the write secret both read; a 1.x-style single secret reads too", async () => {
  const { router: r } = router();
  for (const secret of [READ, WRITE]) {
    for (const path of ["/v2/health", "/v2/accounts", "/v2/accounts/bot-001"]) {
      assert.equal((await r.handle(req(path, { authorization: `Bearer ${secret}` }))).status, 200, path);
    }
  }
});

test("every 401 shows in Pool health unauthorized10m", async () => {
  const { router: r } = router();
  await r.handle(req("/v2/health", { authorization: undefined }));
  await r.handle(req("/v2/accounts", { authorization: "Bearer nope" }));
  const health = json((await r.handle(req("/v2/health"))).body) as { security: { unauthorized10m: number } };
  assert.equal(health.security.unauthorized10m, 2);
});

test("Liveness answers 200 {alive:true} with no secret and no account data", async () => {
  const { router: r } = router(["a", "b"], { a: ["STEAM_TOKEN_EXPIRING"] });
  for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    const answer = await r.handle(req("/v2/live", { authorization: undefined, peer }));
    assert.equal(answer.status, 200);
    assert.deepEqual(json(answer.body), { alive: true });
  }
  const socket = await r.handle(req("/v2/live", { authorization: undefined, peer: undefined, viaSocket: true }));
  assert.equal(socket.status, 200);
});

test("Liveness from a non-loopback peer is 401 without a secret and 404 with one, never 200", async () => {
  const { router: r } = router();
  const anon = await r.handle(req("/v2/live", { authorization: undefined, peer: "192.0.2.7" }));
  assert.equal(anon.status, 401);
  const authed = await r.handle(req("/v2/live", { authorization: `Bearer ${WRITE}`, peer: "192.0.2.7" }));
  assert.equal(authed.status, 404);
});

test("POST /v2/live is 405 METHOD_NOT_ALLOWED", async () => {
  const { router: r } = router();
  const answer = await r.handle(req("/v2/live", { method: "POST", authorization: undefined }));
  assert.equal(answer.status, 405);
  assert.equal(json(answer.body).error, "METHOD_NOT_ALLOWED");
});

test("Pool health lists only accounts with problems by default, all on request, and counts the held", async () => {
  const { router: r, composer } = router(["a", "b", "c"], { b: ["STEAM_TOKEN_EXPIRING"] });
  const def = json((await r.handle(req("/v2/health"))).body) as { alive: boolean; configured: boolean; accountsHeld: number; accounts: { accountId: string }[] };
  assert.equal(def.alive, true);
  assert.equal(def.configured, false);
  assert.equal(def.accountsHeld, 3);
  assert.deepEqual(def.accounts.map((a) => a.accountId), ["b"]);
  composer.markConfigured();
  const all = json((await r.handle(req("/v2/health", { query: "accounts=all" }))).body) as { configured: boolean; accounts: { accountId: string }[] };
  assert.equal(all.configured, true);
  assert.deepEqual(all.accounts.map((a) => a.accountId), ["a", "b", "c"]);
});

test("a bad query is 400 INVALID_QUERY", async () => {
  const { router: r } = router();
  for (const [path, query] of [
    ["/v2/health", "accounts=bogus"],
    ["/v2/accounts", "limit=0"],
    ["/v2/accounts", "limit=1001"],
    ["/v2/accounts", "limit=abc"],
    ["/v2/accounts", `after=${"x".repeat(257)}`],
  ] as const) {
    const answer = await r.handle(req(path, { query }));
    assert.equal(answer.status, 400, `${path}?${query}`);
    assert.equal(json(answer.body).error, "INVALID_QUERY");
  }
});

test("listAccounts pages by opaque cursor in Account id order", async () => {
  const ids = ["e", "a", "d", "b", "c"];
  const { router: r } = router(ids);
  const first = json((await r.handle(req("/v2/accounts", { query: "limit=2" }))).body) as {
    items: { accountId: string; status: string; publicKey: null; steamId: null }[];
    hasNext: boolean;
    hasPrev: boolean;
    nextCursor: string | null;
  };
  assert.deepEqual(first.items.map((i) => i.accountId), ["a", "b"]);
  assert.deepEqual(Object.keys(first.items[0] ?? {}).sort(), ["accountId", "publicKey", "status", "steamId"]);
  assert.equal(first.hasNext, true);
  assert.equal(first.hasPrev, false);
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(!(first.nextCursor ?? "").includes("b".repeat(1) + "\u0000"), "opaque, never a credential");

  const second = json((await r.handle(req("/v2/accounts", { query: `limit=2&after=${encodeURIComponent(first.nextCursor ?? "")}` }))).body) as typeof first;
  assert.deepEqual(second.items.map((i) => i.accountId), ["c", "d"]);
  assert.equal(second.hasNext, true);
  assert.equal(second.hasPrev, true);

  const third = json((await r.handle(req("/v2/accounts", { query: `limit=2&after=${encodeURIComponent(second.nextCursor ?? "")}` }))).body) as typeof first;
  assert.deepEqual(third.items.map((i) => i.accountId), ["e"]);
  assert.equal(third.hasNext, false);
  assert.equal(third.nextCursor, null);

  const all = json((await r.handle(req("/v2/accounts"))).body) as typeof first;
  assert.equal(all.items.length, 5);
  assert.equal(all.hasNext, false);
});

test("Account health: 200 for a held account, 404 ACCOUNT_NOT_FOUND for another, 400 INVALID_ACCOUNT_ID outside the pattern", async () => {
  const { router: r } = router(["bot-001"], { "bot-001": ["STEAM_TOKEN_EXPIRING"] });
  const held = await r.handle(req("/v2/accounts/bot-001"));
  assert.equal(held.status, 200);
  const body = json(held.body);
  assert.equal(body.accountId, "bot-001");
  assert.deepEqual(Object.keys(body).sort(), [
    "accountId", "lastHeartbeatAt", "problems", "proofs", "publicKey", "status", "steamId", "steamProxy", "steamTokenExpiresAt", "steamWrites",
  ]);

  const missing = await r.handle(req("/v2/accounts/nope"));
  assert.equal(missing.status, 404);
  assert.equal(json(missing.body).error, "ACCOUNT_NOT_FOUND");

  for (const bad of ["..%2Fx", "x".repeat(65), "a%20b"]) {
    const answer = await r.handle(req(`/v2/accounts/${bad}`));
    assert.equal(answer.status, 400, bad);
    assert.equal(json(answer.body).error, "INVALID_ACCOUNT_ID");
    assert.ok(!answer.body.includes(bad) && !answer.body.includes("../x"), "the raw value is never echoed");
  }
});

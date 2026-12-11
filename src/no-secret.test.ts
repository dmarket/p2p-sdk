import "./test-support/offline.js";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { processLibrary, startApp, type ProcessLibrary } from "./app.js";
import { parseConfig } from "./config.js";
import { Log } from "./log.js";
import {
  DmarketStub,
  OTHER_PUBLIC_KEY,
  OTHER_SECRET_KEY,
  OTHER_STEAM_ID,
  PUBLIC_KEY,
  SECRET_KEY,
  steamToken,
  T0,
  tokenPayload,
} from "./test-support/dmarket-stub.js";
import { refusedHosts } from "./test-support/offline.js";
import {
  assertNoSecretIn,
  assertNoSecretOnDisk,
  keyPair,
  proxyCredentials,
  proxyForms,
  secretKeyForms,
  type Secret,
} from "./test-support/secret-scan.js";

const MANAGEMENT_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
const PROXY_USER = "trader-proxy-user";
const PROXY_PASSWORD = "proxy-pass-7f3a";
const PROXY_HOST = "203.0.113.7";
const PROXY = `http://${PROXY_USER}:${PROXY_PASSWORD}@${PROXY_HOST}:3128`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return address.port;
}

test("no secret pushed through the api reaches a log line, an answer or health", async () => {
  const stub = await DmarketStub.start();
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-no-secret-"));
  const clock = { now: T0 };
  const lines: string[] = [];
  const app = await startApp({
    config: parseConfig(
      JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir, listenPort: await freePort(), dmarketBaseUrl: stub.baseUrl }),
    ),
    log: new Log((line) => lines.push(line), () => clock.now),
    env: {},
    nowMs: () => clock.now,
  });
  const base = `http://127.0.0.1:${String(app.port())}`;
  // Until DMarket has seen as much twice in a row and nothing is in flight, a cycle a push started is still on its way.
  const settle = async () => {
    let previous = -1;
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const seen = stub.requests.length;
      if (seen === previous && stub.inFlight === 0) return;
      previous = seen;
    }
    throw new Error("the tracker kept sending");
  };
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
  let health: string;
  try {
    assert.equal(await call("PUT", "/v1/dmarket/key", key(PUBLIC_KEY, SECRET_KEY)), 204);
    assert.equal(await call("PUT", "/v1/steam/session", token(tokens[0])), 204);
    await settle();
    assert.equal(await call("PUT", "/v1/steam/session", token(tokens[1])), 409);
    assert.equal(await call("PUT", "/v1/steam/session", token(tokens[2])), 400);
    stub.otherKeyUser = { steamId: OTHER_STEAM_ID };
    assert.equal(await call("PUT", "/v1/dmarket/key", key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY)), 409);
    stub.otherKeyUser = { status: 502 };
    assert.equal(await call("PUT", "/v1/dmarket/key", key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY)), 503);
    assert.equal(await call("PUT", "/v1/dmarket/key", key(PUBLIC_KEY, `${SECRET_KEY}zz`)), 400);
    assert.equal(await call("PUT", "/v1/dmarket/key", `{"publicKey":"${PUBLIC_KEY}","secretKey":"${SECRET_KEY}`), 400);
    assert.equal(await call("PUT", "/v1/steam/session", token(tokens[0]), "wrong-bearer"), 401);
    const malformed = JSON.stringify({ accessToken: tokens[3], proxy: PROXY.replace("http:", "socks5:") });
    assert.equal(await call("PUT", "/v1/steam/session", malformed), 400);
    const proxied = JSON.stringify({ accessToken: tokens[3], proxy: PROXY });
    assert.equal(await call("PUT", "/v1/steam/session", proxied), 204);
    // Held now: the proxy cannot be dropped.
    assert.equal(await call("PUT", "/v1/steam/session", JSON.stringify({ accessToken: tokens[3], proxy: null })), 400);
    assert.equal(await call("PUT", "/v1/steam/session", token(tokens[3])), 204);
    clock.now += 2 * 60 * 60_000;
    await settle();
    assert.equal(await call("GET", "/v1/health"), 200);
    health = (answers.at(-1) ?? "").slice(4);
    assert.equal(await call("GET", "/v2/health?accounts=all"), 200);
  } finally {
    await app.close();
    await stub.close();
    await rm(dataDir, { recursive: true, force: true });
  }

  assert.ok(health.includes("STEAM_TOKEN_EXPIRED"), health);
  assert.deepEqual(refusedHosts, [], "nothing but the stub was called");
  const proxy = [PROXY_USER, PROXY_PASSWORD, PROXY_HOST];
  const secrets = [SECRET_KEY, OTHER_SECRET_KEY, MANAGEMENT_SECRET, ...proxy, ...tokens.map(tokenPayload)];
  for (const text of [...lines, ...answers]) {
    for (const secret of secrets) assert.ok(!text.includes(secret), `a secret leaked: ${text}`);
  }
  assert.ok(lines.length > 10 && answers.length === 15, `${String(lines.length)} lines, ${String(answers.length)} answers`);
});

// ---- batches, logs and the data directory, and the probe without a secret ----------------------------------------

const READ_SECRET = randomBytes(32).toString("hex");

/** One Seller account of a batch: its key, its Steam account and token, and its proxy if it has one. */
interface Seller {
  readonly id: string;
  readonly publicKey: string;
  readonly secretKey: string;
  readonly steamId: string;
  readonly token: string;
  readonly proxy?: { readonly url: string; readonly user: string; readonly pass: string };
}

let sellers = 0;

function seller(id: string, options: { proxied?: boolean; steamId?: string } = {}): Seller {
  sellers += 1;
  const { publicKey, secretKey } = keyPair();
  const steamId = options.steamId ?? `76561198${String(100_000_000 + sellers).slice(-9)}`;
  // A token unique to this seller: `iat` differs per seller, so its payload does.
  const token = steamToken({ sub: steamId, expiresAtMs: T0 + 24 * 60 * 60_000 + sellers * 1000 });
  if (options.proxied !== true) return { id, publicKey, secretKey, steamId, token };
  const { user, pass } = proxyCredentials(id);
  return { id, publicKey, secretKey, steamId, token, proxy: { url: `http://${user}:${pass}@203.0.113.${String(sellers % 250)}:3128`, user, pass } };
}

function secretsOf(s: Seller): Secret[] {
  return [
    ...secretKeyForms(`${s.id} secret key`, s.secretKey),
    { name: `${s.id} token`, value: tokenPayload(s.token) },
    ...(s.proxy === undefined ? [] : proxyForms(`${s.id} proxy`, s.proxy.url, s.proxy.user, s.proxy.pass)),
  ];
}

function entry(s: Seller, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountId: s.id,
    dmarketKey: { publicKey: s.publicKey, secretKey: s.secretKey },
    steam: { accessToken: s.token, ...(s.proxy === undefined ? {} : { proxy: s.proxy.url }) },
    steamWrites: true,
    ...over,
  };
}

interface Pool {
  readonly base: string;
  readonly stub: DmarketStub;
  readonly dataDir: string;
  readonly lines: string[];
  readonly answers: string[];
  readonly clock: { now: number };
  /** Sends a request with `bearer` (the write secret by default), records the answer, returns status and body. */
  call(method: string, path: string, body?: string, bearer?: string | null): Promise<{ status: number; body: string }>;
  /** Waits until DMarket has seen as much twice in a row and nothing is in flight. */
  settle(): Promise<void>;
}

/**
 * A whole process (`startApp`) on a fresh data directory with a read and a write secret, a DMarket stub that answers
 * each key after its seller (`sellersByKey`), first cycles at once; the directory is kept for `run` to scan and
 * removed after.
 */
async function withPool(
  run: (pool: Pool) => Promise<void>,
  options: { maxAccounts?: number; library?: ProcessLibrary; sellersByKey?: Map<string, Seller> } = {},
): Promise<void> {
  const stub = await DmarketStub.start();
  const byKey = options.sellersByKey ?? new Map<string, Seller>();
  stub.userFor = (apiKey) => {
    const s = apiKey === undefined ? undefined : byKey.get(apiKey);
    return s === undefined ? undefined : { steamId: s.steamId };
  };
  stub.heartbeatFor = (apiKey) => {
    const s = apiKey === undefined ? undefined : byKey.get(apiKey);
    return s === undefined ? undefined : { linkedSteamId: s.steamId };
  };
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-no-secret-pool-"));
  const clock = { now: T0 };
  const lines: string[] = [];
  const answers: string[] = [];
  const app = await startApp({
    config: parseConfig(
      JSON.stringify({
        management: { writeSecrets: [MANAGEMENT_SECRET], readSecrets: [READ_SECRET] },
        dataDir,
        listenPort: await freePort(),
        dmarketBaseUrl: stub.baseUrl,
        pool: { maxAccounts: options.maxAccounts ?? 50 },
      }),
    ),
    log: new Log((line) => lines.push(line), () => clock.now),
    env: {},
    nowMs: () => clock.now,
    random: () => 0,
    ...(options.library === undefined ? {} : { library: options.library }),
  }).catch(async (error: unknown) => {
    await stub.close();
    await rm(dataDir, { recursive: true, force: true });
    throw error;
  });
  const base = `http://127.0.0.1:${String(app.port())}`;
  const pool: Pool = {
    base,
    stub,
    dataDir,
    lines,
    answers,
    clock,
    async call(method, path, body, bearer = MANAGEMENT_SECRET) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
        ...(body === undefined ? {} : { body }),
      });
      const text = await response.text();
      answers.push(`${String(response.status)} ${text}`);
      return { status: response.status, body: text };
    },
    async settle() {
      let previous = -1;
      for (let i = 0; i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const seen = stub.requests.length;
        if (seen === previous && stub.inFlight === 0) return;
        previous = seen;
      }
      throw new Error("the trackers kept sending");
    },
  };
  try {
    await run(pool);
  } finally {
    await app.close();
    await stub.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Results = { results: { accountId: string | null; refusal: { error: string } | null; parts: Record<string, { outcome: string; error?: string }> }[] };

/** Whether the result for `index` refused the account or any of its parts. */
function refusedAt(answer: string, index: number): boolean {
  const result = (JSON.parse(answer) as Results).results[index];
  if (result === undefined) return false;
  return result.refusal !== null || Object.values(result.parts).some((p) => p.outcome === "refused");
}

test("a batch push with bad parts, then patch, removal and /v1, leaves no credential in a log line, an answer or the data directory", async () => {
  const valid = [0, 1, 2, 3, 4, 5].map((i) => seller(`acct-${String(i)}`, { proxied: i % 2 === 0 }));
  const malformed = seller("acct-malformed");
  const refusedByDmarket = seller("acct-refused");
  const unreachable = seller("acct-unreachable");
  const wrongSteam = seller("acct-wrong-steam");
  const badProxy = seller("acct-bad-proxy", { proxied: true });
  const repeatFirst = seller("acct-repeat");
  const repeatSecond = seller("acct-repeat");
  const late = [6, 7, 8].map((i) => seller(`acct-${String(i)}`, { proxied: true }));
  const renewed = seller("acct-1", { proxied: true, steamId: valid[1]?.steamId ?? "" });
  const v1 = seller("default");
  const everyone = [...valid, malformed, refusedByDmarket, unreachable, wrongSteam, badProxy, repeatFirst, repeatSecond, ...late, renewed, v1];
  const byKey = new Map(everyone.map((s) => [s.publicKey, s]));
  const malformedKey = `${malformed.secretKey.slice(0, 62)}zz`;
  const badProxyUrl = badProxy.proxy?.url.replace("http:", "socks5:") ?? "";
  const wrongToken = steamToken({ sub: OTHER_STEAM_ID, expiresAtMs: T0 + 25 * 60 * 60_000 });

  await withPool(
    async (pool) => {
      pool.stub.userFor = (apiKey) => {
        if (apiKey === refusedByDmarket.publicKey) return { status: 401 };
        if (apiKey === unreachable.publicKey) return { status: 502 };
        const s = apiKey === undefined ? undefined : byKey.get(apiKey);
        return s === undefined ? undefined : { steamId: s.steamId };
      };
      const batch = {
        accounts: [
          ...valid.map((s) => entry(s)),
          entry(malformed, { dmarketKey: { publicKey: malformed.publicKey, secretKey: malformedKey } }),
          entry(refusedByDmarket),
          entry(unreachable),
          entry(wrongSteam, { steam: { accessToken: wrongToken } }),
          entry(badProxy, { steam: { accessToken: badProxy.token, proxy: badProxyUrl } }),
          entry(repeatFirst),
          entry(repeatSecond),
        ],
      };
      const first = await pool.call("POST", "/v2/push", JSON.stringify(batch));
      assert.equal(first.status, 200, first.body);
      for (let i = 0; i < valid.length; i++) assert.ok(!refusedAt(first.body, i), `valid #${String(i)}: ${first.body}`);
      for (let i = valid.length; i < batch.accounts.length; i++) assert.ok(refusedAt(first.body, i), `bad #${String(i)}: ${first.body}`);
      await pool.settle();

      // Over the pool size: 6 held of 8, three more come.
      const full = await pool.call("POST", "/v2/push", JSON.stringify({ accounts: late.map((s) => entry(s)) }));
      assert.equal(full.status, 200, full.body);
      assert.ok(full.body.includes("POOL_FULL"), full.body);
      await pool.settle();

      // A renewed token with a new proxy, and a body that is not JSON quoting a key.
      const patch = await pool.call("PATCH", "/v2/accounts/acct-1", JSON.stringify({ steam: { accessToken: renewed.token, proxy: renewed.proxy?.url } }));
      assert.equal(patch.status, 200, patch.body);
      assert.equal((await pool.call("PATCH", "/v2/accounts/acct-2", `{"dmarketKey":{"secretKey":"${valid[2]?.secretKey ?? ""}`)).status, 400);
      assert.equal((await pool.call("POST", "/v2/push", `{"accounts":[{"accountId":"acct-3","dmarketKey":{"secretKey":"${valid[3]?.secretKey ?? ""}"`)).status, 400);
      assert.equal((await pool.call("DELETE", "/v2/accounts/acct-4")).status, 200);
      assert.equal((await pool.call("DELETE", "/v2/accounts/acct-5?force=true")).status, 200);

      // The 1.x routes, on `default`.
      assert.equal((await pool.call("PUT", "/v1/dmarket/key", JSON.stringify({ publicKey: v1.publicKey, secretKey: v1.secretKey }))).status, 204);
      assert.equal((await pool.call("PUT", "/v1/steam/session", JSON.stringify({ accessToken: v1.token }))).status, 204);
      await pool.settle();
      pool.clock.now += 2 * 60 * 60_000;
      await pool.settle();
      assert.equal((await pool.call("GET", "/v2/health?accounts=all")).status, 200);
      assert.equal((await pool.call("GET", "/v2/accounts")).status, 200);
      // 503 while `default` has an open problem: its token expired with the clock.
      assert.ok([200, 503].includes((await pool.call("GET", "/v1/health")).status));

      const secrets: Secret[] = [
        ...everyone.flatMap(secretsOf),
        ...secretKeyForms("malformed key", malformedKey),
        ...proxyForms("socks proxy", badProxyUrl, badProxy.proxy?.user ?? "", badProxy.proxy?.pass ?? ""),
        { name: "wrong token", value: tokenPayload(wrongToken) },
        { name: "write secret", value: MANAGEMENT_SECRET },
        { name: "read secret", value: READ_SECRET },
      ];
      assert.ok(pool.lines.length > 20, String(pool.lines.length));
      assertNoSecretIn("log lines", pool.lines, secrets);
      assertNoSecretIn("answers", pool.answers, secrets);
      const scanned = await assertNoSecretOnDisk(pool.dataDir, secrets);
      assert.ok(scanned > 0, "the data directory holds files");
      assert.deepEqual(refusedHosts, [], "nothing but the stub was called");
    },
    { maxAccounts: 8, sellersByKey: byKey },
  );
});

test("after runs with a token and proxy held, then create_offer directives held without a token, no key, token, proxy or trade token is on disk", async () => {
  // Never a token held while DMarket serves deals or directives: the token's run sees empty lists, and the directives
  // come to accounts that hold the key only. The disk is scanned after both.
  const direct = seller("work-direct");
  const proxied = seller("work-proxied", { proxied: true });
  const tradeTokens = new Map([direct, proxied].map((s) => [s.publicKey, `tt-${randomBytes(6).toString("hex")}`]));
  const byKey = new Map([direct, proxied].map((s) => [s.publicKey, s]));
  let serveDirectives = false;
  await withPool(
    async (pool) => {
      pool.stub.heartbeatFor = (apiKey) => {
        const s = apiKey === undefined ? undefined : byKey.get(apiKey);
        if (s === undefined) return undefined;
        if (!serveDirectives) return { linkedSteamId: s.steamId };
        const dealId = `deal-${s.id}`;
        return {
          linkedSteamId: s.steamId,
          lease: {
            activeTracking: [{ dealId, watch: ["GetTradeOffer"], role: "seller" }],
            directives: [
              {
                directiveId: `dir-${s.id}`,
                action: "create_offer",
                dealId,
                partnerSteamId: OTHER_STEAM_ID,
                assetIds: ["asset-7"],
                tradeToken: tradeTokens.get(s.publicKey),
                contextId: 2,
              },
            ],
          },
        };
      };
      const run = async (cycles: number) => {
        for (let i = 0; i < cycles; i++) {
          await pool.settle();
          pool.clock.now += 60_000;
        }
        await pool.settle();
      };

      // 1. Key, token and proxy held; DMarket serves no deal.
      const pushed = await pool.call("POST", "/v2/push", JSON.stringify({ accounts: [entry(direct), entry(proxied)] }));
      assert.equal(pushed.status, 200, pushed.body);
      assert.ok(!refusedAt(pushed.body, 0) && !refusedAt(pushed.body, 1), pushed.body);
      await run(2);

      // 2. The token goes with the account; the key alone is pushed again, and DMarket now serves the directives.
      for (const s of [direct, proxied]) {
        assert.equal((await pool.call("DELETE", `/v2/accounts/${s.id}?force=true`)).status, 200);
      }
      serveDirectives = true;
      const keysOnly = [direct, proxied].map((s) => entry(s, { steam: undefined }));
      const again = await pool.call("POST", "/v2/push", JSON.stringify({ accounts: keysOnly }));
      assert.equal(again.status, 200, again.body);
      await run(4);

      assert.deepEqual(refusedHosts.splice(0), [], "nothing tried Steam: no token was held while DMarket served deals");
      const secrets: Secret[] = [
        ...[direct, proxied].flatMap(secretsOf),
        ...[...tradeTokens.values()].map((value, i) => ({ name: `trade token #${String(i)}`, value })),
      ];
      assertNoSecretIn("log lines", pool.lines, secrets);
      assertNoSecretIn("answers", pool.answers, secrets);
      // The scan reads the files the token's run left, as well as what the directives' run left.
      assert.ok((await assertNoSecretOnDisk(pool.dataDir, secrets)) > 0);
    },
    { sellersByKey: byKey },
  );
});

test("an internal error in the push path whose message holds a credential answers 500 INTERNAL and logs none of it", async () => {
  const victim = seller("boom");
  const byKey = new Map([[victim.publicKey, victim]]);
  const library: ProcessLibrary = {
    ...processLibrary,
    pushSteamToken: () => Promise.reject(new Error(`steam push failed for ${victim.token} via ${victim.proxy?.url ?? "none"} key ${victim.secretKey}`)),
    pushTradingApiKey: () => Promise.reject(new Error(`key push failed: ${victim.secretKey}`)),
  };
  await withPool(
    async (pool) => {
      const pushed = await pool.call("POST", "/v2/push", JSON.stringify({ accounts: [entry(victim)] }));
      const patched = await pool.call("PATCH", "/v2/accounts/boom", JSON.stringify({ steam: { accessToken: victim.token } }));
      const v1 = await pool.call("PUT", "/v1/dmarket/key", JSON.stringify({ publicKey: victim.publicKey, secretKey: victim.secretKey }));
      for (const answer of [pushed, patched, v1]) {
        assert.ok(answer.status === 500 || answer.body.includes('"INTERNAL"'), `${String(answer.status)} ${answer.body}`);
      }
      // Whole-request and per-account INTERNAL each carry one fixed reason, never the error's message.
      const reasons = new Set<string>();
      for (const answer of [pushed, patched, v1]) {
        const text = answer.body;
        for (const match of text.matchAll(/"error":"INTERNAL","reason":"([^"]*)"/g)) reasons.add(match[1] ?? "");
      }
      for (const reason of reasons) {
        assert.ok(["the request could not be handled", "this account could not be applied; push it again"].includes(reason), reason);
      }
      assert.ok(reasons.size > 0, "an INTERNAL was answered");
      assertNoSecretIn("log lines", pool.lines, secretsOf(victim));
      assertNoSecretIn("answers", pool.answers, secretsOf(victim));
      assert.ok(!pool.lines.join("\n").includes("failed for"), "the error's message is never logged");
    },
    { library, sellersByKey: byKey },
  );
});

test("without the secret every route answers one identical 401 for a held and an unknown account, and Liveness says only alive", async () => {
  const held = seller("held-1");
  const byKey = new Map([[held.publicKey, held]]);
  await withPool(
    async (pool) => {
      assert.equal((await pool.call("POST", "/v2/push", JSON.stringify({ accounts: [entry(held)] }))).status, 200);
      await pool.settle();
      const body = (id: string) => JSON.stringify({ steam: { accessToken: held.token } }).replace("held-1", id);
      const routes: [string, string, string | undefined][] = [];
      for (const id of ["held-1", "never-held"]) {
        routes.push(["GET", `/v2/accounts/${id}`, undefined], ["PATCH", `/v2/accounts/${id}`, body(id)]);
        routes.push(["DELETE", `/v2/accounts/${id}`, undefined], ["DELETE", `/v2/accounts/${id}?force=true`, undefined]);
        routes.push(["PUT", `/v2/accounts/${id}`, "{}"]);
      }
      routes.push(
        ["POST", "/v2/push", JSON.stringify({ accounts: [entry(held)] })],
        ["GET", "/v2/push", undefined],
        ["GET", "/v2/health", undefined],
        ["GET", "/v2/health?accounts=all", undefined],
        ["GET", "/v2/accounts", undefined],
        ["GET", "/v2/no-such-route", undefined],
        ["PUT", "/v1/dmarket/key", JSON.stringify({ publicKey: held.publicKey, secretKey: held.secretKey })],
        ["PUT", "/v1/steam/session", JSON.stringify({ accessToken: held.token })],
        ["GET", "/v1/health", undefined],
        ["GET", "/v1/no-such-route", undefined],
      );
      const unauthorized = new Set<string>();
      for (const [method, path, payload] of routes) {
        for (const bearer of [null, "wrong-bearer", "x".repeat(64)]) {
          const answer = await pool.call(method, path, payload, bearer);
          assert.equal(answer.status, 401, `${method} ${path} with ${bearer === null ? "no" : "a wrong"} bearer`);
          unauthorized.add(answer.body);
        }
      }
      assert.equal(unauthorized.size, 1, [...unauthorized].join(" | "));
      // The read secret reads but never writes (a PUT on an account is a read route's 405).
      for (const [method, path, payload] of routes.filter(([m, p]) => m !== "GET" && !(m === "PUT" && p.startsWith("/v2/")))) {
        const answer = await pool.call(method, path, payload, READ_SECRET);
        assert.equal(answer.status, 401, `${method} ${path} with the read secret`);
        assert.ok(unauthorized.has(answer.body));
      }
      assert.equal((await pool.call("GET", "/v2/health", undefined, READ_SECRET)).status, 200);
      // An oversized body without a secret: 401, and none of it is read or logged. The server answers and closes before
      // the body is read, so the client may still be writing it and see the connection reset instead of the answer:
      // either way the body was refused unread.
      const filler = `${held.secretKey}${"x".repeat(2_000_000)}`;
      try {
        const big = await pool.call("POST", "/v2/push", filler, null);
        assert.equal(big.status, 401);
      } catch (e) {
        const code = (e as { cause?: { code?: unknown } }).cause?.code;
        assert.ok(code === "ECONNRESET" || code === "EPIPE", `the oversized push failed otherwise: ${String(e)}`);
      }
      // Liveness over loopback, without a secret: alive and nothing else. A non-loopback peer: v2.read.test.ts.
      const live = await pool.call("GET", "/v2/live", undefined, null);
      assert.equal(live.status, 200);
      assert.deepEqual(JSON.parse(live.body), { alive: true });

      assertNoSecretIn("log lines", pool.lines, [...secretsOf(held), { name: "read secret", value: READ_SECRET }]);
      assert.ok(!pool.answers.slice(1).some((a) => a.includes("held-1")), "no answer without the write secret names the held account");
    },
    { sellersByKey: byKey },
  );
});

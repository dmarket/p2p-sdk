import { MANAGEMENT_SECRET, withRuntime } from "../test-support/runtime-harness.js";

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  headlessVersion,
  steamNotLinkedCode,
  steamProxyInvalidCode,
  steamProxyLockedCode,
  steamProxyRequiredCode,
} from "@dmarket/p2p-tracker-headless";

import type { PushOutcome } from "../api.js";
import {
  OTHER_PUBLIC_KEY,
  OTHER_SECRET_KEY,
  OTHER_STEAM_ID,
  PUBLIC_KEY,
  SECRET_KEY,
  STEAM_ID,
  steamToken,
  T0,
  tokenPayload,
} from "../test-support/dmarket-stub.js";
import { ProxyStub } from "../test-support/proxy-stub.js";
import { isoInstant } from "../time.js";
import { sdkVersion } from "../version.js";
import { proxyShaped, steamProxyRefusal } from "./account.js";


const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const invalid = (error: string, reason: string): PushOutcome => ({ type: "invalid", error, reason });
const conflict = (error: string, reason: string): PushOutcome => ({ type: "conflict", error, reason });
const msg = (line: string) => (JSON.parse(line) as { msg: string }).msg;
const heldProxies = (lines: readonly string[]) =>
  lines.filter((line) => msg(line) === "steam token held").map((line) => (JSON.parse(line) as { proxy: string }).proxy);
const LOCKED = invalid(
  "STEAM_PROXY_LOCKED",
  "this account reaches Steam only through a proxy: it can be replaced with another, not dropped; nothing was held",
);
const REQUIRED = invalid("STEAM_PROXY_REQUIRED", "a Steam proxy is required: push the token with its proxy; nothing was held");
const HELD: PushOutcome = { type: "held" };

test("a token push passes its proxy on, logs only what it did with it, and refuses a malformed one", () =>
  withRuntime(async ({ sdk, stub, lines, settle }) => {
    const proxy = await ProxyStub.start();
    try {
      const url = proxy.url("trader-proxy-user", "proxy-pass-7f3a");
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      const answers = [
        await sdk.putSteamToken(steamToken(), url),
        await sdk.putSteamToken(steamToken()),
        await sdk.putSteamToken(steamToken(), url.replace("http:", "socks5:")),
        await sdk.putSteamToken(steamToken(), "http://trader-proxy-user:proxy-pass-7f3a@no-port"),
        await sdk.putSteamToken(steamToken(), null),
      ];
      const malformed = invalid("INVALID_PROXY", "the proxy must be an http://[user:pass@]host:port URL; nothing was held");
      assert.deepEqual(answers, [{ type: "held" }, { type: "held" }, malformed, malformed, LOCKED]);
      await settle();

      const held = lines.filter((line) => msg(line) === "steam token held");
      assert.deepEqual(
        held.map((line) => (JSON.parse(line) as { proxy: string }).proxy),
        ["set", "unchanged"],
      );
      assert.ok(stub.requests.length > 0, "DMarket was called");
      assert.deepEqual(proxy.connects, [], "and never through the Steam proxy");
      for (const text of [...lines, JSON.stringify(sdk.health()), JSON.stringify(answers)]) {
        for (const part of ["trader-proxy-user", "proxy-pass-7f3a", url]) {
          assert.ok(!text.includes(part), `the proxy leaked: ${text}`);
        }
      }
    } finally {
      await proxy.close();
    }
  }));

test("an account that never set a proxy reaches Steam as before: a bare push and null are held, nothing is pinned on disk", () =>
  withRuntime(async ({ sdk, lines, codes, settle }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), HELD);
    await settle();
    assert.deepEqual(heldProxies(lines), ["unchanged", "none"]);
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "none");
  }));

test("the first proxy held locks the account: null is refused, a bare push keeps it, another proxy replaces it", () =>
  withRuntime(async ({ sdk, lines, codes, settle, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.equal(sdk.health().steamProxy, "none");
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), HELD);
    assert.equal(sdk.health().steamProxy, "set");
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), LOCKED);
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy.replace("harness-proxy-pass", "rotated")), HELD);
    await settle();
    assert.deepEqual(heldProxies(lines), ["set", "unchanged", "set"]);
    assert.equal(lines.filter((line) => msg(line) === "steam proxy drop refused").length, 1);
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "set");
  }));

test("steam.proxyRequired refuses a token without a proxy until one comes with it", () =>
  withRuntime(
    async ({ sdk, codes, settle, steamProxy }) => {
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      assert.deepEqual(await sdk.putSteamToken(steamToken()), REQUIRED);
      assert.deepEqual(await sdk.putSteamToken(steamToken(), null), REQUIRED);
      await settle();
      assert.deepEqual(codes(), ["STEAM_TOKEN_MISSING", "STEAM_PROXY_MISSING"]);
      assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), HELD);
      await settle();
      assert.deepEqual(codes(), []);
    },
    { steam: { proxyRequired: true } },
  ));

test("the library's own refusals of a push for its proxy answer as the sdk's, and nothing else does", () => {
  const coded = (code: string) => Object.assign(new Error("refused"), { code });
  assert.deepEqual(steamProxyRefusal(coded(steamProxyLockedCode()))?.outcome, LOCKED);
  assert.deepEqual(steamProxyRefusal(coded(steamProxyRequiredCode()))?.outcome, REQUIRED);
  assert.deepEqual(
    steamProxyRefusal(coded(steamProxyInvalidCode()))?.outcome,
    invalid("INVALID_PROXY", "the proxy must be an http://[user:pass@]host:port URL; nothing was held"),
  );
  assert.equal(steamProxyRefusal(coded("SOMETHING_ELSE")), null);
  assert.equal(steamProxyRefusal(new Error("stopped")), null);
  assert.equal(steamProxyRefusal({ code: steamProxyLockedCode() }), null, "only an Error");
});

test("a proxy is checked for its shape as the library checks it, before the library is asked", () => {
  // Each as tracker-headless 1.5.0-beta answers it.
  const taken = [
    "http://h:80",
    "http://h:3128/",
    "http://u:p@h:3128",
    "http://[::1]:3128",
    "http://u@h:1",
    "HTTP://h:1",
    // A raw `@` or `:` in the password: the host is after the last `@`.
    "http://u:p@ss@127.0.0.1:3128",
    "http://u:p:s@h:1",
    "http://u:p%40s@h:1",
    "http://u:p@[::1]:1",
  ];
  const refused = [
    "http://h:3128/x",
    "http://h",
    "https://h:443",
    "http://:3128",
    "http://h:0",
    "http://h:99999",
    "http://h:3128?x=1",
    "http://u:p#s@h:1",
    "http://u:p/s@h:1",
    "http://u:p@h:1@",
    "socks5://h:1080",
    "not a url",
    "",
  ];
  for (const proxy of taken) assert.ok(proxyShaped(proxy), proxy);
  for (const proxy of refused) assert.ok(!proxyShaped(proxy), proxy);
});

test("a key push answers held or invalid without quoting the secret", () =>
  withRuntime(async ({ sdk }) => {
    const answers = [
      await sdk.putDmarketKey(PUBLIC_KEY, `${SECRET_KEY}zz`),
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY),
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY),
      await sdk.putDmarketKey(PUBLIC_KEY, OTHER_SECRET_KEY),
    ];
    assert.deepEqual(answers, [
      invalid("INVALID_KEY", "expected a hex Ed25519 key pair: a 32-byte public key and its secret"),
      { type: "held" },
      { type: "held" },
      invalid("INVALID_KEY", "the secret key cannot sign"),
    ]);
    const text = JSON.stringify(answers);
    assert.ok(!text.includes(SECRET_KEY) && !text.includes(OTHER_SECRET_KEY));
  }));

test("a token push answers held, invalid or conflict", () =>
  withRuntime(async ({ sdk, settle }) => {
    assert.deepEqual(
      await sdk.putSteamToken(steamToken({ aud: ["web", "renew"] })),
      invalid("INVALID_TOKEN", "a refresh token is never accepted"),
    );
    assert.deepEqual(await sdk.putSteamToken(steamToken()), { type: "held" });
    assert.deepEqual(
      await sdk.putSteamToken(steamToken({ sub: OTHER_STEAM_ID })),
      conflict("STEAM_WRONG_ACCOUNT", `the token is for ${OTHER_STEAM_ID}, not the account of the token already held`),
    );

    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await settle();
    assert.deepEqual(
      await sdk.putSteamToken(steamToken({ sub: OTHER_STEAM_ID })),
      conflict("STEAM_WRONG_ACCOUNT", `the token is for ${OTHER_STEAM_ID}, not ${STEAM_ID}`),
      "once DMarket names the account, the refusal names it too",
    );
  }));

test("a fresh start is down with both secrets missing", () =>
  withRuntime(({ sdk }) => {
    const health = sdk.health();
    assert.deepEqual(
      health.problems.map((it) => it.code),
      ["DMARKET_KEY_MISSING", "STEAM_TOKEN_MISSING"],
    );
    assert.equal(health.status, "down");
    assert.equal(health.version, sdkVersion());
    assert.equal(health.libraryVersion, headlessVersion());
  }));

test("a refused token is a wrong account until one is held", () =>
  withRuntime(async ({ sdk, codes, bind }) => {
    await bind();
    await sdk.putSteamToken(steamToken({ sub: OTHER_STEAM_ID }));
    assert.deepEqual(codes(), ["STEAM_WRONG_ACCOUNT"]);

    await sdk.putSteamToken(steamToken());
    assert.deepEqual(codes(), []);
  }));

test("a key for the same account rotates", () =>
  withRuntime(async ({ sdk, lines, codes, bind }) => {
    await bind();
    assert.deepEqual(await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), { type: "held" });
    const rotated = lines.filter((line) => msg(line) === "dmarket key rotated");
    assert.equal(rotated.length, 1, lines.join("\n"));
    assert.ok(rotated[0]?.includes(OTHER_PUBLIC_KEY));
    // The stub sends no `Date`: a tracker on a clock months behind the real one is not skewed.
    assert.deepEqual(codes(), []);
  }));

test("a key for another account is a conflict until a key is held", () =>
  withRuntime(async ({ sdk, stub, lines, codes, bind }) => {
    await bind();
    stub.otherKeyHeartbeat = { linkedSteamId: OTHER_STEAM_ID };
    assert.deepEqual(
      await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY),
      conflict(
        "DMARKET_KEY_ACCOUNT_CHANGED",
        `the key's account links Steam account ${OTHER_STEAM_ID}, not ${STEAM_ID}; the held key stays: ` +
          "the account id already holds another account, which must be removed first",
      ),
    );
    const health = sdk.health();
    assert.deepEqual(
      health.problems.map((it) => it.code),
      ["DMARKET_KEY_ACCOUNT_CHANGED"],
    );
    assert.equal(health.status, "degraded", "the held key still serves its own account");
    const refused = lines.filter((line) => msg(line) === "dmarket key for another account refused");
    assert.equal(refused.length, 1);
    assert.deepEqual(JSON.parse(refused[0] ?? ""), {
      ts: isoInstant(T0),
      level: "warn",
      msg: "dmarket key for another account refused",
      account: "default",
      publicKey: OTHER_PUBLIC_KEY,
      heldPublicKey: PUBLIC_KEY,
      linkedSteamId: STEAM_ID,
      keyLinkedSteamId: OTHER_STEAM_ID,
    });

    assert.deepEqual(await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY), { type: "held" });
    assert.deepEqual(codes(), [], "a held key ends the refusal");
  }));

test("a key that cannot be checked is refused by why", () =>
  withRuntime(async ({ sdk, stub, lines, codes, bind }) => {
    await bind();
    stub.otherKeyHeartbeat = { status: 401 };
    assert.deepEqual(
      await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY),
      invalid("INVALID_KEY", "DMarket refused the key"),
    );
    stub.otherKeyHeartbeat = { status: 502 };
    assert.deepEqual(await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), {
      type: "unavailable",
      error: "DMARKET_UNREACHABLE",
      reason: "the key could not be checked: its heartbeat failed: HTTP 502; the held key stays",
    });
    assert.ok(lines.some((line) => msg(line) === "dmarket key unchecked"), lines.join("\n"));
    assert.deepEqual(codes(), [], "a key that was never held raises nothing");
  }));

test("an account with no steam link is down with steam not linked", () =>
  withRuntime(async ({ sdk, stub, settle }) => {
    stub.heartbeat = { status: 403, code: steamNotLinkedCode() };
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await sdk.putSteamToken(steamToken());
    await settle();

    const health = sdk.health();
    assert.deepEqual(
      health.problems.map((it) => it.code),
      ["STEAM_NOT_LINKED"],
    );
    assert.equal(health.status, "down");
  }));

test("a key refused on a skewed clock answers clock skew", () =>
  withRuntime(async ({ sdk, stub, codes, bind }) => {
    await bind();
    stub.serverDateMs = T0 + 5 * MINUTE;
    stub.otherKeyHeartbeat = { status: 401 };

    const answer = await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY);
    assert.ok(answer.type === "unavailable" && answer.error === "CLOCK_SKEW", JSON.stringify(answer));
    assert.deepEqual(codes(), ["CLOCK_SKEW"]);
  }));

test("a refused key heartbeats on a growing interval up to fifteen minutes, and a pushed key starts it over", () =>
  withRuntime(async ({ sdk, stub, clock, settle }) => {
    stub.otherKeyHeartbeat = { status: 401 };
    const heartbeatsWith = (key: string) =>
      stub.requests.filter((it) => it.path.endsWith("/p2p/ext/heartbeat") && it.apiKey === key).length;
    await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY);
    await sdk.putSteamToken(steamToken());
    await settle();
    assert.equal(heartbeatsWith(OTHER_PUBLIC_KEY), 1);

    for (const gapMs of [30_000, MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 15 * MINUTE, 15 * MINUTE]) {
      const sent = heartbeatsWith(OTHER_PUBLIC_KEY);
      clock.now += gapMs - 1_000;
      await settle();
      assert.equal(heartbeatsWith(OTHER_PUBLIC_KEY), sent, `nothing before ${String(gapMs)} ms`);
      clock.now += 1_000;
      await settle();
      assert.equal(heartbeatsWith(OTHER_PUBLIC_KEY), sent + 1, `one heartbeat at ${String(gapMs)} ms`);
    }
    assert.equal(sdk.health().status, "down");

    assert.equal((await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY)).type, "held");
    await settle();
    const health = sdk.health();
    assert.notEqual(health.status, "down");
    assert.equal(health.lastHeartbeatAt, isoInstant(clock.now), "the pending 15-minute slot was not waited for");
  }));

test("a lapsed token degrades while the sdk keeps heartbeating", () =>
  withRuntime(async ({ sdk, stub, clock, settle }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await sdk.putSteamToken(steamToken({ expiresAtMs: T0 + HOUR }));
    await settle();
    const heartbeats = stub.clientVersions().length;
    clock.now += 2 * HOUR;
    await settle();

    const health = sdk.health();
    assert.deepEqual(
      health.problems.map((it) => it.code),
      ["STEAM_TOKEN_EXPIRED"],
    );
    assert.equal(health.status, "degraded");
    assert.equal(health.lastHeartbeatAt, isoInstant(T0 + 2 * HOUR), "the heartbeat went on without a token");
    assert.ok(stub.clientVersions().length > heartbeats);
  }));

test("below the minimum version the sdk is degraded and quotes the library's version", () =>
  withRuntime(async ({ sdk, stub, settle }) => {
    stub.heartbeat = { updateRequired: true };
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await sdk.putSteamToken(steamToken());
    await settle();

    const health = sdk.health();
    const first = health.problems[0];
    assert.equal(first?.code, "SDK_UPDATE_REQUIRED", JSON.stringify(health.problems));
    assert.ok(first.message.includes(`(${headlessVersion()})`), first.message);
    assert.equal(health.status, "degraded");
  }));

test("the log records every push and no secret reaches it or health", () =>
  withRuntime(async ({ sdk, stub, lines, settle }) => {
    const token = steamToken();
    const answers = [
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY + PUBLIC_KEY),
      await sdk.putSteamToken(steamToken({ aud: ["web", "renew"] })),
      await sdk.putSteamToken(token),
    ];
    await settle();
    answers.push(await sdk.putSteamToken(steamToken({ sub: OTHER_STEAM_ID })));
    stub.otherKeyHeartbeat = { linkedSteamId: OTHER_STEAM_ID };
    answers.push(await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY));
    stub.otherKeyHeartbeat = { status: 502 };
    answers.push(await sdk.putDmarketKey(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY));

    const messages = lines.map(msg);
    for (const expected of [
      "dmarket key pushed",
      "steam token refused",
      "steam token held",
      "steam token for another account refused",
      "dmarket key for another account refused",
      "dmarket key unchecked",
      "event",
    ]) {
      assert.ok(messages.includes(expected), `no "${expected}" in ${messages.join(", ")}`);
    }
    const held = lines.find((line) => msg(line) === "steam token held");
    assert.ok(held?.includes(`"expiresAt":"${isoInstant(T0 + 24 * HOUR)}"`), held);
    for (const text of [...lines, JSON.stringify(sdk.health()), JSON.stringify(answers)]) {
      for (const secret of [SECRET_KEY, OTHER_SECRET_KEY, tokenPayload(token), MANAGEMENT_SECRET]) {
        assert.ok(!text.includes(secret), `a secret leaked: ${text}`);
      }
    }
  }));

test("a held key DMarket refuses with 401 is down with auth failed", () =>
  withRuntime(async ({ sdk, stub, settle }) => {
    stub.heartbeat = { status: 401 };
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await sdk.putSteamToken(steamToken());
    await settle();

    const health = sdk.health();
    assert.equal(health.status, "down");
    const problem = health.problems.find((it) => it.code === "DMARKET_AUTH_FAILED");
    assert.ok(problem?.message.includes("revoke all Trading API keys"), JSON.stringify(health.problems));
  }));
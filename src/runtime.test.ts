import { MANAGEMENT_SECRET, withRuntime } from "./test-support/runtime-harness.js";

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  headlessVersion,
  steamNotLinkedCode,
  steamProxyInvalidCode,
  steamProxyLockedCode,
  steamProxyRequiredCode,
} from "@dmarket/p2p-tracker-headless";

import { HEALTH_PATH, ManagementApi, type PushOutcome } from "./api.js";
import { parseConfig } from "./config.js";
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
} from "./test-support/dmarket-stub.js";
import { ProxyStub } from "./test-support/proxy-stub.js";
import { Log } from "./log.js";
import { PROXY_PIN_FILE, proxyPinPath } from "./proxy-pin.js";
import { proverOptions, proxyShaped, SdkRuntime, steamProxyRefusal } from "./runtime.js";
import { isoInstant } from "./time.js";
import { sdkVersion } from "./version.js";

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
const REQUIRED = invalid(
  "STEAM_PROXY_REQUIRED",
  "this account reaches Steam only through a proxy, and none is held since start: push the token with its proxy; " +
    "nothing was held",
);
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

test("an account that never set a proxy reaches Steam as before: a bare push and null are held, nothing is pinned", () =>
  withRuntime(async ({ sdk, dataDir, lines, codes, settle }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), HELD);
    await settle();
    assert.deepEqual(heldProxies(lines), ["unchanged", "none"]);
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "none");
    assert.ok(!existsSync(proxyPinPath(dataDir)), "no pin");
  }));

test("the first proxy held pins the account: null is refused, a bare push keeps it, another proxy replaces it", () =>
  withRuntime(async ({ sdk, dataDir, lines, codes, settle, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.equal(sdk.health().steamProxy, "none");
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), HELD);
    assert.equal(sdk.health().steamProxy, "set");
    const pin = await readFile(proxyPinPath(dataDir), "utf8");
    for (const part of [steamProxy, "harness-proxy-user", "harness-proxy-pass", "127.0.0.1"]) {
      assert.ok(!pin.includes(part), `the pin holds the proxy: ${pin}`);
    }

    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), LOCKED);
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy.replace("harness-proxy-pass", "rotated")), HELD);
    await settle();
    assert.deepEqual(heldProxies(lines), ["set", "unchanged", "set"]);
    assert.equal(lines.filter((line) => msg(line) === "steam proxy pinned").length, 1, "once, when the pin is written");
    assert.equal(lines.filter((line) => msg(line) === "steam proxy drop refused").length, 1);
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "set");
  }));

test("after a restart a pinned account holds no token until one is pushed with its proxy", () =>
  withRuntime(async ({ sdk: first, restart, lines, codes, settle, steamProxy }) => {
    await first.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await first.putSteamToken(steamToken(), steamProxy), HELD);
    await settle();

    const sdk = await restart();
    const after = lines.length;
    assert.deepEqual(await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY), HELD);
    await settle();
    assert.deepEqual(codes(), ["STEAM_TOKEN_MISSING", "STEAM_PROXY_MISSING"]);
    assert.equal(sdk.health().steamProxy, "none");
    assert.equal(sdk.health().status, "degraded");
    assert.deepEqual(await sdk.putSteamToken(steamToken()), REQUIRED);
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), LOCKED);
    await settle();
    assert.deepEqual(heldProxies(lines.slice(after)), [], "no token reached the library without its proxy");
    assert.deepEqual(codes(), ["STEAM_TOKEN_MISSING", "STEAM_PROXY_MISSING"], "the refusals changed nothing");

    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), HELD);
    await settle();
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "set");
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD, "a renewal keeps it");
    assert.ok(lines.some((line) => line.includes('"msg":"steam proxy required"') && line.includes('"by":"dataDir"')));
  }));

test("steam.proxyRequired pins an account that never held a proxy", () =>
  withRuntime(
    async ({ sdk, dataDir, lines, codes, settle, steamProxy }) => {
      assert.ok(lines.some((line) => line.includes('"msg":"steam proxy required"') && line.includes('"by":"config"')));
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      assert.deepEqual(await sdk.putSteamToken(steamToken()), REQUIRED);
      assert.deepEqual(await sdk.putSteamToken(steamToken(), null), LOCKED);
      await settle();
      assert.deepEqual(codes(), ["STEAM_TOKEN_MISSING", "STEAM_PROXY_MISSING"]);
      assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), HELD);
      assert.ok(existsSync(proxyPinPath(dataDir)), "the pin is written as for any account");
      assert.equal(lines.filter((line) => msg(line) === "steam proxy pinned").length, 1);
      await settle();
      assert.deepEqual(codes(), []);
    },
    { steam: { proxyRequired: true } },
  ));

test("deleting the pin lets the account reach Steam directly again after a restart", () =>
  withRuntime(async ({ sdk: first, restart, dataDir, codes, settle, steamProxy }) => {
    await first.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await first.putSteamToken(steamToken(), steamProxy), HELD);
    await settle();
    await rm(join(dataDir, PROXY_PIN_FILE));

    const sdk = await restart();
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);
    await settle();
    assert.deepEqual(codes(), []);
    assert.equal(sdk.health().steamProxy, "none");
  }));

test("a proxy the library does not hold pins nothing, and leaves a pin it did not write", () =>
  withRuntime(async ({ sdk, restart, dataDir, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.equal((await sdk.putSteamToken(steamToken(), steamProxy.replace("http:", "socks5:"))).type, "invalid");
    assert.deepEqual(
      await sdk.putSteamToken(steamToken({ aud: ["web", "renew"] }), steamProxy),
      invalid("INVALID_TOKEN", "a refresh token is never accepted"),
    );
    assert.ok(!existsSync(proxyPinPath(dataDir)), "no pin");
    assert.equal(sdk.health().steamProxy, "none");
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), HELD, "still not pinned");

    await writeFile(proxyPinPath(dataDir), "pinned by hand\n");
    const pinned = await restart();
    await pinned.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.equal((await pinned.putSteamToken(steamToken({ aud: ["web", "renew"] }), steamProxy)).type, "invalid");
    assert.equal(await readFile(proxyPinPath(dataDir), "utf8"), "pinned by hand\n");
    assert.deepEqual(await pinned.putSteamToken(steamToken()), REQUIRED);
  }));

test("pushes go in turn: a bare push or null racing the first proxy never reaches the library ahead of it", () =>
  withRuntime(async ({ sdk, restart, lines, settle, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await settle();
    // Never pinned: `null` sent with the first proxy would drop it, were it not decided after the proxy is held.
    const [proxied, drop] = await Promise.all([sdk.putSteamToken(steamToken(), steamProxy), sdk.putSteamToken(steamToken(), null)]);
    assert.deepEqual([proxied, drop], [HELD, LOCKED]);

    const pinned = await restart();
    const after = lines.length;
    await pinned.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    const answers = await Promise.all([
      pinned.putSteamToken(steamToken()),
      pinned.putSteamToken(steamToken(), steamProxy),
      pinned.putSteamToken(steamToken()),
    ]);
    assert.deepEqual(answers, [REQUIRED, HELD, HELD], "refused before the proxy, a renewal after it");
    assert.deepEqual(heldProxies(lines.slice(after)), ["set", "unchanged"]);
  }));

test("a proxy the library held stays pinned though the push fails after it, and later pushes still go", () =>
  withRuntime(async ({ sdk, restart, dataDir, bind, steamProxy }) => {
    await bind();
    assert.deepEqual(
      await sdk.putSteamToken(steamToken({ sub: OTHER_STEAM_ID }), steamProxy),
      conflict("STEAM_WRONG_ACCOUNT", `the token is for ${OTHER_STEAM_ID}, not ${STEAM_ID}`),
    );
    assert.ok(!existsSync(proxyPinPath(dataDir)), "a token for another account pins nothing");

    // The library holds this token and its proxy; the SDK's own line about it then fails on an expiry past year 9999.
    await assert.rejects(sdk.putSteamToken(steamToken({ expiresAtMs: 1e16 }), steamProxy), RangeError);
    assert.ok(existsSync(proxyPinPath(dataDir)), "the proxy is held, so the pin stays");
    assert.deepEqual(await sdk.putSteamToken(steamToken(), null), LOCKED, "a push after one that threw is decided");
    assert.deepEqual(await sdk.putSteamToken(steamToken()), HELD);

    const restarted = await restart();
    await restarted.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    assert.deepEqual(await restarted.putSteamToken(steamToken()), REQUIRED);
  }));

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

test("a pinned start sets the library's own pin: health reads it from the library", () =>
  withRuntime(
    async ({ sdk, settle, lines }) => {
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      await settle();
      // STEAM_PROXY_MISSING comes from the library's state alone: without requireSteamProxy it would not be named.
      assert.ok(sdk.health().problems.some((it) => it.code === "STEAM_PROXY_MISSING"));
      assert.ok(lines.some((line) => line.includes('"event":"SteamProxyMissing"')), "the library says so too");
    },
    { steam: { proxyRequired: true } },
  ));

test("a proxy is checked for its shape as the library checks it, before any pin is written", () => {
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

test("a malformed proxy answers as malformed though dataDir cannot be written", { skip: process.getuid?.() === 0 }, () =>
  withRuntime(async ({ sdk, dataDir }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await chmod(dataDir, 0o500);
    try {
      assert.deepEqual(
        await sdk.putSteamToken(steamToken(), "http://u:p@127.0.0.1"),
        invalid("INVALID_PROXY", "the proxy must be an http://[user:pass@]host:port URL; nothing was held"),
      );
    } finally {
      await chmod(dataDir, 0o700);
    }
  }));

test("a pin that cannot be written refuses the proxy, and the push holds nothing", { skip: process.getuid?.() === 0 }, () =>
  withRuntime(async ({ sdk, dataDir, lines, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await chmod(dataDir, 0o500);
    try {
      assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), {
        type: "unavailable",
        error: "STEAM_PROXY_PIN_FAILED",
        reason: "the account's proxy pin could not be written to dataDir; nothing was held",
      });
    } finally {
      await chmod(dataDir, 0o700);
    }
    assert.deepEqual(heldProxies(lines), []);
    assert.equal(sdk.health().steamProxy, "none");
    const failed = lines.find((line) => msg(line) === "steam proxy pin not written");
    assert.ok(failed?.includes('"code":"EACCES"'), failed);
  }));

test("a push with a proxy to a stopped tracker fails as it would without one, not as a malformed proxy", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-stopped-"));
  try {
    const config = parseConfig(
      JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir, dmarketBaseUrl: "http://127.0.0.1:9" }),
    );
    const sdk = new SdkRuntime(config, new Log(() => undefined), { nowMs: () => T0 });
    await sdk.stop();
    await assert.rejects(sdk.putSteamToken(steamToken(), "http://u:p@127.0.0.1:3128"));
    await assert.rejects(sdk.putSteamToken(steamToken()));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a push cut by a stop after its pin was written takes the pin with it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-stopping-"));
  try {
    const config = parseConfig(
      JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir, dmarketBaseUrl: "http://127.0.0.1:9" }),
    );
    const sdk = new SdkRuntime(config, new Log(() => undefined), { nowMs: () => T0 });
    const push = sdk.putSteamToken(steamToken(), "http://u:p@127.0.0.1:3128");
    // Past the push's first look at the tracker, and inside the pin's write: the stop lands before the library's push.
    await new Promise((resolve) => setImmediate(resolve));
    await sdk.stop();
    await assert.rejects(push, (e: unknown) => e instanceof Error && !e.message.includes("trackerState"));
    assert.ok(!existsSync(proxyPinPath(dataDir)), "the library held no proxy, so no pin");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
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
          "switching accounts takes a restart",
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

test("the config's prover becomes the tracker's prover option, and none when it is off", () => {
  const prover = (p: Record<string, unknown>) =>
    proverOptions(parseConfig(JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir: "/data", prover: p })).prover);
  assert.deepEqual(prover({}), { maxConcurrency: 1, proofsPerChild: 1, threadCount: 2 });
  assert.deepEqual(prover({ maxConcurrency: 2, proofsPerChild: 5, threadCount: 8, assetsDir: "/prover" }), {
    maxConcurrency: 2,
    proofsPerChild: 5,
    threadCount: 8,
    assetsDir: "/prover",
  });
  assert.equal(prover({ enabled: false, assetsDir: "/prover" }), undefined);
});

test("low prover memory is a health problem in MiB and a warning with the bytes", () =>
  withRuntime(({ sdk, lines, codes }) => {
    const mib = 1024 * 1024;
    sdk.proverMemoryLow(512 * mib, 100 * mib);
    assert.ok(codes().includes("PROVER_MEMORY_LOW"));
    assert.equal(
      sdk.health().problems.find((it) => it.code === "PROVER_MEMORY_LOW")?.message,
      "the memory limit is 512 MiB and the SDK uses 100 MiB: one proof needs up to 640 MiB beside it",
    );
    const line = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    assert.deepEqual(
      { level: line.level, msg: line.msg, limitBytes: line.limitBytes, usedBytes: line.usedBytes },
      { level: "warn", msg: "prover memory low", limitBytes: "536870912", usedBytes: "104857600" },
    );
  }));

test("a held key DMarket refuses with 401 is down with auth failed, and health answers 503", () =>
  withRuntime(async ({ sdk, stub, settle }) => {
    stub.heartbeat = { status: 401 };
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await sdk.putSteamToken(steamToken());
    await settle();

    const health = sdk.health();
    assert.equal(health.status, "down");
    const problem = health.problems.find((it) => it.code === "DMARKET_AUTH_FAILED");
    assert.ok(problem?.message.includes("revoke all Trading API keys"), JSON.stringify(health.problems));

    const answer = await new ManagementApi(MANAGEMENT_SECRET, sdk).handle(
      "GET",
      HEALTH_PATH,
      `Bearer ${MANAGEMENT_SECRET}`,
      "",
    );
    assert.equal(answer.status, 503);
  }));

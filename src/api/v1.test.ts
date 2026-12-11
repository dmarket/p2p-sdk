import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import * as tracker from "@dmarket/p2p-tracker-headless";
import { AccountFactory, StartScheduler, trackerLibrary, type TrackerLibrary } from "../account/account.js";
import { parseConfig } from "../config.js";
import { Log } from "../log.js";
import { PartDigester } from "../pool/digest.js";
import { AccountStore } from "../pool/accounts.js";
import { PoolPush, libraryKeyCheck } from "../pool/push.js";
import { Registry } from "../pool/registry.js";
import { AccountLocks } from "../pool/removal.js";
import { DmarketStub, withStubAndDir, OTHER_PUBLIC_KEY, PUBLIC_KEY, SECRET_KEY, T0 } from "../test-support/dmarket-stub.js";

import type { PoolHealthComposer } from "../health/pool-health.js";
import type { ProverMemory } from "../health/process.js";
import type { AccountPushResult, PushEntry } from "../pool/push.js";
import { assertPushResult, checkEveryAnswer } from "../test-support/push-result.js";
import { composerOver, heldAccount, READ, WRITE } from "../test-support/v2-fixture.js";
import { AuthGate } from "./auth.js";
import { V1Router } from "./v1.js";
import type { V2Request } from "./v2.js";

const KEY = '{"publicKey":"pub","secretKey":"sec"}';
const TOKEN = "eyJ-secret-token-value";

interface Fakes {
  calls: { entries: readonly PushEntry[]; peer: string }[];
  result: AccountPushResult["parts"];
}

const fakes = (): Fakes => ({ calls: [], result: {} });

function router(pool: PoolHealthComposer, f: Fakes): V1Router {
  const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => undefined);
  return new V1Router({
    gate,
    pool,
    push: {
      applyPush: (entries, context) => {
        f.calls.push({ entries, peer: context.peer });
        const results = entries.map((_, index): AccountPushResult => ({ index, accountId: "default", refusal: null, parts: f.result }));
        results.forEach(assertPushResult);
        return Promise.resolve(results);
      },
    },
  });
}

function req(method: string, path: string, secret: string | null, body = ""): V2Request {
  return {
    method,
    path,
    query: "",
    authorization: secret === null ? undefined : `Bearer ${secret}`,
    peer: "192.0.2.3",
    viaSocket: false,
    body: Readable.from([Buffer.from(body)]),
  };
}

test("PUT /v1/dmarket/key is one key part for the account `default`, answered 204 with no body", async () => {
  const f = fakes();
  f.result = { dmarketKey: { outcome: "accepted", publicKey: PUBLIC_KEY } };
  const answer = await router(composerOver([]), f).handle(req("PUT", "/v1/dmarket/key", WRITE, KEY));
  assert.deepEqual({ status: answer.status, body: answer.body }, { status: 204, body: "" });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]?.entries, [{ accountId: "default", dmarketKey: { publicKey: "pub", secretKey: "sec" } }]);
  assert.equal(f.calls[0].peer, "192.0.2.3");
});

test("an unchanged key is 204 too", async () => {
  const f = fakes();
  f.result = { dmarketKey: { outcome: "unchanged", publicKey: PUBLIC_KEY } };
  assert.equal((await router(composerOver([]), f).handle(req("PUT", "/v1/dmarket/key", WRITE, KEY))).status, 204);
});

test("key refusals keep their 1.x codes; a first key while DMarket is unreachable is 503, not 204", async () => {
  const cases: [string, number][] = [
    ["DMARKET_UNREACHABLE", 503],
    ["CLOCK_SKEW", 503],
    ["DMARKET_KEY_ACCOUNT_CHANGED", 409],
    ["DMARKET_ACCOUNT_HELD", 409],
    ["INVALID_KEY", 400],
  ];
  for (const [error, status] of cases) {
    const f = fakes();
    f.result = { dmarketKey: { outcome: "refused", error, reason: "why" } };
    const answer = await router(composerOver([]), f).handle(req("PUT", "/v1/dmarket/key", WRITE, KEY));
    assert.equal(answer.status, status, error);
    assert.deepEqual(JSON.parse(answer.body), { error, reason: "why" });
    assert.ok(!answer.body.includes("sec"));
  }
});

test("PUT /v1/steam/session is one Steam part for `default`; proxy absent, a URL and null are passed on as sent", async () => {
  const f = fakes();
  f.result = { steam: { outcome: "accepted" } };
  const r = router(composerOver([]), f);
  const proxy = "http://user:pw@203.0.113.7:3128";
  for (const body of [{ accessToken: TOKEN }, { accessToken: TOKEN, proxy }, { accessToken: TOKEN, proxy: null }]) {
    const answer = await r.handle(req("PUT", "/v1/steam/session", WRITE, JSON.stringify(body)));
    assert.deepEqual({ status: answer.status, body: answer.body }, { status: 204, body: "" });
  }
  assert.deepEqual(
    f.calls.map((c) => c.entries),
    [
      [{ accountId: "default", steam: { accessToken: TOKEN } }],
      [{ accountId: "default", steam: { accessToken: TOKEN, proxy } }],
      [{ accountId: "default", steam: { accessToken: TOKEN, proxy: null } }],
    ],
  );
});

test("Steam refusals map to the 1.x codes, and STEAM_PROXY_PIN_FAILED is gone", async () => {
  const cases: [string, number][] = [
    ["STEAM_WRONG_ACCOUNT", 409],
    ["STEAM_ACCOUNT_HELD", 409],
    ["INVALID_TOKEN", 400],
    ["INVALID_PROXY", 400],
    ["STEAM_PROXY_LOCKED", 400],
    ["STEAM_PROXY_REQUIRED", 400],
  ];
  for (const [error, status] of cases) {
    const f = fakes();
    f.result = { steam: { outcome: "refused", error, reason: "why" } };
    const answer = await router(composerOver([]), f).handle(req("PUT", "/v1/steam/session", WRITE, JSON.stringify({ accessToken: TOKEN })));
    assert.equal(answer.status, status, error);
    assert.deepEqual(JSON.parse(answer.body), { error, reason: "why" });
    assert.ok(!answer.body.includes(TOKEN));
  }
});

test("bodies that are not the 1.x shape are 400 INVALID_BODY and reach nothing", async () => {
  const f = fakes();
  const r = router(composerOver([]), f);
  for (const body of ["not json", "[]", '{"publicKey":"p"}', '{"publicKey":1,"secretKey":"s"}']) {
    const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, body));
    assert.equal(answer.status, 400);
    assert.equal((JSON.parse(answer.body) as { error: string }).error, "INVALID_BODY");
  }
  for (const body of ["{}", '{"accessToken":"t","proxy":5}', "nope"]) {
    assert.equal((await r.handle(req("PUT", "/v1/steam/session", WRITE, body))).status, 400);
  }
  assert.equal(f.calls.length, 0);
});

test("a body over 16 KiB is 413 and reaches nothing", async () => {
  const f = fakes();
  const big = JSON.stringify({ publicKey: "p", secretKey: "s".repeat(17 * 1024) });
  assert.equal((await router(composerOver([]), f).handle(req("PUT", "/v1/dmarket/key", WRITE, big))).status, 413);
  assert.equal(f.calls.length, 0);
});

test("a wrong method on a /v1 route is 405", async () => {
  const r = router(composerOver([]), fakes());
  assert.equal((await r.handle(req("GET", "/v1/dmarket/key", WRITE))).status, 405);
  assert.equal((await r.handle(req("POST", "/v1/steam/session", WRITE))).status, 405);
  assert.equal((await r.handle(req("PUT", "/v1/health", WRITE))).status, 405);
});

test("/v1 writes need a write secret; a read secret is 401 and nothing is pushed", async () => {
  const f = fakes();
  const r = router(composerOver([]), f);
  for (const [path, body] of [
    ["/v1/dmarket/key", KEY],
    ["/v1/steam/session", `{"accessToken":"${TOKEN}"}`],
  ] as const) {
    assert.equal((await r.handle(req("PUT", path, READ, body))).status, 401, path);
    assert.equal((await r.handle(req("PUT", path, null, body))).status, 401, path);
    assert.equal((await r.handle(req("PUT", path, "x".repeat(64), body))).status, 401, path);
  }
  assert.equal(f.calls.length, 0);
});

test("/v1/health takes the read secret and the write secret (a 1.x single secret), and refuses the rest", async () => {
  const r = router(composerOver([heldAccount("default")]), fakes());
  assert.equal((await r.handle(req("GET", "/v1/health", READ))).status, 200);
  assert.equal((await r.handle(req("GET", "/v1/health", WRITE))).status, 200);
  assert.equal((await r.handle(req("GET", "/v1/health", null))).status, 401);
  assert.equal((await r.handle(req("GET", "/v1/health", "x".repeat(64)))).status, 401);
});

test("before the first push /v1/health is 503 down with DMARKET_KEY_MISSING, in the 1.x shape", async () => {
  const answer = await router(composerOver([]), fakes()).handle(req("GET", "/v1/health", WRITE));
  assert.equal(answer.status, 503);
  const health = JSON.parse(answer.body) as Record<string, unknown> & { problems: { code: string }[] };
  assert.equal(health.status, "down");
  assert.ok(health.problems.some((p) => p.code === "DMARKET_KEY_MISSING"));
  assert.deepEqual(Object.keys(health).sort(), ["lastHeartbeatAt", "libraryVersion", "problems", "status", "steamProxy", "steamTokenExpiresAt", "version"]);
});

test("/v1/health is the Account health of `default` only, 200 when ok or degraded and 503 only when down", async () => {
  const other = composerOver([heldAccount("bot-001", ["DMARKET_KEY_MISSING"]), heldAccount("default", [])]);
  assert.equal((await router(other, fakes()).handle(req("GET", "/v1/health", WRITE))).status, 200);
  const degraded = await router(composerOver([heldAccount("default", ["STEAM_TOKEN_EXPIRING"])]), fakes()).handle(req("GET", "/v1/health", WRITE));
  assert.equal(degraded.status, 200);
  assert.equal((JSON.parse(degraded.body) as { status: string }).status, "degraded");
  const down = await router(composerOver([heldAccount("default", ["DMARKET_KEY_MISSING"])]), fakes()).handle(req("GET", "/v1/health", WRITE));
  assert.equal(down.status, 503);
  assert.equal((JSON.parse(down.body) as { status: string }).status, "down");
});

test("/v1/health tells a 1.x bot PROVER_MEMORY_LOW while Pool health has it open, and drops it once memory is enough", async () => {
  // Measured: 110.9 MB resident beside one 700 MB proof slot does not fit a 768 MiB limit.
  const limit = 768 * 1024 * 1024;
  const low: ProverMemory = { limitBytes: limit, residentBytes: 110_891_008, proverBudgetBytes: 700_000_000, missingBytes: 5_584_640, problem: "PROVER_MEMORY_LOW" };
  let memory = low;
  const pool = composerOver([heldAccount("default", ["STEAM_TOKEN_MISSING"])], undefined, () => memory);
  const read = async () => {
    const answer = await router(pool, fakes()).handle(req("GET", "/v1/health", READ));
    return { status: answer.status, health: JSON.parse(answer.body) as { status: string; problems: { code: string; severity: string; message: string }[] } };
  };

  const short = await read();
  assert.equal(short.status, 200);
  assert.equal(short.health.status, "degraded");
  assert.deepEqual(short.health.problems.map((p) => p.code), ["STEAM_TOKEN_MISSING", "PROVER_MEMORY_LOW"]);
  const problem = short.health.problems.find((p) => p.code === "PROVER_MEMORY_LOW");
  assert.ok(problem);
  assert.equal(problem.severity, "degraded");
  assert.match(problem.message, /5584640 bytes missing/);
  // The account's own health, as /v2 shows it, is not given the process's problem.
  const account = pool.compose("all").accounts.find((a) => a.accountId === "default");
  assert.ok(account);
  assert.ok(account.problems.every((p) => p.code !== "PROVER_MEMORY_LOW"));

  memory = { ...low, limitBytes: 2 * limit, missingBytes: 0, problem: null };
  const enough = await read();
  assert.deepEqual(enough.health.problems.map((p) => p.code), ["STEAM_TOKEN_MISSING"]);
});

test("/v1/health of a `default` not held yet carries PROVER_MEMORY_LOW too", async () => {
  const low: ProverMemory = { limitBytes: 805_306_368, residentBytes: 110_891_008, proverBudgetBytes: 700_000_000, missingBytes: 5_584_640, problem: "PROVER_MEMORY_LOW" };
  const answer = await router(composerOver([], undefined, () => low), fakes()).handle(req("GET", "/v1/health", READ));
  assert.equal(answer.status, 503);
  const health = JSON.parse(answer.body) as { status: string; problems: { code: string }[] };
  assert.equal(health.status, "down");
  assert.deepEqual(health.problems.map((p) => p.code), ["DMARKET_KEY_MISSING", "PROVER_MEMORY_LOW"]);
});

test("/v1 and /v2 agree on `default`: one account, two views", async () => {
  const pool = composerOver([heldAccount("default", ["STEAM_TOKEN_EXPIRING"])]);
  const v1 = JSON.parse((await router(pool, fakes()).handle(req("GET", "/v1/health", WRITE))).body) as { status: string; problems: { code: string }[] };
  const v2 = pool.compose("all").accounts.find((a) => a.accountId === "default");
  assert.equal(v1.status, v2?.status);
  assert.deepEqual(v1.problems.map((p) => p.code), v2?.problems.map((p) => p.code));
});

/** The /v1 router over the real pool push, the production library adapter and DMarket's gateway on loopback. */
async function overProduction(
  run: (router: V1Router, stub: DmarketStub) => Promise<void>,
  wrap: (account: ReturnType<AccountFactory["create"]>) => void = () => undefined,
): Promise<void> {
  await withStubAndDir("p2p-sdk-v1-prod-", async (stub, dataDir) => {
    const config = parseConfig(
      JSON.stringify({ managementSecret: "0123456789012345678901234567890123456789012345678901234567890123", dataDir, dmarketBaseUrl: stub.baseUrl }),
    );
    const factory = new AccountFactory({ config, log: new Log(() => undefined), library: trackerLibrary, nowMs: () => T0 });
    const made = new Map<string, ReturnType<AccountFactory["create"]>>();
    const push = new PoolPush({
      registry: new Registry(1000),
      digester: new PartDigester(),
      locks: new AccountLocks(),
      accounts: {
        create: (id) => {
          const account = factory.create(id);
          wrap(account);
          made.set(id, account);
          return account;
        },
        keep: () => undefined,
        get: (id) => made.get(id),
        remove: (id) => {
          made.delete(id);
        },
      },
      checkKey: libraryKeyCheck(trackerLibrary, { baseUrl: stub.baseUrl, rateGuard: factory.rateGuard }),
      checkProverMemory: () => Promise.resolve(),
      onAccepted: () => undefined,
      onProxyReplaced: () => undefined,
      log: new Log(() => undefined),
    });
    checkEveryAnswer(push);
    const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => undefined);
    try {
      await run(new V1Router({ gate, pool: composerOver([]), push }), stub);
    } finally {
      await Promise.all([...made.values()].map((account) => account.stop()));
    }
  });
}

test("PUT /v1/dmarket/key with a key that is not a hex pair is 400 INVALID_KEY, as in 1.x, and DMarket is not asked", async () => {
  await overProduction(async (r, stub) => {
    for (const publicKey of ["not-hex", PUBLIC_KEY.slice(0, 62)]) {
      const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, JSON.stringify({ publicKey, secretKey: SECRET_KEY })));
      assert.equal(answer.status, 400, publicKey);
      assert.equal((JSON.parse(answer.body) as { error: string }).error, "INVALID_KEY");
    }
    assert.equal(stub.requests.length, 0);
  });
});

test("PUT /v1/dmarket/key with a pair that can never work is 400 INVALID_KEY, never 503, and DMarket is not asked", async () => {
  await overProduction(async (r, stub) => {
    const pairs = [
      { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY + OTHER_PUBLIC_KEY },
      { publicKey: PUBLIC_KEY + "\n", secretKey: SECRET_KEY },
      { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY + "\n" },
    ];
    for (const pair of pairs) {
      const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, JSON.stringify(pair)));
      assert.equal(answer.status, 400, JSON.stringify(pair));
      assert.equal((JSON.parse(answer.body) as { error: string }).error, "INVALID_KEY");
    }
    assert.equal(stub.requests.length, 0);
  });
});

test("PUT /v1/dmarket/key accepts a 128-hex secret ending in the public key and an uppercase public key", async () => {
  for (const pair of [
    { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY + PUBLIC_KEY },
    { publicKey: PUBLIC_KEY.toUpperCase(), secretKey: SECRET_KEY },
  ]) {
    await overProduction(async (r) => {
      const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, JSON.stringify(pair)));
      assert.equal(answer.status, 204, JSON.stringify(pair));
    });
  }
});

test("PUT /v1/dmarket/key whose hand-over fails is 500 INTERNAL, so a 1.x bot retries", async () => {
  await overProduction(
    async (r) => {
      const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, JSON.stringify({ publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })));
      assert.equal(answer.status, 500);
      assert.equal((JSON.parse(answer.body) as { error: string }).error, "INTERNAL");
    },
    (account) => {
      account.setKey = () => Promise.reject(new Error("hand-over broke"));
    },
  );
});

/** The real pool push over the real store and factory, with the library's real trackers and a clock the test moves. */
async function overPool(run: (v1: V1Router, push: PoolPush, store: AccountStore, dueAtMs: (id: string) => number | null, clock: { now: number }) => Promise<void>): Promise<void> {
  await withStubAndDir("p2p-sdk-v1-pool-", async (stub, dataDir) => {
    const clock = { now: T0 };
    const handles = new Map<string, tracker.TrackerHandle>();
    const library: TrackerLibrary = {
      ...trackerLibrary,
      createHeadlessTracker: (options) => {
        const handle = tracker.createHeadlessTracker(options);
        handles.set(options.accountLabel ?? "default", handle);
        return handle;
      },
    };
    const config = parseConfig(
      JSON.stringify({ managementSecret: "0123456789012345678901234567890123456789012345678901234567890123", dataDir, dmarketBaseUrl: stub.baseUrl }),
    );
    const factory = new AccountFactory({
      config,
      log: new Log(() => undefined),
      library,
      nowMs: () => clock.now,
      scheduler: new StartScheduler({ random: () => 0.5, nowMs: () => clock.now }),
    });
    const store = new AccountStore({ create: (id, opts?: { startImmediately?: boolean }) => factory.create(id, opts) });
    const push = new PoolPush({
      registry: new Registry(1000),
      digester: new PartDigester(),
      locks: new AccountLocks(),
      accounts: store,
      checkKey: libraryKeyCheck(trackerLibrary, { baseUrl: stub.baseUrl, rateGuard: factory.rateGuard }),
      checkProverMemory: () => Promise.resolve(),
      onAccepted: () => undefined,
      onProxyReplaced: () => undefined,
      log: new Log(() => undefined),
    });
    checkEveryAnswer(push);
    const dueAtMs = (id: string): number | null => {
      const handle = handles.get(id);
      assert.ok(handle, `no tracker for ${id}`);
      return tracker.trackerState(handle).nextCycleDueAtMs;
    };
    const gate = new AuthGate({ writeSecrets: [WRITE], readSecrets: [READ] }, () => undefined);
    try {
      await run(new V1Router({ gate, pool: composerOver([]), push }), push, store, dueAtMs, clock);
    } finally {
      await Promise.all([...handles.values()].map((handle) => tracker.stop(handle)));
    }
  });
}

test("a key pushed over /v1 starts its first cycle at once, not 0 to 90 s later", async () => {
  await overPool(async (r, _push, store, dueAtMs, clock) => {
    // The push itself starts the account it made, so the clock moves before it, not between push and start.
    clock.now += 30_000;
    const answer = await r.handle(req("PUT", "/v1/dmarket/key", WRITE, JSON.stringify({ publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })));
    assert.equal(answer.status, 204);
    assert.ok(store.get("default"), "the push holds the account");
    assert.equal(dueAtMs("default"), clock.now, "the first cycle of the /v1 account is due at its start");
  });
});

test("an account named default pushed over /v2 is staggered like any other", async () => {
  await overPool(async (_r, push, store, dueAtMs, clock) => {
    clock.now += 30_000;
    const [res] = await push.applyPush([{ accountId: "default", dmarketKey: { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY } }], { peer: "p" });
    assert.equal(res?.refusal, null);
    assert.ok(store.get("default"), "the push holds the account");
    const due = dueAtMs("default");
    assert.ok(due !== null && due > clock.now, "the /v2 account is due after its start");
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { AccountFactory, trackerLibrary } from "../account/account.js";
import { StallWatchdog } from "../account/watchdog.js";
import { parseConfig } from "../config.js";
import type { ProcessProblemCode as PoolProblemCode } from "../health/pool-health.js";
import { PoolHealthComposer, heldAccounts } from "../health/pool-health.js";
import type { ProcessProblemCode as ProcessModuleProblemCode } from "../health/process.js";
import { Log } from "../log.js";
import {
  withStubAndDir,
  OTHER_PUBLIC_KEY,
  OTHER_SECRET_KEY,
  OTHER_STEAM_ID,
  PUBLIC_KEY,
  SECRET_KEY,
  STEAM_ID,
  T0,
  steamToken,
} from "../test-support/dmarket-stub.js";
import "../test-support/offline.js";
import { checkEveryAnswer } from "../test-support/push-result.js";
import { AccountStore } from "./accounts.js";
import { PartDigester } from "./digest.js";
import { PoolPush, libraryKeyCheck, type PushEntry } from "./push.js";
import { Registry } from "./registry.js";
import { AccountLocks, AccountRemoval } from "./removal.js";

const peer = { peer: "192.0.2.7:5555" };
const PROXY = "http://proxy-user:proxy-pass@127.0.0.1:3128";

interface World {
  push: PoolPush;
  removal: AccountRemoval;
  store: AccountStore;
  health: PoolHealthComposer;
}

/** The real push, removal, account store, production adapter and library over one store: only DMarket's gateway is a stub. */
async function withPool(run: (w: World) => Promise<void>): Promise<void> {
  await withStubAndDir("p2p-sdk-accounts-", async (stub, dataDir) => {
    // The second key belongs to a different DMarket account that links a different Steam account.
    stub.otherKeyUser = { steamId: OTHER_STEAM_ID };
    const config = parseConfig(
      JSON.stringify({
        managementSecret: createHash("sha256").update("accounts-test").digest("hex"),
        dataDir,
        dmarketBaseUrl: stub.baseUrl,
        steamWrites: false,
      }),
    );
    const log = new Log(() => undefined);
    const factory = new AccountFactory({ config, log, library: trackerLibrary, nowMs: () => T0 });
    const made: { stop(): Promise<void> }[] = [];
    const store = new AccountStore({
      create: (id) => {
        const account = factory.create(id);
        made.push(account);
        return account;
      },
    });
    const registry = new Registry(1000);
    const locks = new AccountLocks();
    const push = new PoolPush({
      registry,
      digester: new PartDigester(),
      locks,
      accounts: store,
      checkKey: libraryKeyCheck(trackerLibrary, { baseUrl: stub.baseUrl, rateGuard: factory.rateGuard }),
      checkProverMemory: () => Promise.resolve(),
      onAccepted: () => undefined,
      onProxyReplaced: () => undefined,
      log,
    });
    checkEveryAnswer(push);
    const removal = new AccountRemoval({
      registry,
      accounts: store,
      watchdog: new StallWatchdog(),
      log,
      locks,
      recordForcedRemoval: () => undefined,
    });
    // Pool health is composed from the store alone: no second account map.
    const health = new PoolHealthComposer({
      accounts: () => heldAccounts(store),
      poolSizeLimit: 500,
      proofPool: () => ({
        size: 4,
        processes: 0,
        running: 0,
        queued: 0,
        notaryBackoffUntilMs: null,
        recentProofDurationMs: null,
        requests: [],
      }),
      memory: () => ({ limitBytes: null, residentBytes: 0, proverBudgetBytes: 0, missingBytes: 0, problem: null }),
      schedulingLagP99Ms: () => 0,
      rateGuard: () => ({ answers: 0, inFlight: 0, holdUntilMs: null }),
      startupFindings: [],
      security: () => ({ proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 }),
      nowMs: () => T0,
      version: "2.0.0",
      libraryVersion: "1.6.0",
    });
    try {
      await run({ push, removal, store, health });
    } finally {
      await Promise.all(made.map((account) => account.stop()));
    }
  });
}

const first = (): PushEntry => ({
  accountId: "bot-1",
  dmarketKey: { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
  steam: { accessToken: steamToken({ sub: STEAM_ID }), proxy: PROXY },
  steamWrites: true,
});
const second = (): PushEntry => ({
  accountId: "bot-2",
  dmarketKey: { publicKey: OTHER_PUBLIC_KEY, secretKey: OTHER_SECRET_KEY },
  steam: { accessToken: steamToken({ sub: OTHER_STEAM_ID }), proxy: PROXY },
});

test("the store lists the accounts a push made, in the order they were made, and drops a removed one", async () => {
  await withPool(async (w) => {
    assert.deepEqual([...w.store.entries()], [], "an empty store lists nothing");
    await w.push.applyPush([first(), second()], peer);
    assert.deepEqual(
      [...w.store.entries()].map(([id]) => id),
      ["bot-1", "bot-2"],
    );
    assert.equal(
      [...w.store.entries()][0]?.[1],
      w.store.get("bot-1"),
      "the listing holds the very accounts the store answers with",
    );

    const removed = await w.removal.removeAccount("bot-1", true, { peer: "192.0.2.7:5555" });
    assert.equal(removed.ok, true);
    assert.deepEqual(
      [...w.store.entries()].map(([id]) => id),
      ["bot-2"],
    );
  });
});

test("an account tells its identity and an account without a key yet has no public key", async () => {
  await withPool(async (w) => {
    await w.push.applyPush([first(), { accountId: "bare", steamWrites: false }], peer);
    assert.deepEqual(w.store.get("bot-1")?.identity(), { publicKey: PUBLIC_KEY, steamId: STEAM_ID, steamWrites: true });
    assert.deepEqual(w.store.get("bare")?.identity(), { publicKey: null, steamId: null, steamWrites: false });
  });
});

test("an account's identity carries no key secret, token or proxy", async () => {
  await withPool(async (w) => {
    const token = steamToken({ sub: STEAM_ID });
    await w.push.applyPush([first()], peer);
    const identity = w.store.get("bot-1")?.identity();
    assert.deepEqual(Object.keys(identity ?? {}).sort(), ["publicKey", "steamId", "steamWrites"]);
    const text = JSON.stringify(identity);
    for (const secret of [SECRET_KEY, token, PROXY, "proxy-pass"]) assert.ok(!text.includes(secret));
  });
});

test("pool health composed from the one account store lists every account with its identity and counts them", async () => {
  await withPool(async (w) => {
    await w.push.applyPush([first(), second()], peer);
    const all = w.health.compose("all");
    assert.equal(all.accountsHeld, 2);
    assert.deepEqual(
      all.accounts.map((a) => [a.accountId, a.publicKey, a.steamId, a.steamWrites]),
      [
        ["bot-1", PUBLIC_KEY, STEAM_ID, true],
        ["bot-2", OTHER_PUBLIC_KEY, OTHER_STEAM_ID, false],
      ],
    );
    await w.removal.removeAccount("bot-2", true, { peer: "192.0.2.7:5555" });
    assert.equal(w.health.compose("all").accountsHeld, 1, "a removed account leaves pool health with the store");
    assert.equal(w.health.compose().alive, true);
  });
});

test("the process and pool health modules share one problem code type that includes the notary and rate-limit codes", () => {
  const codes: PoolProblemCode[] = ["RATE_LIMITED_POOL", "NOTARY_UNAVAILABLE", "PROOF_BACKLOG"];
  const sameCodes: ProcessModuleProblemCode[] = codes;
  assert.equal(sameCodes.length, 3);
});

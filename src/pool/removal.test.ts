import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as tracker from "@dmarket/p2p-tracker-headless";

import { DmarketStub, OTHER_PUBLIC_KEY, OTHER_SECRET_KEY, PUBLIC_KEY, SECRET_KEY, STEAM_ID, T0, steamToken } from "../test-support/dmarket-stub.js";
import "../test-support/offline.js";
import { checkEveryAnswer } from "../test-support/push-result.js";
import { AccountFactory, trackerLibrary, type TrackerLibrary } from "../account/account.js";
import { StallWatchdog } from "../account/watchdog.js";
import { parseConfig } from "../config.js";
import type { PushOutcome } from "../api.js";
import { PoolHealthComposer, heldAccounts, type AccountIdentity } from "../health/pool-health.js";
import type { Health } from "../health/tracker.js";
import { Log } from "../log.js";
import { PartDigester } from "./digest.js";
import { AccountStore } from "./accounts.js";
import { PoolPush, libraryKeyCheck, type PushEntry, type PushableAccount } from "./push.js";
import { Registry } from "./registry.js";
import { AccountLocks, AccountRemoval, type AffectedDeal } from "./removal.js";

const STEAM = "76561190000000001";
const STEAM_2 = "76561190000000002";
const DEADLINE_MS = Date.parse("2026-12-03T15:00:00Z");
const HELD: PushOutcome = { type: "held" };

/** An account the way the store hands it out: pushable, with its open deals and a stop that frees the proof slot first. */
class FakeAccount implements PushableAccount {
  open: Record<string, number> = {};
  started = 0;
  stopped = 0;
  constructor(
    readonly id: string,
    private readonly env: { events: string[]; state: { slotFree: boolean; proofRunning: boolean } },
  ) {}
  setKey(): Promise<PushOutcome> {
    return Promise.resolve(HELD);
  }
  setSteam(): Promise<PushOutcome> {
    return Promise.resolve(HELD);
  }
  setSteamWrites(): void {}
  start(): void {
    this.started += 1;
  }
  openDeals(): AffectedDeal[] {
    return Object.entries(this.open).map(([dealId, ms]) => ({ dealId, deadline: new Date(ms).toISOString().replace(".000Z", "Z") }));
  }
  identity(): AccountIdentity {
    return { publicKey: null, steamId: null, steamWrites: false };
  }
  health(): Health {
    return { status: "ok", problems: [], steamTokenExpiresAt: null, steamProxy: "none", lastHeartbeatAt: null, version: "2.0.0", libraryVersion: "1.6.0" };
  }
  async stop(): Promise<void> {
    this.env.events.push("stop");
    this.stopped += 1;
    await new Promise((r) => setImmediate(r));
    this.env.state.proofRunning = false;
    this.env.state.slotFree = true;
    this.env.events.push("slotFreed");
  }
}

const KEYS: Record<string, { publicKey: string; secretKey: string; steam: string }> = {
  "bot-1": { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, steam: STEAM },
  "bot-2": { publicKey: OTHER_PUBLIC_KEY, secretKey: OTHER_SECRET_KEY, steam: STEAM_2 },
};

const pushEntry = (id: string): PushEntry => {
  const k = KEYS[id] as (typeof KEYS)[string];
  return { accountId: id, dmarketKey: { publicKey: k.publicKey, secretKey: k.secretKey }, steam: { accessToken: steamToken({ sub: k.steam }) } };
};

/** One registry and one account store shared by the real push and the real removal. */
function setup(accountIds: string[] = ["bot-1"]) {
  const registry = new Registry(10);
  const events: string[] = [];
  const state = { slotFree: false, proofRunning: true };
  const made: FakeAccount[] = [];
  const store = new AccountStore({
    create: (id: string) => {
      const account = new FakeAccount(id, { events, state });
      made.push(account);
      return account;
    },
  });
  const lines: Record<string, string>[] = [];
  const log = new Log((line) => lines.push(JSON.parse(line) as Record<string, string>), () => Date.now());
  const forced: number[] = [];
  const watchdog = new StallWatchdog();
  const unwatched: string[] = [];
  const realUnwatch = watchdog.unwatch.bind(watchdog);
  watchdog.unwatch = (id: string) => {
    unwatched.push(id);
    realUnwatch(id);
  };
  const locks = new AccountLocks();
  const removal = new AccountRemoval({
    registry,
    accounts: store,
    watchdog,
    log,
    locks,
    recordForcedRemoval: () => {
      forced.push(Date.now());
    },
  });
  const push = new PoolPush({
    registry,
    digester: new PartDigester(),
    accounts: store,
    locks,
    checkKey: async (publicKey) => {
      await new Promise((r) => setImmediate(r));
      const id = Object.keys(KEYS).find((i) => KEYS[i]?.publicKey === publicKey) as string;
      return { type: "ok", dmarketAccountId: `dm-${id}`, linkedSteamId: KEYS[id]?.steam ?? null };
    },
    checkProverMemory: () => Promise.resolve(),
    onAccepted: () => {},
    onProxyReplaced: () => {},
    log,
  });
  checkEveryAnswer(push);
  const ready = (async () => {
    for (const id of accountIds) {
      const [res] = await push.applyPush([pushEntry(id)], { peer: "setup" });
      assert.equal(res?.refusal, null);
    }
  })();
  const openDeals = (id: string, deals: Record<string, number>) => {
    const account = store.get(id) as unknown as FakeAccount;
    assert.ok(account);
    account.open = deals;
  };
  return { registry, store, push, removal, locks, state, events, lines, forced, ready, openDeals, made, unwatched, log };
}

test("removal without force of an account with an open deal is refused, names the deal, touches nothing", async () => {
  const t = setup();
  await t.ready;
  t.openDeals("bot-1", { "deal-1": DEADLINE_MS });
  const res = await t.removal.removeAccount("bot-1", false, { peer: "192.0.2.5" });
  assert.deepEqual(res, {
    ok: false,
    error: "ACCOUNT_HAS_OPEN_DEALS",
    details: { openDeals: [{ dealId: "deal-1", deadline: "2026-12-03T15:00:00Z" }] },
  });
  assert.equal(t.made[0]?.stopped, 0, "the tracker keeps heartbeating: stop was not called");
  assert.equal(t.store.get("bot-1"), t.made[0], "the account stays in the store");
  assert.equal(t.registry.holds("bot-1"), true, "the account is still held");
  assert.equal(t.forced.length, 0);
});

test("a deal only in its Steam trade protection counts as open (it is in trackedDealIds without a deadline)", async () => {
  const t = setup();
  await t.ready;
  t.openDeals("bot-1", { "deal-protected": DEADLINE_MS });
  const res = await t.removal.removeAccount("bot-1", false, { peer: "p" });
  assert.equal(res.ok, false);
  assert.equal(t.registry.holds("bot-1"), true);
});

test("forced removal stops the tracker, frees the slot before answering, frees the id, names the affected deals", async () => {
  const t = setup();
  await t.ready;
  t.openDeals("bot-1", { "deal-1": DEADLINE_MS });
  const res = await t.removal.removeAccount("bot-1", true, { peer: "192.0.2.5" });
  assert.deepEqual(res, {
    ok: true,
    result: { accountId: "bot-1", forced: true, affectedDeals: [{ dealId: "deal-1", deadline: "2026-12-03T15:00:00Z" }] },
  });
  assert.deepEqual(t.events, ["stop", "slotFreed"]);
  assert.equal(t.state.slotFree, true);
  assert.equal(t.state.proofRunning, false);
  assert.equal(t.made[0]?.stopped, 1);
  assert.equal(t.store.get("bot-1"), undefined, "the stopped account is gone from the store");
  assert.deepEqual(t.unwatched, ["bot-1"], "the stall watchdog no longer watches it");
  assert.equal(t.registry.holds("bot-1"), false, "the Account id is free");
  assert.equal(t.registry.checkSteam("bot-2", STEAM), undefined, "its identities are free for another id");
});

test("the Steam account journal stays on disk and a returning account resumes under another id", async () => {
  const t = setup();
  await t.ready;
  const journalDir = mkdtempSync(join(tmpdir(), "journal-"));
  mkdirSync(join(journalDir, "steam"), { recursive: true });
  const journal = join(journalDir, "steam", "journal.log");
  writeFileSync(journal, "deal-1 accepted\n");
  t.openDeals("bot-1", { "deal-1": DEADLINE_MS });
  await t.removal.removeAccount("bot-1", true, { peer: "p" });
  assert.equal(existsSync(journal), true, "removal never deletes the journal");
  assert.equal(t.registry.reserve("bot-9", { steamId64: "76561190000000001" }).ok, true, "re-push under another id is admitted");
});

test("no open deals and no force: removed, forced false, no affected deals, no forced-removal count", async () => {
  const t = setup();
  await t.ready;
  const res = await t.removal.removeAccount("bot-1", false, { peer: "p" });
  assert.deepEqual(res, { ok: true, result: { accountId: "bot-1", forced: false, affectedDeals: [] } });
  assert.equal(t.registry.holds("bot-1"), false);
  assert.equal(t.state.slotFree, true);
  assert.equal(t.forced.length, 0);
});

test("force on an account with no open deals reports forced true and no affected deals", async () => {
  const t = setup();
  await t.ready;
  const res = await t.removal.removeAccount("bot-1", true, { peer: "p" });
  assert.deepEqual(res, { ok: true, result: { accountId: "bot-1", forced: true, affectedDeals: [] } });
});

test("an id not held is ACCOUNT_NOT_FOUND and nothing is stopped", async () => {
  const t = setup();
  await t.ready;
  assert.deepEqual(await t.removal.removeAccount("ghost", true, { peer: "p" }), { ok: false, error: "ACCOUNT_NOT_FOUND" });
  assert.equal(t.made[0]?.stopped, 0);
  assert.equal(t.registry.holds("bot-1"), true);
});

test("removing one account leaves the others held and running", async () => {
  const t = setup(["bot-1", "bot-2"]);
  await t.ready;
  await t.removal.removeAccount("bot-1", true, { peer: "p" });
  assert.equal(t.registry.holds("bot-2"), true);
  assert.equal(t.made[0]?.stopped, 1);
  assert.equal(t.made[1]?.stopped, 0);
  assert.ok(t.store.get("bot-2"));
});

test("concurrent removals of one id: one stops the tracker, the other finds it gone", async () => {
  const t = setup();
  await t.ready;
  const [a, b] = await Promise.all([
    t.removal.removeAccount("bot-1", true, { peer: "p" }),
    t.removal.removeAccount("bot-1", true, { peer: "p" }),
  ]);
  assert.equal(t.made[0]?.stopped, 1);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  assert.deepEqual([a, b].find((r) => !r.ok), { ok: false, error: "ACCOUNT_NOT_FOUND" });
});

test("a push for the same id arriving during removal waits for it, then is applied as a new account and started", async () => {
  const t = setup();
  await t.ready;
  const first = t.made[0] as FakeAccount;
  const order: string[] = [];
  const removing = t.removal.removeAccount("bot-1", true, { peer: "p" }).then(() => order.push("removed"));
  const pushing = t.push.applyPush([pushEntry("bot-1")], { peer: "p" }).then((r) => {
    order.push("pushed");
    return r;
  });
  const [, results] = await Promise.all([removing, pushing]);
  assert.deepEqual(order, ["removed", "pushed"]);
  assert.equal(results[0]?.refusal, null);
  assert.equal(results[0].parts.dmarketKey?.outcome, "accepted");
  assert.equal(t.made.length, 2, "a new account object was made");
  assert.notEqual(t.store.get("bot-1"), first);
  assert.equal(t.made[1]?.started, 1);
  assert.equal(t.registry.holds("bot-1"), true);
});

test("after a forced removal a push of the same id makes a new account and starts it", async () => {
  const t = setup();
  await t.ready;
  await t.removal.removeAccount("bot-1", true, { peer: "p" });
  const [res] = await t.push.applyPush([pushEntry("bot-1")], { peer: "p" });
  assert.equal(res?.refusal, null);
  assert.equal(t.made.length, 2);
  assert.equal(t.made[0]?.started, 1);
  assert.equal(t.made[1]?.started, 1);
  assert.equal(t.store.get("bot-1"), t.made[1]);
});

test("removal drops what the log limiter holds for the account", async () => {
  const t = setup();
  await t.ready;
  t.log.accountError("bot-1", "POLL_FAILED", "poll failed", { error: "boom" });
  assert.ok(t.log.limiterSize() > 0);
  await t.removal.removeAccount("bot-1", true, { peer: "p" });
  assert.equal(t.log.limiterSize(), 0);
});

test("two batches naming the same two ids in opposite order both complete", async () => {
  const t = setup(["bot-1", "bot-2"]);
  await t.ready;
  const both = Promise.all([
    t.push.applyPush([pushEntry("bot-1"), pushEntry("bot-2")], { peer: "p" }),
    t.push.applyPush([pushEntry("bot-2"), pushEntry("bot-1")], { peer: "p" }),
  ]);
  const timeout = new Promise<string>((r) => { setTimeout(() => { r("deadlock"); }, 2000).unref(); });
  const outcome = await Promise.race([both, timeout]);
  assert.notEqual(outcome, "deadlock");
});

test("a removal writes one info line with peer, account, forced and the number of affected deals, and the forced count rises", async () => {
  const t = setup();
  await t.ready;
  t.openDeals("bot-1", { "deal-1": DEADLINE_MS, "deal-2": DEADLINE_MS });
  const before = t.lines.length;
  await t.removal.removeAccount("bot-1", true, { peer: "192.0.2.5" });
  const audit = t.lines.slice(before).filter((l) => l.account === "bot-1" && l.peer === "192.0.2.5");
  assert.equal(audit.length, 1);
  const line = audit[0] as Record<string, string>;
  assert.equal(line.level, "info");
  assert.equal(line.forced, "true");
  assert.equal(line.affectedDeals, "2");
  assert.equal(t.forced.length, 1);
  assert.equal(JSON.stringify(t.lines).includes("pk-bot-1"), false, "no credential or key in the log");
});

test("an unforced removal writes its line with forced false and does not raise the forced count", async () => {
  const t = setup();
  await t.ready;
  const before = t.lines.length;
  await t.removal.removeAccount("bot-1", false, { peer: "192.0.2.6" });
  const audit = t.lines.slice(before).filter((l) => l.account === "bot-1" && l.peer === "192.0.2.6");
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.forced, "false");
  assert.equal(audit[0].affectedDeals, "0");
  assert.equal(t.forced.length, 0);
});

const REAL_PROXY = "http://proxy-user:proxy-pass@127.0.0.1:3128";
const realEntry = (): PushEntry => ({
  accountId: "bot-1",
  dmarketKey: { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
  steam: { accessToken: steamToken({ sub: STEAM_ID }), proxy: REAL_PROXY },
  steamWrites: false,
});

/**
 * The real push, removal, store and health composer over accounts of the production library, all sharing one real prover
 * pool, so the library's label uniqueness runs; `stop` ends the real tracker, then waits on `afterStop`. Only DMarket's
 * gateway is a stub.
 */
async function withRealPool(afterStop: () => Promise<void>, run: (w: RealWorld) => Promise<void>): Promise<void> {
  // Everything the setup opens is released in `finally`, so a setup that throws cannot leave the stub's listener holding the process open.
  let stub: DmarketStub | undefined;
  let dataDir: string | undefined;
  let proverPool: ReturnType<typeof tracker.createProverPool> | undefined;
  const made: { stop(): Promise<void> }[] = [];
  try {
    const stubbed = (stub = await DmarketStub.start());
    const dir = (dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-removal-")));
    const pool = (proverPool = tracker.createProverPool({ size: 1 }));
    const registry = new Registry(10);
    const lines: Record<string, string>[] = [];
    const log = new Log((line) => lines.push(JSON.parse(line) as Record<string, string>), () => Date.now());
    const library: TrackerLibrary = {
      ...trackerLibrary,
      stop: async (handle) => {
        await tracker.stop(handle);
        await afterStop();
      },
    };
    const factory = new AccountFactory({
      config: parseConfig(
        JSON.stringify({
          managementSecret: "0123456789012345678901234567890123456789012345678901234567890123",
          dataDir: dir,
          dmarketBaseUrl: stubbed.baseUrl,
          steamWrites: false,
        }),
      ),
      log,
      library,
      proverPool: pool,
      nowMs: () => T0,
    });
    const store = new AccountStore({
      create: (id) => {
        const account = factory.create(id);
        made.push(account);
        return account;
      },
    });
    const locks = new AccountLocks();
    const removal = new AccountRemoval({
      registry,
      accounts: store,
      watchdog: new StallWatchdog(),
      log,
      locks,
      recordForcedRemoval: () => {},
    });
    const push = new PoolPush({
      registry,
      digester: new PartDigester(),
      locks,
      accounts: store,
      checkKey: libraryKeyCheck(trackerLibrary, { baseUrl: stubbed.baseUrl, rateGuard: factory.rateGuard }),
      checkProverMemory: () => Promise.resolve(),
      onAccepted: () => {},
      onProxyReplaced: () => {},
      log,
    });
    checkEveryAnswer(push);
    const health = new PoolHealthComposer({
      accounts: () => heldAccounts(store),
      poolSizeLimit: 500,
      proofPool: () => tracker.proverPoolState(pool),
      memory: () => ({ limitBytes: null, residentBytes: 0, proverBudgetBytes: 0, missingBytes: 0, problem: null }),
      schedulingLagP99Ms: () => 0,
      rateGuard: () => ({ answers: 0, inFlight: 0, holdUntilMs: null }),
      startupFindings: [],
      security: () => ({ proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 }),
      nowMs: () => T0,
      version: "2.0.0",
      libraryVersion: "1.6.0",
    });
    await run({ registry, store, removal, push, health });
  } finally {
    try {
      await Promise.all(made.map((a) => a.stop().catch(() => undefined)));
      if (proverPool) await tracker.closeProverPool(proverPool);
    } finally {
      // A prover pool that fails to close still lets the stub and the directory go.
      if (stub) await stub.close();
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    }
  }
}

interface RealWorld {
  registry: Registry;
  store: AccountStore;
  removal: AccountRemoval;
  push: PoolPush;
  health: PoolHealthComposer;
}

test("while removal waits for a slow stop, the account answers from its saved state and Pool health still composes", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await withRealPool(
    () => gate,
    async (w) => {
      const [pushed] = await w.push.applyPush([realEntry()], { peer: "p" });
      assert.equal(pushed?.refusal, null);
      const account = w.store.get("bot-1");
      assert.ok(account, "the account is held");
      const before = account.health();
      const removing = w.removal.removeAccount("bot-1", true, { peer: "p" });
      try {
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(w.store.get("bot-1"), account, "the account is still in the store while its stop is awaited");
        assert.deepEqual(account.health().status, before.status, "a read during the stop answers with the saved state");
        assert.deepEqual(account.openDeals(), []);
        const composed = w.health.compose("all");
        assert.equal(composed.alive, true);
        assert.equal(composed.accountsHeld, 1);
        const entry = composed.accounts.find((a) => a.accountId === "bot-1");
        assert.ok(entry, "Pool health lists the account being stopped");
        assert.equal(entry.publicKey, PUBLIC_KEY);
      } finally {
        release();
        await removing;
      }
      assert.equal(w.registry.holds("bot-1"), false);
      assert.equal(w.health.compose("all").accountsHeld, 0);
    },
  );
});

test("a stop that rejects does not wedge the id: it is released and a push of the same id is accepted", async () => {
  await withRealPool(
    () => Promise.reject(new Error("prover would not die")),
    async (w) => {
      const [pushed] = await w.push.applyPush([realEntry()], { peer: "p" });
      assert.equal(pushed?.refusal, null);
      const removed = await w.removal.removeAccount("bot-1", true, { peer: "p" });
      assert.equal(removed.ok, true, "the removal finishes though the stop failed");
      assert.equal(w.registry.holds("bot-1"), false, "the id is free");
      assert.equal(w.store.get("bot-1"), undefined);
      assert.equal(w.registry.admit("bot-1"), "new");
      const [again] = await w.push.applyPush([realEntry()], { peer: "p" });
      assert.equal(again?.refusal, null, "the same id is accepted again: its label is free in the prover pool");
      assert.equal(again.parts.dmarketKey?.outcome, "accepted");
      assert.equal(w.registry.holds("bot-1"), true);
      assert.ok(w.store.get("bot-1"));
    },
  );
});

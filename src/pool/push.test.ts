import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as tracker from "@dmarket/p2p-tracker-headless";

import type { PushOutcome, SteamProxy } from "../api.js";
import { AccountFactory, trackerLibrary } from "../account/account.js";
import { parseConfig } from "../config.js";
import { Log } from "../log.js";
import {
  DmarketStub,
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
import { failOnFrozenLoop } from "../test-support/frozen-loop.js";
import "../test-support/offline.js";
import { checkEveryAnswer } from "../test-support/push-result.js";
import { PoolHealthComposer, heldAccounts } from "../health/pool-health.js";
import { AccountStore } from "./accounts.js";
import { PartDigester } from "./digest.js";
import { PoolPush, libraryKeyCheck, type PoolPushOptions, type PushEntry, type PushableAccount } from "./push.js";
import { Registry } from "./registry.js";
import { AccountLocks } from "./removal.js";

const STEAM_A = "76561190000000001";
const STEAM_B = "76561190000000002";
const PROXY = "http://proxy-user:proxy-pass@127.0.0.1:3128";
const HELD: PushOutcome = { type: "held" };

failOnFrozenLoop();

/** Every key is a distinct DMarket account named after its public key, linked to `STEAM_A` unless a test says otherwise. */
interface World {
  registry: Registry;
  push: PoolPush;
  lines: string[];
  created: string[];
  accounts: Map<string, FakeAccount>;
  checks: string[];
  memoryRechecks: number[];
  accepted: string[];
  health: PoolHealthComposer;
  proxyReplaced: string[];
  dataDir: string;
  /** What the account answers to a key, by Account id; a key is held unless a test names a refusal. */
  keyOutcome: Map<string, PushOutcome>;
  /** What a fake account does on a hand-over, by Account id; a hand-over is held at once unless a test says otherwise. */
  hooks: AccountHooks;
  failOnAccepted: () => void;
  checker: {
    reply: (publicKey: string) => tracker.TradingApiKeyCheck | Promise<tracker.TradingApiKeyCheck>;
    inFlight: number;
    maxInFlight: number;
  };
}

interface AccountHooks {
  setKey?: (id: string) => Promise<PushOutcome>;
  setSteam?: (id: string) => Promise<PushOutcome>;
}

class FakeAccount implements PushableAccount {
  readonly calls: string[] = [];
  /** The DMarket account each key hand-over named as already checked. */
  readonly checkedFor: (string | undefined)[] = [];
  started = 0;
  stopped = 0;
  constructor(
    readonly id: string,
    readonly keyOutcome: Map<string, PushOutcome> = new Map(),
    readonly hooks: AccountHooks = {},
  ) {}
  setKey(publicKey: string, _secretKey?: string, dmarketAccountId?: string): Promise<PushOutcome> {
    this.calls.push(`setKey:${publicKey}`);
    this.checkedFor.push(dmarketAccountId);
    if (this.hooks.setKey !== undefined) return this.hooks.setKey(this.id);
    return Promise.resolve(this.keyOutcome.get(this.id) ?? HELD);
  }
  setSteam(token?: string, proxy?: SteamProxy): Promise<PushOutcome> {
    this.calls.push(`setSteam:${token === undefined ? "-" : "token"}:${proxy === undefined ? "-" : "proxy"}`);
    if (this.hooks.setSteam !== undefined) return this.hooks.setSteam(this.id);
    return Promise.resolve(HELD);
  }
  setSteamWrites(enabled: boolean): void {
    this.calls.push(`setSteamWrites:${String(enabled)}`);
  }
  start(): void {
    this.started += 1;
  }
  stop(): Promise<void> {
    this.stopped += 1;
    return Promise.resolve();
  }
}

async function world(run: (w: World) => Promise<void>, limit = 1000): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-push-"));
  const registry = new Registry(limit);
  const lines: string[] = [];
  const created: string[] = [];
  const accounts = new Map<string, FakeAccount>();
  const removed = new Set<string>();
  const checks: string[] = [];
  const keyOutcome = new Map<string, PushOutcome>();
  const hooks: AccountHooks = {};
  const checker: World["checker"] = {
    inFlight: 0,
    maxInFlight: 0,
    reply: (publicKey) => ({ type: "ok", dmarketAccountId: `dm-${publicKey}`, linkedSteamId: STEAM_A }),
  };
  const memoryRechecks: number[] = [];
  const proxyReplaced: string[] = [];
  const accepted: string[] = [];
  let throwOnAccepted = false;
  const health = new PoolHealthComposer({
    accounts: () => [],
    poolSizeLimit: limit,
    proofPool: () => ({ size: 1, processes: 0, running: 0, queued: 0, notaryBackoffUntilMs: null, recentProofDurationMs: null, requests: [] }),
    memory: () => ({ limitBytes: null, residentBytes: 0, proverBudgetBytes: 0, missingBytes: 0, problem: null }),
    schedulingLagP99Ms: () => 0,
    rateGuard: () => ({ answers: 0, inFlight: 0, holdUntilMs: null }),
    startupFindings: [],
    security: () => ({ proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 }),
    nowMs: () => 0,
    version: "2.0.0",
    libraryVersion: "1.6.0",
  });
  const push = new PoolPush({
    registry,
    digester: new PartDigester(),
    locks: new AccountLocks(),
    accounts: {
      create: (id) => {
        created.push(id);
        removed.delete(id);
        const account = new FakeAccount(id, keyOutcome, hooks);
        accounts.set(id, account);
        return account;
      },
      keep: () => undefined,
      // `accounts` keeps every account ever made so a test can read a removed one; the store forgets it.
      get: (id) => (removed.has(id) ? undefined : accounts.get(id)),
      remove: (id) => {
        removed.add(id);
      },
    },
    checkKey: async (publicKey) => {
      checks.push(publicKey);
      checker.inFlight += 1;
      checker.maxInFlight = Math.max(checker.maxInFlight, checker.inFlight);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await checker.reply(publicKey);
      } finally {
        checker.inFlight -= 1;
      }
    },
    checkProverMemory: () => {
      memoryRechecks.push(registry.toJSON().accounts);
      return Promise.resolve();
    },
    onAccepted: (id) => {
      if (throwOnAccepted) throw new Error("report broke");
      accepted.push(id);
      health.markConfigured();
    },
    onProxyReplaced: (id) => proxyReplaced.push(id),
    log: new Log((line) => lines.push(line)),
  });
  checkEveryAnswer(push);
  try {
    await run({ registry, push, lines, created, accounts, checks, memoryRechecks, accepted, health, proxyReplaced, dataDir, keyOutcome, hooks, checker, failOnAccepted: () => (throwOnAccepted = true) });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** A refused push leaves no `<dataDir>/<steamId64>/` directory behind. */
async function assertNothingOnDisk(dataDir: string, ...steamIds: string[]): Promise<void> {
  const present = await readdir(dataDir);
  for (const id of steamIds) assert.ok(!present.includes(id), `a directory for ${id} was left on disk`);
}

const key = (publicKey = PUBLIC_KEY, secretKey = SECRET_KEY) => ({ publicKey, secretKey });
const entry = (accountId: string, parts: Omit<PushEntry, "accountId"> = {}): PushEntry => ({ accountId, ...parts });
const peer = { peer: "192.0.2.7:5555" };

test("valid accounts accepted, each bad part gets its own reason, a repeated id is refused, no refused account starts or leaves anything", async () => {
  await world(async (w) => {
    w.checker.reply = (publicKey) =>
      publicKey === "not-hex" ? { type: "refused", reason: "the key is malformed" } : { type: "ok", dmarketAccountId: `dm-${publicKey}`, linkedSteamId: STEAM_A };
    const results = await w.push.applyPush(
      [
        entry("ok-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
        entry("bad-key", { dmarketKey: key("not-hex", "zz") }),
        entry("wrong-steam", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: steamToken({ sub: STEAM_B }) } }),
        entry("ok-1", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.deepEqual(results.map((r) => r.index), [0, 1, 2, 3]);
    assert.equal(results[0]?.refusal, null);
    assert.equal(results[0].parts.dmarketKey?.outcome, "accepted");
    assert.equal(results[0].parts.steam?.outcome, "accepted");
    assert.equal(results[1]?.parts.dmarketKey?.outcome, "refused");
    assert.equal(results[1].parts.dmarketKey.error, "INVALID_KEY");
    assert.match(results[1].parts.dmarketKey.reason ?? "", /\S/);
    assert.equal(results[2]?.parts.steam?.outcome, "refused");
    assert.equal(results[2].parts.steam.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(results[2].parts.dmarketKey?.outcome, "refused");
    assert.equal(results[2].parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "DMarket accepted the key: the account was not created");
    assert.equal(results[3]?.refusal?.error, "DUPLICATE_ACCOUNT_ID");
    assert.deepEqual(results[3].parts, {});
    assert.equal(results[3].accountId, "ok-1");

    assert.deepEqual(w.created, ["ok-1"], "only the valid account was made");
    assert.equal(w.accounts.get("ok-1")?.started, 1);
    assert.equal(w.registry.holds("bad-key"), false);
    assert.equal(w.registry.holds("wrong-steam"), false);
    await assertNothingOnDisk(w.dataDir, STEAM_B);
    const text = JSON.stringify(results);
    for (const secret of [SECRET_KEY, OTHER_SECRET_KEY, steamToken({ sub: STEAM_B })]) assert.ok(!text.includes(secret));
  });
});

test("an invalid Account id answers accountId null and never echoes the raw value", async () => {
  await world(async (w) => {
    const raw = "bad id/with spaces";
    const results = await w.push.applyPush([entry(raw, { dmarketKey: key() })], peer);
    assert.equal(results[0]?.accountId, null);
    assert.equal(results[0].refusal?.error, "INVALID_ACCOUNT_ID");
    assert.ok(!JSON.stringify(results).includes(raw));
    assert.deepEqual(w.created, []);
  });
});

test("an unreachable DMarket refuses the key part, a held key keeps working, an unchanged key is not checked again", async () => {
  await world(async (w) => {
    const first = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(first[0]?.parts.dmarketKey?.outcome, "accepted");
    w.checks.length = 0;
    w.checker.reply = () => ({ type: "unreachable" });

    const down = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(PUBLIC_KEY, SECRET_KEY) }),
        entry("bot-1b", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
      ],
      peer,
    );
    assert.equal(down[0]?.parts.dmarketKey?.outcome, "unchanged");
    assert.deepEqual(w.checks, [OTHER_PUBLIC_KEY], "the unchanged key was not checked again");
    assert.equal(down[1]?.parts.dmarketKey?.outcome, "refused");
    assert.equal(down[1].parts.dmarketKey.error, "DMARKET_UNREACHABLE");
    assert.match(down[1].parts.dmarketKey.reason ?? "", /could not be reached/i);
    assert.match(down[1].parts.dmarketKey.reason ?? "", /push again/i);
    assert.deepEqual(w.created, ["bot-1"], "no account made on a key that was not checked");
    assert.equal(w.registry.holds("bot-1b"), false);

    // A held account pushed a changed key while DMarket is down: refused, the held key untouched.
    const changed = await w.push.applyPush([entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(changed[0]?.parts.dmarketKey?.error, "DMARKET_UNREACHABLE");
    assert.deepEqual(w.accounts.get("bot-1")?.calls, [`setKey:${PUBLIC_KEY}`], "the held account was handed nothing new");
    assert.equal(w.registry.isUnchanged("bot-1", "key", "x"), false);
  });
});

test("a refused check on a skewed clock is CLOCK_SKEW", async () => {
  await world(async (w) => {
    w.checker.reply = () => ({ type: "clockSkew" });
    const results = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(results[0]?.parts.dmarketKey?.error, "CLOCK_SKEW");
    assert.deepEqual(w.created, []);
  });
});

test("the same Steam or DMarket account under another id is refused before any work, bot-1 untouched", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
    const before = [...(w.accounts.get("bot-1")?.calls ?? [])];
    w.checks.length = 0;

    const results = await w.push.applyPush(
      [
        entry("bot-2", { steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
        entry("bot-3", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.equal(results[0]?.parts.steam?.outcome, "refused");
    assert.equal(results[0].parts.steam.error, "STEAM_ACCOUNT_HELD");
    assert.match(results[0].parts.steam.reason ?? "", /only once/i);
    assert.equal(results[1]?.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    assert.match(results[1].parts.dmarketKey.reason ?? "", /only once/i);
    assert.deepEqual(w.created, ["bot-1"], "nothing started for the refused parts");
    assert.equal(w.registry.holds("bot-2"), false);
    assert.equal(w.registry.holds("bot-3"), false);
    assert.deepEqual(w.accounts.get("bot-1")?.calls, before);
    await assertNothingOnDisk(w.dataDir, STEAM_A);
  });
});

test("another DMarket or Steam account under a held id is refused and the held account untouched", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
    const before = [...(w.accounts.get("bot-1")?.calls ?? [])];

    const results = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: steamToken({ sub: STEAM_B }) } }),
      ],
      peer,
    );
    assert.equal(results[0]?.parts.dmarketKey?.error, "DMARKET_KEY_ACCOUNT_CHANGED");
    assert.match(results[0].parts.dmarketKey.reason ?? "", /removed first/i);
    assert.equal(results[0].parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.match(results[0].parts.steam.reason ?? "", /removed first/i);
    assert.deepEqual(w.accounts.get("bot-1")?.calls, before, "the held account was handed nothing");
    assert.equal(w.registry.holds("bot-1"), true);
    await assertNothingOnDisk(w.dataDir, STEAM_B);
  });
});

test("new accounts beyond the limit are POOL_FULL in request order, an update to a held account never is", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("held", { dmarketKey: key() })], peer);
    const results = await w.push.applyPush(
      [
        entry("new-a", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
        entry("held", { steamWrites: true }),
        entry("new-b", { dmarketKey: key("ab", "cd") }),
        entry("new-c", { dmarketKey: key("ef", "01") }),
      ],
      peer,
    );
    assert.equal(results[0]?.refusal, null);
    assert.equal(results[1]?.refusal, null);
    assert.equal(results[2]?.refusal?.error, "POOL_FULL");
    assert.match(results[2].refusal.reason, /full/i);
    assert.equal(results[3]?.refusal?.error, "POOL_FULL");
    assert.deepEqual(w.created, ["held", "new-a"]);
  }, 2);
});

test("a re-push of an unchanged pool reports every part unchanged and hands over and starts nothing", async () => {
  await world(async (w) => {
    const batch = [
      entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) }, steamWrites: true }),
      entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: steamToken({ sub: STEAM_B }) } }),
    ];
    w.checker.reply = (publicKey) => ({ type: "ok", dmarketAccountId: `dm-${publicKey}`, linkedSteamId: publicKey === PUBLIC_KEY ? STEAM_A : STEAM_B });
    await w.push.applyPush(batch, peer);
    const calls = [...w.accounts.values()].map((a) => [...a.calls]);
    const started = [...w.accounts.values()].map((a) => a.started);
    const checks = w.checks.length;
    const recheck = w.memoryRechecks.length;
    const auditLines = w.lines.length;

    w.checker.reply = () => ({ type: "unreachable" });
    const again = await w.push.applyPush(batch, peer);
    for (const result of again) {
      assert.equal(result.refusal, null);
      for (const part of Object.values(result.parts)) assert.equal(part.outcome, "unchanged");
      assert.deepEqual(Object.keys(result.parts).sort(), Object.keys(batch[result.index] ?? {}).filter((k) => k !== "accountId").sort());
    }
    assert.equal(w.checks.length, checks, "no key check");
    assert.deepEqual([...w.accounts.values()].map((a) => a.calls), calls, "no hand-over");
    assert.deepEqual([...w.accounts.values()].map((a) => a.started), started, "no new start");
    assert.equal(w.memoryRechecks.length, recheck, "no memory recheck without an added account");
    assert.equal(w.lines.length, auditLines, "an unchanged push is not audited");

    // A held account left out of a push stays held.
    await w.push.applyPush([batch[0] as PushEntry], peer);
    assert.equal(w.registry.holds("bot-2"), true);
  });
});

test("a key part is changed when the digest differs, and the changed key is checked and handed over", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    w.checker.reply = (publicKey) => ({ type: "ok", dmarketAccountId: "dm-" + PUBLIC_KEY, linkedSteamId: STEAM_A, publicKey });
    const results = await w.push.applyPush([entry("bot-1", { dmarketKey: key(PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(results[0]?.parts.dmarketKey?.outcome, "accepted");
    assert.deepEqual(w.accounts.get("bot-1")?.calls, [`setKey:${PUBLIC_KEY}`, `setKey:${PUBLIC_KEY}`]);
    assert.equal(w.accounts.get("bot-1")?.started, 1, "an update starts nothing");
  });
});

test("a new account with a refused part and no accepted one is never created", async () => {
  await world(async (w) => {
    const results = await w.push.applyPush([entry("bot-1", { steam: { proxy: PROXY } })], peer);
    assert.equal(results[0]?.parts.steam?.outcome, "refused");
    assert.equal(results[0].parts.steam.error, "STEAM_TOKEN_REQUIRED");
    assert.deepEqual(w.created, []);
  });
});

test("500 new keys never have more than 16 checks in flight", async () => {
  await world(async (w) => {
    const batch = Array.from({ length: 500 }, (_, i) => entry(`acct-${String(i)}`, { dmarketKey: key((i + 1).toString(16).padStart(64, "0"), SECRET_KEY) }));
    const results = await w.push.applyPush(batch, peer);
    assert.equal(results.length, 500);
    assert.ok(results.every((r) => r.parts.dmarketKey?.outcome === "accepted"));
    assert.equal(w.checks.length, 500);
    assert.ok(w.checker.maxInFlight <= 16, `at most 16 at once, saw ${String(w.checker.maxInFlight)}`);
    assert.ok(w.checker.maxInFlight > 1, "checks do run side by side");
    assert.deepEqual(results.map((r) => r.index), batch.map((_, i) => i), "results in request order");
  });
});

test("two concurrent pushes of one Steam account under two ids, exactly one accepted, no reservation left", async () => {
  await world(async (w) => {
    const token = steamToken({ sub: STEAM_A });
    const [one, two] = await Promise.all([
      w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken: token } })], peer),
      w.push.applyPush([entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: token } })], peer),
    ]);
    const accepted = [one[0], two[0]].filter((r) => r?.parts.steam?.outcome === "accepted");
    const refused = [one[0], two[0]].filter((r) => r?.parts.steam?.outcome === "refused");
    assert.equal(accepted.length, 1);
    assert.equal(refused.length, 1);
    assert.equal(refused[0]?.parts.steam?.error, "STEAM_ACCOUNT_HELD");
    assert.equal(w.created.length, 1, "nothing started for the loser");
    const loser = refused[0].accountId as string;
    assert.equal(w.registry.holds(loser), false);
    assert.equal(w.registry.admit(loser), "new", "the loser left no reservation behind");
    assert.equal(w.registry.reserve(loser, { publicKey: loser === "bot-1" ? PUBLIC_KEY : OTHER_PUBLIC_KEY }).ok, true, "its key reservation is free");
  });
});

test("the memory recheck runs once when accounts were added, not for an update", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { dmarketKey: key() }), entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.deepEqual(w.memoryRechecks, [2]);
    await w.push.applyPush([entry("bot-1", { steamWrites: false })], peer);
    assert.deepEqual(w.memoryRechecks, [2]);
  });
});

test("a push writes one info line per mutated account with peer, account and changed parts, never a value", async () => {
  await world(async (w) => {
    const token = steamToken({ sub: STEAM_A });
    await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(), steam: { accessToken: token, proxy: PROXY }, steamWrites: true }),
        entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
      ],
      peer,
    );
    const parsed = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const audit = parsed.filter((l) => l.level === "info" && typeof l.peer === "string");
    assert.equal(audit.length, 2, "one line per account with an accepted part");
    const first = audit.find((l) => l.account === "bot-1");
    assert.equal(first?.peer, peer.peer);
    for (const part of ["dmarketKey", "steam.token", "steam.proxy", "steamWrites"]) assert.ok(String(first.parts).includes(part), part);
    const all = w.lines.join("\n");
    for (const value of [SECRET_KEY, token, PROXY, "proxy-pass", "127.0.0.1:3128"]) assert.ok(!all.includes(value), "a pushed value reached the log");

    // A proxy replaced on a held account: one line naming steam.proxy, one count, no address.
    w.lines.length = 0;
    const replaced = "http://other-user:other-pass@127.0.0.1:3129";
    await w.push.applyPush([entry("bot-1", { steam: { proxy: replaced } })], peer);
    const replacedLines = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => typeof l.peer === "string");
    assert.equal(replacedLines.length, 1);
    assert.ok(String(replacedLines[0]?.parts).includes("steam.proxy"));
    assert.ok(!w.lines.join("\n").includes("other-pass"));
    assert.deepEqual(w.proxyReplaced, ["bot-1"]);
  });
});

test("a held account whose Steam hand-over throws after its key was handed over answers the key as accepted and the Steam part as an internal failure", async () => {
  await world(async (w) => {
    w.checker.reply = () => ({ type: "ok", dmarketAccountId: "dm-1", linkedSteamId: STEAM_A });
    const [first] = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(first?.parts.dmarketKey?.outcome, "accepted");
    w.hooks.setSteam = () => Promise.reject(new Error("hand-over broke"));
    const token = steamToken({ sub: STEAM_A });
    const [second] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: token } })],
      peer,
    );
    assert.equal(second?.parts.dmarketKey?.outcome, "accepted", "the tracker runs the new key, so the key is accepted");
    assert.equal(second.parts.steam?.error, "INTERNAL");
    assert.equal(w.accounts.get("bot-1")?.stopped, 0, "a held account is not stopped");
    delete w.hooks.setSteam;
    const [third] = await w.push.applyPush([entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(third?.parts.dmarketKey?.outcome, "unchanged", "the key the tracker holds is the one on record");
  });
});

const REFUSED_KEY: PushOutcome = { type: "invalid", error: "INVALID_KEY", reason: "the key was not accepted" };

test("a key the account refuses leaves its DMarket account free for another account id", async () => {
  await world(async (w) => {
    const held = await w.push.applyPush([entry("bot-1", { steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
    assert.equal(held[0]?.parts.steam?.outcome, "accepted");
    w.keyOutcome.set("bot-1", REFUSED_KEY);
    const first = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(first[0]?.parts.dmarketKey?.outcome, "refused");

    const second = await w.push.applyPush([entry("bot-2", { dmarketKey: key() })], peer);
    assert.equal(second[0]?.parts.dmarketKey?.outcome, "accepted", JSON.stringify(second[0]?.parts));
    assert.equal(w.checks.length, 2, "the same key is checked normally under the other id");
  });
});

test("a refused new key on a held account leaves the held DMarket account bound to it", async () => {
  await world(async (w) => {
    const held = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(held[0]?.parts.dmarketKey?.outcome, "accepted");
    w.keyOutcome.set("bot-1", REFUSED_KEY);
    const refused = await w.push.applyPush([entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(refused[0]?.parts.dmarketKey?.outcome, "refused");

    const other = await w.push.applyPush([entry("bot-2", { dmarketKey: key() })], peer);
    assert.equal(other[0]?.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    const free = await w.push.applyPush([entry("bot-3", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(free[0]?.parts.dmarketKey?.outcome, "accepted", "the refused key's account is not bound to bot-1");
  });
});

test("overlapping pushes of one Steam account under two ids accept exactly one", async () => {
  await world(async (w) => {
    const token = steamToken({ sub: STEAM_A });
    const [batch, patch, rival] = await Promise.all([
      w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken: token } })], peer),
      w.push.applyPush([entry("bot-1", { steamWrites: true })], peer),
      w.push.applyPush([entry("bot-2", { steam: { accessToken: token } })], peer),
    ]);
    assert.equal(patch[0]?.parts.steamWrites?.outcome, "accepted");
    const accepted = [batch[0]?.parts.steam?.outcome, rival[0]?.parts.steam?.outcome].filter((o) => o === "accepted");
    assert.equal(accepted.length, 1, JSON.stringify([batch, rival]));
    const handedOver = [...w.accounts.values()].filter((a) => a.calls.some((c) => c.startsWith("setSteam:token")));
    assert.equal(handedOver.length, 1, "the token reached one account only");
  });
});

test("a hand-over that throws refuses only its own account and the rest of the batch is applied and started", async () => {
  await world(async (w) => {
    w.checker.reply = (publicKey) => ({ type: "ok", dmarketAccountId: `dm-${publicKey}`, linkedSteamId: null });
    w.hooks.setSteam = (id) => (id === "bot-3" ? Promise.reject(new Error(`library failed for ${PROXY}`)) : Promise.resolve(HELD));
    const entries = Array.from({ length: 6 }, (_, i) =>
      entry(`bot-${String(i + 1)}`, {
        dmarketKey: key(`${PUBLIC_KEY.slice(0, -2)}${String(i).padStart(2, "0")}`, SECRET_KEY),
        steam: { accessToken: steamToken({ sub: `7656119000000010${String(i)}` }) },
      }),
    );
    const results = await w.push.applyPush(entries, peer);
    assert.equal(results.length, 6, "the batch answers one result per entry");
    const bad = results[2];
    assert.equal(bad?.parts.steam?.outcome, "refused");
    assert.match(bad.parts.steam.reason ?? "", /\S/);
    assert.ok(!JSON.stringify(results).includes("library failed"), "the error text is never quoted");
    for (const i of [0, 1, 3, 4, 5]) {
      assert.equal(results[i]?.parts.steam?.outcome, "accepted", `entry ${String(i)}`);
      assert.equal(w.accounts.get(`bot-${String(i + 1)}`)?.started, 1, `entry ${String(i)} started`);
    }
    assert.equal(w.accounts.get("bot-3")?.started, 0, "the failing account does not start");
    assert.equal(w.registry.holds("bot-3"), false, "the failing account is rolled back");
  });
});

test("a new account refused in one push and pushed correctly in the next is started, with no proxy replacement counted", async () => {
  await world(async (w) => {
    let refuse = true;
    w.hooks.setSteam = () =>
      Promise.resolve(refuse ? { type: "invalid", error: "INVALID_PROXY", reason: "the proxy must be an http URL" } : HELD);
    const token = steamToken({ sub: STEAM_A });
    const first = await w.push.applyPush([entry("bot-1", { steam: { accessToken: token, proxy: PROXY } })], peer);
    assert.equal(first[0]?.parts.steam?.outcome, "refused");
    assert.equal(w.registry.holds("bot-1"), false);
    assert.equal(w.accounts.get("bot-1")?.started ?? 0, 0);

    refuse = false;
    const second = await w.push.applyPush([entry("bot-1", { steam: { accessToken: token, proxy: PROXY } })], peer);
    assert.equal(second[0]?.parts.steam?.outcome, "accepted");
    const started = [...w.accounts.values()].reduce((sum, a) => sum + a.started, 0);
    assert.equal(started, 1, "the account the second push accepted is started once");
    assert.deepEqual(w.proxyReplaced, [], "a brand-new account's proxy is not a replacement");
  });
});

test("an unchanged re-push of a started account does not start it again", async () => {
  await world(async (w) => {
    const batch = [entry("bot-1", { dmarketKey: key() })];
    await w.push.applyPush(batch, peer);
    const again = await w.push.applyPush(batch, peer);
    assert.equal(again[0]?.parts.dmarketKey?.outcome, "unchanged");
    assert.equal(w.accounts.get("bot-1")?.started, 1);
  });
});

test("a large push hands accounts over several at a time, never more than the key-check limit, and finishes well under 30 s", async () => {
  await world(async (w) => {
    let inFlight = 0;
    let maxInFlight = 0;
    w.hooks.setKey = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 150));
      inFlight -= 1;
      return HELD;
    };
    const entries = Array.from({ length: 500 }, (_, i) => entry(`bot-${String(i)}`, { dmarketKey: key((i + 1).toString(16).padStart(64, "0"), SECRET_KEY) }));
    const began = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, 30_000);
    });
    const outcome = await Promise.race([w.push.applyPush(entries, peer), deadline]);
    clearTimeout(timer);
    assert.notEqual(outcome, "late", "the push did not answer within 30 s");
    assert.ok(Date.now() - began < 30_000);
    assert.ok(maxInFlight > 1, `hand-overs ran one at a time (max ${String(maxInFlight)})`);
    assert.ok(maxInFlight <= 16, `${String(maxInFlight)} hand-overs at once`);
    assert.equal([...w.accounts.values()].filter((a) => a.started === 1).length, 500);
  });
});

test("pool health stays not configured after a push every part of which is refused, and turns configured at the first accepted part", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bad id!", { dmarketKey: key() })], peer);
    assert.equal(w.health.compose().configured, false);
    assert.deepEqual(w.accepted, []);

    w.keyOutcome.set("bot-1", REFUSED_KEY);
    await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(w.health.compose().configured, false, "a refused part does not configure the pool");

    w.keyOutcome.clear();
    const results = await w.push.applyPush([entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(results[0]?.refusal, null);
    assert.deepEqual(w.accepted, ["bot-2"]);
    assert.equal(w.health.compose().configured, true);
  });
});

test("a key checked in the push is handed to its account with the DMarket account it was checked for", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("a", { dmarketKey: key() })], peer);
    assert.deepEqual(w.accounts.get("a")?.checkedFor, [`dm-${PUBLIC_KEY}`]);
  });
});

test("a token with a changed proxy is handed over together, whether the token is new or the one already held", async () => {
  await world(async (w) => {
    const accessToken = steamToken({ sub: STEAM_A });
    await w.push.applyPush([entry("a", { dmarketKey: key(), steam: { accessToken, proxy: PROXY } })], peer);
    const account = w.accounts.get("a");
    assert.ok(account);
    account.calls.length = 0;
    await w.push.applyPush([entry("a", { steam: { accessToken, proxy: "http://proxy-user:proxy-pass@127.0.0.1:3129" } })], peer);
    assert.deepEqual(account.calls, ["setSteam:token:proxy"], "the unchanged token goes with the new proxy");
    account.calls.length = 0;
    await w.push.applyPush([entry("a", { steam: { proxy: "http://other-user:other-pass@127.0.0.1:3130" } })], peer);
    assert.deepEqual(account.calls, ["setSteam:-:proxy"], "a proxy alone is a proxy-only hand-over");
  });
});

test("the key check is the library's, with the process rate guard and gateway: ok, refused, unreachable and clock skew", async () => {
  const guard = tracker.createRateGuard();
  const seen: unknown[] = [];
  const answers: tracker.TradingApiKeyCheck[] = [
    { type: "ok", dmarketAccountId: "dm-1", linkedSteamId: null },
    { type: "refused", reason: "DMarket refused the key" },
    { type: "unreachable" },
    { type: "clockSkew" },
  ];
  const check = libraryKeyCheck(
    {
      checkTradingApiKey: (publicKey, secretKey, options) => {
        seen.push([publicKey, secretKey, options]);
        const next = answers.shift();
        assert.ok(next);
        return Promise.resolve(next);
      },
    },
    { baseUrl: "http://gateway.test", rateGuard: guard },
  );
  assert.deepEqual(await check("pub", "sec"), { type: "ok", dmarketAccountId: "dm-1", linkedSteamId: null });
  assert.deepEqual(await check("pub", "sec"), { type: "refused", reason: "DMarket refused the key" });
  assert.deepEqual(await check("pub", "sec"), { type: "unreachable" });
  assert.deepEqual(await check("pub", "sec"), { type: "clockSkew" });
  assert.deepEqual(seen[0], ["pub", "sec", { baseUrl: "http://gateway.test", rateGuard: guard }]);
});

interface Production {
  push: PoolPush;
  stub: DmarketStub;
  made: Map<string, ReturnType<AccountFactory["create"]>>;
  dataDir: string;
  proxyReplaced: string[];
}

/** The pool's push over the production library adapter and DMarket's gateway on loopback: no account here is a fake. */
async function production(
  run: (p: Production) => Promise<void>,
  wrap: (account: ReturnType<AccountFactory["create"]>) => void = () => undefined,
): Promise<void> {
  await withStubAndDir("p2p-sdk-push-prod-", async (stub, dataDir) => {
    const config = parseConfig(
      JSON.stringify({ managementSecret: "0123456789012345678901234567890123456789012345678901234567890123", dataDir, dmarketBaseUrl: stub.baseUrl }),
    );
    const factory = new AccountFactory({ config, log: new Log(() => undefined), library: trackerLibrary, nowMs: () => T0 });
    const made = new Map<string, ReturnType<AccountFactory["create"]>>();
    const proxyReplaced: string[] = [];
    const registry = new Registry(1000);
    const push = new PoolPush({
      registry,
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
      onProxyReplaced: (id) => proxyReplaced.push(id),
      log: new Log(() => undefined),
    });
    checkEveryAnswer(push);
    try {
      await run({ push, stub, made, dataDir, proxyReplaced });
    } finally {
      await Promise.all([...made.values()].map((account) => account.stop()));
    }
  });
}

const keyChecks = (stub: DmarketStub) => stub.requests.filter((r) => r.path.endsWith("/account/v1/user")).length;

test("production: a key DMarket cannot be reached for is refused as unreachable, starts nothing and is not held", async () => {
  await production(async (p) => {
    p.stub.user = { status: 503 };
    const [result] = await p.push.applyPush([entry("a", { dmarketKey: key() })], peer);
    assert.equal(result?.parts.dmarketKey?.outcome, "refused");
    assert.equal(result.parts.dmarketKey.error, "DMARKET_UNREACHABLE");
    assert.equal(p.made.size, 0);
  });
});

test("production: a held key keeps its account when a changed key cannot be checked, and an unchanged key is not checked again", async () => {
  await production(async (p) => {
    const [first] = await p.push.applyPush([entry("a", { dmarketKey: key() })], peer);
    assert.equal(first?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(keyChecks(p.stub), 1, "one check with DMarket, and the hand-over to the account made no second one");

    const [again] = await p.push.applyPush([entry("a", { dmarketKey: key() })], peer);
    assert.equal(again?.parts.dmarketKey?.outcome, "unchanged");
    assert.equal(keyChecks(p.stub), 1);

    p.stub.otherKeyUser = { status: 503 };
    const [down] = await p.push.applyPush([entry("a", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
    assert.equal(down?.parts.dmarketKey?.error, "DMARKET_UNREACHABLE");
    assert.equal(p.made.size, 1, "the account that holds a key is still the only one");
  });
});

test("production: a refused key and a token of another Steam account than DMarket links are refused, and nothing is left on disk", async () => {
  await production(async (p) => {
    p.stub.user = { status: 401 };
    const [bad] = await p.push.applyPush([entry("bad", { dmarketKey: key() })], peer);
    assert.equal(bad?.parts.dmarketKey?.error, "INVALID_KEY");

    p.stub.user = { steamId: STEAM_ID };
    const [wrong] = await p.push.applyPush(
      [entry("wrong", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: OTHER_STEAM_ID }) } })],
      peer,
    );
    assert.equal(wrong?.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(wrong.parts.dmarketKey?.error, "ACCOUNT_NOT_CREATED", "DMarket accepted the key: the account was not created");
    assert.equal(p.made.size, 0);
    assert.deepEqual(await readdir(p.dataDir), []);
  });
});

test("production: a proxy replaced with no token, and one replaced under the same token, are applied to the held account", async () => {
  await production(async (p) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [first] = await p.push.applyPush([entry("a", { dmarketKey: key(), steam: { accessToken, proxy: PROXY } })], peer);
    assert.equal(first?.parts.steam?.outcome, "accepted");

    const [proxyOnly] = await p.push.applyPush([entry("a", { steam: { proxy: "http://u:p@127.0.0.1:3129" } })], peer);
    assert.equal(proxyOnly?.parts.steam?.outcome, "accepted");
    assert.equal(proxyOnly.parts.steam.error, undefined);

    const [sameToken] = await p.push.applyPush([entry("a", { steam: { accessToken, proxy: "http://u:p@127.0.0.1:3130" } })], peer);
    assert.equal(sameToken?.parts.steam?.outcome, "accepted");
    assert.deepEqual(p.proxyReplaced, ["a", "a"]);
    assert.equal(p.made.get("a")?.health().steamProxy, "set");
  });
});

test("production: a key that is not a hex pair is refused as malformed with no DMarket request, and no public key is echoed", async () => {
  await production(async (p) => {
    const tooShort = PUBLIC_KEY.slice(0, 62);
    const results = await p.push.applyPush(
      [
        entry("words", { dmarketKey: key("not-hex", SECRET_KEY) }),
        entry("short", { dmarketKey: key(tooShort, SECRET_KEY) }),
        entry("secret", { dmarketKey: key(PUBLIC_KEY, "zz".repeat(32)) }),
      ],
      peer,
    );
    for (const result of results) {
      const part = result.parts.dmarketKey;
      assert.equal(part?.outcome, "refused");
      assert.equal(part.error, "INVALID_KEY", `account ${String(result.accountId)}`);
      assert.equal(part.publicKey, undefined, "a key that is not hex is never echoed");
      assert.equal(result.refusal, null);
    }
    assert.equal(keyChecks(p.stub), 0, "a malformed key is refused before DMarket is asked");
    assert.equal(p.made.size, 0);
    assert.deepEqual(await readdir(p.dataDir), []);
  });
});

test("production: a 128-hex secret whose second half is another key is refused as malformed with no DMarket request and no public key echoed", async () => {
  await production(async (p) => {
    const [result] = await p.push.applyPush([entry("a", { dmarketKey: key(PUBLIC_KEY, SECRET_KEY + OTHER_PUBLIC_KEY) })], peer);
    const part = result?.parts.dmarketKey;
    assert.equal(part?.outcome, "refused");
    assert.equal(part.error, "INVALID_KEY");
    assert.equal(part.publicKey, undefined);
    assert.equal(keyChecks(p.stub), 0);
    assert.equal(p.made.size, 0);
    assert.deepEqual(await readdir(p.dataDir), []);
  });
});

test("production: a key padded with whitespace is refused as malformed and never echoed", async () => {
  await production(async (p) => {
    const results = await p.push.applyPush(
      [
        entry("pub-newline", { dmarketKey: key(PUBLIC_KEY + "\n") }),
        entry("pub-space", { dmarketKey: key(` ${PUBLIC_KEY}`) }),
        entry("secret-newline", { dmarketKey: key(PUBLIC_KEY, SECRET_KEY + "\n") }),
      ],
      peer,
    );
    for (const result of results) {
      assert.equal(result.parts.dmarketKey?.outcome, "refused", String(result.accountId));
      assert.equal(result.parts.dmarketKey.error, "INVALID_KEY", String(result.accountId));
      assert.equal(result.parts.dmarketKey.publicKey, undefined, String(result.accountId));
    }
    assert.equal(keyChecks(p.stub), 0);
    assert.equal(p.made.size, 0);
  });
});

test("production: a 128-hex secret ending in the public key, and an uppercase public key, are accepted and echoed as pushed", async () => {
  await production(async (p) => {
    const [expanded] = await p.push.applyPush([entry("expanded", { dmarketKey: key(PUBLIC_KEY, SECRET_KEY + PUBLIC_KEY.toUpperCase()) })], peer);
    assert.equal(expanded?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(expanded.parts.dmarketKey.publicKey, PUBLIC_KEY);
  });
  await production(async (p) => {
    const upper = PUBLIC_KEY.toUpperCase();
    const [result] = await p.push.applyPush([entry("upper", { dmarketKey: key(upper, SECRET_KEY) })], peer);
    assert.equal(result?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(result.parts.dmarketKey.publicKey, upper);
  });
});

test("production: a malformed entry does not hold the public key of a valid entry later in the batch", async () => {
  await production(async (p) => {
    const results = await p.push.applyPush(
      [
        entry("bad", { dmarketKey: key(PUBLIC_KEY, SECRET_KEY + OTHER_PUBLIC_KEY) }),
        entry("padded", { dmarketKey: key(PUBLIC_KEY + "\n") }),
        entry("good", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.equal(results[0]?.parts.dmarketKey?.error, "INVALID_KEY");
    assert.equal(results[1]?.parts.dmarketKey?.error, "INVALID_KEY");
    assert.equal(results[2]?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(results[2].parts.dmarketKey.publicKey, PUBLIC_KEY);
  });
});

test("production: a failed hand-over refuses every named part as an internal failure and never refuses the account", async () => {
  await production(
    async (p) => {
      const accessToken = steamToken({ sub: STEAM_ID });
      const [result] = await p.push.applyPush(
        [entry("a", { dmarketKey: key(), steam: { accessToken }, steamWrites: true })],
        peer,
      );
      assert.ok(result);
      assert.equal(result.refusal, null, "a part-level code covers a failed hand-over");
      for (const name of ["dmarketKey", "steam", "steamWrites"] as const) {
        const part: { outcome?: string; error?: string } | undefined = result.parts[name];
        assert.equal(part?.outcome, "refused", name);
        assert.equal(part.error, "INTERNAL", name);
      }
      assert.equal(result.parts.dmarketKey?.publicKey, PUBLIC_KEY);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(accessToken.split(".")[1] ?? "x"));
    },
    (account) => {
      account.setSteam = () => Promise.reject(new Error("hand-over broke"));
    },
  );
});

interface StoreWorld {
  push: PoolPush;
  store: AccountStore;
  proxyReplaced: string[];
  /** Calls the accounts made to the library's token push. */
  tokenPushes: () => number;
  stopped: Set<unknown>;
  registry: Registry;
  /** Heartbeats DMarket's gateway received. */
  heartbeats: () => number;
  /** Key checks DMarket's gateway received. */
  keyChecks: () => number;
  /** DMarket's gateway, so a test can hold an answer back. */
  gateway: DmarketStub;
}

interface StoreOptions {
  onAccepted?: (id: string) => void;
  /** Lets a test change an account the store made, before the push uses it. */
  tweak?: (id: string, account: ReturnType<AccountFactory["create"]>) => void;
  /** The pool size limit; 1000 unless a test names one. */
  limit?: number;
  /** Wraps the library's key check, so a test can hold an answer back; the check itself stays the library's. */
  checkKey?: (check: PoolPushOptions["checkKey"]) => PoolPushOptions["checkKey"];
}

/** The push over the pool's real `AccountStore`, the production adapter and the library: only DMarket's gateway is a stub. */
async function withStore(
  run: (w: StoreWorld) => Promise<void>,
  breakSteam: (id: string) => boolean = () => false,
  options: StoreOptions = {},
): Promise<void> {
  await withStubAndDir("p2p-sdk-push-store-", async (stub, dataDir) => {
    const config = parseConfig(
      JSON.stringify({ managementSecret: "0123456789012345678901234567890123456789012345678901234567890123", dataDir, dmarketBaseUrl: stub.baseUrl }),
    );
    let tokenPushes = 0;
    const library = {
      ...trackerLibrary,
      pushSteamToken: ((...args: Parameters<typeof trackerLibrary.pushSteamToken>) => {
        tokenPushes += 1;
        return trackerLibrary.pushSteamToken(...args);
      }) as typeof trackerLibrary.pushSteamToken,
    };
    const factory = new AccountFactory({ config, log: new Log(() => undefined), library, nowMs: () => T0 });
    const everMade: ReturnType<AccountFactory["create"]>[] = [];
    const stopped = new Set<unknown>();
    const store = new AccountStore({
      create: (id, opts?: { startImmediately?: boolean }) => {
        const account = factory.create(id, opts);
        const stop = account.stop.bind(account);
        account.stop = async () => {
          stopped.add(account);
          await stop();
        };
        if (breakSteam(id)) account.setSteam = () => Promise.reject(new Error("hand-over broke"));
        options.tweak?.(id, account);
        everMade.push(account);
        return account;
      },
    });
    const proxyReplaced: string[] = [];
    const registry = new Registry(options.limit ?? 1000);
    const check = libraryKeyCheck(trackerLibrary, { baseUrl: stub.baseUrl, rateGuard: factory.rateGuard });
    const push = new PoolPush({
      registry,
      digester: new PartDigester(),
      locks: new AccountLocks(),
      accounts: store,
      checkKey: options.checkKey?.(check) ?? check,
      checkProverMemory: () => Promise.resolve(),
      onAccepted: options.onAccepted ?? (() => undefined),
      onProxyReplaced: (id) => proxyReplaced.push(id),
      log: new Log(() => undefined),
    });
    checkEveryAnswer(push);
    try {
      await run({
        push,
        store,
        proxyReplaced,
        tokenPushes: () => tokenPushes,
        stopped,
        registry,
        heartbeats: () => stub.requests.filter((it) => it.path.endsWith("/p2p/ext/heartbeat")).length,
        keyChecks: () => keyChecks(stub),
        gateway: stub,
      });
    } finally {
      await Promise.all(everMade.map((account) => account.stop()));
    }
  });
}

test("production: a new account whose push failed is stopped and removed, so the same key is never held under two ids", async () => {
  let broken = true;
  await withStore(
    async (w) => {
      const accessToken = steamToken({ sub: STEAM_ID });
      const [first] = await w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken } })], peer);
      assert.equal(first?.parts.dmarketKey?.error, "INTERNAL");
      assert.equal(first.parts.steam?.error, "INTERNAL");
      assert.equal(w.store.get("bot-1"), undefined, "the failed new account is gone from the store");
      assert.equal(w.stopped.size, 1, "and it was stopped");
      broken = false;

      const [second] = await w.push.applyPush([entry("bot-2", { dmarketKey: key() })], peer);
      assert.equal(second?.parts.dmarketKey?.outcome, "accepted");

      const [third] = await w.push.applyPush([entry("bot-1", { steamWrites: true })], peer);
      assert.equal(third?.refusal, null);
      assert.equal(w.store.get("bot-1")?.identity().publicKey, null, "bot-1 ends with no key: bot-2 holds it");
      assert.equal(w.stopped.has(w.store.get("bot-2")), false, "bot-2 keeps the key and is not stopped");
    },
    () => broken,
  );
});

test("production: re-pushing an unchanged account with proxy null and no proxy held is unchanged, hands nothing over and counts nothing", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [first] = await w.push.applyPush([entry("a", { dmarketKey: key(), steam: { accessToken } })], { ...peer, startImmediately: true });
    assert.equal(first?.parts.steam?.outcome, "accepted");
    await waitFor(() => w.heartbeats() > 0);
    assert.ok(w.heartbeats() > 0, "the account sent a real heartbeat before the re-push");
    const before = w.tokenPushes();
    const beats = w.heartbeats();
    for (let i = 0; i < 3; i += 1) {
      const [again] = await w.push.applyPush([entry("a", { steam: { accessToken, proxy: null } })], peer);
      assert.equal(again?.parts.steam?.outcome, "unchanged", `re-push ${String(i + 1)}`);
    }
    assert.equal(w.tokenPushes(), before, "the token was not handed to the library again");
    assert.equal(w.heartbeats(), beats, "no heartbeat was sent because of the re-push");
    assert.deepEqual(w.proxyReplaced, [], "no proxy replacement was counted");
  });
});

test("production: a new account refused for the Steam account held elsewhere answers all three named parts", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    await w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken } })], peer);
    const [result] = await w.push.applyPush(
      [entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken }, steamWrites: true })],
      peer,
    );
    assert.ok(result);
    assert.equal(result.refusal, null);
    assert.equal(result.parts.steam?.outcome, "refused");
    assert.equal(result.parts.steam.error, "STEAM_ACCOUNT_HELD");
    assert.equal(result.parts.steamWrites?.outcome, "refused", "the named steamWrites part is answered");
    assert.equal(result.parts.steamWrites.error, "ACCOUNT_NOT_CREATED");
    assert.ok(result.parts.dmarketKey, "the key part is answered");
    assert.equal(result.parts.dmarketKey.outcome, "refused");
    assert.equal(result.parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "the key was not judged: the account was not created");
    assert.equal(w.store.get("bot-2"), undefined);
    assert.equal(w.registry.holds("bot-2"), false);
  });
});

test("production: pool health read while a new account is being handed over lists and counts only committed accounts", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached: () => void = () => undefined;
  const atHandOver = new Promise<void>((resolve) => {
    reached = resolve;
  });
  await withStore(
    async (w) => {
      const pushing = w.push.applyPush([entry("slow", { dmarketKey: key() })], peer);
      await atHandOver;
      const during = heldAccounts(w.store).map((a) => a.accountId);
      release();
      const [result] = await pushing;
      assert.equal(result?.parts.dmarketKey?.outcome, "accepted");
      assert.deepEqual(during, [], "an account not yet committed is neither listed nor counted");
      assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId), ["slow"], "it is held once committed");
    },
    () => false,
    {
      tweak: (_id, account) => {
        const setKey = account.setKey.bind(account);
        account.setKey = async (...args) => {
          reached();
          await gate;
          return setKey(...args);
        };
      },
    },
  );
});

test("production: an onAccepted that throws after the commit leaves the store and the registry agreeing, and a re-push succeeds", async () => {
  let throwing = true;
  await withStore(
    async (w) => {
      const accessToken = steamToken({ sub: STEAM_ID });
      const [first] = await w.push.applyPush([entry("a", { dmarketKey: key(), steam: { accessToken } })], peer);
      assert.equal(first?.refusal, null);
      assert.equal(first.parts.dmarketKey?.outcome, "accepted", "the committed parts stay accepted");
      assert.equal(w.registry.holds("a"), true);
      const kept = w.store.get("a");
      assert.ok(kept, "the committed account is still in the store");
      assert.equal(w.stopped.has(kept), false, "and was not stopped");

      throwing = false;
      const [again] = await w.push.applyPush([entry("a", { dmarketKey: key(), steam: { accessToken } })], peer);
      assert.equal(again?.parts.dmarketKey?.outcome, "unchanged");
      assert.equal(again.parts.steam?.outcome, "unchanged");
      assert.equal(w.store.get("a"), kept, "the same account is held, not discarded by the re-push");
      assert.equal(w.stopped.has(kept), false);
    },
    () => false,
    {
      onAccepted: () => {
        if (throwing) throw new Error("hook broke");
      },
    },
  );
});

test("production: a new account whose key is held under another id is not created, and its token and steamWrites answer not created", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [first] = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(first?.parts.dmarketKey?.outcome, "accepted");
    const beats = w.heartbeats();

    const [result] = await w.push.applyPush([entry("bot-2", { dmarketKey: key(), steam: { accessToken }, steamWrites: true })], peer);
    assert.ok(result);
    assert.equal(result.refusal, null);
    assert.equal(result.parts.dmarketKey?.outcome, "refused");
    assert.equal(result.parts.dmarketKey.error, "DMARKET_ACCOUNT_HELD");
    assert.equal(result.parts.steam?.outcome, "refused", "the token of a free Steam account is not accepted for an account that is not created");
    assert.equal(result.parts.steam.error, "ACCOUNT_NOT_CREATED");
    assert.equal(result.parts.steamWrites?.outcome, "refused");
    assert.equal(result.parts.steamWrites.error, "ACCOUNT_NOT_CREATED");

    assert.equal(w.store.get("bot-2"), undefined, "no account is held for it");
    assert.equal(w.registry.holds("bot-2"), false);
    assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId), ["bot-1"], "pool health lists only the account that holds the key");
    assert.equal(w.tokenPushes(), 0, "the token was never handed to the library");
    assert.equal(w.heartbeats(), beats, "nothing was started for the refused account");
    const [free] = await w.push.applyPush([entry("bot-2", { steam: { accessToken } })], peer);
    assert.equal(free?.parts.steam?.outcome, "accepted", "the Steam account stayed free");
  });
});

test("production: a new account refused for both identities keeps their own codes and answers steamWrites not created", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    await w.push.applyPush([entry("bot-1", { dmarketKey: key(), steam: { accessToken } })], peer);
    const [result] = await w.push.applyPush([entry("bot-2", { dmarketKey: key(), steam: { accessToken }, steamWrites: true })], peer);
    assert.ok(result);
    assert.equal(result.parts.steam?.error, "STEAM_ACCOUNT_HELD");
    assert.equal(result.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    assert.equal(result.parts.steamWrites?.error, "ACCOUNT_NOT_CREATED");
    assert.equal(w.store.get("bot-2"), undefined);
    assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId), ["bot-1"]);
  });
});

test("production: a new account whose token is for another Steam account than DMarket links answers its key and steamWrites not created", async () => {
  await withStore(async (w) => {
    const [result] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: OTHER_STEAM_ID }) }, steamWrites: true })],
      peer,
    );
    assert.ok(result);
    assert.equal(result.refusal, null);
    assert.equal(result.parts.steam?.outcome, "refused");
    assert.equal(result.parts.steam.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(result.parts.dmarketKey?.outcome, "refused");
    assert.equal(result.parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "DMarket accepted the key: only the account was not created");
    assert.equal(result.parts.dmarketKey.publicKey, PUBLIC_KEY);
    assert.equal(result.parts.steamWrites?.outcome, "refused");
    assert.equal(result.parts.steamWrites.error, "ACCOUNT_NOT_CREATED");
    assert.equal(w.store.get("bot-1"), undefined, "no account is held for it");
    assert.equal(w.registry.holds("bot-1"), false);
    assert.equal(w.tokenPushes(), 0, "the token was never handed to the library");
  });
});

test("production: a new account refused for its held Steam account reserves no key, so a later entry with the same key is accepted and created", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [held] = await w.push.applyPush([entry("bot-1", { steam: { accessToken } })], peer);
    assert.equal(held?.parts.steam?.outcome, "accepted");

    const [dropped, sibling] = await w.push.applyPush(
      [entry("bot-2", { dmarketKey: key(), steam: { accessToken } }), entry("bot-3", { dmarketKey: key() })],
      peer,
    );
    assert.ok(dropped && sibling);
    assert.equal(dropped.parts.steam?.error, "STEAM_ACCOUNT_HELD");
    assert.equal(dropped.parts.dmarketKey?.outcome, "refused");
    assert.equal(w.store.get("bot-2"), undefined, "the refused account is not created");
    assert.equal(w.registry.holds("bot-2"), false);
    assert.equal(sibling.parts.dmarketKey?.outcome, "accepted", "nothing holds the key, so the later entry is judged as if the refused one were absent");
    assert.ok(w.store.get("bot-3"), "the later entry is created");
    assert.equal(w.registry.holds("bot-3"), true);
    assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId).sort(), ["bot-1", "bot-3"]);
  });
});

async function waitFor(done: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!done() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
}

test("one key pushed in lower and upper case under two ids in one batch is refused for the second at once, with one DMarket request", async () => {
  await world(async (w) => {
    const lower = PUBLIC_KEY.toLowerCase();
    const upper = PUBLIC_KEY.toUpperCase();
    assert.notEqual(lower, upper, "the fixture key has letters to change case on");
    const results = await w.push.applyPush([entry("bot-1", { dmarketKey: key(lower) }), entry("bot-2", { dmarketKey: key(upper) })], peer);
    assert.equal(results[0]?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(results[1]?.parts.dmarketKey?.outcome, "refused");
    assert.equal(results[1].parts.dmarketKey.error, "DMARKET_ACCOUNT_HELD");
    assert.equal(w.checks.length, 1, "only the first reached DMarket");
  });
});

test("a key re-pushed in another case is unchanged, not a new key", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { dmarketKey: key(PUBLIC_KEY.toLowerCase()) })], peer);
    const [again] = await w.push.applyPush([entry("bot-1", { dmarketKey: key(PUBLIC_KEY.toUpperCase()) })], peer);
    assert.equal(again?.parts.dmarketKey?.outcome, "unchanged");
    assert.equal(w.checks.length, 1);
  });
});

test("a throwing onAccepted still leaves the audit line with the peer, the account and the parts, and keeps the account", async () => {
  await world(async (w) => {
    w.failOnAccepted();
    const [result] = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(result?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(w.registry.toJSON().accounts, 1, "the account is kept");
    const audit = w.lines.filter((line) => line.includes("pool push applied"));
    assert.equal(audit.length, 1, "one audit line");
    const line = audit[0] ?? "";
    assert.ok(line.includes("bot-1") && line.includes("dmarketKey"), "it names the account and the part");
    const warnings = w.lines.filter((line) => line.includes("could not report")).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(warnings.length, 1, "a warning was logged");
    assert.equal(warnings[0]?.["level"], "warn");
    assert.equal(warnings[0]["peer"], peer.peer, "the warning names who pushed");
    assert.equal(warnings[0]["account"], "bot-1");
    assert.equal(warnings[0]["parts"], "dmarketKey", "the warning names the parts that changed");
  });
});

test("a new account refused for its held Steam account answers its free key not created and leaves the key to a later entry", async () => {
  await world(async (w) => {
    await w.push.applyPush([entry("bot-1", { steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
    const [dropped, sibling] = await w.push.applyPush(
      [entry("bot-2", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }), entry("bot-3", { dmarketKey: key() })],
      peer,
    );
    assert.equal(dropped?.parts.steam?.error, "STEAM_ACCOUNT_HELD");
    assert.equal(dropped.parts.dmarketKey?.outcome, "refused");
    assert.equal(dropped.parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "no other account id held the key when it was judged");
    assert.equal(sibling?.parts.dmarketKey?.outcome, "accepted");
    assert.equal(w.registry.holds("bot-2"), false);
    assert.equal(w.registry.holds("bot-3"), true);
    assert.deepEqual(w.created, ["bot-1", "bot-3"]);
  });
});

test("production: a new account refused for its held Steam account frees its pool slot at once, so a later new account takes it", async () => {
  await withStore(
    async (w) => {
      const accessToken = steamToken({ sub: STEAM_ID });
      const [held] = await w.push.applyPush([entry("bot-1", { steam: { accessToken } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");

      const [dropped, sibling] = await w.push.applyPush(
        [entry("bot-2", { dmarketKey: key(), steam: { accessToken } }), entry("bot-3", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })],
        peer,
      );
      assert.ok(dropped && sibling);
      assert.equal(dropped.parts.steam?.error, "STEAM_ACCOUNT_HELD");
      assert.equal(sibling.refusal, null, "the refused account holds no slot, so the later new account fits the limit");
      assert.equal(sibling.parts.dmarketKey?.outcome, "accepted");
      assert.equal(w.store.get("bot-2"), undefined);
      assert.ok(w.store.get("bot-3"), "the later entry is created");
      assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId).sort(), ["bot-1", "bot-3"]);
      assert.equal(w.registry.toJSON().accounts, 2, "the pool ends full");
    },
    () => false,
    { limit: 2 },
  );
});

test("production: a new account refused for another Steam account than DMarket links frees its pool slot, so a later new account takes it", async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-1", { steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");

      const [dropped, sibling] = await w.push.applyPush(
        [
          entry("bot-2", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: OTHER_STEAM_ID }) } }),
          entry("bot-3", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
        ],
        peer,
      );
      assert.ok(dropped && sibling);
      assert.equal(dropped.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
      assert.equal(dropped.parts.dmarketKey?.error, "ACCOUNT_NOT_CREATED");
      assert.equal(sibling.refusal, null, "the account not created gave its slot back before the later one was judged");
      assert.equal(sibling.parts.dmarketKey?.outcome, "accepted");
      assert.equal(w.store.get("bot-2"), undefined);
      assert.ok(w.store.get("bot-3"), "the later entry is created");
      assert.equal(w.registry.toJSON().accounts, 2, "the pool ends full");
    },
    () => false,
    { limit: 2 },
  );
});

test("production: a new account refused for another Steam account than DMarket links frees its key, so a later entry with that key is accepted and created", async () => {
  await withStore(async (w) => {
    const [dropped, sibling] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: OTHER_STEAM_ID }) } }), entry("bot-2", { dmarketKey: key() })],
      peer,
    );
    assert.ok(dropped && sibling);
    assert.equal(dropped.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(dropped.parts.dmarketKey?.outcome, "refused");
    assert.equal(dropped.parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "the account was not created, so its key is not held");
    assert.equal(sibling.parts.dmarketKey?.outcome, "accepted", "nothing holds the key once the first entry is not created");
    assert.equal(w.store.get("bot-1"), undefined);
    assert.equal(w.registry.holds("bot-1"), false);
    assert.ok(w.store.get("bot-2"), "the later entry is created");
    assert.equal(w.registry.holds("bot-2"), true);
  });
});

test("production: the key of an account not created reads not created while another push holds that key pending and then fails", async () => {
  let holdNext = false;
  let checkHeld: () => void = () => undefined;
  const atCheck = new Promise<void>((resolve) => {
    checkHeld = resolve;
  });
  let answerCheck: () => void = () => undefined;
  const checkGate = new Promise<void>((resolve) => {
    answerCheck = resolve;
  });
  let handOverHeld: () => void = () => undefined;
  const atHandOver = new Promise<void>((resolve) => {
    handOverHeld = resolve;
  });
  let failHandOver: () => void = () => undefined;
  const handOverGate = new Promise<void>((resolve) => {
    failHandOver = resolve;
  });
  await withStore(
    async (w) => {
      const heldToken = steamToken({ sub: STEAM_A });
      const [held] = await w.push.applyPush([entry("bot-1", { steam: { accessToken: heldToken } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");

      // The dropped account's key check is held back once DMarket answered it.
      holdNext = true;
      const dropping = w.push.applyPush([entry("bot-2", { dmarketKey: key(), steam: { accessToken: heldToken } })], peer);
      await atCheck;
      // Another push reserves the same key and its DMarket account, and stops inside its hand-over.
      const failing = w.push.applyPush([entry("bot-3", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_ID }) } })], peer);
      await atHandOver;
      answerCheck();
      const [dropped] = await dropping;
      failHandOver();
      const [failed] = await failing;

      assert.ok(dropped && failed);
      assert.equal(dropped.parts.steam?.error, "STEAM_ACCOUNT_HELD");
      assert.equal(dropped.parts.dmarketKey?.outcome, "refused");
      assert.equal(dropped.parts.dmarketKey.error, "ACCOUNT_NOT_CREATED", "a pending reservation of another push is not a holder");
      assert.equal(failed.parts.dmarketKey?.error, "INTERNAL", "the other push failed and holds nothing");
      assert.equal(w.registry.holds("bot-2"), false);
      assert.equal(w.registry.holds("bot-3"), false);
      const [free] = await w.push.applyPush([entry("bot-4", { dmarketKey: key() })], peer);
      assert.equal(free?.parts.dmarketKey?.outcome, "accepted", "nothing holds the key after both pushes");
    },
    () => false,
    {
      checkKey: (check) => async (publicKey, secretKey) => {
        const reply = await check(publicKey, secretKey);
        if (holdNext) {
          holdNext = false;
          checkHeld();
          await checkGate;
        }
        return reply;
      },
      tweak: (id, account) => {
        if (id !== "bot-3") return;
        account.setSteam = async () => {
          handOverHeld();
          await handOverGate;
          throw new Error("hand-over broke");
        };
      },
    },
  );
});

test("production: three entries with one key, the first two refused for another Steam account than DMarket links, leave the key to the third", async () => {
  await withStore(async (w) => {
    const [first, second, third] = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
        entry("bot-2", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_B }) } }),
        entry("bot-3", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.ok(first && second && third);
    assert.equal(first.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(second.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(third.parts.dmarketKey?.outcome, "accepted", "neither earlier entry is created, so nothing holds the key");
    assert.equal(w.store.get("bot-1"), undefined);
    assert.equal(w.store.get("bot-2"), undefined);
    assert.ok(w.store.get("bot-3"), "the third entry is created");
    assert.equal(w.registry.holds("bot-3"), true);
  });
});

test("production: three entries with one key, the first not created and the second valid, leave the key to the second and refuse the third", async () => {
  await withStore(async (w) => {
    const [first, second, third] = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
        entry("bot-2", { dmarketKey: key() }),
        entry("bot-3", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.ok(first && second && third);
    assert.equal(first.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(second.parts.dmarketKey?.outcome, "accepted", "the earlier valid entry takes the key");
    assert.equal(third.parts.dmarketKey?.outcome, "refused");
    assert.equal(third.parts.dmarketKey.error, "DMARKET_ACCOUNT_HELD");
    assert.ok(w.store.get("bot-2"));
    assert.equal(w.store.get("bot-3"), undefined);
    assert.equal(w.registry.holds("bot-2"), true);
    assert.equal(w.registry.holds("bot-3"), false);
  });
});

test("production: an entry not created for another Steam account than DMarket links leaves its Steam account to a later entry", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_A });
    const [dropped, sibling] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(), steam: { accessToken } }), entry("bot-2", { steam: { accessToken } })],
      peer,
    );
    assert.ok(dropped && sibling);
    assert.equal(dropped.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(sibling.parts.steam?.outcome, "accepted", "the first entry is not created, so nothing holds the Steam account");
    assert.equal(w.store.get("bot-1"), undefined);
    assert.ok(w.store.get("bot-2"), "the later entry is created");
    assert.equal(w.registry.holds("bot-2"), true);
  });
});

test("production: a Steam account taken by an earlier valid entry of the same push is refused for the later one", async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [first, second] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(), steam: { accessToken } }), entry("bot-2", { steam: { accessToken } })],
      peer,
    );
    assert.ok(first && second);
    assert.equal(first.parts.steam?.outcome, "accepted");
    assert.equal(second.parts.steam?.outcome, "refused");
    assert.equal(second.parts.steam.error, "STEAM_ACCOUNT_HELD");
    assert.equal(w.store.get("bot-2"), undefined);
    assert.equal(w.registry.holds("bot-2"), false);
  });
});

test("production: a pool slot given back by a new account whose set-up fails goes to a later new account waiting for it", async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-1", { steam: { accessToken: steamToken({ sub: STEAM_A }) } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");

      const [failed, sibling] = await w.push.applyPush(
        [
          entry("bot-2", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_ID }) } }),
          entry("bot-3", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
        ],
        peer,
      );
      assert.ok(failed && sibling);
      assert.equal(failed.parts.steam?.error, "INTERNAL");
      assert.equal(sibling.refusal, null, "the failed account gave its slot back, so the later one fits the limit");
      assert.equal(sibling.parts.dmarketKey?.outcome, "accepted");
      assert.equal(w.store.get("bot-2"), undefined);
      assert.ok(w.store.get("bot-3"), "the later entry is created");
      assert.equal(w.registry.toJSON().accounts, 2, "the pool ends full");
    },
    (id) => id === "bot-2",
    { limit: 2 },
  );
});

test("production: a new account refused as pool-full never has its key checked with DMarket", async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
      assert.equal(held?.parts.dmarketKey?.outcome, "accepted");
      assert.equal(w.keyChecks(), 1);

      const [full] = await w.push.applyPush([entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
      assert.equal(full?.refusal?.error, "POOL_FULL");
      assert.equal(w.keyChecks(), 1, "the refused account's key never went to DMarket");
      assert.equal(w.store.get("bot-2"), undefined);
    },
    () => false,
    { limit: 1 },
  );
});

test("production: accounts of one push are held, listed in pool health and started in request order, whichever key check answers first", async () => {
  await withStore(async (w) => {
    // The first entry's key check answers well after the second one's.
    w.gateway.user = { delayMs: 200 };
    w.gateway.otherKeyUser = {};
    const results = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key() }), entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })],
      peer,
    );
    assert.deepEqual(results.map((r) => r.parts.dmarketKey?.outcome), ["accepted", "accepted"]);
    assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-1", "bot-2"], "the store holds them in request order");
    assert.deepEqual(heldAccounts(w.store).map((a) => a.accountId), ["bot-1", "bot-2"], "pool health lists them in request order");
  });
});

const STEAM_C = "76561190000000003";
const BAD_PROXY = "not a proxy";
/** Long enough for any push of a handful of accounts, short enough that a wait which never ends fails the run. */
const BOUNDED = { timeout: 15_000 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("production: an entry refused at hand-over for a malformed proxy leaves its Steam account to a later entry", BOUNDED, async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [refused, sibling] = await w.push.applyPush(
      [entry("bot-1", { steam: { accessToken, proxy: BAD_PROXY } }), entry("bot-2", { steam: { accessToken, proxy: PROXY } })],
      peer,
    );
    assert.ok(refused && sibling);
    assert.equal(refused.parts.steam?.error, "INVALID_PROXY");
    assert.equal(w.store.get("bot-1"), undefined, "the refused entry is not created");
    assert.equal(sibling.parts.steam?.outcome, "accepted", "nothing holds the Steam account, so the later entry takes it");
    assert.ok(w.store.get("bot-2"), "the later entry is created");
    assert.equal(w.registry.holds("bot-2"), true);
  });
});

test("production: an entry created with its key only, its proxy refused, leaves its Steam account to a later entry", BOUNDED, async () => {
  await withStore(async (w) => {
    const accessToken = steamToken({ sub: STEAM_ID });
    const [keyOnly, sibling] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key(), steam: { accessToken, proxy: BAD_PROXY } }), entry("bot-2", { steam: { accessToken, proxy: PROXY } })],
      peer,
    );
    assert.ok(keyOnly && sibling);
    assert.equal(keyOnly.parts.dmarketKey?.outcome, "accepted");
    assert.equal(keyOnly.parts.steam?.error, "INVALID_PROXY");
    assert.equal(sibling.parts.steam?.outcome, "accepted", "the earlier entry holds the key only, so the later one takes the Steam account");
    assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-1", "bot-2"]);

    const [again] = await w.push.applyPush([entry("bot-3", { steam: { accessToken, proxy: PROXY } })], peer);
    assert.equal(again?.parts.steam?.error, "STEAM_ACCOUNT_HELD", "the later entry holds the Steam account");
  });
});

test("production: an entry whose hand-over throws leaves its key and Steam account to a later entry with both", BOUNDED, async () => {
  await withStore(
    async (w) => {
      const accessToken = steamToken({ sub: STEAM_ID });
      const [failed, sibling] = await w.push.applyPush(
        [entry("bot-1", { dmarketKey: key(), steam: { accessToken } }), entry("bot-2", { dmarketKey: key(), steam: { accessToken } })],
        peer,
      );
      assert.ok(failed && sibling);
      assert.equal(failed.parts.dmarketKey?.error, "INTERNAL");
      assert.equal(failed.parts.steam?.error, "INTERNAL");
      assert.equal(sibling.parts.dmarketKey?.outcome, "accepted", "nothing holds the key, so the later entry takes it");
      assert.equal(sibling.parts.steam?.outcome, "accepted", "nothing holds the Steam account, so the later entry takes it");
      assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-2"]);
      assert.equal(w.registry.holds("bot-2"), true);
    },
    (id) => id === "bot-1",
  );
});

test("production: a held account whose new token is refused at hand-over leaves the Steam account to a later new entry", BOUNDED, async () => {
  await withStore(async (w) => {
    const [held] = await w.push.applyPush([entry("bot-1", { dmarketKey: key() })], peer);
    assert.equal(held?.parts.dmarketKey?.outcome, "accepted");

    const accessToken = steamToken({ sub: STEAM_ID });
    const [update, sibling] = await w.push.applyPush(
      [entry("bot-1", { steam: { accessToken, proxy: BAD_PROXY } }), entry("bot-2", { steam: { accessToken, proxy: PROXY } })],
      peer,
    );
    assert.ok(update && sibling);
    assert.equal(update.parts.steam?.error, "INVALID_PROXY");
    assert.equal(sibling.parts.steam?.outcome, "accepted", "the held account did not take the Steam account, so the later entry does");
    assert.ok(w.store.get("bot-2"));
    assert.equal(w.store.get("bot-1")?.identity().steamId ?? null, null, "the held account still holds no Steam account");
  });
});

test("production: two keys of one DMarket account go to the earlier entry, even when its key check answers last", BOUNDED, async () => {
  await withStore(async (w) => {
    w.gateway.user = { id: "one-dmarket-account", delayMs: 200 };
    w.gateway.otherKeyUser = { id: "one-dmarket-account" };
    const [first, second] = await w.push.applyPush(
      [entry("bot-1", { dmarketKey: key() }), entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })],
      peer,
    );
    assert.ok(first && second);
    assert.equal(first.parts.dmarketKey?.outcome, "accepted", "request order decides, not which check answers first");
    assert.equal(second.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-1"]);
  });
});

test("production: two keys of one DMarket account go to the later entry when the earlier one's hand-over throws", BOUNDED, async () => {
  await withStore(
    async (w) => {
      w.gateway.user = { id: "one-dmarket-account", delayMs: 100 };
      w.gateway.otherKeyUser = { id: "one-dmarket-account" };
      const [failed, sibling] = await w.push.applyPush(
        [
          entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_ID }) } }),
          entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
        ],
        peer,
      );
      assert.ok(failed && sibling);
      assert.equal(failed.parts.dmarketKey?.error, "INTERNAL");
      assert.equal(sibling.parts.dmarketKey?.outcome, "accepted", "nothing holds the DMarket account, so the later entry takes it");
      assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-2"]);
    },
    (id) => id === "bot-1",
  );
});

test("production: four entries with one key, the first two not created and the third valid, leave the key to the third and refuse the fourth", BOUNDED, async () => {
  await withStore(async (w) => {
    const results = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
        entry("bot-2", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_B }) } }),
        entry("bot-3", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_ID }) } }),
        entry("bot-4", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.deepEqual(
      results.map((r) => r.parts.steam?.error ?? r.parts.steam?.outcome ?? "-"),
      ["STEAM_WRONG_ACCOUNT", "STEAM_WRONG_ACCOUNT", "accepted", "-"],
    );
    assert.equal(results[2]?.parts.dmarketKey?.outcome, "accepted", "the earlier valid entry takes the key");
    assert.equal(results[3]?.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-3"]);
  });
});

test("production: an earlier entry still waiting for its Steam account asks for a key before a later entry", BOUNDED, async () => {
  await withStore(async (w) => {
    w.gateway.otherKeyUser = { steamId: OTHER_STEAM_ID };
    const accessToken = steamToken({ sub: STEAM_ID });
    const [dropped, waiting, later] = await w.push.applyPush(
      [
        entry("bot-1", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken } }),
        entry("bot-2", { dmarketKey: key(), steam: { accessToken } }),
        entry("bot-3", { dmarketKey: key() }),
      ],
      peer,
    );
    assert.ok(dropped && waiting && later);
    assert.equal(dropped.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
    assert.equal(waiting.parts.dmarketKey?.outcome, "accepted", "the earlier entry takes the key");
    assert.equal(waiting.parts.steam?.outcome, "accepted");
    assert.equal(later.parts.dmarketKey?.error, "DMARKET_ACCOUNT_HELD");
    assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-2"]);
  });
});

test("production: an earlier new entry waiting for a pool slot asks for a Steam account before a held account's update", BOUNDED, async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-9", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })], peer);
      assert.equal(held?.parts.dmarketKey?.outcome, "accepted");
      const accessToken = steamToken({ sub: STEAM_ID });
      const [dropped, waiting, update] = await w.push.applyPush(
        [
          entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
          entry("bot-2", { steam: { accessToken } }),
          entry("bot-9", { steam: { accessToken } }),
        ],
        peer,
      );
      assert.ok(dropped && waiting && update);
      assert.equal(dropped.parts.steam?.error, "STEAM_WRONG_ACCOUNT");
      assert.equal(waiting.refusal, null, "the slot of the entry not created goes to the earlier waiter");
      assert.equal(waiting.parts.steam?.outcome, "accepted", "the earlier waiter takes the Steam account");
      assert.equal(update.parts.steam?.error, "STEAM_ACCOUNT_HELD");
    },
    () => false,
    { limit: 2 },
  );
});

for (const slow of ["none", "first key", "other key"] as const) {
  test(`production: a later entry needing the key of one entry not created and the Steam account of another takes both (slow: ${slow})`, BOUNDED, async () => {
    await withStore(async (w) => {
      w.gateway.user = slow === "first key" ? { delayMs: 150 } : {};
      w.gateway.otherKeyUser = { steamId: OTHER_STEAM_ID, ...(slow === "other key" ? { delayMs: 150 } : {}) };
      const results = await w.push.applyPush(
        [
          entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
          entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY), steam: { accessToken: steamToken({ sub: STEAM_ID }) } }),
          entry("bot-3", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_ID }) } }),
        ],
        peer,
      );
      assert.deepEqual(
        results.map((r) => r.parts.steam?.error ?? r.parts.steam?.outcome),
        ["STEAM_WRONG_ACCOUNT", "STEAM_WRONG_ACCOUNT", "accepted"],
      );
      assert.equal(results[2]?.parts.dmarketKey?.outcome, "accepted");
      assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-3"]);
    });
  });
}

test("production: pool slots given back by two new accounts whose set-up fails go to a later new account", BOUNDED, async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-0", { steam: { accessToken: steamToken({ sub: STEAM_B }) } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");
      const [first, second, third] = await w.push.applyPush(
        [
          entry("bot-1", { steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
          entry("bot-2", { steam: { accessToken: steamToken({ sub: STEAM_C }) } }),
          entry("bot-3", { dmarketKey: key() }),
        ],
        peer,
      );
      assert.ok(first && second && third);
      assert.equal(first.parts.steam?.error, "INTERNAL");
      assert.equal(second.parts.steam?.error, "INTERNAL");
      assert.equal(third.refusal, null, "a failed set-up gives its slot back");
      assert.equal(third.parts.dmarketKey?.outcome, "accepted");
      assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-0", "bot-3"]);
      assert.equal(w.registry.toJSON().accounts, 2, "the pool ends full");
    },
    (id) => id === "bot-1" || id === "bot-2",
    { limit: 2 },
  );
});

test("production: a new account beyond the limit waits for an earlier one that is created, and is then refused as pool-full", BOUNDED, async () => {
  await withStore(
    async (w) => {
      const [held] = await w.push.applyPush([entry("bot-0", { steam: { accessToken: steamToken({ sub: STEAM_B }) } })], peer);
      assert.equal(held?.parts.steam?.outcome, "accepted");
      const [created, full] = await w.push.applyPush(
        [entry("bot-1", { dmarketKey: key(), steamWrites: true }), entry("bot-2", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) })],
        peer,
      );
      assert.ok(created && full);
      assert.equal(created.parts.dmarketKey?.outcome, "accepted");
      assert.equal(full.refusal?.error, "POOL_FULL");
      assert.equal(w.keyChecks(), 1, "the pool-full account's key never went to DMarket");
      assert.deepEqual([...w.store.entries()].map(([id]) => id), ["bot-0", "bot-1"]);
    },
    () => false,
    { limit: 2 },
  );
});

test("production: a push whose judging throws answers only once every account of it is settled, and starts the accounts it kept", BOUNDED, async () => {
  const started: string[] = [];
  await withStore(
    async (w) => {
      w.gateway.user = { delayMs: 150 };
      // The second entry is judged again once the first one's late key check is over, and that judging throws.
      const reserve = w.registry.reserve.bind(w.registry);
      const since = Date.now();
      w.registry.reserve = (id, claim, owner) => {
        if (id === "bot-2" && claim.publicKey !== undefined && Date.now() - since > 100) throw new Error("registry broke");
        return reserve(id, claim, owner);
      };
      const pushing = w.push.applyPush(
        [
          entry("bot-1", { dmarketKey: key(), steam: { accessToken: steamToken({ sub: STEAM_A }) } }),
          entry("bot-2", { dmarketKey: key() }),
          entry("bot-3", { dmarketKey: key(OTHER_PUBLIC_KEY, OTHER_SECRET_KEY) }),
          // Waits for the failing entry, which asks for the same key, and takes the key once that one is over.
          entry("bot-4", { dmarketKey: key() }),
        ],
        peer,
      );
      await assert.rejects(pushing, /registry broke/);
      const state = () => ({
        held: ["bot-2", "bot-3", "bot-4"].filter((id) => w.registry.holds(id)),
        stored: [...w.store.entries()].map(([id]) => id),
        started: [...started],
      });
      const atAnswer = state();
      await sleep(400);
      assert.deepEqual(state(), atAnswer, "nothing of the push runs after it answered");
      assert.deepEqual(
        atAnswer,
        { held: ["bot-3", "bot-4"], stored: ["bot-3", "bot-4"], started: ["bot-3", "bot-4"] },
        "the failure is the failing entry's own: the accounts the push kept are held and started",
      );
    },
    () => false,
    {
      tweak: (id, account) => {
        const start = account.start.bind(account);
        account.start = () => {
          started.push(id);
          start();
        };
      },
    },
  );
});

test("a large push of keys and tokens hands accounts over several at a time: an account waits only for one asking for the same Steam account", BOUNDED, async () => {
  await world(async (w) => {
    w.checker.reply = (publicKey) => ({ type: "ok", dmarketAccountId: `dm-${publicKey}`, linkedSteamId: null });
    let inFlight = 0;
    let maxInFlight = 0;
    w.hooks.setSteam = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(50);
      inFlight -= 1;
      return HELD;
    };
    const entries = Array.from({ length: 40 }, (_, i) =>
      entry(`bot-${String(i)}`, {
        dmarketKey: key((i + 1).toString(16).padStart(64, "0"), SECRET_KEY),
        steam: { accessToken: steamToken({ sub: (76561190000001000n + BigInt(i)).toString() }) },
      }),
    );
    const results = await w.push.applyPush(entries, peer);
    assert.ok(results.every((r) => r.parts.steam?.outcome === "accepted"));
    assert.ok(maxInFlight > 1, `hand-overs ran one at a time (max ${String(maxInFlight)})`);
    assert.ok(maxInFlight <= 16, `${String(maxInFlight)} hand-overs at once`);
  });
});

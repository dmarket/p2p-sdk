import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type {
  HeadlessTrackerOptions,
  ProverPoolHandle,
  RateGuardHandle,
  SteamTokenPushOptions,
  TrackerHandle,
  TrackerState,
  TradingApiKeyPushOptions,
  TradingApiKeyPushResult,
} from "@dmarket/p2p-tracker-headless";
import * as tracker from "@dmarket/p2p-tracker-headless";

import { parseConfig } from "../config.js";
import { Log } from "../log.js";
import { PUBLIC_KEY, SECRET_KEY, steamToken } from "../test-support/dmarket-stub.js";
import { withRuntime } from "../test-support/runtime-harness.js";
import { AccountFactory, StartScheduler, trackerLibrary, type TrackerLibrary } from "./account.js";

const MANAGEMENT_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
const STEAM_ID = "76561198000000001";
const PROXY_A = "http://user:pass@127.0.0.1:3128";
const PROXY_B = "http://user:pass@127.0.0.1:3129";

interface Call {
  readonly fn: string;
  readonly handle: TrackerHandle;
  readonly args: readonly unknown[];
}

/** The tracker library, recorded: every call with the handle it was made on, and the state each handle would report. */
function fakeLibrary() {
  const calls: Call[] = [];
  const created: { handle: TrackerHandle; options: HeadlessTrackerOptions }[] = [];
  const held = new Map<TrackerHandle, { token: boolean; proxy: boolean; required: boolean }>();
  const guards: RateGuardHandle[] = [];
  const record = (fn: string, handle: TrackerHandle, ...args: unknown[]) => calls.push({ fn, handle, args });
  /** What the library answers to a key push; a key is held as a first one unless a test names another answer. */
  const keyAnswer: { next: ((publicKey: string) => TradingApiKeyPushResult) | undefined } = { next: undefined };
  const lib: TrackerLibrary = {
    createRateGuard: () => {
      const guard = {} as RateGuardHandle;
      guards.push(guard);
      return guard;
    },
    createHeadlessTracker: (options) => {
      const handle = { label: options.accountLabel } as unknown as TrackerHandle;
      created.push({ handle, options });
      held.set(handle, { token: false, proxy: false, required: options.requireSteamProxy === true });
      return handle;
    },
    start: (handle, options) => record("start", handle, options),
    cycle: (handle) => {
      record("cycle", handle);
      return Promise.resolve();
    },
    stop: (handle) => {
      record("stop", handle);
      return Promise.resolve();
    },
    setSteamWrites: (handle, enabled) => record("setSteamWrites", handle, enabled),
    checkTradingApiKey: () => Promise.resolve({ type: "unreachable" }),
    pushTradingApiKey: (handle, publicKey, _secretKey, options?: TradingApiKeyPushOptions) => {
      record("pushTradingApiKey", handle, publicKey, options);
      return Promise.resolve(keyAnswer.next?.(publicKey) ?? { type: "held", publicKey, change: "FIRST" });
    },
    pushSteamProxy: (handle, proxy) => {
      record("pushSteamProxy", handle, proxy);
      const state = held.get(handle);
      assert.ok(state);
      if (!state.token) return Promise.resolve({ type: "invalid", reason: "no Steam token held" });
      state.proxy = proxy !== null;
      return Promise.resolve({ type: "held", steamId: STEAM_ID, expiresAtMs: Date.now() + 86_400_000 });
    },
    pushSteamToken: (handle, token, options?: SteamTokenPushOptions) => {
      record("pushSteamToken", handle, token, options);
      const state = held.get(handle);
      assert.ok(state);
      state.token = true;
      if (typeof options?.proxy === "string") state.proxy = true;
      return Promise.resolve({ type: "held", steamId: STEAM_ID, expiresAtMs: Date.now() + 86_400_000 });
    },
    trackerState: (handle): TrackerState => {
      const state = held.get(handle);
      assert.ok(state);
      return {
        hasTradingApiKey: true,
        steamTokenSteamId: state.token ? STEAM_ID : null,
        steamTokenExpiresAtMs: state.token ? Date.now() + 86_400_000 : null,
        linkedSteamId: STEAM_ID,
        readySinceMs: null,
        trackedDealIds: [],
        trackedDeals: [],
        clockOffsetMs: null,
        clockSkewed: false,
        steamNotLinked: false,
        updateRequired: false,
        updateDueTimeMs: null,
        dealDeadlines: {},
        steamProxyUnreachable: false,
        steamProxyUnreachableSinceMs: null,
        steamProxy: state.proxy ? "set" : "none",
        steamProxyRequired: state.required || state.proxy,
        accountLabel: "default",
        cycleStartedAtMs: null,
        lastCycleEndedAtMs: null,
        nextCycleDueAtMs: null,
        proofs: [],
      };
    },
  };
  const handleOf = (index: number): TrackerHandle => {
    const entry = created[index];
    assert.ok(entry);
    return entry.handle;
  };
  /** Makes the account's tracker report a held token with no call to it, as one pushed before the test began. */
  const holdToken = (index: number) => {
    const state = held.get(handleOf(index));
    assert.ok(state);
    state.token = true;
  };
  return { lib, calls, created, guards, keyAnswer, handleOf, holdToken, callsOn: (handle: TrackerHandle) => calls.filter((c) => c.handle === handle) };
}

function factory(config: Record<string, unknown> = {}) {
  const fake = fakeLibrary();
  const parsed = parseConfig(JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir: "/nonexistent", ...config }));
  const pool = {} as ProverPoolHandle;
  const accounts = new AccountFactory({ config: parsed, log: new Log(() => undefined, () => Date.now()), library: fake.lib, proverPool: pool });
  return { ...fake, accounts, pool };
}

const codes = (account: { health(): { problems: readonly { code: string }[] } }) => account.health().problems.map((p) => p.code);

test("an account's tracker is built with the shared pool, its Account id and the proxy switch, and gets its start delay at start", () => {
  const t = factory({ steam: { proxyRequired: true } });
  const account = t.accounts.create("acct-1");
  const options = t.created[0]?.options;
  assert.ok(options);
  assert.equal(options.proverPool, t.pool);
  assert.equal(options.accountLabel, "acct-1");
  assert.equal(options.requireSteamProxy, true);
  assert.equal(options.startDelayMs, undefined, "the delay is counted from start, so it is not given at create");
  account.start();
  const started = t.calls.find((c) => c.fn === "start");
  const delay = (started?.args[0] as { startDelayMs?: number } | undefined)?.startDelayMs;
  assert.ok(delay !== undefined && delay >= 0 && delay <= 90_000);
  assert.ok(!("prover" in options), "passing prover throws in the library");
});

test("every account's tracker is built with the one shared rate guard", () => {
  const t = factory();
  for (const id of ["a", "b", "c"]) t.accounts.create(id);
  assert.equal(t.guards.length, 1);
  assert.equal(t.created.length, 3);
  for (const c of t.created) assert.equal(c.options.rateGuard, t.guards[0]);
});

test("a token renewed without a proxy keeps the held proxy and touches no other account", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  t.accounts.create("b");
  await a.setSteam("token-1", PROXY_A);
  const before = t.calls.length;
  assert.deepEqual(await a.setSteam("token-2"), { type: "held" });
  const call = t.calls.slice(before).filter((c) => c.fn === "pushSteamToken");
  assert.equal(call.length, 1);
  assert.equal((call[0]?.args[1] as SteamTokenPushOptions | undefined)?.proxy, undefined, "no proxy named: the held one stays");
  assert.deepEqual(t.callsOn(t.handleOf(1)), [], "the other account saw no call");
});

test("a proxy replaced without a token goes to the library as a proxy-only push; the held token is not resent", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  const b = t.accounts.create("b");
  t.holdToken(1);
  await a.setSteam("token-1", PROXY_A);
  assert.deepEqual(await a.setSteam(undefined, PROXY_B), { type: "held" });
  const mine = t.callsOn(t.handleOf(0));
  assert.deepEqual(mine.filter((c) => c.fn === "pushSteamToken").length, 1, "the token was handed over once, with the first proxy");
  assert.deepEqual(mine.at(-1)?.fn, "pushSteamProxy");
  assert.deepEqual(mine.at(-1)?.args, [PROXY_B]);
  assert.deepEqual(t.callsOn(t.handleOf(1)), []);
  assert.deepEqual(codes(b), []);
});

test("a token and a new proxy go to the library together, the token as a renewal or the same one again", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  await a.setSteam("token-1", PROXY_A);
  assert.deepEqual(await a.setSteam("token-1", PROXY_B), { type: "held" });
  const last = t.callsOn(t.handleOf(0)).at(-1);
  assert.equal(last?.fn, "pushSteamToken");
  assert.equal(last.args[0], "token-1");
  assert.equal((last.args[1] as SteamTokenPushOptions).proxy, PROXY_B);
});

test("a key the pool already checked is handed over with the DMarket account it was checked for, not checked again", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  assert.deepEqual(await a.setKey("pub", "sec", "dmarket-account-1"), { type: "held" });
  const call = t.callsOn(t.handleOf(0)).find((c) => c.fn === "pushTradingApiKey");
  assert.deepEqual(call?.args[1], { checked: { dmarketAccountId: "dmarket-account-1" } });
});

test("a key of another DMarket account under a held id is refused with the remove-first wording, not a restart", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  t.keyAnswer.next = (publicKey) => ({
    type: "accountChanged",
    publicKey,
    heldPublicKey: "held",
    linkedSteamId: STEAM_ID,
    keyLinkedSteamId: null,
  });
  const outcome = await a.setKey("pub", "sec", "dmarket-account-2");
  assert.equal(outcome.type, "conflict");
  assert.equal(outcome.error, "DMARKET_KEY_ACCOUNT_CHANGED");
  assert.match(outcome.reason, /removed first/);
  assert.doesNotMatch(outcome.reason, /restart/);
});

test("the production adapter maps the key check and the proxy-only push onto the library one to one", () => {
  assert.equal(trackerLibrary.checkTradingApiKey, tracker.checkTradingApiKey);
  assert.equal(trackerLibrary.pushSteamProxy, tracker.pushSteamProxy);
  assert.equal(trackerLibrary.pushSteamToken, tracker.pushSteamToken);
});

test("stop stops the tracker even when its state cannot be read, and the read's error is the stop's", async () => {
  const fake = fakeLibrary();
  const lib: TrackerLibrary = {
    ...fake.lib,
    trackerState: () => {
      throw new Error("state unreadable");
    },
  };
  const parsed = parseConfig(JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir: "/nonexistent" }));
  const accounts = new AccountFactory({ config: parsed, log: new Log(() => undefined, () => Date.now()), library: lib });
  const a = accounts.create("a");
  await assert.rejects(a.stop(), /state unreadable/);
  assert.deepEqual(
    fake.calls.filter((c) => c.fn === "stop").map((c) => c.handle),
    [fake.handleOf(0)],
    "the tracker is stopped all the same",
  );
});

test("switching Steam writes off calls setSteamWrites on the running tracker, no stop, no rebuild", () => {
  const t = factory();
  const a = t.accounts.create("a");
  t.accounts.create("b");
  a.setSteamWrites(false);
  const mine = t.callsOn(t.handleOf(0));
  assert.deepEqual(mine.map((c) => [c.fn, ...c.args]), [["setSteamWrites", false]]);
  assert.equal(t.created.length, 2, "no tracker was rebuilt");
  assert.deepEqual(t.callsOn(t.handleOf(1)), []);
});

test("a proxy pushed alone for an account with no token is refused, token required, nothing handed over", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  const outcome = await a.setSteam(undefined, PROXY_A);
  assert.equal(outcome.type, "invalid");
  assert.equal(outcome.error, "STEAM_TOKEN_REQUIRED");
  assert.deepEqual(t.callsOn(t.handleOf(0)), []);
});

test("a held proxy cannot be dropped; the refusal changes neither token nor proxy", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  await a.setSteam("token-1", PROXY_A);
  const before = t.calls.length;
  const outcome = await a.setSteam("token-2", null);
  assert.equal(outcome.type === "invalid" && outcome.error, "STEAM_PROXY_LOCKED");
  assert.equal(t.calls.length, before, "nothing was handed to the tracker");
  assert.equal(a.health().steamProxy, "set");
});

test("under steam.proxyRequired a token without a proxy is refused and health says the proxy is missing", async () => {
  const t = factory({ steam: { proxyRequired: true } });
  const a = t.accounts.create("a");
  const outcome = await a.setSteam("token-1");
  assert.equal(outcome.type === "invalid" && outcome.error, "STEAM_PROXY_REQUIRED");
  assert.deepEqual(t.callsOn(t.handleOf(0)).filter((c) => c.fn === "pushSteamToken"), []);
  assert.ok(codes(a).includes("STEAM_PROXY_MISSING"));
});

test("with the flag off a token without a proxy is accepted, nothing is pinned on disk", async () => {
  const t = factory();
  const a = t.accounts.create("a");
  assert.deepEqual(await a.setSteam("token-1"), { type: "held" });
});

test("pushes go in turn: a bare push or a drop racing the first proxy never reaches the library ahead of it", () =>
  withRuntime(
    async ({ sdk, settle, steamProxy }) => {
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      await settle();
      // `null` sent with the first proxy would drop it, were it not decided after the proxy is held.
      const [proxied, drop] = await Promise.all([sdk.putSteamToken(steamToken(), steamProxy), sdk.putSteamToken(steamToken(), null)]);
      assert.deepEqual(proxied, { type: "held" });
      assert.equal(drop.type === "invalid" && drop.error, "STEAM_PROXY_LOCKED");
    },
  ));

test("under the proxy switch a token pushed ahead of its proxy is refused, and a renewal after the proxy is held", () =>
  withRuntime(
    async ({ sdk, settle, steamProxy }) => {
      await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
      await settle();
      const answers = await Promise.all([
        sdk.putSteamToken(steamToken()),
        sdk.putSteamToken(steamToken(), steamProxy),
        sdk.putSteamToken(steamToken()),
      ]);
      assert.equal(answers[0].type === "invalid" && answers[0].error, "STEAM_PROXY_REQUIRED");
      assert.deepEqual(answers.slice(1), [{ type: "held" }, { type: "held" }]);
    },
    { steam: { proxyRequired: true } },
  ));

test("a proxy-only push to an account holding a token replaces the proxy through the production library", () =>
  withRuntime(async ({ sdk, settle, steamProxy }) => {
    await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY);
    await settle();
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), { type: "held" });
    const other = steamProxy.replace(/:\d+$/, ":9");
    assert.deepEqual(await sdk.setSteam(undefined, other), { type: "held" });
    assert.equal(sdk.health().steamProxy, "set");
    // The same token with yet another proxy goes through the token push and is held too.
    assert.deepEqual(await sdk.putSteamToken(steamToken(), steamProxy), { type: "held" });
  }));

test("a proxy-only push to an account with no token is refused as token required, nothing held", () =>
  withRuntime(async ({ sdk, steamProxy }) => {
    const outcome = await sdk.setSteam(undefined, steamProxy);
    assert.equal(outcome.type === "invalid" && outcome.error, "STEAM_TOKEN_REQUIRED");
    assert.equal(sdk.health().steamProxy, "none");
  }));

test("a push with a proxy to a stopped tracker fails as it would without one, not as a malformed proxy", () =>
  withRuntime(async ({ sdk, steamProxy }) => {
    await sdk.stop();
    await assert.rejects(sdk.putSteamToken(steamToken(), steamProxy), (e: unknown) => !(e instanceof Error && "code" in e));
    await assert.rejects(sdk.putSteamToken(steamToken()));
    await assert.rejects(sdk.setSteam(undefined, steamProxy), (e: unknown) => !(e instanceof Error && "code" in e));
  }));

test("the start scheduler draws uniformly within 0 to 90 000 ms and admits at most 20 first cycles in any second", () => {
  let seed = 12345;
  const lcg = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  for (const random of [lcg, () => 0.5, () => 0]) {
    const scheduler = new StartScheduler({ random });
    const buckets = new Map<number, number>();
    for (let i = 0; i < 400; i++) {
      const delay = scheduler.next();
      assert.ok(delay >= 0 && delay <= 90_000, `draw ${String(delay)} outside 0..90000`);
      buckets.set(Math.floor(delay / 1000), (buckets.get(Math.floor(delay / 1000)) ?? 0) + 1);
    }
    for (const [second, count] of buckets) assert.ok(count <= 20, `second ${String(second)} admits ${String(count)}`);
  }
});

test("the start scheduler never puts more than 20 first cycles in one wall-clock second, whenever each draw is made", () => {
  let now = 0;
  let draw = 0;
  const scheduler = new StartScheduler({ random: () => draw / 90_000, nowMs: () => now });
  const buckets = new Map<number, number>();
  const admit = () => {
    const fires = Math.floor((now + scheduler.next()) / 1000);
    buckets.set(fires, (buckets.get(fires) ?? 0) + 1);
  };
  // 20 draws made at 0 s that land 1.5 s ahead, then 20 made at 1 s that land at once: the same wall-clock second.
  draw = 1500;
  for (let i = 0; i < 20; i++) admit();
  now = 1000;
  draw = 0;
  for (let i = 0; i < 20; i++) admit();
  for (const [second, count] of buckets) assert.ok(count <= 20, `wall-clock second ${String(second)} admits ${String(count)}`);
});

/** Real trackers of the production library on a test clock, built and started through `AccountFactory`. */
function realTrackers(clock: { now: number }, random: () => number) {
  const handles = new Map<string, TrackerHandle>();
  const library: TrackerLibrary = {
    ...trackerLibrary,
    createHeadlessTracker: (options) => {
      const handle = tracker.createHeadlessTracker(options);
      handles.set(options.accountLabel ?? "default", handle);
      return handle;
    },
  };
  const factory = new AccountFactory({
    config: parseConfig(JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir: "/nonexistent" })),
    log: new Log(() => undefined, () => clock.now),
    library,
    nowMs: () => clock.now,
    scheduler: new StartScheduler({ random, nowMs: () => clock.now }),
  });
  const dueAtMs = (id: string) => {
    const handle = handles.get(id);
    assert.ok(handle);
    return tracker.trackerState(handle).nextCycleDueAtMs;
  };
  const stopAll = () => Promise.all([...handles.values()].map((handle) => tracker.stop(handle)));
  return { factory, dueAtMs, stopAll };
}

test("accounts created over 5 s and started together put at most 20 first cycles in any wall-clock second, all within 90 s of the start", async () => {
  const clock = { now: Date.parse("2026-06-16T12:00:00Z") };
  // Every draw lands at the same point of the window, so only the scheduler's own spreading keeps the cap.
  const { factory, dueAtMs, stopAll } = realTrackers(clock, () => 0.5);
  try {
    const created = [];
    for (let i = 0; i < 500; i++) {
      clock.now += 10;
      created.push({ id: `acct-${String(i)}`, account: factory.create(`acct-${String(i)}`) });
    }
    clock.now += 1000;
    const startedAt = clock.now;
    for (const { account } of created) account.start();
    const perSecond = new Map<number, number>();
    for (const { id } of created) {
      const due = dueAtMs(id);
      assert.ok(due !== null, `${id} has no first cycle due`);
      assert.ok(due >= startedAt && due <= startedAt + 90_000, `${id} due ${String(due - startedAt)} ms after start`);
      const second = Math.floor(due / 1000);
      perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    }
    for (const [second, count] of perSecond) assert.ok(count <= 20, `wall-clock second ${String(second)} has ${String(count)} first cycles`);
  } finally {
    await stopAll();
  }
});

test("an account named default made without the zero-delay option is staggered like any other and counted in its second's bucket", async () => {
  const clock = { now: Date.parse("2026-06-16T12:00:00Z") };
  const { factory, dueAtMs, stopAll } = realTrackers(clock, () => 0.5);
  try {
    const accounts = Array.from({ length: 25 }, (_, i) => ({ id: i === 0 ? "default" : `acct-${String(i)}`, account: factory.create(i === 0 ? "default" : `acct-${String(i)}`) }));
    clock.now += 1000;
    const startedAt = clock.now;
    for (const { account } of accounts) account.start();
    const due = dueAtMs("default");
    assert.ok(due !== null && due > startedAt, `default is due ${String(due === null ? null : due - startedAt)} ms after start, not staggered`);
    const perSecond = new Map<number, number>();
    for (const { id } of accounts) {
      const at = dueAtMs(id);
      assert.ok(at !== null);
      perSecond.set(Math.floor(at / 1000), (perSecond.get(Math.floor(at / 1000)) ?? 0) + 1);
    }
    for (const [second, count] of perSecond) assert.ok(count <= 20, `wall-clock second ${String(second)} has ${String(count)} first cycles`);
    assert.equal([...perSecond.values()].reduce((x, y) => x + y, 0), 25);
  } finally {
    await stopAll();
  }
});

test("an account made with the zero-delay option has its first cycle due at its start, whatever its id", async () => {
  const clock = { now: Date.parse("2026-06-16T12:00:00Z") };
  const { factory, dueAtMs, stopAll } = realTrackers(clock, () => 0.5);
  try {
    const account = factory.create("single", { startImmediately: true });
    clock.now += 30_000;
    account.start();
    assert.equal(dueAtMs("single"), clock.now);
  } finally {
    await stopAll();
  }
});

test("src/runtime.ts and src/proxy-pin.ts are gone", () => {
  for (const file of ["runtime.ts", "proxy-pin.ts"]) assert.equal(existsSync(join(process.cwd(), "src", file)), false, file);
});

test("every key, token and proxy line of an account names the account", async () => {
  const lines: string[] = [];
  const fake = fakeLibrary();
  const parsedConfig = parseConfig(JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir: "/nonexistent" }));
  const accounts = new AccountFactory({
    config: parsedConfig,
    log: new Log((line) => lines.push(line), () => Date.now()),
    library: fake.lib,
    proverPool: {} as ProverPoolHandle,
  });
  const a = accounts.create("acct-named");
  fake.keyAnswer.next = (publicKey) => ({ type: "invalid", publicKey, reason: "bad" }) as never;
  await a.setKey("pub", "sec");
  fake.keyAnswer.next = (publicKey) => ({ type: "unverified", publicKey, reason: "down" }) as never;
  await a.setKey("pub", "sec");
  fake.keyAnswer.next = (publicKey) => ({
    type: "accountChanged",
    publicKey,
    heldPublicKey: "held",
    linkedSteamId: STEAM_ID,
    keyLinkedSteamId: null,
  });
  await a.setKey("pub", "sec");
  await a.setSteam("token-1", PROXY_A);
  assert.ok(lines.length >= 4, `expected key and token lines, got ${String(lines.length)}`);
  for (const line of lines) assert.equal((JSON.parse(line) as { account?: string }).account, "acct-named", line);
});

test("openDeals of an account on the production library is empty for a new tracker, and reads still answer after the stop", async () => {
  const clock = { now: Date.parse("2026-06-16T12:00:00Z") };
  const { factory, stopAll } = realTrackers(clock, () => 0.5);
  try {
    const account = factory.create("acct-1");
    account.start();
    assert.deepEqual(account.openDeals(), []);
    await account.stop();
    assert.doesNotThrow(() => account.health(), "health answers with the last snapshot once stopped");
    assert.deepEqual(account.openDeals(), []);
    assert.doesNotThrow(() => account.cycleProgress());
  } finally {
    await stopAll();
  }
});

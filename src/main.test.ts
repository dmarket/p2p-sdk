import "./test-support/offline.js";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  headlessVersion,
  type ProverPoolHandle,
  type RateGuardHandle,
  type TrackerHandle,
} from "@dmarket/p2p-tracker-headless";

import { processLibrary, startApp, type App, type AppOptions, type ProcessLibrary } from "./app.js";
import { parseConfig } from "./config.js";
import type { PoolHealth } from "./health/pool-health.js";
import { Log } from "./log.js";
import {
  DmarketStub,
  OTHER_PUBLIC_KEY,
  OTHER_SECRET_KEY,
  OTHER_STEAM_ID,
  PUBLIC_KEY,
  SECRET_KEY,
} from "./test-support/dmarket-stub.js";
import { acquireDataDirLock } from "./startup-checks.js";
import { sdkVersion } from "./version.js";

const MAIN = fileURLToPath(new URL("./main.js", import.meta.url));
const SECRET = "0123456789012345678901234567890123456789012345678901234567890123";

type Line = Readonly<Record<string, unknown>>;

/** `node main.js …args`, without `DMARKET_SDK_CONFIG` from this process's environment. */
function sdk(...args: string[]) {
  const env = { ...process.env };
  delete env.DMARKET_SDK_CONFIG;
  const child = spawn(process.execPath, [MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output.stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk));
  const exit = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const lines = (): Line[] =>
    output.stdout
      .split("\n")
      .filter((it) => it !== "")
      .map((it) => JSON.parse(it) as Line);
  return {
    child,
    output,
    exit,
    lines,
    /** The first log line with `msg`, once the process has written it. */
    async line(msg: string, timeoutMs = 15_000): Promise<Line> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = lines().find((it) => it.msg === msg);
        if (found !== undefined) return found;
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`no "${msg}" line: ${output.stdout}${output.stderr}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return address.port;
}

/** A data directory, a config file for it with `config` on top, and a DMarket stub, all removed after `run`. */
async function withConfig(
  config: Record<string, unknown>,
  run: (path: string, port: number) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-main-"));
  const stub = await DmarketStub.start();
  try {
    const port = await freePort();
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        managementSecret: SECRET,
        dataDir: join(dir, "data"),
        listenPort: port,
        dmarketBaseUrl: stub.baseUrl,
        ...config,
      }),
    );
    await run(path, port);
  } finally {
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("the process serves health once started and exits 0 on SIGTERM", () =>
  withConfig({}, async (path, port) => {
    const p = sdk(path);
    try {
      const started = await p.line("sdk started");
      assert.deepEqual(
        { version: started.version, libraryVersion: started.libraryVersion, listen: started.listen },
        { version: sdkVersion(), libraryVersion: headlessVersion(), listen: `127.0.0.1:${String(port)}` },
      );
      assert.ok(!p.lines().some((it) => it.msg === "prover files not found: no proofs will be made"));

      const response = await fetch(`http://127.0.0.1:${String(port)}/v1/health`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      assert.equal(response.status, 503);
      const health = (await response.json()) as { problems: { code: string }[] };
      assert.ok(health.problems.some((it) => it.code === "DMARKET_KEY_MISSING"), JSON.stringify(health));

      const stopping = Date.now();
      p.child.kill("SIGTERM");
      assert.deepEqual(await p.exit, [0, null]);
      assert.ok(Date.now() - stopping < 5_000, `stopped in ${String(Date.now() - stopping)} ms`);
      assert.ok(p.lines().some((it) => it.msg === "sdk stopping"));
      assert.ok(!(p.output.stdout + p.output.stderr).includes(SECRET));
    } finally {
      p.child.kill("SIGKILL");
    }
  }));

test("without its prover files the process starts with no prover", async () => {
  const assetsDir = await mkdtemp(join(tmpdir(), "p2p-sdk-no-prover-"));
  try {
    await withConfig({ prover: { assetsDir } }, async (path) => {
      const p = sdk(path);
      try {
        const missing = await p.line("prover files not found: no proofs will be made");
        assert.equal(missing.level, "error");
        assert.equal(missing.assetsDir, assetsDir);
        await p.line("sdk started");
        p.child.kill("SIGINT");
        assert.deepEqual(await p.exit, [0, null]);
      } finally {
        p.child.kill("SIGKILL");
      }
    });
  } finally {
    await rm(assetsDir, { recursive: true, force: true });
  }
});

test("without a config the process exits 2", async () => {
  const p = sdk();
  assert.deepEqual(await p.exit, [2, null]);
  assert.deepEqual(
    p.lines().map((it) => [it.level, it.msg]),
    [["error", "no config: pass its path as the first argument or in DMARKET_SDK_CONFIG"]],
  );
});

test("a config it cannot use exits 2 and never prints the secret", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-bad-config-"));
  try {
    const cases: [string, string | null, string | null][] = [
      ["truncated.json", `{"managementSecret":"${SECRET}","dataDir":`, "config is not valid JSON"],
      ["short.json", `{"managementSecret":"${SECRET.slice(0, 20)}","dataDir":"/data"}`, null],
      ["typed.json", `{"managementSecret":"${SECRET}","dataDir":"/data","listenPort":"${SECRET}"}`, null],
      ["missing.json", null, null],
    ];
    for (const [name, text, reason] of cases) {
      const path = join(dir, name);
      if (text !== null) await writeFile(path, text);
      const p = sdk(path);
      assert.deepEqual(await p.exit, [2, null], name);
      const [line, ...rest] = p.lines();
      assert.ok(line !== undefined && rest.length === 0, name);
      assert.equal(line.level, "error", name);
      assert.equal(line.path, path, name);
      assert.equal(line.msg, text === null ? "config file cannot be read" : "config is invalid", name);
      if (reason !== null) assert.equal(line.reason, reason, name);
      const printed = p.output.stdout + p.output.stderr;
      for (const secret of [SECRET, SECRET.slice(0, 20)]) assert.ok(!printed.includes(secret), `${name}: ${printed}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const OTHER_SECRET = "9876543210".repeat(6) + "9876";

test("a config value out of range exits 2 naming the key, never the value", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-range-"));
  try {
    const cases: [string, Record<string, unknown>, string][] = [
      ["pool-size.json", { prover: { poolSize: 17 } }, "prover.poolSize must be 1..4"],
      ["max-accounts.json", { pool: { maxAccounts: 0 } }, "pool.maxAccounts must be 1..1000"],
    ];
    for (const [name, extra, reason] of cases) {
      const path = join(dir, name);
      await writeFile(path, JSON.stringify({ managementSecret: SECRET, dataDir: join(dir, "data"), ...extra }));
      const p = sdk(path);
      assert.deepEqual(await p.exit, [2, null], name);
      const [line, ...rest] = p.lines();
      assert.ok(line !== undefined && rest.length === 0, name);
      assert.deepEqual([line.level, line.msg, line.reason], ["error", "config is invalid", reason], name);
      assert.ok(!(p.output.stdout + p.output.stderr).includes(SECRET), name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Liveness answers on TCP and on the socket, SIGHUP swaps the secrets without a restart, SIGTERM removes the socket", async () => {
  const sockDir = await mkdtemp(join(tmpdir(), "p2p-sdk-sock-"));
  const socketPath = join(sockDir, "m.sock");
  try {
    await withConfig({ managementSecret: undefined, management: { writeSecrets: [SECRET], socketPath } }, async (path, port) => {
      const p = sdk(path);
      try {
        await p.line("sdk started");
        const base = `http://127.0.0.1:${String(port)}`;
        assert.equal((await fetch(`${base}/v2/live`)).status, 200);
        assert.equal(statSync(socketPath).mode & 0o777, 0o660);
        assert.equal(await overSocket(socketPath, "/v2/live"), 200);

        const health = (bearer: string) => fetch(`${base}/v2/health`, { headers: { authorization: `Bearer ${bearer}` } });
        assert.equal((await health(SECRET)).status, 200);
        assert.equal((await health(OTHER_SECRET)).status, 401);

        const text = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        await writeFile(path, JSON.stringify({ ...text, management: { writeSecrets: [SECRET, OTHER_SECRET], socketPath } }));
        p.child.kill("SIGHUP");
        await p.line("management secrets reloaded");
        assert.equal((await health(OTHER_SECRET)).status, 200);
        assert.equal((await health(SECRET)).status, 200);
        assert.equal(p.child.exitCode, null, "the process was not restarted");

        p.child.kill("SIGTERM");
        assert.deepEqual(await p.exit, [0, null]);
        assert.equal(existsSync(socketPath), false, "the socket file is removed on shutdown");
        const printed = p.output.stdout + p.output.stderr;
        for (const secret of [SECRET, OTHER_SECRET]) assert.ok(!printed.includes(secret));
      } finally {
        p.child.kill("SIGKILL");
      }
    });
  } finally {
    await rm(sockDir, { recursive: true, force: true });
  }
});

function overSocket(socketPath: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

/** What the wired process did with the library: every pool, guard, tracker, start and stop, through the real functions. */
interface Recorded {
  readonly pools: ProverPoolHandle[];
  readonly poolSizes: (number | undefined)[];
  readonly closedPools: ProverPoolHandle[];
  readonly guards: RateGuardHandle[];
  readonly trackers: {
    handle: TrackerHandle;
    label: string | undefined;
    proverPool: unknown;
    rateGuard: unknown;
    requireSteamProxy: boolean | undefined;
  }[];
  readonly starts: { handle: TrackerHandle; startDelayMs: number | undefined; dueAtStart: number | null; at: number }[];
  readonly stopped: TrackerHandle[];
  readonly guardReads: RateGuardHandle[];
  readonly poolReads: ProverPoolHandle[];
  /** Set: the rate guard reads as holding every account's requests. */
  holdUntilMs: number | null;
  /** Set: the pool reads as backing off from the notary. */
  notaryBackoffUntilMs: number | null;
}

function recordingLibrary(clock: { now: number }): { library: ProcessLibrary; rec: Recorded } {
  const real = processLibrary;
  const rec: Recorded = {
    pools: [],
    poolSizes: [],
    closedPools: [],
    guards: [],
    trackers: [],
    starts: [],
    stopped: [],
    guardReads: [],
    poolReads: [],
    holdUntilMs: null,
    notaryBackoffUntilMs: null,
  };
  const library: ProcessLibrary = {
    ...real,
    createProverPool: (options) => {
      const pool = real.createProverPool(options);
      rec.pools.push(pool);
      rec.poolSizes.push(options.size);
      return pool;
    },
    closeProverPool: (pool) => {
      rec.closedPools.push(pool);
      return real.closeProverPool(pool);
    },
    createRateGuard: () => {
      const guard = real.createRateGuard();
      rec.guards.push(guard);
      return guard;
    },
    createHeadlessTracker: (options) => {
      const handle = real.createHeadlessTracker(options);
      rec.trackers.push({
        handle,
        label: options.accountLabel,
        proverPool: options.proverPool,
        rateGuard: options.rateGuard,
        requireSteamProxy: options.requireSteamProxy,
      });
      return handle;
    },
    start: (handle, options) => {
      real.start(handle, options);
      rec.starts.push({ handle, startDelayMs: options?.startDelayMs, dueAtStart: real.trackerState(handle).nextCycleDueAtMs, at: clock.now });
    },
    stop: (handle) => {
      rec.stopped.push(handle);
      return real.stop(handle);
    },
    rateGuardState: (guard) => {
      rec.guardReads.push(guard);
      const state = real.rateGuardState(guard);
      return rec.holdUntilMs === null ? state : { ...state, holdUntilMs: rec.holdUntilMs };
    },
    proverPoolState: (pool) => {
      rec.poolReads.push(pool);
      const state = real.proverPoolState(pool);
      return rec.notaryBackoffUntilMs === null ? state : { ...state, notaryBackoffUntilMs: rec.notaryBackoffUntilMs };
    },
  };
  return { library, rec };
}

interface Wired {
  readonly app: App;
  readonly rec: Recorded;
  readonly stub: DmarketStub;
  readonly clock: { now: number };
  readonly lines: string[];
  readonly memory: { limitBytes: number | null; residentBytes: number; limitReads: number };
  readonly base: string;
  readonly call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
  readonly health: () => Promise<PoolHealth>;
  readonly trackerOf: (accountId: string) => TrackerHandle;
  readonly dataDir: string;
}

/** The process wired as `main` wires it, in this test process, over a DMarket stub, a frozen clock and a recording library. */
async function withApp(
  config: Record<string, unknown>,
  run: (w: Wired) => Promise<void>,
  extra: Pick<AppOptions, "lockPlatform" | "exit"> & { readonly prepare?: (dataDir: string) => Promise<void> } = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-app-"));
  const stub = await DmarketStub.start();
  stub.otherKeyUser = { steamId: OTHER_STEAM_ID };
  stub.otherKeyHeartbeat = { linkedSteamId: OTHER_STEAM_ID };
  const clock = { now: Date.now() };
  const port = await freePort();
  const { library, rec } = recordingLibrary(clock);
  const lines: string[] = [];
  const memory = { limitBytes: 64e9 as number | null, residentBytes: 1e8, limitReads: 0 };
  let app: App | undefined;
  const { prepare, ...appExtra } = extra;
  try {
    if (prepare !== undefined) {
      await mkdir(join(dir, "data"), { recursive: true });
      await prepare(join(dir, "data"));
    }
    app = await startApp({
      config: parseConfig(
        JSON.stringify({ managementSecret: SECRET, dataDir: join(dir, "data"), listenPort: port, dmarketBaseUrl: stub.baseUrl, ...config }),
      ),
      log: new Log((line) => lines.push(line), () => clock.now),
      env: {},
      library,
      nowMs: () => clock.now,
      random: () => 0.5,
      memory: {
        readLimit: () => {
          memory.limitReads += 1;
          return Promise.resolve(memory.limitBytes);
        },
        residentBytes: () => memory.residentBytes,
      },
      ...appExtra,
    });
    const base = `http://127.0.0.1:${String(app.port())}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${SECRET}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
    };
    await run({
      app,
      rec,
      stub,
      clock,
      lines,
      memory,
      base,
      call,
      health: async () => (await call("GET", "/v2/health?accounts=all")).body as PoolHealth,
      trackerOf: (accountId) => {
        const found = rec.trackers.filter((t) => t.label === accountId).at(-1);
        assert.ok(found, `no tracker for ${accountId}`);
        return found.handle;
      },
      dataDir: join(dir, "data"),
    });
  } finally {
    await app?.close();
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const KEYS = {
  "bot-1": { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
  "bot-2": { publicKey: OTHER_PUBLIC_KEY, secretKey: OTHER_SECRET_KEY },
} as const;

const keyEntry = (accountId: keyof typeof KEYS) => ({ accountId, dmarketKey: KEYS[accountId] });

/** Waits until `check` holds, failing after a bounded time instead of hanging. */
async function eventually(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a fresh process answers Liveness, is not Configured, holds no account and has spawned no prover", () =>
  withApp({}, async ({ base, health, rec }) => {
    assert.equal((await fetch(`${base}/v2/live`)).status, 200);
    const pool = await health();
    assert.deepEqual([pool.alive, pool.configured, pool.accountsHeld], [true, false, 0]);
    assert.equal(rec.pools.length, 1);
    const [handle] = rec.pools;
    assert.ok(handle);
    assert.equal(processLibrary.proverPoolState(handle).processes, 0);
    assert.equal(rec.trackers.length, 0, "no tracker exists before a push");
  }));

test("a 1.x config starts, its prover.maxConcurrency of 1 the pool size", () =>
  withApp({ prover: { maxConcurrency: 1 } }, async ({ health, rec }) => {
    assert.deepEqual(rec.poolSizes, [1]);
    assert.equal((await health()).proofPool.size, 1);
  }));

test("the process makes one prover pool and one rate guard, and every account's tracker gets both", () =>
  withApp({ prover: { poolSize: 2 } }, async ({ call, rec }) => {
    const pushed = await call("POST", "/v2/push", { accounts: [keyEntry("bot-1"), keyEntry("bot-2")] });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
    assert.deepEqual(rec.poolSizes, [2]);
    assert.equal(rec.guards.length, 1);
    assert.deepEqual(rec.trackers.map((t) => t.label).sort(), ["bot-1", "bot-2"]);
    for (const tracker of rec.trackers) {
      assert.equal(tracker.proverPool, rec.pools[0]);
      assert.equal(tracker.rateGuard, rec.guards[0]);
    }
  }));

test("a push makes the process Configured and counts the account; DELETE drops it from health and the list", () =>
  withApp({}, async ({ call, health }) => {
    const pushed = await call("POST", "/v2/push", { accounts: [keyEntry("bot-1")] });
    assert.equal(pushed.status, 200);
    const after = await health();
    assert.deepEqual([after.configured, after.accountsHeld], [true, 1]);
    assert.deepEqual(after.accounts.map((a) => a.accountId), ["bot-1"]);
    assert.deepEqual(((await call("GET", "/v2/accounts")).body as { items: { accountId: string }[] }).items.map((a) => a.accountId), ["bot-1"]);

    assert.equal((await call("DELETE", "/v2/accounts/bot-1")).status, 200);
    const removed = await health();
    assert.deepEqual([removed.configured, removed.accountsHeld, removed.accounts.length], [true, 0, 0]);
    assert.deepEqual((await call("GET", "/v2/accounts")).body, { items: [], hasNext: false, hasPrev: false, nextCursor: null });
    assert.equal((await call("GET", "/v2/accounts/bot-1")).status, 404);
  }));

test("the shared rate guard holding is RATE_LIMITED_POOL, the pool's notary backoff NOTARY_UNAVAILABLE, both at scope process", () =>
  withApp({}, async ({ health, rec, clock }) => {
    const before = await health();
    assert.ok(!before.problems.some((p) => p.code === "RATE_LIMITED_POOL" || p.code === "NOTARY_UNAVAILABLE"));
    rec.holdUntilMs = clock.now + 30_000;
    rec.notaryBackoffUntilMs = clock.now + 60_000;
    const problems = (await health()).problems.map((p) => [p.code, p.scope]);
    assert.ok(problems.some(([code, scope]) => code === "RATE_LIMITED_POOL" && scope === "process"), JSON.stringify(problems));
    assert.ok(problems.some(([code, scope]) => code === "NOTARY_UNAVAILABLE" && scope === "process"), JSON.stringify(problems));
    // Read from the process's one guard and one pool, the ones every tracker holds.
    assert.ok(rec.guardReads.length > 0 && rec.guardReads.every((g) => g === rec.guards[0]));
    assert.ok(rec.poolReads.length > 0 && rec.poolReads.every((p) => p === rec.pools[0]));
  }));

test("prover memory is checked at start and again after a push that adds accounts", () =>
  withApp({}, async ({ call, health, memory }) => {
    assert.ok(memory.limitReads >= 1, "checked at start");
    assert.equal((await health()).memory.limitBytes, 64e9);
    memory.limitBytes = 5e8;
    memory.residentBytes = 3e8;
    const reads = memory.limitReads;
    assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-1")] })).status, 200);
    await eventually(() => memory.limitReads > reads, "memory rechecked after the push");
    const after = await health();
    assert.equal(after.memory.residentBytes, 3e8);
    assert.ok(after.problems.some((p) => p.code === "PROVER_MEMORY_LOW" && p.scope === "process"), JSON.stringify(after.problems));
  }));

test("a process with prover.enabled false counts no prover memory: no PROVER_MEMORY_LOW under 768 MiB, on /v2 or /v1", () =>
  withApp({ prover: { enabled: false } }, async ({ call, health, memory }) => {
    memory.limitBytes = 768 * 1024 * 1024;
    memory.residentBytes = 110_891_008;
    const reads = memory.limitReads;
    assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-1")] })).status, 200);
    await eventually(() => memory.limitReads > reads, "memory rechecked after the push");
    const pool = await health();
    assert.equal(pool.memory.proverBudgetBytes, 0);
    assert.equal(pool.memory.missingBytes, 0);
    assert.ok(pool.problems.every((p) => p.code !== "PROVER_MEMORY_LOW"), JSON.stringify(pool.problems));
    const v1 = (await call("GET", "/v1/health")).body as { problems: { code: string }[] };
    assert.ok(v1.problems.every((p) => p.code !== "PROVER_MEMORY_LOW"), JSON.stringify(v1.problems));
  }));

test("prover.peakMemoryMb is the per-slot figure of the memory check, and the resident size is read on each health read", () =>
  withApp({ prover: { poolSize: 2, peakMemoryMb: 500 } }, async ({ health, memory }) => {
    assert.equal((await health()).memory.proverBudgetBytes, 2 * 500 * 1_000_000);
    memory.residentBytes = 2e8;
    assert.equal((await health()).memory.residentBytes, 2e8, "no push or refresh needed");
  }));

test("an account whose cycle makes no progress for 5 minutes is CYCLE_STALLED, the others are not", () =>
  withApp({}, async ({ app, call, health, clock }) => {
    assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-1")] })).status, 200);
    app.checkStalls();
    assert.ok(!(await health()).accounts.some((a) => a.problems.some((p) => p.code === "CYCLE_STALLED")));
    clock.now += 10 * 60_000;
    app.checkStalls();
    const stalled = (await health()).accounts.find((a) => a.accountId === "bot-1");
    assert.ok(stalled?.problems.some((p) => p.code === "CYCLE_STALLED"), JSON.stringify(stalled));
  }));

test("a /v1 key push makes default's first cycle due at start, a /v2 push stays staggered", () =>
  withApp({}, async ({ base, call, rec, trackerOf }) => {
    const v1 = await fetch(`${base}/v1/dmarket/key`, {
      method: "PUT",
      headers: { authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(KEYS["bot-1"]),
    });
    assert.equal(v1.status, 204);
    assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-2")] })).status, 200);
    const startOf = (id: string) => rec.starts.find((s) => s.handle === trackerOf(id));
    const first = startOf("default");
    assert.ok(first);
    assert.equal(first.startDelayMs, 0);
    assert.equal(first.dueAtStart, first.at);
    const staggered = startOf("bot-2");
    assert.ok(staggered);
    assert.equal(staggered.startDelayMs, 45_000);
    assert.equal(staggered.dueAtStart, staggered.at + 45_000);
  }));

test("shutdown stops every account's tracker, closes the one prover pool and removes the socket", async () => {
  const sockDir = await mkdtemp(join(tmpdir(), "p2p-sdk-app-sock-"));
  const socketPath = join(sockDir, "m.sock");
  try {
    await withApp({ management: { socketPath } }, async ({ app, call, rec }) => {
      assert.equal(statSync(socketPath).mode & 0o777, 0o660);
      assert.equal(await overSocket(socketPath, "/v2/live"), 200);
      assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-1"), keyEntry("bot-2")] })).status, 200);
      await app.close();
      assert.deepEqual(rec.closedPools, rec.pools);
      assert.equal(rec.pools.length, 1);
      for (const tracker of rec.trackers) assert.ok(rec.stopped.includes(tracker.handle), `${String(tracker.label)} stopped`);
      assert.equal(existsSync(socketPath), false);
    });
  } finally {
    await rm(sockDir, { recursive: true, force: true });
  }
});

test("a lost data directory lock stops every account's tracker and the prover pool, then exits 1", async () => {
  const exits: number[] = [];
  await withApp(
    {},
    async ({ call, rec, dataDir, lines }) => {
      assert.equal((await call("POST", "/v2/push", { accounts: [keyEntry("bot-1"), keyEntry("bot-2")] })).status, 200);
      // Another process took the directory over.
      writeFileSync(join(dataDir, "sdk.lock"), `${JSON.stringify({ pid: 4242, host: "usurper", ns: "pid:[1]", nonce: "usurper" })}\n`);
      const end = Date.now() + 5_000;
      while (exits.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(exits, [1]);
      for (const tracker of rec.trackers) assert.ok(rec.stopped.includes(tracker.handle), `${String(tracker.label)} stopped`);
      assert.deepEqual(rec.closedPools, rec.pools);
      assert.ok(lines.some((l) => l.includes("stopping every account")));
      assert.match(readFileSync(join(dataDir, "sdk.lock"), "utf8"), /usurper/, "the new owner's lock stays");
    },
    { lockPlatform: { leaseRefreshMs: 20 }, exit: (code) => void exits.push(code) },
  );
});

test("a 1.x proxy pin with no steam.proxyRequired in the config: default requires a proxy, another account does not", async () => {
  await withApp(
    {},
    async ({ call, rec, dataDir }) => {
      const entries = [{ accountId: "default", dmarketKey: KEYS["bot-1"] }, keyEntry("bot-2")];
      assert.equal((await call("POST", "/v2/push", { accounts: entries })).status, 200);
      const of = (label: string) => rec.trackers.find((t) => t.label === label)?.requireSteamProxy;
      assert.equal(of("default"), true, "default, the 1.x account, stays fail-closed");
      assert.equal(of("bot-2"), false, "a pool account follows steam.proxyRequired");
      assert.equal(existsSync(join(dataDir, "steam-proxy-required")), true, "the file is left as it was");
    },
    { prepare: (dataDir) => writeFile(join(dataDir, "steam-proxy-required"), "") },
  );
});

test("a 1.x proxy pin with steam.proxyRequired set in the config: the config decides for every account and the file goes", async () => {
  for (const proxyRequired of [false, true]) {
    await withApp(
      { steam: { proxyRequired } },
      async ({ call, rec, dataDir, lines }) => {
        assert.equal(existsSync(join(dataDir, "steam-proxy-required")), false, "removed at start, by the SDK");
        assert.ok(lines.some((l) => l.includes("steam-proxy-required from 1.x removed")));
        const entries = [{ accountId: "default", dmarketKey: KEYS["bot-1"] }, keyEntry("bot-2")];
        assert.equal((await call("POST", "/v2/push", { accounts: entries })).status, 200);
        for (const tracker of rec.trackers) assert.equal(tracker.requireSteamProxy, proxyRequired, String(tracker.label));
      },
      { prepare: (dataDir) => writeFile(join(dataDir, "steam-proxy-required"), "") },
    );
  }
});

/** A start of the process over `dataDir` with no DMarket behind it, for a start that is refused. */
async function startBare(
  dataDir: string,
  config: Record<string, unknown>,
  extra: Partial<AppOptions> = {},
  lines: string[] = [],
): Promise<App> {
  const clock = { now: Date.now() };
  return startApp({
    config: parseConfig(
      JSON.stringify({ managementSecret: SECRET, dataDir, listenPort: await freePort(), dmarketBaseUrl: "http://127.0.0.1:9", ...config }),
    ),
    log: new Log((line) => lines.push(line), () => clock.now),
    env: {},
    library: recordingLibrary(clock).library,
    nowMs: () => clock.now,
    memory: { readLimit: () => Promise.resolve(64e9), residentBytes: () => 1e8 },
    ...extra,
  });
}

test("a start the data directory lock refuses leaves the holder's 1.x pin file alone, whatever steam.proxyRequired says", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-app-"));
  const holder = await acquireDataDirLock(dir, new Log(() => undefined));
  try {
    await writeFile(join(dir, "steam-proxy-required"), "");
    for (const proxyRequired of [true, false]) {
      await assert.rejects(startBare(dir, { steam: { proxyRequired } }), (e: Error) => e.name === "StartupError");
      assert.equal(existsSync(join(dir, "steam-proxy-required")), true, `still there with proxyRequired ${String(proxyRequired)}`);
    }
  } finally {
    await holder.release();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lock lost while the process starts ends the start before it listens, with the lock released and no exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-app-"));
  const exits: number[] = [];
  const lines: string[] = [];
  try {
    await assert.rejects(
      startBare(
        dir,
        {},
        {
          exit: (code) => exits.push(code),
          lockPlatform: { leaseRefreshMs: 20 },
          memory: {
            // The start is held here, after the lock is taken: another process replaces the lock meanwhile.
            readLimit: async () => {
              await writeFile(join(dir, "sdk.lock"), `${JSON.stringify({ pid: 4242, host: "usurper", ns: "pid:[1]", nonce: "usurper" })}\n`);
              for (let i = 0; i < 250 && !lines.some((l) => l.includes("lock was lost")); i++) {
                await new Promise((r) => setTimeout(r, 20));
              }
              return 64e9;
            },
            residentBytes: () => 1e8,
          },
        },
        lines,
      ),
      (e: Error) => e.name === "StartupError" && /lock was lost/.test(e.message),
    );
    assert.deepEqual(exits, [], "a start that throws does not exit itself");
    assert.match(readFileSync(join(dir, "sdk.lock"), "utf8"), /usurper/, "the new owner's file stays");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

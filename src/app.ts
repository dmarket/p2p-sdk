import * as tracker from "@dmarket/p2p-tracker-headless";
import type { ProverPoolHandle, ProverPoolState } from "@dmarket/p2p-tracker-headless";

import { AccountFactory, StartScheduler, trackerLibrary, type SellerAccount, type TrackerLibrary } from "./account/account.js";
import { StallWatchdog } from "./account/watchdog.js";
import { AuthGate } from "./api/auth.js";
import { V1Router } from "./api/v1.js";
import { V2Router } from "./api/v2.js";
import { reloadSecrets, type SdkConfig } from "./config.js";
import { PoolHealthComposer, SecurityCounters, heldAccounts } from "./health/pool-health.js";
import { proverBudgetBytes, ProverMemoryCache, SchedulingLag, type ProverMemoryReaders } from "./health/process.js";
import type { Log } from "./log.js";
import { AccountStore, type StoredAccount } from "./pool/accounts.js";
import { PartDigester } from "./pool/digest.js";
import { PoolPush, libraryKeyCheck } from "./pool/push.js";
import { Registry } from "./pool/registry.js";
import { AccountLocks, AccountRemoval } from "./pool/removal.js";
import { ManagementServer } from "./server.js";
import { acquireDataDirLock, settleLegacyProxyPin, startupChecks, StartupError, type LockPlatform } from "./startup-checks.js";
import { sdkVersion } from "./version.js";

/** The library's functions the process uses: an account's, and the process's own pool, guard and version. */
export interface ProcessLibrary extends TrackerLibrary {
  createProverPool: typeof tracker.createProverPool;
  closeProverPool: typeof tracker.closeProverPool;
  proverPoolState: typeof tracker.proverPoolState;
  rateGuardState: typeof tracker.rateGuardState;
  headlessVersion: typeof tracker.headlessVersion;
}

/** The library's own functions. */
export const processLibrary: ProcessLibrary = {
  ...trackerLibrary,
  createProverPool: tracker.createProverPool,
  closeProverPool: tracker.closeProverPool,
  proverPoolState: tracker.proverPoolState,
  rateGuardState: tracker.rateGuardState,
  headlessVersion: tracker.headlessVersion,
};

export interface AppOptions {
  readonly config: SdkConfig;
  readonly log: Log;
  /** The environment the start checks read; this process's by default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The tracker library; the real one by default. */
  readonly library?: ProcessLibrary;
  /** The clock of every account, the health and the watchdog; the system clock by default. */
  readonly nowMs?: () => number;
  /** The draw of the staggered start, uniform in `[0, 1)`; `Math.random` by default. */
  readonly random?: () => number;
  /** What the prover memory check reads; the cgroup limit and this process's resident size by default. */
  readonly memory?: ProverMemoryReaders;
  /** How the data directory lock reads the platform and how often it refreshes its lease; the real ones by default. */
  readonly lockPlatform?: LockPlatform;
  /** Ends the process after the data directory lock was lost and every account stopped; `process.exit` by default. */
  readonly exit?: (code: number) => void;
}

/** The running process: its listeners, its accounts and its one prover pool. */
export interface App {
  /** The TCP port the management API listens on. */
  port(): number;
  /** Re-reads the config file at `path` and hands its Management secrets to the gate; nothing else changes. */
  reloadSecrets(path: string): Promise<void>;
  /** Runs the stall watchdog's check now, as its timer does every 30 s. */
  checkStalls(): void;
  /** Stops accepting requests, stops every account's tracker, closes the prover pool, removes the socket. */
  close(): Promise<void>;
}

/**
 * Builds and starts the process: start checks and the data directory lock, exactly one prover pool, the account
 * store with the push, the removal, the stall watchdog and Pool health composed over it, the `/v1` and `/v2` routes
 * behind one gate, and the listeners. Answers Liveness once it listens, which can be after one wait of about 35 s for
 * the lock of a holder it cannot judge; spawns no prover until a proof is granted a slot; makes no account until a push.
 * Throws `StartupError` for a start it refuses. A lock lost while running (another process took the directory, or its
 * lease could not be refreshed) stops every account and the prover pool, then ends the process with exit code 1.
 */
export async function startApp(options: AppOptions): Promise<App> {
  const { config, log } = options;
  const library = options.library ?? processLibrary;
  const nowMs = options.nowMs ?? Date.now;

  const findings = startupChecks(config, options.env ?? process.env, config.dataDir, log);
  // Until the process can close, a lost lock is only remembered: the start then ends before it listens.
  const starting = { lockLost: false };
  let onLockLost: () => void = () => {
    starting.lockLost = true;
  };
  const lock = await acquireDataDirLock(config.dataDir, log, options.lockPlatform, () => {
    onLockLost();
  });
  // Only now, holding the lock: a process the lock refused leaves the holder's 1.x pin alone.
  const legacyProxyPin = settleLegacyProxyPin(config, config.dataDir, log);

  const proverPool = createPool(config, log, library);
  const registry = new Registry(config.maxAccounts);
  const memory = new ProverMemoryCache(
    proverBudgetBytes(config.prover.enabled, config.prover.poolSize, config.prover.peakMemoryMb),
    options.memory,
  );
  await memory.refresh();
  const lag = new SchedulingLag();
  lag.start();
  const counters = new SecurityCounters(nowMs);
  const watchdog = new StallWatchdog(nowMs);
  watchdog.start();

  const factory = new AccountFactory({
    config,
    log,
    library,
    proverPool,
    nowMs,
    legacyProxyPin,
    scheduler: new StartScheduler({ nowMs, ...(options.random === undefined ? {} : { random: options.random }) }),
  });
  const store = new AccountStore({ create: (id, createOptions) => watched(id, factory.create(id, createOptions), watchdog) });
  const idlePool: ProverPoolState = {
    size: config.prover.poolSize,
    processes: 0,
    running: 0,
    queued: 0,
    notaryBackoffUntilMs: null,
    recentProofDurationMs: null,
    requests: [],
  };
  const composer = new PoolHealthComposer({
    accounts: () => heldAccounts(store),
    poolSizeLimit: config.maxAccounts,
    proofPool: () => (proverPool === undefined ? idlePool : library.proverPoolState(proverPool)),
    memory: () => memory.current(),
    schedulingLagP99Ms: () => lag.p99Ms(),
    rateGuard: () => library.rateGuardState(factory.rateGuard),
    startupFindings: findings,
    security: () => counters.snapshot(),
    nowMs,
    version: sdkVersion(),
    libraryVersion: library.headlessVersion(),
  });

  const locks = new AccountLocks();
  const push = new PoolPush({
    registry,
    digester: new PartDigester(),
    locks,
    accounts: store,
    checkKey: libraryKeyCheck(library, { baseUrl: config.dmarketBaseUrl, rateGuard: factory.rateGuard }),
    checkProverMemory: () => memory.refresh(),
    onAccepted: () => {
      composer.markConfigured();
    },
    onProxyReplaced: () => {
      counters.recordProxyReplacement();
    },
    log,
  });
  const removal = new AccountRemoval({
    registry,
    accounts: store,
    watchdog,
    log,
    locks,
    recordForcedRemoval: () => {
      counters.recordForcedRemoval();
    },
  });

  const gate = new AuthGate({ writeSecrets: config.writeSecrets, readSecrets: config.readSecrets }, () => {
    counters.recordUnauthorized();
  });
  const server = new ManagementServer(log, {
    v2: new V2Router({ gate, pool: composer, push, removal }),
    v1: new V1Router({ gate, pool: composer, push, nowMs }),
  });

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      server.close();
      watchdog.stop();
      lag.stop();
      await Promise.allSettled(store.entries().map(([, account]) => account.stop()));
      if (proverPool !== undefined) await library.closeProverPool(proverPool);
      await lock.release();
    })();
    return closing;
  };

  const exit = options.exit ?? ((code: number) => process.exit(code));
  onLockLost = () => {
    void close().finally(() => {
      exit(1);
    });
  };
  if (starting.lockLost) {
    await close();
    throw new StartupError("the data directory lock was lost while the process was starting: another process may hold it");
  }

  try {
    await server.listen(config.listenHost, config.listenPort);
    if (config.socketPath !== null) await server.listenSocket(config.socketPath);
  } catch (e) {
    await close();
    throw e;
  }

  return {
    port: () => server.boundPort(),
    reloadSecrets: async (path) => {
      await reloadSecrets(path, config, log);
      gate.replaceSecrets(config.writeSecrets, config.readSecrets);
    },
    checkStalls: () => {
      watchdog.check();
    },
    close,
  };
}

/** An account as the store holds it: the stall watchdog watches it from its start; the removal unwatches it. */
function watched(id: string, account: SellerAccount, watchdog: StallWatchdog): StoredAccount {
  return {
    setKey: (publicKey, secretKey, dmarketAccountId) => account.setKey(publicKey, secretKey, dmarketAccountId),
    setSteam: (token, proxy) => account.setSteam(token, proxy),
    setSteamWrites: (enabled) => {
      account.setSteamWrites(enabled);
    },
    start: () => {
      watchdog.watch(
        id,
        () => account.cycleProgress(),
        (stalled) => {
          account.markStalled(stalled);
        },
      );
      account.start();
    },
    stop: () => account.stop(),
    openDeals: () => account.openDeals(),
    identity: () => account.identity(),
    health: () => account.health(),
  };
}

/** The process's one prover pool, or `undefined` when proving is off or the prover's files are not there. */
function createPool(config: SdkConfig, log: Log, library: ProcessLibrary): ProverPoolHandle | undefined {
  const { prover } = config;
  if (!prover.enabled) return undefined;
  try {
    return library.createProverPool({
      size: prover.poolSize,
      notaryUrl: prover.notaryUrl,
      proofsPerChild: prover.proofsPerChild,
      threadCount: prover.threadCount,
      ...(prover.assetsDir === null ? {} : { assetsDir: prover.assetsDir }),
      onProverLine: (stream, line) => {
        log.proverLine(stream, line);
      },
    });
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith("prover files not found")) throw e;
    log.error("prover files not found: no proofs will be made", { assetsDir: prover.assetsDir, reason: e.message });
    return undefined;
  }
}

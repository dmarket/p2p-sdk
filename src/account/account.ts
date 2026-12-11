import { DEFAULT_ACCOUNT } from "./default-account.js";
import * as tracker from "@dmarket/p2p-tracker-headless";
import type {
  ProverPoolHandle,
  RateGuardHandle,
  SteamTokenPushResult,
  TrackerHandle,
  TrackerState,
} from "@dmarket/p2p-tracker-headless";

import type { ManagementActions, PushOutcome, SteamProxy } from "../api.js";
import type { SdkConfig } from "../config.js";
import type { AccountIdentity } from "../health/pool-health.js";
import type { Health, Problem } from "../health/tracker.js";
import { PROBLEMS } from "../health/problems.js";
import type { Log } from "../log.js";
import { isoInstant } from "../time.js";
import { AccountHealth } from "./health.js";
import type { CycleProgress } from "./watchdog.js";

/** The slice of the tracker library a Seller account uses; the tests give a recording fake of it. */
export interface TrackerLibrary {
  createRateGuard: typeof tracker.createRateGuard;
  createHeadlessTracker: typeof tracker.createHeadlessTracker;
  start: (handle: TrackerHandle, options?: { startDelayMs?: number }) => void;
  cycle: typeof tracker.cycle;
  stop: typeof tracker.stop;
  setSteamWrites: (handle: TrackerHandle, enabled: boolean) => void;
  pushTradingApiKey: typeof tracker.pushTradingApiKey;
  pushSteamToken: typeof tracker.pushSteamToken;
  /** Replaces the Steam proxy of a tracker that holds a token, keeping that token. */
  pushSteamProxy: typeof tracker.pushSteamProxy;
  /** Checks a key with DMarket and holds nothing. */
  checkTradingApiKey: typeof tracker.checkTradingApiKey;
  trackerState: typeof tracker.trackerState;
}

/** The library's own functions. */
export const trackerLibrary: TrackerLibrary = {
  createRateGuard: tracker.createRateGuard,
  createHeadlessTracker: tracker.createHeadlessTracker,
  start: tracker.start,
  cycle: tracker.cycle,
  stop: tracker.stop,
  setSteamWrites: tracker.setSteamWrites,
  pushTradingApiKey: tracker.pushTradingApiKey,
  pushSteamToken: tracker.pushSteamToken,
  pushSteamProxy: tracker.pushSteamProxy,
  checkTradingApiKey: tracker.checkTradingApiKey,
  trackerState: tracker.trackerState,
};

/** The window a pushed account's first cycle starts in, and the most first cycles that may start in one second. */
export const START_WINDOW_MS = 90_000;
export const FIRST_CYCLES_PER_SECOND = 20;
const WINDOW_SECONDS = START_WINDOW_MS / 1000;

export interface StartSchedulerOptions {
  /** Uniform in `[0, 1)`; `Math.random` by default. */
  readonly random?: () => number;
  /** The clock, in epoch milliseconds; the system clock by default. */
  readonly nowMs?: () => number;
}

/**
 * The process's staggered start: the delay of each new account's first cycle, drawn uniformly within 0 to 90 s, moved to
 * the next free second where its own already holds 20. A draw that finds the whole window full (more than 1800 draws
 * within it) goes past it: the per-second bound is the one that protects DMarket.
 */
export class StartScheduler {
  readonly #random: () => number;
  readonly #nowMs: () => number;
  readonly #admitted = new Map<number, number>();
  #lastDrawMs = Number.NEGATIVE_INFINITY;

  constructor(options: StartSchedulerOptions = {}) {
    this.#random = options.random ?? Math.random;
    this.#nowMs = options.nowMs ?? Date.now;
  }

  /** The delay in milliseconds of the next account's first cycle. */
  next(): number {
    const now = this.#nowMs();
    // A window that has passed holds no first cycle still to come.
    if (now - this.#lastDrawMs > START_WINDOW_MS) this.#admitted.clear();
    this.#lastDrawMs = now;
    const draw = Math.min(Math.floor(this.#random() * START_WINDOW_MS), START_WINDOW_MS - 1);
    // Buckets are wall-clock seconds, so draws made at different times share a bound.
    const base = Math.floor(now / 1000);
    const target = now + draw;
    const offset = Math.floor(target / 1000) - base;
    const within = target % 1000;
    let second = base + offset;
    for (let step = 1; this.#count(second) >= FIRST_CYCLES_PER_SECOND; step++) {
      // The next seconds of the window, wrapping, and once all are full the seconds past it.
      second = base + (step < WINDOW_SECONDS ? (offset + step) % WINDOW_SECONDS : step);
    }
    this.#admitted.set(second, this.#count(second) + 1);
    return Math.max(0, second * 1000 + within - now);
  }

  #count(second: number): number {
    return this.#admitted.get(second) ?? 0;
  }
}

const HELD: PushOutcome = { type: "held" };
const KEY_LINES = { FIRST: "dmarket key pushed", ROTATED: "dmarket key rotated", REPLACED: "dmarket key replaced" };
/**
 * A malformed proxy: the library rejects it coded `steamProxyInvalidCode()`, and the SDK answers in its own words, as it
 * does the three below, coded `steamProxyLockedCode()`, `steamProxyRequiredCode()` and for a proxy with no token.
 */
const INVALID_PROXY: PushOutcome = {
  type: "invalid",
  error: "INVALID_PROXY",
  reason: "the proxy must be an http://[user:pass@]host:port URL; nothing was held",
};
/** `null`, or the proxy dropped, while the account holds a proxy: it would send Steam calls from this host's address. */
const PROXY_LOCKED: PushOutcome = {
  type: "invalid",
  error: "STEAM_PROXY_LOCKED",
  reason: "this account reaches Steam only through a proxy: it can be replaced with another, not dropped; nothing was held",
};
/** No proxy named, or `null`, while `steam.proxyRequired` is set and none is held. */
const PROXY_REQUIRED: PushOutcome = {
  type: "invalid",
  error: "STEAM_PROXY_REQUIRED",
  reason: "a Steam proxy is required: push the token with its proxy; nothing was held",
};
/** A proxy pushed for an account that holds no token. */
const TOKEN_REQUIRED: PushOutcome = {
  type: "invalid",
  error: "STEAM_TOKEN_REQUIRED",
  reason: "this account holds no Steam token: push a token with the proxy first; nothing was held",
};

/**
 * `http://[user[:pass]@]host:port[/]`, the port spelled out. The host follows the last `@`, as a password may hold a raw
 * one.
 */
const PROXY_AUTHORITY = /^http:\/\/(?:[^/?#]*@)?(?:\[[^\]/?#]*\]|[^:@/?#]+):(\d{1,5})\/?$/i;

/**
 * Whether `proxy` can be an HTTP CONNECT proxy URL as the library takes one: `http`, a host, a port from 1 to 65535,
 * nothing past the port but a `/`. It refuses only what the library refuses too; the library has the last word on the
 * rest.
 */
export function proxyShaped(proxy: string): boolean {
  const port = PROXY_AUTHORITY.exec(proxy)?.[1];
  if (port === undefined || Number(port) < 1 || Number(port) > 65_535) return false;
  try {
    return new URL(proxy).hostname !== "";
  } catch {
    return false;
  }
}

/**
 * The library's refusal of a push for its proxy, in the SDK's words, or `null` for any other error. Each changed
 * nothing. The library's message names the rule, never the value; it is not passed on all the same.
 */
export function steamProxyRefusal(e: unknown): { outcome: PushOutcome; line: string } | null {
  const code = e instanceof Error && "code" in e ? e.code : undefined;
  if (code === tracker.steamProxyInvalidCode()) {
    return { outcome: INVALID_PROXY, line: "steam token with a malformed proxy refused" };
  }
  if (code === tracker.steamProxyLockedCode()) return { outcome: PROXY_LOCKED, line: "steam proxy drop refused" };
  if (code === tracker.steamProxyRequiredCode()) {
    return { outcome: PROXY_REQUIRED, line: "steam token without its proxy refused" };
  }
  return null;
}

export interface AccountFactoryOptions {
  readonly config: SdkConfig;
  readonly log: Log;
  readonly library: TrackerLibrary;
  /** The process's prover pool, the same for every account; none, and no account proves. */
  readonly proverPool?: ProverPoolHandle | undefined;
  /** The staggered start; the process's own by default. */
  readonly scheduler?: StartScheduler;
  /** The clock, in epoch milliseconds, of every account's tracker and health; the system clock by default. */
  readonly nowMs?: () => number;
  /**
   * A 1.x pin file is in `dataDir` and the config does not set `steam.proxyRequired` (`hasLegacyProxyPin`): the account
   * `default` requires a Steam proxy, as 1.x pinned it; every other account follows `steam.proxyRequired`.
   */
  readonly legacyProxyPin?: boolean;
}

export interface CreateAccountOptions {
  /** Skips the staggered start: the first cycle is due at the account's start. */
  readonly startImmediately?: boolean;
}

/** Makes the process's Seller accounts: one rate guard and one prover pool shared by all, a tracker of its own for each. */
export class AccountFactory {
  readonly #options: AccountFactoryOptions;
  readonly #scheduler: StartScheduler;
  /** The process's one edge rate guard, given to every tracker. */
  readonly rateGuard: RateGuardHandle;

  constructor(options: AccountFactoryOptions) {
    this.#options = options;
    const nowMs = options.nowMs ?? Date.now;
    this.#scheduler = options.scheduler ?? new StartScheduler({ nowMs });
    this.rateGuard = options.library.createRateGuard();
  }

  /**
   * A Seller account under `accountId`, its tracker built and not started. Its first cycle comes some 0 to 90 s after it
   * starts, the delay drawn at that moment; with `startImmediately` it comes at once, whatever the id.
   */
  create(accountId: string, options: CreateAccountOptions = {}): SellerAccount {
    const startDelayMs = options.startImmediately === true ? () => 0 : () => this.#scheduler.next();
    return new SellerAccount(accountId, { ...this.#options, rateGuard: this.rateGuard, startDelayMs });
  }
}

interface AccountDeps extends AccountFactoryOptions {
  readonly rateGuard: RateGuardHandle;
  /** The delay of the first cycle, in milliseconds, drawn when the account starts. */
  readonly startDelayMs: () => number;
}

/**
 * One Seller account: the library's headless tracker with its own handle, behind the pushes of the management API. The
 * tracker holds the pushed secrets and runs the loop; this answers the pushes, and feeds health and the log from them and
 * the loop's events. The handle stays private: it is never logged or serialized, and nothing is handed to another
 * account's tracker.
 */
export class SellerAccount implements ManagementActions {
  readonly #id: string;
  readonly #handle: TrackerHandle;
  readonly #library: TrackerLibrary;
  readonly #health: AccountHealth;
  readonly #log: Log;
  readonly #proxyRequired: boolean;
  /** Since when the stall watchdog holds this account's cycle stalled, or `null`. */
  #stalledSinceMs: number | null = null;
  readonly #nowMs: () => number;
  readonly #startDelayMs: () => number;
  /** The tracker's state as of the moment `stop` was asked: the tracker cannot be read once stopped, and reads must still answer. */
  #lastState: TrackerState | null = null;
  /** The Steam pushes in turn: each decides on what the one before it left held. */
  #steamPushes: Promise<unknown> = Promise.resolve();
  /** The public half of the Trading API key the tracker holds, or `null` before one is held. */
  #publicKey: string | null = null;
  #steamWrites: boolean;

  constructor(id: string, deps: AccountDeps) {
    const { config, log, library } = deps;
    const nowMs = deps.nowMs ?? Date.now;
    this.#id = id;
    this.#nowMs = nowMs;
    this.#startDelayMs = deps.startDelayMs;
    this.#library = library;
    this.#log = log;
    this.#proxyRequired = config.steamProxyRequired || (deps.legacyProxyPin === true && id === DEFAULT_ACCOUNT);
    this.#steamWrites = config.steamWrites;
    const health = new AccountHealth(() => this.#state(), nowMs, id);
    this.#health = health;
    this.#handle = library.createHeadlessTracker({
      dataDir: config.dataDir,
      baseUrl: config.dmarketBaseUrl,
      steamWrites: config.steamWrites,
      notaryUrl: config.prover.notaryUrl,
      ...(deps.proverPool === undefined ? {} : { proverPool: deps.proverPool }),
      accountLabel: id,
      rateGuard: deps.rateGuard,
      // The library fails closed without a proxy from the start: no pin file is kept, only this switch.
      requireSteamProxy: this.#proxyRequired,
      // Each callback is wrapped on its own: an error in one is this account's, and neither the tracker's loop nor
      // another account sees it.
      onEvent: (json) => {
        this.#contained("EVENT_HEALTH_FAILED", () => {
          health.onEvent(json);
        });
        this.#contained("EVENT_LOG_FAILED", () => {
          log.event(json);
        });
      },
      onProofOutcome: (outcome) => {
        this.#contained("PROOF_OUTCOME_FAILED", () => {
          health.proofOutcome(outcome);
        });
      },
      nowMs,
    });
  }

  /** Starts the tracker: its first cycle comes after a staggered delay drawn now, and waits for the pushes before it heartbeats. */
  start(): void {
    this.#library.start(this.#handle, { startDelayMs: this.#startDelayMs() });
  }

  /** Runs one cycle now, behind the cycle in flight. */
  cycle(): Promise<void> {
    return this.#library.cycle(this.#handle);
  }

  /** The deals the tracker still holds open, with the deadline the heartbeat gave each, or `null`. */
  openDeals(): { dealId: string; deadline: string | null }[] {
    const state = this.#state();
    return state.trackedDealIds.map((dealId) => ({
      dealId,
      deadline: Object.hasOwn(state.dealDeadlines, dealId) ? isoInstant(state.dealDeadlines[dealId] as number) : null,
    }));
  }

  /**
   * Stops the tracker and ends its proofs. From the call on, reads answer with the state the tracker had at the call. The
   * tracker is stopped even when its state cannot be read: a removal frees the account's identities after this, and a
   * tracker left running would go on beside the same Steam account pushed under another id. The read's error is then
   * the stop's.
   */
  stop(): Promise<void> {
    try {
      this.#lastState ??= this.#library.trackerState(this.#handle);
    } catch (e) {
      return this.#library.stop(this.#handle).then(() => {
        throw e;
      });
    }
    return this.#library.stop(this.#handle);
  }

  /** The tracker's state now, or the one it had when `stop` was asked. */
  #state(): TrackerState {
    return this.#lastState ?? this.#library.trackerState(this.#handle);
  }

  /** Switches Steam writes of the running tracker on or off: no stop, no rebuild. */
  setSteamWrites(enabled: boolean): void {
    this.#library.setSteamWrites(this.#handle, enabled);
    this.#steamWrites = enabled;
    this.#log.info("steam writes switched", { account: this.#id, steamWrites: enabled ? "on" : "off" });
  }

  /** The tracker's cycle timestamps, what the stall watchdog reads; the last ones once the tracker is stopped. */
  cycleProgress(): CycleProgress {
    const { cycleStartedAtMs, lastCycleEndedAtMs, nextCycleDueAtMs } = this.#state();
    return { cycleStartedAtMs, lastCycleEndedAtMs, nextCycleDueAtMs };
  }

  /** The stall watchdog's verdict: `CYCLE_STALLED` is open on this account's health while it is held. */
  markStalled(stalled: boolean): void {
    if (stalled === (this.#stalledSinceMs !== null)) return;
    this.#stalledSinceMs = stalled ? this.#nowMs() : null;
    if (stalled) this.#log.accountError(this.#id, "CYCLE_STALLED", "cycle stalled: no progress for 5 minutes");
  }

  /** Who the account is: its key's public half, its Steam account and whether it writes to Steam. Never a secret, token or proxy. */
  identity(): AccountIdentity {
    const state = this.#state();
    return {
      publicKey: this.#publicKey,
      steamId: state.steamTokenSteamId ?? state.linkedSteamId,
      steamWrites: this.#steamWrites,
    };
  }

  health(): Health {
    const health = this.#health.snapshot();
    if (this.#stalledSinceMs === null) return health;
    const stalled: Problem = {
      code: "CYCLE_STALLED",
      severity: PROBLEMS.CYCLE_STALLED,
      since: isoInstant(this.#stalledSinceMs),
      message: "the account's cycle has made no progress for 5 minutes",
      affectedDeals: [],
    };
    return { ...health, status: health.status === "down" ? "down" : "degraded", problems: [...health.problems, stalled] };
  }

  /** Runs one of this account's callbacks: an error is logged against the account (class and code only), not thrown. */
  #contained(failure: string, run: () => void): void {
    try {
      run();
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : failure;
      const errorClass = e instanceof Error ? e.name : typeof e;
      this.#log.accountError(this.#id, code, "account callback failed", { errorClass });
    }
  }

  /** The 1.x management API's key push, answered by this account. */
  putDmarketKey(publicKey: string, secretKey: string): Promise<PushOutcome> {
    return this.setKey(publicKey, secretKey);
  }

  /** The 1.x management API's token push, answered by this account. */
  putSteamToken(accessToken: string, proxy?: SteamProxy): Promise<PushOutcome> {
    return this.setSteam(accessToken, proxy);
  }

  /** `dmarketAccountId` is given when the key was checked with DMarket already: it is then not checked again. */
  async setKey(publicKey: string, secretKey: string, dmarketAccountId?: string): Promise<PushOutcome> {
    const push = await this.#library.pushTradingApiKey(
      this.#handle,
      publicKey,
      secretKey,
      dmarketAccountId === undefined ? undefined : { checked: { dmarketAccountId } },
    );
    this.#health.tradingApiKeyPushed(push);
    switch (push.type) {
      case "invalid":
        this.#log.warn("dmarket key refused", { account: this.#id, reason: push.reason });
        return { type: "invalid", error: "INVALID_KEY", reason: push.reason };
      case "held":
        this.#publicKey = push.publicKey;
        if (push.change !== "SAME") this.#log.info(KEY_LINES[push.change], { account: this.#id, publicKey: push.publicKey });
        return HELD;
      case "accountChanged": {
        const theirs = push.keyLinkedSteamId === null ? "no Steam account" : `Steam account ${push.keyLinkedSteamId}`;
        this.#log.warn("dmarket key for another account refused", {
          account: this.#id,
          publicKey: push.publicKey,
          heldPublicKey: push.heldPublicKey,
          linkedSteamId: push.linkedSteamId,
          keyLinkedSteamId: push.keyLinkedSteamId,
        });
        return {
          type: "conflict",
          error: "DMARKET_KEY_ACCOUNT_CHANGED",
          reason:
            `the key's account links ${theirs}, not ${push.linkedSteamId}; the held key stays: ` +
            "the account id already holds another account, which must be removed first",
        };
      }
      case "unverified": {
        this.#log.warn("dmarket key unchecked", { account: this.#id, publicKey: push.publicKey, reason: push.reason });
        const error = this.#library.trackerState(this.#handle).clockSkewed ? "CLOCK_SKEW" : "DMARKET_UNREACHABLE";
        return { type: "unavailable", error, reason: `the key could not be checked: ${push.reason}; the held key stays` };
      }
    }
  }

  /**
   * The Steam part, in turn with the pushes before it: a token renewed keeps the proxy held, a proxy replaced keeps the
   * token held, and a refusal changes neither. `proxy` absent keeps the proxy, a URL replaces it, `null` asks for none.
   */
  setSteam(token?: string, proxy?: SteamProxy): Promise<PushOutcome> {
    const push = this.#steamPushes.then(() => this.#setSteam(token, proxy));
    this.#steamPushes = push.catch(() => undefined);
    return push;
  }

  async #setSteam(token: string | undefined, proxy: SteamProxy): Promise<PushOutcome> {
    const state = this.#library.trackerState(this.#handle);
    const refusal = this.#refusal(token !== undefined || state.steamTokenSteamId !== null, state.steamProxy === "set", proxy);
    if (refusal !== null) {
      this.#log.warn(refusal.line, { account: this.#id });
      return refusal.outcome;
    }
    if (token === undefined && (proxy === undefined || proxy === null)) return HELD;
    return this.#pushSteamToken(token, proxy);
  }

  /** What the SDK refuses before the library is asked, or `null`. Nothing refused here reaches the library. */
  #refusal(
    tokenHeld: boolean,
    proxyHeld: boolean,
    proxy: SteamProxy,
  ): { outcome: PushOutcome; line: string } | null {
    if (!tokenHeld) {
      return proxy === undefined ? null : { outcome: TOKEN_REQUIRED, line: "steam proxy without a token refused" };
    }
    if (proxy === null) {
      if (proxyHeld) return { outcome: PROXY_LOCKED, line: "steam proxy drop refused" };
      if (this.#proxyRequired) return { outcome: PROXY_REQUIRED, line: "steam token without its proxy refused" };
    }
    if (proxy === undefined && !proxyHeld && this.#proxyRequired) {
      return { outcome: PROXY_REQUIRED, line: "steam token without its proxy refused" };
    }
    if (typeof proxy === "string" && !proxyShaped(proxy)) {
      return { outcome: INVALID_PROXY, line: "steam token with a malformed proxy refused" };
    }
    return null;
  }

  async #pushSteamToken(token: string | undefined, proxy: SteamProxy): Promise<PushOutcome> {
    let push: SteamTokenPushResult;
    try {
      push =
        token === undefined
          ? await this.#library.pushSteamProxy(this.#handle, proxy as string)
          : await this.#library.pushSteamToken(this.#handle, token, proxy === undefined ? undefined : { proxy });
    } catch (e) {
      // Only the library's refusal of the proxy itself is the push's fault; a stopped tracker or anything else is not.
      const refused = steamProxyRefusal(e);
      if (refused === null) throw e;
      this.#log.warn(refused.line, { account: this.#id });
      return refused.outcome;
    }
    this.#health.steamTokenPushed(push);
    switch (push.type) {
      case "invalid":
        this.#log.warn("steam token refused", { account: this.#id, reason: push.reason });
        return { type: "invalid", error: "INVALID_TOKEN", reason: push.reason };
      case "held":
        this.#log.info("steam token held", {
          account: this.#id,
          steamId: push.steamId,
          expiresAt: isoInstant(push.expiresAtMs),
          // What the push did with the proxy, never the proxy: `unchanged` keeps whatever was held.
          proxy: proxy === undefined ? "unchanged" : proxy === null ? "none" : "set",
        });
        return HELD;
      case "wrongAccount": {
        const expected = push.linkedSteamId ?? "the account of the token already held";
        this.#log.warn("steam token for another account refused", { account: this.#id, tokenSteamId: push.tokenSteamId, expected });
        return {
          type: "conflict",
          error: "STEAM_WRONG_ACCOUNT",
          reason: `the token is for ${push.tokenSteamId}, not ${expected}`,
        };
      }
    }
  }
}

import {
  createHeadlessTracker,
  cycle,
  pushSteamToken,
  pushTradingApiKey,
  start,
  steamProxyInvalidCode,
  steamProxyLockedCode,
  steamProxyRequiredCode,
  stop,
  trackerState,
  type ProverOptions,
  type SteamTokenPushResult,
  type TrackerHandle,
} from "@dmarket/p2p-tracker-headless";

import type { ManagementActions, PushOutcome, SteamProxy } from "./api.js";
import type { ProverConfig, SdkConfig } from "./config.js";
import { HealthTracker, type Health } from "./health/tracker.js";
import type { Log } from "./log.js";
import { proxyPinned, proxyPinPath, removeProxyPin, writeProxyPin } from "./proxy-pin.js";
import { isoInstant } from "./time.js";

export interface RuntimeOptions {
  /** With it the tracker proves, each proof in a prover process of its own. */
  readonly prover?: ProverOptions;
  /** The clock, in epoch milliseconds; the system clock by default. */
  readonly nowMs?: () => number;
}

const HELD: PushOutcome = { type: "held" };
const KEY_LINES = { FIRST: "dmarket key pushed", ROTATED: "dmarket key rotated", REPLACED: "dmarket key replaced" };
/**
 * A malformed proxy: the library rejects it coded `steamProxyInvalidCode()`, and the SDK answers in its own words, as it
 * does the two below, coded `steamProxyLockedCode()` and `steamProxyRequiredCode()`.
 */
const INVALID_PROXY: PushOutcome = {
  type: "invalid",
  error: "INVALID_PROXY",
  reason: "the proxy must be an http://[user:pass@]host:port URL; nothing was held",
};
/** `null` while the account is pinned to a proxy: it would send Steam calls from this host's address. */
const PROXY_LOCKED: PushOutcome = {
  type: "invalid",
  error: "STEAM_PROXY_LOCKED",
  reason: "this account reaches Steam only through a proxy: it can be replaced with another, not dropped; nothing was held",
};
/** No proxy named while the account is pinned and none is held since start, as after a restart. */
const PROXY_REQUIRED: PushOutcome = {
  type: "invalid",
  error: "STEAM_PROXY_REQUIRED",
  reason:
    "this account reaches Steam only through a proxy, and none is held since start: push the token with its proxy; " +
    "nothing was held",
};
/** The pin could not be written: a restart would forget the proxy, so it is not handed on. */
const PIN_FAILED: PushOutcome = {
  type: "unavailable",
  error: "STEAM_PROXY_PIN_FAILED",
  reason: "the account's proxy pin could not be written to dataDir; nothing was held",
};
const MIB = 1024 * 1024;

/**
 * `http://[user[:pass]@]host:port[/]`, the port spelled out. The host follows the last `@`, as a password may hold a raw
 * one.
 */
const PROXY_AUTHORITY = /^http:\/\/(?:[^/?#]*@)?(?:\[[^\]/?#]*\]|[^:@/?#]+):(\d{1,5})\/?$/i;

/**
 * Whether `proxy` can be an HTTP CONNECT proxy URL as the library takes one: `http`, a host, a port from 1 to 65535,
 * nothing past the port but a `/`. Checked before the pin is written, so a malformed proxy answers as malformed whatever
 * the state of `dataDir`. It refuses only what the library refuses too; the library has the last word on the rest.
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
 * The library's refusal of a push for its proxy, in the SDK's words, or `null` for any other error. A malformed proxy,
 * and the library's own pin should a push get past the SDK's: each changed nothing. The library's message names the
 * rule, never the value; it is not passed on all the same.
 */
export function steamProxyRefusal(e: unknown): { outcome: PushOutcome; line: string } | null {
  const code = e instanceof Error && "code" in e ? e.code : undefined;
  if (code === steamProxyInvalidCode()) return { outcome: INVALID_PROXY, line: "steam token with a malformed proxy refused" };
  if (code === steamProxyLockedCode()) return { outcome: PROXY_LOCKED, line: "steam proxy drop refused" };
  if (code === steamProxyRequiredCode()) return { outcome: PROXY_REQUIRED, line: "steam token without its proxy refused" };
  return null;
}

/**
 * The tracker's `prover` option from the config's `prover`: none when proving is off, and the library's own prover
 * files unless `assetsDir` names others. The notary is the tracker's `notaryUrl`, which the runtime sets from it.
 */
export function proverOptions(prover: ProverConfig): ProverOptions | undefined {
  if (!prover.enabled) return undefined;
  return {
    maxConcurrency: prover.maxConcurrency,
    proofsPerChild: prover.proofsPerChild,
    threadCount: prover.threadCount,
    ...(prover.assetsDir === null ? {} : { assetsDir: prover.assetsDir }),
  };
}

/**
 * The SDK: the library's headless tracker behind the management API. The tracker holds the pushed secrets and runs
 * the loop; this answers the API's pushes, and feeds health and the log from the pushes and the loop's events. The
 * tracker's handle stays private: it is never logged or serialized.
 */
export class SdkRuntime implements ManagementActions {
  readonly #handle: TrackerHandle;
  readonly #health: HealthTracker;
  readonly #log: Log;
  readonly #peakMemoryBytes: number;
  readonly #dataDir: string;
  /**
   * Pinned at start by the marker or the switch: the SDK's own record, kept beside the library's so that its refusals
   * do not hang on the library having taken `requireSteamProxy`.
   */
  readonly #pinnedAtStart: boolean;
  /** The Steam pushes in turn: each decides on what the one before it left held. */
  #steamPushes: Promise<unknown> = Promise.resolve();

  constructor(config: SdkConfig, log: Log, options: RuntimeOptions = {}) {
    const nowMs = options.nowMs ?? Date.now;
    const health = new HealthTracker(nowMs);
    this.#health = health;
    this.#log = log;
    this.#peakMemoryBytes = config.prover.peakMemoryMb * MIB;
    this.#dataDir = config.dataDir;
    // The library's pin lasts as long as the process; the marker and the switch carry it across restarts.
    const pinnedBy = config.steamProxyRequired ? "config" : proxyPinned(config.dataDir) ? "dataDir" : null;
    if (pinnedBy !== null) log.info("steam proxy required", { by: pinnedBy });
    this.#pinnedAtStart = pinnedBy !== null;
    this.#handle = createHeadlessTracker({
      dataDir: config.dataDir,
      baseUrl: config.dmarketBaseUrl,
      steamWrites: config.steamWrites,
      notaryUrl: config.prover.notaryUrl,
      // Pinned from start: the library itself then refuses a token without a proxy, and sends no Steam call and starts
      // no proof while none is held.
      requireSteamProxy: pinnedBy !== null,
      ...(options.prover === undefined ? {} : { prover: options.prover }),
      onEvent: (json) => {
        health.onEvent(json);
        log.event(json);
      },
      onProofOutcome: (outcome) => {
        health.proofOutcome(outcome);
      },
      onProverLine: (stream, line) => {
        log.proverLine(stream, line);
      },
      nowMs,
    });
  }

  /** Starts the tracker, which waits for the bot's pushes before it heartbeats. */
  start(): void {
    start(this.#handle);
  }

  /** Runs one cycle now, behind the cycle in flight. */
  cycle(): Promise<void> {
    return cycle(this.#handle);
  }

  /** Stops the tracker and ends every prover process. */
  stop(): Promise<void> {
    return stop(this.#handle);
  }

  /** At start: the container's memory limit leaves less than one proof's peak beside the SDK. */
  proverMemoryLow(limitBytes: number, usedBytes: number): void {
    this.#health.proverMemoryLow(limitBytes, usedBytes, this.#peakMemoryBytes);
    this.#log.warn("prover memory low", { limitBytes: String(limitBytes), usedBytes: String(usedBytes) });
  }

  async putDmarketKey(publicKey: string, secretKey: string): Promise<PushOutcome> {
    const push = await pushTradingApiKey(this.#handle, publicKey, secretKey);
    this.#health.tradingApiKeyPushed(push);
    switch (push.type) {
      case "invalid":
        this.#log.warn("dmarket key refused", { reason: push.reason });
        return { type: "invalid", error: "INVALID_KEY", reason: push.reason };
      case "held":
        if (push.change !== "SAME") this.#log.info(KEY_LINES[push.change], { publicKey: push.publicKey });
        return HELD;
      case "accountChanged": {
        const theirs = push.keyLinkedSteamId === null ? "no Steam account" : `Steam account ${push.keyLinkedSteamId}`;
        this.#log.warn("dmarket key for another account refused", {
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
            "switching accounts takes a restart",
        };
      }
      case "unverified": {
        this.#log.warn("dmarket key unchecked", { publicKey: push.publicKey, reason: push.reason });
        const error = trackerState(this.#handle).clockSkewed ? "CLOCK_SKEW" : "DMARKET_UNREACHABLE";
        return { type: "unavailable", error, reason: `the key could not be checked: ${push.reason}; the held key stays` };
      }
    }
  }

  /**
   * Pushes the token, in turn with the pushes before it. Once the account is pinned to a proxy, `null` is refused, and
   * so is a token with no proxy while none is held: neither reaches the library, where it would send Steam calls from
   * this host's address. The first proxy held pins the account across restarts, by a file in `dataDir`.
   */
  putSteamToken(accessToken: string, proxy?: SteamProxy): Promise<PushOutcome> {
    const push = this.#steamPushes.then(() => this.#putSteamToken(accessToken, proxy));
    this.#steamPushes = push.catch(() => undefined);
    return push;
  }

  /**
   * Whether the library holds a Steam proxy now, and whether the account is pinned to one: since start, or since the
   * library first held one. Never the proxy.
   */
  #steamProxy(): { held: boolean; pinned: boolean } {
    const state = trackerState(this.#handle);
    const held = state.steamProxy === "set";
    return { held, pinned: this.#pinnedAtStart || held || state.steamProxyRequired };
  }

  async #putSteamToken(accessToken: string, proxy: SteamProxy): Promise<PushOutcome> {
    // Refused here before the library refuses them too: neither reaches it.
    const before = this.#steamProxy();
    if (proxy === null && before.pinned) {
      this.#log.warn("steam proxy drop refused");
      return PROXY_LOCKED;
    }
    if (proxy === undefined && before.pinned && !before.held) {
      this.#log.warn("steam token without its proxy refused");
      return PROXY_REQUIRED;
    }
    if (typeof proxy === "string" && !proxyShaped(proxy)) {
      this.#log.warn("steam token with a malformed proxy refused");
      return INVALID_PROXY;
    }
    // The pin goes down before the proxy goes on: a crash in between leaves the account pinned, never bare.
    let pinWritten = false;
    if (typeof proxy === "string") {
      try {
        pinWritten = await writeProxyPin(this.#dataDir);
      } catch (e) {
        this.#log.error("steam proxy pin not written", { path: proxyPinPath(this.#dataDir), code: errorCode(e) });
        return PIN_FAILED;
      }
    }
    const library = { heldProxy: false };
    try {
      return await this.#pushSteamToken(accessToken, proxy, library);
    } finally {
      // Decided on what the library holds, not on whether the rest of the push went through: a pin this push wrote
      // stays once any proxy is held, and goes when none is. A pin this push did not write always stays.
      if (pinWritten && (library.heldProxy || this.#proxyHeldNow())) {
        this.#log.info("steam proxy pinned", { path: proxyPinPath(this.#dataDir) });
      } else if (pinWritten) {
        await removeProxyPin(this.#dataDir).catch((e: unknown) => {
          this.#log.warn("steam proxy pin not removed: the account stays pinned", {
            path: proxyPinPath(this.#dataDir),
            code: errorCode(e),
          });
        });
      }
    }
  }

  /** Whether the library holds a proxy now; a stopped tracker holds none. */
  #proxyHeldNow(): boolean {
    try {
      return trackerState(this.#handle).steamProxy === "set";
    } catch {
      return false;
    }
  }

  /** `library.heldProxy` is set the moment the library answers that it holds this push's proxy. */
  async #pushSteamToken(
    accessToken: string,
    proxy: SteamProxy,
    library: { heldProxy: boolean },
  ): Promise<PushOutcome> {
    let push: SteamTokenPushResult;
    try {
      push = await pushSteamToken(this.#handle, accessToken, proxy === undefined ? undefined : { proxy });
    } catch (e) {
      // Only the library's refusal of the proxy itself is the push's fault; a stopped tracker or anything else is not.
      // Its message names the rule, never the value; it is not passed on all the same.
      const refused = steamProxyRefusal(e);
      if (refused === null) throw e;
      this.#log.warn(refused.line);
      return refused.outcome;
    }
    this.#health.steamTokenPushed(push);
    switch (push.type) {
      case "invalid":
        this.#log.warn("steam token refused", { reason: push.reason });
        return { type: "invalid", error: "INVALID_TOKEN", reason: push.reason };
      case "held":
        if (typeof proxy === "string") library.heldProxy = true;
        this.#log.info("steam token held", {
          steamId: push.steamId,
          expiresAt: isoInstant(push.expiresAtMs),
          // What the push did with the proxy, never the proxy: `unchanged` keeps whatever was held.
          proxy: proxy === undefined ? "unchanged" : proxy === null ? "none" : "set",
        });
        return HELD;
      case "wrongAccount": {
        const expected = push.linkedSteamId ?? "the account of the token already held";
        this.#log.warn("steam token for another account refused", { tokenSteamId: push.tokenSteamId, expected });
        return {
          type: "conflict",
          error: "STEAM_WRONG_ACCOUNT",
          reason: `the token is for ${push.tokenSteamId}, not ${expected}`,
        };
      }
    }
  }

  health(): Health {
    return this.#health.snapshot(trackerState(this.#handle));
  }
}

/** A file system error's code (`EACCES`, `ENOSPC`, …): never a path or a value. */
function errorCode(e: unknown): string | null {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : null;
}

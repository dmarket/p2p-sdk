import { DEFAULT_ACCOUNT } from "../account/default-account.js";
import {
  directiveActions,
  failedCancelKinds,
  headlessVersion,
  reasons,
  type ProofFailure,
  type ProofOutcome,
  type SteamTokenPushResult,
  type TrackedDealRef,
  type TradingApiKeyPushResult,
  type TrackerState,
} from "@dmarket/p2p-tracker-headless";

import { isoInstant } from "../time.js";
import { sdkVersion } from "../version.js";
import { PROBLEMS, problemFor, SEVERITY_RANK, type ProblemCode, type Severity } from "./problems.js";

/**
 * A deal a problem holds up, with the time it lapses when the SDK knows it. A deal id is reused when a buyer buys the
 * same offer again: `steamOfferId` and `transactionId` say which attempt the problem is about, `null` when unknown.
 * `transactionId` is the record DMarket tracked for the attempt when the problem's event came, or tracks now.
 * `deadline` is the tracked attempt's only.
 */
export type AffectedDeal = Attempt & { readonly deadline: string | null };

/**
 * One attempt of a deal that a problem is about: its id, the Steam offer its event named, and the deal record DMarket
 * tracked for it when the event came. Either is `null` when unknown: an event that named no offer (a create, or a
 * refused write), or a deal DMarket did not track then.
 */
type Attempt = Pick<TrackedDealRef, "dealId" | "steamOfferId" | "transactionId">;

/**
 * The key of an attempt: its deal and offer when the offer is known, which stays the same for the attempt's whole life;
 * the record tells apart only the attempts known by their deal id alone.
 */
const attemptKey = (attempt: Attempt): string =>
  JSON.stringify(
    attempt.steamOfferId === null
      ? [attempt.dealId, null, attempt.transactionId]
      : [attempt.dealId, attempt.steamOfferId],
  );

/** Deals named by id alone, as attempts. */
const byIds = (ids: Iterable<string>): Attempt[] =>
  [...ids].map((dealId) => ({ dealId, steamOfferId: null, transactionId: null }));

/** Whether `seen` may be about `held`'s attempt: the same deal, and no offer or record both know that differs. */
const mayBeSameAttempt = (held: Attempt, seen: Attempt): boolean =>
  held.dealId === seen.dealId &&
  !(held.steamOfferId !== null && seen.steamOfferId !== null && held.steamOfferId !== seen.steamOfferId) &&
  !(held.transactionId !== null && seen.transactionId !== null && held.transactionId !== seen.transactionId);

/**
 * Whether `seen` is known to be `held`'s attempt: the same offer or the same record. An entry that knows neither is
 * taken for whichever attempt of its deal there is: a problem whose event named no offer, of a deal DMarket did not
 * track then, is shown under the attempt it tracks now.
 */
const isAttemptOf = (held: Attempt, seen: Attempt): boolean =>
  mayBeSameAttempt(held, seen) &&
  (isIdAlone(held) ||
    (held.steamOfferId !== null && held.steamOfferId === seen.steamOfferId) ||
    (held.transactionId !== null && held.transactionId === seen.transactionId));

/** Whether an attempt is named by its deal id alone, with neither its offer nor its record. */
const isIdAlone = (attempt: Attempt): boolean => attempt.steamOfferId === null && attempt.transactionId === null;

/**
 * Where `seen` goes in a map of problems kept per attempt, and the attempt to keep: the entry it already has, with the
 * record kept once learned. An attempt known by its deal alone keeps one entry while its record is unknown at one event
 * and known at another: a `null` record joins the deal's one offer-less entry, and a record learned moves that entry
 * under it.
 */
function remember<V extends { readonly attempt: Attempt }>(
  map: Map<string, V>,
  seen: Attempt,
): { key: string; attempt: Attempt; held: V | undefined } {
  let held = map.get(attemptKey(seen));
  if (held === undefined && seen.steamOfferId === null) {
    const offerless = [...map].filter(
      ([, it]) =>
        it.attempt.dealId === seen.dealId &&
        it.attempt.steamOfferId === null &&
        (seen.transactionId === null || it.attempt.transactionId === null),
    );
    const only = offerless.length === 1 ? offerless[0] : undefined;
    if (only !== undefined) {
      held = only[1];
      map.delete(only[0]);
    }
  }
  const attempt = { ...seen, transactionId: seen.transactionId ?? held?.attempt.transactionId ?? null };
  return { key: attemptKey(attempt), attempt, held };
}

/** The attempts of a map of problems that outlive their deal. */
const attemptsIn = (entries: ReadonlyMap<string, { readonly attempt: Attempt }>): Attempt[] =>
  [...entries.values()].map((it) => it.attempt);

export interface Problem {
  readonly code: ProblemCode;
  readonly severity: Severity;
  readonly since: string;
  readonly message: string;
  readonly affectedDeals: readonly AffectedDeal[];
}

/**
 * The answer of `GET /v1/health`. `status` is the worst severity among the open problems: `down`, `degraded`, or `ok`
 * with none or with `info` ones only. `steamProxy` is whether a Steam proxy is held, never which. `version` is the SDK's;
 * `libraryVersion` is the tracker library's, the one DMarket compares with its minimum. Carries no secret and no part
 * of one.
 */
export interface Health {
  readonly status: "ok" | "degraded" | "down";
  readonly problems: readonly Problem[];
  readonly steamTokenExpiresAt: string | null;
  readonly steamProxy: "set" | "none";
  readonly lastHeartbeatAt: string | null;
  readonly version: string;
  readonly libraryVersion: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;
const FAILED = "FAILED";
const HTTP_STATUS = /HTTP (\d{3})/;
const EXPIRING_WITHIN = 4 * HOUR;
const HEARTBEAT_STALE_AFTER = 5 * MINUTE;
/** Steam lets an unanswered offer lapse after 14 days, and DMarket keeps issuing its cancel as long. */
const CANCEL_OFFER_LIFETIME = 14 * DAY;
/**
 * DMarket re-issues an unfinished cancel about every 30 minutes, and a device sees it at its next heartbeat: past 35
 * minutes an issue is overdue. A failed directive of a deal no longer tracked lapses after as long without a lease.
 */
const CANCEL_REISSUED_WITHIN = 35 * MINUTE;
/** A trade made after its cancel is named for a day; the `warn` log line is its lasting record. */
const ACCEPTED_AFTER_CANCEL_SHOWN = DAY;

type Event = Readonly<Record<string, unknown>>;

/**
 * Turns the tracker's events, push results, proof outcomes and state into `Health`.
 *
 * Event-derived problems last as long as their cause: a heartbeat that round-trips clears the DMarket and account
 * problems, a cycle with no failed Steam read clears the read problem, and a per-deal failure clears when the same
 * deal's next attempt succeeds, when its offer turns out to be gone already, or once DMarket has stopped asking for it.
 * Each open problem keeps the time it was first seen in `since`.
 *
 * State is in memory only. Driven from Node's one event loop, so it needs no lock.
 */
export class HealthTracker {
  private lastHeartbeatAt: number | null = null;
  private dmarketAuthFailed = false;
  /** [linked, token] Steam ids. */
  private wrongAccount: [string | null, string] | null = null;
  private refusedPush: [string | null, string] | null = null;
  /** [linked, the key's linked] Steam ids. */
  private refusedKey: [string, string | null] | null = null;
  private steamRead: [ProblemCode, string] | null = null;
  /** The Steam proxy was last seen down: the reads that failed meanwhile were the proxy's, and go when it is back. */
  private proxyWasDown = false;
  private readFailedThisCycle = false;
  private readonly throttledDeals = new Set<string>();
  private throttledThisCycle = false;
  private readonly tokenHeldDeals = new Set<string>();
  private tokenHeldThisCycle = false;
  /** The deals whose creates or cancels waited for the Steam proxy since it last went down. */
  private readonly proxyHeldDeals = new Set<string>();
  /**
   * Each `cancel_offer` leased while no token was usable and not run since, by attempt: when it was first and last
   * issued. Keyed by the attempt, so a cancel of an earlier attempt is not merged with a later one of the same deal
   * id.
   */
  private readonly cancelsAwaitingToken = new Map<string, { attempt: Attempt; first: number; last: number }>();
  /** The deals `create_offer`s leased while writes are off named in the last two heartbeats. */
  private createsLeasedWhileDisabled = new Set<string>();
  private createsLeasedBefore = new Set<string>();
  /** Each `cancel_offer` leased while writes are off: when a heartbeat last carried it. */
  private readonly cancelsLeasedWhileDisabled = new Map<string, number>();
  /** Each attempt whose cancelled offer Steam shows traded, by attempt: when it was last seen so. */
  private readonly acceptedAfterCancel = new Map<string, { attempt: Attempt; seenAt: number }>();
  /**
   * Each attempt's last failed directive, by its key ([attemptKey]: deal and offer, or deal and record for a create
   * that made no offer): what failed, and when a directive was last leased for that attempt.
   */
  private readonly directiveFailures = new Map<string, { attempt: Attempt; message: string; leasedAt: number }>();
  private readonly proofFailures = new Map<string, string>();
  /** Each decisive transition whose proof is due with no prover, keyed by deal and axis: the deal. */
  private readonly proofsWithoutProver = new Map<string, string>();
  private readonly proverFailures = new Map<string, ProofFailure>();
  private readonly classifiedProofs = new Set<string>();
  /** The deals of the last snapshot by deal id, with their offer and record: an event's attempt is read from them. */
  private trackedByDeal = new Map<string, readonly TrackedDealRef[]>();
  private proverMemory: string | null = null;
  private cycleFailed = false;
  private readonly since = new Map<ProblemCode, number>();

  constructor(
    private readonly nowMs: () => number = Date.now,
    private readonly version: string = sdkVersion(),
    private readonly libraryVersion: string = headlessVersion(),
    /** The account's id: `default`, the 1.x account, is told the `/v1` routes in a problem's hint; any other `/v2`'s. */
    private readonly accountId: string = DEFAULT_ACCOUNT,
  ) {}

  /**
   * Where a part of this account is pushed, for a problem's hint: the 1.x route for `default`, the pool's otherwise.
   * Every hint that names a route goes through here, so a pool account is never sent to `/v1`, which reaches `default`.
   * `steamRoute` is the 1.x route without its body for `default`, for a hint that says nothing of the proxy; a pool
   * account's route always names its body.
   */
  private pushHint(part: "dmarketKey" | "steam" | "steamRoute"): string {
    if (this.accountId === DEFAULT_ACCOUNT) {
      if (part === "dmarketKey") return "PUT /v1/dmarket/key";
      return part === "steam" ? "PUT /v1/steam/session {accessToken, proxy}" : "PUT /v1/steam/session";
    }
    return part === "dmarketKey"
      ? `PATCH /v2/accounts/${this.accountId} {dmarketKey}`
      : `PATCH /v2/accounts/${this.accountId} {steam: {accessToken, proxy}}`;
  }

  /** One of the tracker's events, the JSON string `onEvent` gives. */
  onEvent(json: string): void {
    const event = JSON.parse(json) as Event;
    const now = this.nowMs();
    const deal = text(event.dealId);
    if (deal !== null && LEASING_EVENTS.has(String(event.event))) {
      // Only the attempt the lease is known to be for: a new attempt's leases keep no earlier one's failure open.
      const leased = this.attemptOf(deal, event);
      for (const failure of this.directiveFailures.values()) {
        if (isAttemptOf(failure.attempt, leased)) failure.leasedAt = now;
      }
    }
    switch (event.event) {
      case "CycleStarted":
        this.readFailedThisCycle = false;
        this.throttledThisCycle = false;
        this.tokenHeldThisCycle = false;
        break;
      case "HeartbeatSent":
        this.lastHeartbeatAt = now;
        this.dmarketAuthFailed = false;
        this.wrongAccount = null;
        this.createsLeasedBefore = this.createsLeasedWhileDisabled;
        this.createsLeasedWhileDisabled = new Set();
        break;
      case "DirectiveDropped": {
        if (deal === null) break;
        const cancel = event.kind === directiveActions().cancelOffer;
        if (event.reason === reasons().offerWritesDisabled) {
          if (cancel) this.cancelsLeasedWhileDisabled.set(deal, now);
          else this.createsLeasedWhileDisabled.add(deal);
        } else if (event.reason === reasons().steamSessionMissing && cancel) {
          // One attempt is one entry for its whole life: a record learned once is kept after its deal leaves tracking.
          const { key, attempt, held } = remember(this.cancelsAwaitingToken, this.attemptOf(deal, event));
          this.cancelsAwaitingToken.set(key, { attempt, first: held?.first ?? now, last: now });
        }
        break;
      }
      case "ReLoginNeeded":
        if (event.axis === "marketplace") this.dmarketAuthFailed = true;
        break;
      case "LinkedSteamIdMismatch":
        this.wrongAccount = [text(event.linkedSteamId), String(event.tokenSteamId)];
        break;
      // The tracker's state says whether the proxy is down; this ends what the outage left behind.
      case "SteamProxyUnreachable":
        this.proxyWasDown = true;
        break;
      case "SteamProxyRecovered":
        this.proxyBack();
        break;
      case "SteamReadFailed": {
        const reason = text(event.reason);
        this.readFailedThisCycle = true;
        this.steamRead = [classifyRead(reason), `Steam ${String(event.axis)} read failed: ${reason ?? "no detail"}`];
        break;
      }
      // A create held back for the token's sake is STEAM_TOKEN_EXPIRING's story, not Steam's.
      case "SteamWriteDeferred":
        if (deal === null) break;
        if (event.reason === reasons().tokenExpiringDefer) {
          this.tokenHeldThisCycle = true;
          this.tokenHeldDeals.add(deal);
        } else if (event.reason === reasons().steamProxyUnreachable) {
          // Not sent at all, so not Steam throttling, and never a failed create or cancel.
          this.proxyHeldDeals.add(deal);
        } else {
          this.throttledThisCycle = true;
          this.throttledDeals.add(deal);
        }
        break;
      case "CycleFailed":
        this.cycleFailed = true;
        break;
      case "CycleCompleted":
        this.cycleFailed = false;
        if (!this.readFailedThisCycle) this.steamRead = null;
        if (!this.throttledThisCycle) this.throttledDeals.clear();
        if (!this.tokenHeldThisCycle) this.tokenHeldDeals.clear();
        break;
      case "DirectiveExecuted": {
        if (deal === null) break;
        const attempt = this.attemptOf(deal, event);
        // The cancel ran, however it ended: a failure is DIRECTIVE_FAILED's from here on. One that names no offer
        // settles every cancel of the deal that waits, whatever their record.
        if (event.kind === directiveActions().cancelOffer) {
          deleteWhere(
            this.cancelsAwaitingToken,
            (it) =>
              it.attempt.dealId === deal &&
              (attempt.steamOfferId === null || mayBeSameAttempt(it.attempt, attempt)),
          );
        }
        if (event.status === FAILED) {
          const message = `${String(event.kind)} failed: ${text(event.error) ?? "no detail"}`;
          const { key, attempt: known } = remember(this.directiveFailures, attempt);
          this.directiveFailures.set(key, { attempt: known, message, leasedAt: now });
        } else {
          // A success clears its own attempt's failure, not one known to be an earlier attempt's.
          this.settleFailures(attempt);
        }
        break;
      }
      // An offer gone already is what the cancel was for: nothing is left to fix, whatever the cancel reported.
      case "FailedCancelChecked":
        if (deal === null) break;
        if (event.kind === failedCancelKinds().alreadyInactive) this.settleFailures(this.attemptOf(deal, event));
        if (event.kind === failedCancelKinds().alreadyTraded) {
          const { key, attempt } = remember(this.acceptedAfterCancel, this.attemptOf(deal, event));
          this.acceptedAfterCancel.set(key, { attempt, seenAt: now });
        }
        break;
      case "ProofFailed": {
        if (deal === null) break;
        const reason = text(event.reason);
        // The prover's host already said how it ended (proofOutcome).
        if (this.classifiedProofs.delete(deal)) break;
        // Held back for the token's sake: STEAM_TOKEN_EXPIRING's story, like a held create.
        if (reason?.includes(reasons().proofTokenExpiring)) {
          this.tokenHeldThisCycle = true;
          this.tokenHeldDeals.add(deal);
        } else {
          this.proofFailures.set(deal, `proof failed: ${reason ?? "no detail"}`);
        }
        break;
      }
      case "ProofSubmitted":
        if (deal !== null && event.verified === true) this.proofFailures.delete(deal);
        break;
      case "ProofSuppressed":
        if (deal !== null && event.reason === reasons().noProver) {
          this.proofsWithoutProver.set(axisKey(deal, event.source), deal);
        }
        break;
      // The axis's report went: the proof it waited for is no longer due.
      case "TradeStatusReported":
        if (deal !== null) this.proofsWithoutProver.delete(axisKey(deal, event.source));
        break;
    }
  }

  /**
   * How a proof the prover's host ran ended; it comes before the tracker's `ProofFailed` event and wins over it. A
   * proof made clears the notary's and the prover's problems; one held back without a prover changes nothing.
   */
  proofOutcome({ dealId, failure }: ProofOutcome): void {
    if (failure === null) {
      this.proverFailures.clear();
      this.proofFailures.delete(dealId);
      return;
    }
    this.classifiedProofs.add(dealId);
    const code = problemFor(failure);
    // The library gives every text in a failure redacted already.
    if (code === "PROOF_FAILED") this.proofFailures.set(dealId, `proof failed: ${failure.summary}`);
    else if (code !== null) this.proverFailures.set(dealId, failure);
  }

  /**
   * An event's attempt: its deal, the offer it names, and the record DMarket tracked for that offer, or for the deal
   * when the event names no offer and DMarket tracked one attempt of it, as of the last event.
   */
  private attemptOf(deal: string, event: Readonly<Record<string, unknown>>): Attempt {
    const steamOfferId = text(event.steamOfferId);
    const refs = this.trackedByDeal.get(deal) ?? [];
    const sole = (list: readonly TrackedDealRef[]) => (list.length === 1 ? list[0] : undefined);
    // An offer DMarket has not bound yet is the one its deal's offer-less attempt just made, but only a create makes an
    // offer: an unmatched cancel is of an earlier attempt's, and its record stays unknown.
    const made = event.kind === directiveActions().createOffer;
    const ref =
      steamOfferId === null
        ? sole(refs)
        : (refs.find((it) => it.steamOfferId === steamOfferId) ??
          (made ? sole(refs.filter((it) => it.steamOfferId === null)) : undefined));
    return { dealId: deal, steamOfferId, transactionId: ref?.transactionId ?? null };
  }

  /** The attempt DMarket tracks now that `attempt` is known to be, if any. */
  private trackedAttempt(attempt: Attempt): TrackedDealRef | undefined {
    return this.trackedByDeal.get(attempt.dealId)?.find((it) => isAttemptOf(attempt, it));
  }

  /**
   * Takes the deals DMarket tracks now, the one place that sets [trackedByDeal], and ages out the problems kept per
   * attempt against them. Called after every event ([prune]) and on every health read, so an event's attempt is
   * resolved against the tracking as of the last event, not as of the last health read; tracking only changes with
   * `HeartbeatSent`, itself an event.
   */
  private track(trackedDeals: readonly TrackedDealRef[]): void {
    this.trackedByDeal = byDeal(trackedDeals);
    this.pruneAttempts(this.nowMs());
  }

  /**
   * Ages out the problems kept per attempt, on every event as on every health read, so they do not pile up when health
   * is not read: a waiting cancel after the offer's life, an accepted-after-cancel after its window, and a failure of
   * an attempt DMarket no longer tracks once its directives are no longer issued (a create every heartbeat, a cancel
   * about every 30 minutes).
   */
  private pruneAttempts(now: number): void {
    deleteWhere(this.cancelsAwaitingToken, (issues) => now - issues.first >= CANCEL_OFFER_LIFETIME);
    deleteWhere(this.acceptedAfterCancel, ({ seenAt }) => now - seenAt > ACCEPTED_AFTER_CANCEL_SHOWN);
    deleteWhere(
      this.directiveFailures,
      (failure) =>
        this.trackedAttempt(failure.attempt) === undefined && now - failure.leasedAt > CANCEL_REISSUED_WITHIN,
    );
  }

  /** Clears the directive failures an outcome of `attempt` settles: those known to be its attempt ([isAttemptOf]). */
  private settleFailures(attempt: Attempt): void {
    // A failure that knows its offer or record is settled only by an outcome sharing one; one known by its deal alone
    // is settled by any outcome of the deal.
    deleteWhere(this.directiveFailures, (it) => isAttemptOf(it.attempt, attempt));
  }

  /**
   * Drops the per-deal proof entries of every deal the tracker no longer tracks: `proofFailures`, `proverFailures` and
   * `classifiedProofs` would otherwise grow with each deal that failed a proof, whether or not health is ever read.
   */
  prune(trackedDeals: readonly TrackedDealRef[]): void {
    this.track(trackedDeals);
    const untracked = (deal: string) => !this.trackedByDeal.has(deal);
    for (const deal of this.proofFailures.keys()) if (untracked(deal)) this.proofFailures.delete(deal);
    for (const deal of this.proverFailures.keys()) if (untracked(deal)) this.proverFailures.delete(deal);
    for (const deal of this.classifiedProofs) if (untracked(deal)) this.classifiedProofs.delete(deal);
  }

  /** The deals each per-deal proof map holds now. */
  dealEntries(): {
    proofFailures: string[];
    proverFailures: string[];
    classifiedProofs: string[];
    attempts: { cancelsAwaitingToken: number; directiveFailures: number; acceptedAfterCancel: number };
  } {
    return {
      proofFailures: [...this.proofFailures.keys()],
      proverFailures: [...this.proverFailures.keys()],
      classifiedProofs: [...this.classifiedProofs],
      attempts: {
        cancelsAwaitingToken: this.cancelsAwaitingToken.size,
        directiveFailures: this.directiveFailures.size,
        acceptedAfterCancel: this.acceptedAfterCancel.size,
      },
    };
  }

  /** The Steam proxy answers again: what its outage held back or failed is its, and goes. */
  private proxyBack(): void {
    this.proxyWasDown = false;
    this.proxyHeldDeals.clear();
    deleteWhere(this.proverFailures, (failure) => failure.type === "proxy_unreachable");
    this.steamRead = null;
  }

  /** At start: the memory limit leaves less than one proof's peak beside what the SDK uses. */
  proverMemoryLow(limitBytes: number, usedBytes: number, peakBytes: number): void {
    const mib = (bytes: number) => String(Math.floor(bytes / MIB));
    this.proverMemory =
      `the memory limit is ${mib(limitBytes)} MiB and the SDK uses ${mib(usedBytes)} MiB: ` +
      `one proof needs up to ${mib(peakBytes)} MiB beside it`;
  }

  /** A Steam token push: one for another account is a wrong account until a token is held. */
  steamTokenPushed(result: SteamTokenPushResult): void {
    if (result.type === "held") this.refusedPush = null;
    if (result.type === "wrongAccount") this.refusedPush = [result.linkedSteamId, result.tokenSteamId];
  }

  /** A Trading API key push: one for another account is named until a key is held. */
  tradingApiKeyPushed(result: TradingApiKeyPushResult): void {
    if (result.type === "held") this.refusedKey = null;
    if (result.type === "accountChanged") this.refusedKey = [result.linkedSteamId, result.keyLinkedSteamId];
  }

  /**
   * The health right now, given what the tracker holds. A problem that stops the SDK acting for every deal names
   * every deal the last heartbeat tracked. While the tracker is ready to act, a heartbeat that has not come back for
   * five minutes is reported: the loop itself only speaks up after several failures in a row.
   */
  snapshot(state: TrackerState): Health {
    const now = this.nowMs();
    this.track(state.trackedDeals);
    const tracked: readonly Attempt[] = state.trackedDeals;
    const expiresAt = state.steamTokenExpiresAtMs;
    const open: OpenProblems = new Map();
    const raise = (code: ProblemCode, message: string, deals: Iterable<Attempt> = []) => {
      open.set(code, { message, deals: [...deals] });
    };

    if (!state.hasTradingApiKey) raise("DMARKET_KEY_MISSING", `push the Trading API key: ${this.pushHint("dmarketKey")}`, tracked);
    if (this.refusedKey) {
      const [linked, theirs] = this.refusedKey;
      const named = theirs === null ? "links no Steam account" : `links ${theirs}`;
      raise(
        "DMARKET_KEY_ACCOUNT_CHANGED",
        `a key for another account was refused: its account ${named}, not ${linked}; switching accounts takes a restart`,
      );
    }
    // A skewed clock is why every signature is refused: the key itself may be fine, so it is not blamed.
    if (state.clockSkewed && state.clockOffsetMs !== null) {
      const seconds = Math.floor(Math.abs(state.clockOffsetMs) / 1000);
      raise("CLOCK_SKEW", `this host's clock is ${String(seconds)}s off DMarket's: sync it`, tracked);
    }
    if (this.dmarketAuthFailed && !state.clockSkewed) {
      raise("DMARKET_AUTH_FAILED", "DMarket refused the Trading API key: if you did not rotate it yourself, revoke all Trading API keys in the DMarket cabinet now", tracked);
    }
    // A heartbeat refused for the account's missing Steam link is answered: DMarket is reachable.
    if (state.steamNotLinked) {
      raise("STEAM_NOT_LINKED", "the DMarket account has no Steam account linked: link one on DMarket", tracked);
    } else {
      // One failed call is retried at the next wake: only five minutes without an answered heartbeat is down.
      const ready = state.readySinceMs;
      const last = ready === null ? null : Math.max(ready, this.lastHeartbeatAt ?? ready);
      const explained = this.dmarketAuthFailed || state.clockSkewed;
      if (last !== null && !explained && now - last > HEARTBEAT_STALE_AFTER) {
        raise("DMARKET_UNREACHABLE", `no heartbeat has come back since ${isoInstant(last)}`, tracked);
      }
    }
    if (expiresAt === null) {
      raise("STEAM_TOKEN_MISSING", `push a Steam access token: ${this.pushHint("steamRoute")}`, tracked);
    } else if (expiresAt <= now) {
      raise("STEAM_TOKEN_EXPIRED", `the Steam token expired at ${isoInstant(expiresAt)}`, tracked);
    } else if (expiresAt - now < EXPIRING_WITHIN) {
      // Every tracked deal loses its Steam side when the token lapses; the creates already held back for it are named
      // even when their deal has left the tracking list.
      raise("STEAM_TOKEN_EXPIRING", `the Steam token expires at ${isoInstant(expiresAt)}`, [
        ...tracked,
        ...byIds(this.tokenHeldDeals),
      ]);
    }
    // A pinned account gets no token held without its proxy: until one is pushed with it, nothing reaches Steam.
    if (state.steamProxyRequired && state.steamProxy === "none") {
      raise(
        "STEAM_PROXY_MISSING",
        "this account reaches Steam only through a proxy, and none is held since start: push the Steam token with " +
          `its proxy: ${this.pushHint("steam")}`,
        tracked,
      );
    }
    const wrong = this.wrongAccount ?? this.refusedPush;
    if (wrong) {
      const [linked, token] = wrong;
      const named = linked === null ? "DMarket has not named the linked account yet" : `DMarket links ${linked}`;
      raise("STEAM_WRONG_ACCOUNT", `the Steam token is for ${token}; ${named}`, tracked);
    }
    // DMarket compares its minimum with the library's version. Below it the SDK still finishes its deals: degraded,
    // not down. A scheduled minimum is only news.
    const library = `this SDK's library version (${this.libraryVersion})`;
    if (state.updateRequired) {
      raise("SDK_UPDATE_REQUIRED", `${library} is below DMarket's minimum: update the SDK`);
    } else if (state.updateDueTimeMs !== null) {
      const at = isoInstant(state.updateDueTimeMs);
      raise("SDK_UPDATE_DUE", `DMarket's minimum version moves above ${library} at ${at}: update the SDK before then`);
    }
    // A proxy that cannot be reached stops every Steam call and every proof's Steam leg, for every deal.
    if (state.steamProxyUnreachable) {
      const downSince = state.steamProxyUnreachableSinceMs;
      if (downSince !== null && !this.since.has("STEAM_PROXY_UNREACHABLE")) {
        this.since.set("STEAM_PROXY_UNREACHABLE", downSince);
      }
      raise(
        "STEAM_PROXY_UNREACHABLE",
        "the proxy pushed with the Steam token cannot be reached: nothing goes to Steam until it answers, or another " +
          `proxy is pushed: ${this.pushHint("steamRoute")}`,
        [...tracked, ...byIds(this.proxyHeldDeals)],
      );
      this.proxyWasDown = true;
    } else {
      // The tracker's state is live; its recovery event comes only at a cycle's end, and not at all when a push of
      // another proxy ends the outage first.
      this.proxyHeldDeals.clear();
      deleteWhere(this.proverFailures, (failure) => failure.type === "proxy_unreachable");
      if (this.proxyWasDown) this.proxyBack();
    }
    // Behind a proxy that is down every Steam read fails: that is the proxy's problem, not Steam's.
    if (this.steamRead && !state.steamProxyUnreachable) raise(...this.steamRead);
    if (this.throttledDeals.size > 0) {
      raise("STEAM_RATE_LIMITED", "Steam offer creation is cooling down", byIds(this.throttledDeals));
    }
    if (this.cycleFailed) raise("CYCLE_FAILED", "the account's last cycle threw an unexpected error");
    this.raiseDealProblems(state, now, open, raise);
    return this.health(state, now, open);
  }

  private raiseDealProblems(state: TrackerState, now: number, open: OpenProblems, raise: Raise): void {
    const expiresAt = state.steamTokenExpiresAtMs;
    // A waiting cancel stands until it runs, though its deal has usually left the tracking list and DMarket issues the
    // cancel only now and then: the offer may be open all that while. A token pushed meanwhile runs it at its next issue.
    if (this.cancelsAwaitingToken.size > 0) {
      const heldBack =
        "DMarket asks to cancel a Steam offer: with a usable Steam token held, it runs when DMarket issues it again";
      const overdue = [...this.cancelsAwaitingToken.values()].some((it) => now - it.last > CANCEL_REISSUED_WITHIN);
      const message =
        expiresAt === null || expiresAt <= now
          ? "DMarket asks to cancel a Steam offer and there is no usable Steam token: the offer stays open until one " +
            `is pushed (${this.pushHint("steamRoute")})`
          : overdue
            ? `${heldBack}, which it has not for over ${String(CANCEL_REISSUED_WITHIN / MINUTE)} minutes: the offer ` +
              "can be cancelled by hand on Steam"
            : heldBack;
      raise("STEAM_CANCEL_PENDING", message, attemptsIn(this.cancelsAwaitingToken));
    }
    // A create is leased again every heartbeat while its window lasts; a cancel only now and then, so it stands until
    // its next issue is due rather than blinking out in between.
    deleteWhere(this.cancelsLeasedWhileDisabled, (leasedAt) => now - leasedAt > CANCEL_REISSUED_WITHIN);
    const writesNotRun = [
      ...this.createsLeasedBefore,
      ...this.createsLeasedWhileDisabled,
      ...this.cancelsLeasedWhileDisabled.keys(),
    ];
    if (writesNotRun.length > 0) {
      raise(
        "STEAM_WRITES_DISABLED",
        "DMarket leases Steam offer writes to this SDK, which runs with steamWrites: false; they lapse to another device",
        byIds(writesNotRun),
      );
    }
    const lastAccepted = [...this.acceptedAfterCancel.values()].at(-1);
    if (lastAccepted) {
      const { dealId, steamOfferId } = lastAccepted.attempt;
      const offer = steamOfferId === null ? "a Steam offer" : `the Steam offer ${steamOfferId}`;
      raise(
        "OFFER_ACCEPTED_AFTER_CANCEL",
        `DMarket asked to cancel ${offer} of deal ${dealId}, and Steam shows it accepted: ` +
          "the trade went through after the deal was cancelled, and a person has to look at it",
        attemptsIn(this.acceptedAfterCancel),
      );
    }
    const firstProofFailure = this.proofFailures.values().next();
    if (!firstProofFailure.done) raise("PROOF_FAILED", firstProofFailure.value, byIds(this.proofFailures.keys()));
    // A refused proof can name a problem a heartbeat already raised (a refused key, a skewed clock): its deals join.
    const byCode = new Map<ProblemCode, [string, ProofFailure][]>();
    for (const entry of this.proverFailures) {
      const code = problemFor(entry[1], state.clockSkewed);
      if (code !== null) byCode.set(code, [...(byCode.get(code) ?? []), entry]);
    }
    for (const [code, entries] of byCode) {
      const deals = byIds(entries.map(([deal]) => deal));
      const held = open.get(code);
      const last = entries.at(-1);
      if (held) open.set(code, { message: held.message, deals: [...held.deals, ...deals] });
      else if (last) raise(code, `proof: ${last[1].summary}`, deals);
    }
    if (this.proverMemory !== null) raise("PROVER_MEMORY_LOW", this.proverMemory);
    // A deal DMarket no longer tracks owes no proof.
    deleteWhere(this.proofsWithoutProver, (deal) => !this.trackedByDeal.has(deal));
    if (this.proofsWithoutProver.size > 0) {
      raise(
        "PROVER_DISABLED",
        "DMarket requires a proof for these deals and this SDK has no prover (prover.enabled is false, or its files " +
          "were not found): they do not advance until the prover is enabled, or DMarket stops requiring the proof",
        byIds(this.proofsWithoutProver.values()),
      );
    }
    const firstDirectiveFailure = this.directiveFailures.values().next();
    if (!firstDirectiveFailure.done) {
      raise(
        "DIRECTIVE_FAILED",
        firstDirectiveFailure.value.message,
        attemptsIn(this.directiveFailures),
      );
    }
  }

  private health(state: TrackerState, now: number, open: OpenProblems): Health {
    for (const code of this.since.keys()) if (!open.has(code)) this.since.delete(code);
    const problems = [...open].map(([code, { message, deals }]): Problem => {
      const first = this.since.get(code) ?? now;
      this.since.set(code, first);
      const deadline = (deal: string) => {
        const at = Object.hasOwn(state.dealDeadlines, deal) ? state.dealDeadlines[deal] : undefined;
        return at === undefined ? null : isoInstant(at);
      };
      const affected = new Map<string, AffectedDeal>();
      for (const deal of deals) {
        // The attempt DMarket tracks now, when it is the one the problem is about: it fills what the problem did not
        // know, and only it has a deadline.
        const current = this.trackedAttempt(deal);
        const entry: AffectedDeal = {
          dealId: deal.dealId,
          // A deal named by id alone is the one the heartbeat gave its deadline for; another attempt has none.
          deadline: current !== undefined || isIdAlone(deal) ? deadline(deal.dealId) : null,
          steamOfferId: deal.steamOfferId ?? current?.steamOfferId ?? null,
          transactionId: deal.transactionId ?? current?.transactionId ?? null,
        };
        affected.set(attemptKey(entry), entry);
      }
      return {
        code,
        severity: PROBLEMS[code],
        since: isoInstant(first),
        message,
        affectedDeals: [...affected.values()],
      };
    });
    const worst = Math.max(SEVERITY_RANK.info, ...problems.map((it) => SEVERITY_RANK[it.severity]));
    const status = worst === SEVERITY_RANK.down ? "down" : worst === SEVERITY_RANK.degraded ? "degraded" : "ok";
    const expiresAt = state.steamTokenExpiresAtMs;
    return {
      status,
      problems,
      steamTokenExpiresAt: expiresAt === null ? null : isoInstant(expiresAt),
      steamProxy: state.steamProxy,
      lastHeartbeatAt: this.lastHeartbeatAt === null ? null : isoInstant(this.lastHeartbeatAt),
      version: this.version,
      libraryVersion: this.libraryVersion,
    };
  }
}

type OpenProblems = Map<ProblemCode, { message: string; deals: readonly Attempt[] }>;
type Raise = (code: ProblemCode, message: string, deals?: Iterable<Attempt>) => void;

/** Tracked deals by deal id: built once a snapshot, read for each attempt a problem names. */
function byDeal(deals: readonly TrackedDealRef[]): Map<string, readonly TrackedDealRef[]> {
  const by = new Map<string, TrackedDealRef[]>();
  for (const deal of deals) {
    const list = by.get(deal.dealId);
    if (list === undefined) by.set(deal.dealId, [deal]);
    else list.push(deal);
  }
  return by;
}

function deleteWhere<K, V>(map: Map<K, V>, test: (value: V) => boolean): void {
  for (const [key, value] of map) if (test(value)) map.delete(key);
}

/** The events that show a directive leased for their deal, run or not. */
const LEASING_EVENTS: ReadonlySet<string> = new Set([
  "DirectiveExecuted",
  "DirectiveDropped",
  "SteamWriteDeferred",
  "DuplicateWriteSuppressed",
  "CreateUnanswered",
]);

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function axisKey(deal: string, source: unknown): string {
  return JSON.stringify([deal, source]);
}

function classifyRead(reason: string | null): ProblemCode {
  switch (HTTP_STATUS.exec(reason ?? "")?.[1]) {
    case "401":
    case "403":
      return "STEAM_SESSION_REJECTED";
    case "429":
      return "STEAM_RATE_LIMITED";
    default:
      return "STEAM_UNREACHABLE";
  }
}

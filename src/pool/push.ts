import type { PushOutcome, SteamProxy } from "../api.js";
import type { RateGuardHandle, TradingApiKeyCheck } from "@dmarket/p2p-tracker-headless";

import type { CreateAccountOptions, TrackerLibrary } from "../account/account.js";
import type { Log } from "../log.js";
import { canonicalPart, type PartDigester } from "./digest.js";
import { canonicalSteamId, type Registry, type RegistryError, type ReservationToken } from "./registry.js";
import type { AccountLocks } from "./removal.js";

/** At most this many key checks against DMarket at once in one process. */
export const MAX_KEY_CHECKS = 16;

const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** A 32-byte Ed25519 public key in hex, and its secret as a 32-byte seed or a 64-byte expanded key in hex. */
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/i;
const SECRET_KEY_HEX = /^(?:[0-9a-f]{64}|[0-9a-f]{128})$/i;

/** The key check of the push, made by the tracker library's own check against DMarket. */
export function libraryKeyCheck(
  library: Pick<TrackerLibrary, "checkTradingApiKey">,
  options: { readonly baseUrl: string; readonly rateGuard: RateGuardHandle },
): PoolPushOptions["checkKey"] {
  const { baseUrl, rateGuard } = options;
  return async (publicKey, secretKey) => {
    try {
      return await library.checkTradingApiKey(publicKey, secretKey, { baseUrl, rateGuard });
    } catch {
      // The library rejects a pair that breaks its key rule by throwing before it sends anything: the key is refused
      // as malformed, never as unreachable. A check that could not be made comes back as the library's own
      // `unreachable` result.
      return { type: "refused", reason: REASON.notAKeyPair };
    }
  };
}

/**
 * The library's key rule: the public key is 64 hex digits, the secret is the 64-hex seed or the 128-hex expanded key
 * whose second half is the public key (case ignored). Surrounding whitespace breaks the rule.
 */
function isKeyPair(publicKey: string, secretKey: string): boolean {
  if (!PUBLIC_KEY_HEX.test(publicKey) || !SECRET_KEY_HEX.test(secretKey)) return false;
  return secretKey.length === 64 || secretKey.slice(64).toLowerCase() === publicKey.toLowerCase();
}

/** One Seller account as the push hands parts over; the account runtime implements it. */
export interface PushableAccount {
  setKey(publicKey: string, secretKey: string, dmarketAccountId?: string): Promise<PushOutcome>;
  setSteam(token?: string, proxy?: SteamProxy): Promise<PushOutcome>;
  setSteamWrites(enabled: boolean): void;
  start(): void;
  /** Stops the tracker and frees what it holds, such as its proof slot. */
  stop(): Promise<void>;
}

/** What one push call carries besides its entries. */
export interface PushContext {
  /** Who pushed, for the audit line. */
  readonly peer: string;
  /** Starts the accounts this push creates with their first cycle at once, not staggered; only the 1.x routes ask for it. */
  readonly startImmediately?: boolean;
}

/** One account of a push, as the management API hands it over: `accountId` is whatever the body held. */
export interface PushEntry {
  readonly accountId: unknown;
  /** As the request gave it: the push checks that both halves are non-empty strings and refuses the part if not. */
  readonly dmarketKey?: { readonly publicKey?: unknown; readonly secretKey?: unknown };
  readonly steam?: { readonly accessToken?: string; readonly proxy?: string | null };
  readonly steamWrites?: boolean;
}

export type PartOutcome = "accepted" | "unchanged" | "refused";

export interface KeyPartResult {
  readonly outcome: PartOutcome;
  readonly publicKey?: string;
  /** `INVALID_KEY`, `DMARKET_KEY_ACCOUNT_CHANGED`, `DMARKET_ACCOUNT_HELD`, `DMARKET_UNREACHABLE`, `CLOCK_SKEW`, `ACCOUNT_NOT_CREATED` or `INTERNAL`. */
  readonly error?: string;
  readonly reason?: string;
}

export interface SteamPartResult {
  readonly outcome: PartOutcome;
  readonly steamId?: string;
  /** `INVALID_TOKEN`, `INVALID_PROXY`, `STEAM_WRONG_ACCOUNT`, `STEAM_ACCOUNT_HELD`, `STEAM_TOKEN_REQUIRED`, `STEAM_PROXY_LOCKED`, `STEAM_PROXY_REQUIRED`, `ACCOUNT_NOT_CREATED` or `INTERNAL`. */
  readonly error?: string;
  readonly reason?: string;
}

export interface SteamWritesPartResult {
  readonly outcome: PartOutcome;
  /** `ACCOUNT_NOT_CREATED` for a new account refused for another part, so this value was not applied; `INTERNAL` when the hand-over failed. */
  readonly error?: string;
  readonly reason?: string;
}

export interface AccountRefusal {
  /** `INVALID_ACCOUNT_ID`, `INVALID_BODY`, `DUPLICATE_ACCOUNT_ID` or `POOL_FULL`. */
  readonly error: string;
  readonly reason: string;
}

export interface AccountPushResult {
  readonly index: number;
  /** `null` for an id outside the pattern: it is never echoed. */
  readonly accountId: string | null;
  readonly refusal: AccountRefusal | null;
  readonly parts: {
    readonly dmarketKey?: KeyPartResult;
    readonly steam?: SteamPartResult;
    readonly steamWrites?: SteamWritesPartResult;
  };
}

export interface PoolPushOptions {
  readonly registry: Registry;
  readonly digester: PartDigester;
  /** The per-id locks removal also takes: a push and a removal of one Account id take turns. */
  readonly locks: AccountLocks;
  readonly accounts: {
    /** A Seller account for a new Account id, its tracker built and not started; the store does not hold it yet. */
    create(accountId: string, options?: CreateAccountOptions): PushableAccount;
    /** Holds the account made for an Account id; called once the registry committed it. */
    keep(accountId: string): void;
    get(accountId: string): PushableAccount | undefined;
    /** Drops the account for an Account id from the store, once it was stopped. */
    remove(accountId: string): void;
  };
  /** Checks a key with DMarket; the caller does not limit how many run at once, the push does. */
  /** What DMarket says about a key: its DMarket account and the Steam account that one links, or why it cannot say. */
  readonly checkKey: (publicKey: string, secretKey: string) => Promise<TradingApiKeyCheck>;
  /** Rechecks the memory limit against the proof pool size once accounts were added. */
  readonly checkProverMemory: () => Promise<void>;
  /** Called for each account that had a part accepted. */
  readonly onAccepted: (accountId: string) => void;
  /** Counts a proxy replaced on a held account. */
  readonly onProxyReplaced: (accountId: string) => void;
  readonly log: Log;
}

const HELD_ONCE =
  "one DMarket account and one Steam account may appear only once in a process; this one is already held under another account id";
const REMOVE_FIRST = "this account id already holds another account, which must be removed first";

const REASON = {
  unreachable: "DMarket could not be reached to check the key; push again",
  clockSkew: "the key could not be checked while this host's clock is off DMarket's; correct the clock and push again",
  invalidKey: "the key was not accepted",
  badKeyShape: "the key needs a public key and a secret key",
  notAKeyPair: "the key is malformed: expected a hex Ed25519 public key and its secret key",
  badToken: "the token is not a Steam access token the SDK will hold",
  tokenRequired: "this account holds no Steam token: push a token with the proxy first; nothing was held",
  otherSteam: "the token belongs to a Steam account other than the one DMarket links to this key",
  poolFull: "the pool is full: this account is beyond the pool size limit",
  badId: "the account id must be 1 to 64 letters, digits, dots, dashes or underscores",
  internal: "this account could not be applied; push it again",
  notCreated: "this account was not created because another part of it was refused, so this value was not applied",
  noParts: "the entry names no part to push",
  repeated: "this account id appears more than once in this push; only its first entry was applied",
} as const;

interface Parts {
  dmarketKey?: KeyPartResult;
  steam?: SteamPartResult;
  steamWrites?: SteamWritesPartResult;
}

interface KeyJob {
  publicKey: string;
  secretKey: string;
  digest: string;
  dmarketAccountId?: string;
}

interface SteamJob {
  token?: { value: string; digest: string; steamId: string; changed: boolean };
  proxy?: { value: string | null; digest: string | undefined; changed: boolean };
}

/** What each account of the push has reached: its pass 2 over, its pass 3 over. */
interface Stages {
  readonly judged: Map<Job, Promise<void>>;
  readonly finished: Map<Job, Promise<PushableAccount | undefined>>;
}

interface Job {
  index: number;
  id: string;
  /** The account is new to the process: the registry holds nothing committed under this id. */
  isNew: boolean;
  parts: Parts;
  refusal: AccountRefusal | null;
  key?: KeyJob;
  steam?: SteamJob;
  writes?: { enabled: boolean; digest: string };
  /** What this push reserved in the registry; only its own rollback undoes it. */
  token?: ReservationToken;
  /** A new account refused for its Steam or DMarket identity is not made, and none of its other parts is applied. */
  dropped: boolean;
  /** The account this push made and the store does not hold yet; it is stopped and removed unless the push commits it. */
  made: PushableAccount | undefined;
  /**
   * Earlier accounts of this push that keep this one from its slot, its Steam account or its key and that may still end
   * up not holding it: this account is judged again once each of them is finished (committed or given up).
   */
  after?: readonly Job[] | undefined;
  /** Pass 3 is over for this account, or its pass 2 failed: it is committed, or it hands nothing over. */
  finished: boolean;
}

/**
 * The push use case: applies a batch of Seller accounts part by part, in request order, and answers one result per
 * account and per part.
 *
 * A pass 1 that decides at once everything the registry and the digests decide, with no await, so the reservations of
 * every Steam id and public key are in place before any key check is awaited; a pass 2 that checks the new or changed
 * keys, at most {@link MAX_KEY_CHECKS} at once, and judges an account kept from its slot, Steam account, key or DMarket
 * account by an earlier account of the same push once that one is finished; a pass 3 that commits each account in the
 * registry and hands its accepted parts over once its own pass 2 is over. An account that is not finished keeps what it
 * asks for from every later one, and an account only ever waits for earlier ones, so request order decides who takes
 * what, and an account is refused for an identity only when one that ends up holding it is. It holds no credential: a
 * pushed value lives in the call and goes to the account.
 */
export class PoolPush {
  readonly #o: PoolPushOptions;
  #checking = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(options: PoolPushOptions) {
    this.#o = options;
  }

  applyPush(entries: readonly PushEntry[], context: PushContext): Promise<AccountPushResult[]> {
    const ids = entries.map((entry) => entry.accountId).filter((id): id is string => typeof id === "string" && ACCOUNT_ID.test(id));
    return this.#o.locks.runAll(ids, () => this.#applyLocked(entries, context));
  }

  async #applyLocked(entries: readonly PushEntry[], context: PushContext): Promise<AccountPushResult[]> {
    const jobs = this.#sweep(entries);
    try {
      const stages: Stages = { judged: new Map(), finished: new Map() };
      // Each account is made once the one before it in the request is made or given up, so the store holds them, and
      // pool health lists them, in request order whichever key check answers first.
      let turn: Promise<void> = Promise.resolve();
      jobs.forEach((job, index) => {
        const judged = this.#settle(job, jobs.slice(0, index), stages);
        stages.judged.set(job, judged);
        const previous = turn;
        let releaseTurn: () => void = () => undefined;
        turn = new Promise<void>((resolve) => (releaseTurn = resolve));
        // Hand-overs run under the same limit as the key checks; each account has its own entry, so per-id order holds.
        stages.finished.set(job, this.#finish(job, judged, context, previous, releaseTurn));
      });
      // Every account settles before the push answers, a failed one included: nothing of the push runs after it.
      const settled = await Promise.allSettled(stages.finished.values());
      const added = settled.flatMap((it) => (it.status === "fulfilled" && it.value !== undefined ? [it.value] : []));
      // The recheck reads the system and runs on its own: it neither delays the accounts' start nor fails the push.
      if (added.length > 0) {
        this.#o.checkProverMemory().catch(() => {
          this.#o.log.warn("prover memory recheck failed");
        });
      }
      // An account the push kept is started even when another one failed: the store holds it.
      for (const account of added) account.start();
      const failed = settled.find((it) => it.status === "rejected");
      if (failed !== undefined) throw failed.reason;
    } finally {
      for (const job of jobs) if (job.refusal === null) this.#rollback(job);
    }
    return jobs.map((job) => answer(job));
  }

  /** Pass 1: validate, mark what is unchanged, and reserve identities, all before the first await. */
  #sweep(entries: readonly PushEntry[]): Job[] {
    const seen = new Set<string>();
    const jobs: Job[] = [];
    return entries.map((entry, index) => {
      const job: Job = { index, id: "", isNew: true, parts: {}, refusal: null, dropped: false, made: undefined, finished: false };
      const id = entry.accountId;
      if (typeof id !== "string" || !ACCOUNT_ID.test(id)) {
        return { ...job, refusal: { error: "INVALID_ACCOUNT_ID", reason: REASON.badId }, id: "" };
      }
      job.id = id;
      if (seen.has(id)) job.refusal = { error: "DUPLICATE_ACCOUNT_ID", reason: REASON.repeated };
      seen.add(id);
      if (job.refusal !== null) return job;
      if (entry.dmarketKey === undefined && entry.steam === undefined && entry.steamWrites === undefined) {
        job.refusal = { error: "INVALID_BODY", reason: REASON.noParts };
        return job;
      }
      job.isNew = !this.#o.registry.holds(id);
      this.#plan(job, entry);
      this.#admit(job, jobs);
      jobs.push(job);
      return job;
    });
  }

  /**
   * Takes a slot for a new account and reserves what is still to be decided. A new account beyond the limit waits while
   * an earlier account of this push is not finished, since a new one may still be not created and give its slot back;
   * otherwise it is pool-full.
   */
  #admit(job: Job, earlier: readonly Job[]): void {
    if (job.isNew && this.#o.registry.admit(job.id) === "POOL_FULL") {
      if (!this.#wait(job, earlier.filter((other) => this.#unfinished(other)))) {
        job.refusal = { error: "POOL_FULL", reason: REASON.poolFull };
      }
      return;
    }
    this.#reserve(job, earlier);
  }

  /** Makes the account wait until these earlier accounts are finished, when there is any. */
  #wait(job: Job, blockers: readonly Job[]): boolean {
    if (blockers.length === 0) return false;
    job.after = blockers;
    return true;
  }

  /**
   * An account of this push that is not finished: it may hold, or still ask for, a slot and what it pushed, and still
   * end up not holding them. One refused or not made finishes as soon as its turn comes.
   */
  #unfinished(job: Job): boolean {
    return !job.finished;
  }

  /** An account of this push that asks for this public key. */
  #asksForKey(job: Job, publicKey: string): boolean {
    return job.key !== undefined && job.key.publicKey.toLowerCase() === publicKey.toLowerCase();
  }

  /** An account of this push whose new token asks for this Steam account. */
  #asksForSteam(job: Job, steamId: string): boolean {
    return job.steam?.token?.changed === true && job.steam.token.steamId === steamId;
  }

  /**
   * Pass 2 for one account: wait for the earlier accounts that keep it from its slot, Steam account or key, judge it
   * again against the same earlier accounts, check its key.
   */
  async #settle(job: Job, earlier: readonly Job[], stages: Stages): Promise<void> {
    for (let after = job.after; after !== undefined; after = job.after) {
      await awaitAll(stages.finished, after);
      job.after = undefined;
      this.#admit(job, earlier);
    }
    await this.#checkKey(job, earlier, stages);
  }

  /**
   * Pass 3 for one account, after its own pass 2 and once the account before it in the request is made or given up. An
   * account whose pass 2 failed is finished too: it hands nothing over, and its turn passes to the next one.
   */
  async #finish(
    job: Job,
    judged: Promise<void>,
    context: PushContext,
    previous: Promise<void>,
    releaseTurn: () => void,
  ): Promise<PushableAccount | undefined> {
    try {
      await judged;
      return await this.#applyContained(job, context, previous, releaseTurn);
    } finally {
      releaseTurn();
      job.finished = true;
    }
  }

  /** What each named part is: unchanged, refused for its own shape, or still to be decided. */
  #plan(job: Job, entry: PushEntry): void {
    const { registry, digester } = this.#o;
    if (entry.dmarketKey !== undefined) {
      const { publicKey, secretKey } = entry.dmarketKey;
      if (typeof publicKey !== "string" || typeof secretKey !== "string" || publicKey === "" || secretKey === "") {
        job.parts.dmarketKey = { outcome: "refused", error: "INVALID_KEY", reason: REASON.badKeyShape };
      } else if (!isKeyPair(publicKey, secretKey)) {
        job.parts.dmarketKey = { outcome: "refused", error: "INVALID_KEY", reason: REASON.notAKeyPair };
      } else {
        const digest = digester.digest("key", canonicalPart([publicKey.toLowerCase(), secretKey]));
        if (registry.isUnchanged(job.id, "key", digest)) job.parts.dmarketKey = { outcome: "unchanged", publicKey };
        else job.key = { publicKey, secretKey, digest };
      }
    }
    if (entry.steam !== undefined) this.#planSteam(job, entry.steam);
    if (entry.steamWrites !== undefined) {
      const digest = digester.digest("steamWrites", canonicalPart([String(entry.steamWrites)]));
      if (registry.isUnchanged(job.id, "steamWrites", digest)) job.parts.steamWrites = { outcome: "unchanged" };
      else job.writes = { enabled: entry.steamWrites, digest };
    }
  }

  #planSteam(job: Job, steam: NonNullable<PushEntry["steam"]>): void {
    const { registry, digester } = this.#o;
    const steamJob: SteamJob = {};
    let steamId: string | undefined;
    if (steam.accessToken !== undefined) {
      steamId = steamIdOf(steam.accessToken);
      if (steamId === undefined) {
        job.parts.steam = { outcome: "refused", error: "INVALID_TOKEN", reason: REASON.badToken };
        return;
      }
      const digest = digester.digest("token", canonicalPart([steam.accessToken]));
      steamJob.token = { value: steam.accessToken, digest, steamId, changed: !registry.isUnchanged(job.id, "token", digest) };
    } else if (steam.proxy !== undefined && job.isNew) {
      job.parts.steam = { outcome: "refused", error: "STEAM_TOKEN_REQUIRED", reason: REASON.tokenRequired };
      return;
    }
    if (steam.proxy !== undefined) {
      // `null` asks for no proxy: it changes nothing while none is held, and the account refuses it once one is.
      const digest = steam.proxy === null ? undefined : digester.digest("proxy", canonicalPart([steam.proxy]));
      steamJob.proxy = {
        value: steam.proxy,
        digest,
        changed: digest === undefined ? registry.holdsPart(job.id, "proxy") : !registry.isUnchanged(job.id, "proxy", digest),
      };
    }
    if (steamJob.token?.changed !== true && steamJob.proxy?.changed !== true) {
      job.parts.steam = { outcome: "unchanged", ...(steamId === undefined ? {} : { steamId }) };
      return;
    }
    job.steam = steamJob;
  }

  /** Reserves the slot, the Steam id and the public key of what is still to be decided; a refusal ends that part. */
  #reserve(job: Job, earlier: readonly Job[]): void {
    if (job.key === undefined && job.steam === undefined && job.writes === undefined) return;
    if (job.isNew && !this.#take(job, {}).ok) {
      job.refusal = { error: "POOL_FULL", reason: REASON.poolFull };
      return;
    }
    // An earlier account of this push that asks for the same Steam account or key and is not finished asks for it first,
    // and may still end up not holding it: this account is judged again once each of them is finished.
    const token = job.steam?.token;
    if (token?.changed === true && job.parts.steam === undefined) {
      const steamId = token.steamId;
      if (this.#wait(job, earlier.filter((other) => this.#unfinished(other) && this.#asksForSteam(other, steamId)))) return;
      const reserved = this.#take(job, { steamId64: steamId });
      if (!reserved.ok) this.#refuseSteam(job, reserved.error);
    }
    // An account already refused for its Steam identity is not made: its key is judged but reserves nothing, so it never
    // keeps the key from another account id.
    const key = job.key;
    if (key !== undefined && job.parts.dmarketKey === undefined && !job.dropped) {
      const publicKey = key.publicKey;
      if (this.#wait(job, earlier.filter((other) => this.#unfinished(other) && this.#asksForKey(other, publicKey)))) return;
      // An earlier account of this push that took the key holds it, and is answered without asking DMarket again.
      const taken = earlier.some((other) => other.parts.dmarketKey?.outcome === "accepted" && this.#asksForKey(other, publicKey));
      const reserved = taken ? ({ ok: false, error: "DMARKET_ACCOUNT_HELD" } as const) : this.#take(job, { publicKey });
      if (!reserved.ok) this.#refuseKey(job, reserved.error);
    }
    // A key still to be checked stays open: whether DMarket holds its account under another id is an identity answer.
    // An account that is not made gives its slot and every reservation back at once, so a later account can take them.
    if (job.dropped) this.#settleNotCreated(job, false);
    if (job.dropped || (job.refusal === null && job.after === undefined && this.#nothingPending(job))) this.#rollback(job);
  }

  /** Reserves in the registry for this push, extending the reservation it already made. */
  #take(job: Job, claim: { steamId64?: string; publicKey?: string; dmarketAccountId?: string }): ReturnType<Registry["reserve"]> {
    const reserved = this.#o.registry.reserve(job.id, claim, job.token);
    if (reserved.ok) job.token = reserved.token;
    return reserved;
  }

  #rollback(job: Job): void {
    if (job.token !== undefined) this.#o.registry.rollback(job.token);
  }

  /** Pass 2: the key check, then the identity decisions that need its answer. */
  async #checkKey(job: Job, earlier: readonly Job[], stages: Stages): Promise<void> {
    if (job.refusal !== null) return;
    await this.#judgeKey(job, earlier, stages);
    if (job.dropped) this.#settleNotCreated(job, true);
    // An account with nothing left to hand over, one that is not made included, gives its slot and key back before a
    // later account of this push is judged.
    if (this.#nothingPending(job)) this.#rollback(job);
  }

  async #judgeKey(job: Job, earlier: readonly Job[], stages: Stages): Promise<void> {
    const key = job.key;
    if (key === undefined || job.parts.dmarketKey !== undefined) return;
    const reply = await this.#limited(() => this.#o.checkKey(key.publicKey, key.secretKey));
    // The account is not created: only the DMarket identity of the key is answered, any other answer is "not created".
    if (job.dropped && reply.type !== "ok") return;
    switch (reply.type) {
      case "unreachable":
        this.#refuseKeyWith(job, "DMARKET_UNREACHABLE", REASON.unreachable);
        return;
      case "clockSkew":
        this.#refuseKeyWith(job, "CLOCK_SKEW", REASON.clockSkew);
        return;
      case "refused":
        this.#refuseKeyWith(job, "INVALID_KEY", reply.reason);
        return;
      case "ok": {
        if (job.dropped) {
          // Only the DMarket identity is answered, against the accounts held: a reservation of a push that may still fail
          // holds nothing, and nothing is reserved for an account that is not made.
          const held = this.#o.registry.checkDmarketHeld(job.id, reply.dmarketAccountId);
          if (held !== undefined) this.#refuseKey(job, held);
          return;
        }
        // The DMarket account stays a reservation until the key part is accepted; a refused key frees it.
        if (!(await this.#takeDmarket(job, reply.dmarketAccountId, earlier, stages))) return;
        key.dmarketAccountId = reply.dmarketAccountId;
        const token = job.steam?.token;
        const linked = reply.linkedSteamId === null ? undefined : (canonicalSteamId(reply.linkedSteamId) ?? reply.linkedSteamId);
        if (token?.changed === true && job.parts.steam === undefined && linked !== undefined && linked !== token.steamId) {
          this.#refuseSteamWith(job, "STEAM_WRONG_ACCOUNT", REASON.otherSteam, true);
        }
      }
    }
  }

  /**
   * Reserves the DMarket account a key names, in request order: an earlier account of this push that is not judged yet
   * may name the same one and asks for it first, and one that reserved it is waited for until it is finished.
   * `false` when the key is refused.
   */
  async #takeDmarket(job: Job, dmarketAccountId: string, earlier: readonly Job[], stages: Stages): Promise<boolean> {
    await awaitAll(stages.judged, earlier);
    for (;;) {
      const reserved = this.#take(job, { dmarketAccountId });
      if (reserved.ok) return true;
      const blockers = earlier.filter((other) => this.#unfinished(other) && other.key?.dmarketAccountId === dmarketAccountId);
      if (reserved.error !== "DMARKET_ACCOUNT_HELD" || blockers.length === 0) {
        this.#refuseKey(job, reserved.error);
        return false;
      }
      await awaitAll(stages.finished, blockers);
    }
  }

  /** Pass 3 for one account under the limit: a throw refuses this account's open parts and touches no other. */
  async #applyContained(job: Job, context: PushContext, previous: Promise<void>, releaseTurn: () => void): Promise<PushableAccount | undefined> {
    try {
      // The wait is outside the limit: an account waiting for its turn holds no place a key check needs.
      await previous;
      const account = this.#make(job, context);
      releaseTurn();
      if (account === undefined) return undefined;
      const ready = await this.#gate(() => this.#apply(job, account, context));
      if (ready === undefined) await this.#discard(job);
      return ready;
    } catch {
      // The error is never quoted: it may hold what was pushed.
      this.#rollback(job);
      await this.#discard(job);
      // Every named part is refused: a part-level code covers a failed hand-over, and the account is never refused as a whole.
      this.#refuseNamed(job, true);
      return undefined;
    }
  }

  /** A new account that ends with nothing accepted is stopped and removed, so its key is held under no id. */
  async #discard(job: Job): Promise<void> {
    const account = job.made;
    if (account === undefined) return;
    job.made = undefined;
    try {
      await account.stop();
    } catch {
      this.#o.log.warn("pool push could not stop an account it did not keep", { account: job.id });
    } finally {
      this.#o.accounts.remove(job.id);
    }
  }

  /** The account to hand the accepted parts to, made when it is new; `undefined` when there is nothing to hand over. */
  #make(job: Job, context: PushContext): PushableAccount | undefined {
    if (job.refusal !== null) return undefined;
    if (this.#nothingPending(job)) {
      this.#rollback(job);
      return undefined;
    }
    const held = this.#o.accounts.get(job.id);
    const account = held ?? this.#o.accounts.create(job.id, context.startImmediately === true ? { startImmediately: true } : undefined);
    if (held === undefined) job.made = account;
    return account;
  }

  /**
   * Pass 3 for one account: commit its key identity, hand its accepted parts over, store their digests. Returns the
   * account when it is new to the process and ready to start.
   */
  async #apply(job: Job, account: PushableAccount, context: PushContext): Promise<PushableAccount | undefined> {
    const { registry } = this.#o;
    const key = job.key;
    const wantsKey = key !== undefined && job.parts.dmarketKey === undefined;
    const wantsSteam = job.steam !== undefined && job.parts.steam === undefined;
    const wantsWrites = job.writes !== undefined && !job.dropped;
    const changed: string[] = [];
    const digests: Partial<Record<"key" | "token" | "proxy" | "steamWrites", string>> = {};
    let steamId64: string | undefined;
    let dmarketAccountId: string | undefined;

    if (wantsKey) {
      const outcome = await account.setKey(key.publicKey, key.secretKey, key.dmarketAccountId);
      if (outcome.type === "held") {
        job.parts.dmarketKey = { outcome: "accepted", publicKey: key.publicKey };
        digests.key = key.digest;
        dmarketAccountId = key.dmarketAccountId;
        changed.push("dmarketKey");
      } else {
        job.parts.dmarketKey = { outcome: "refused", error: outcome.error, reason: outcome.reason };
      }
    }
    try {
      if (wantsSteam && job.steam !== undefined) {
        const steam = job.steam;
        const token = steam.token?.changed === true ? steam.token : undefined;
        const proxy = steam.proxy?.changed === true ? steam.proxy : undefined;
        // A token goes with its proxy whenever the proxy changes, the token itself changed or not.
        const handOver = proxy === undefined ? token : steam.token;
        const outcome = await account.setSteam(handOver?.value, proxy?.value);
        if (outcome.type === "held") {
          job.parts.steam = { outcome: "accepted", ...(steam.token === undefined ? {} : { steamId: steam.token.steamId }) };
          if (steam.token !== undefined) {
            digests.token = steam.token.digest;
            steamId64 = steam.token.steamId;
          }
          if (steam.proxy?.digest !== undefined) digests.proxy = steam.proxy.digest;
          if (token !== undefined) changed.push("steam.token");
          if (proxy !== undefined) {
            changed.push("steam.proxy");
            if (!job.isNew) this.#o.onProxyReplaced(job.id);
          }
        } else {
          job.parts.steam = { outcome: "refused", error: outcome.error, reason: outcome.reason };
        }
      }
      if (wantsWrites && job.writes !== undefined) {
        account.setSteamWrites(job.writes.enabled);
        job.parts.steamWrites = { outcome: "accepted" };
        digests.steamWrites = job.writes.digest;
        changed.push("steamWrites");
      }
    } catch (error) {
      // A held account keeps what the tracker already took: a key handed over before the throw is reported accepted and
      // committed, and the parts after it are refused. A new account has nothing to keep and is discarded by the caller.
      if (job.isNew || changed.length === 0) throw error;
      this.#refuseNamed(job, false);
    }

    if (changed.length === 0) {
      // Nothing was accepted: a new account leaves no trace, a held one stays as it was.
      this.#rollback(job);
      return undefined;
    }
    const committed = await registry.commit(
      job.id,
      {
        digests,
        ...(steamId64 === undefined ? {} : { steamId64 }),
        ...(dmarketAccountId === undefined ? {} : { dmarketAccountId }),
      },
      job.token,
    );
    this.#rollback(job);
    if (!committed.ok) {
      // The registry refused what the parts carried: those parts are not accepted.
      if (steamId64 !== undefined && committed.error.startsWith("STEAM")) this.#refuseSteam(job, committed.error);
      else this.#refuseKey(job, committed.error);
      return undefined;
    }
    // The account is the process's from the commit on: the store holds it, and nothing after this discards it.
    if (job.made !== undefined) {
      this.#o.accounts.keep(job.id);
      job.made = undefined;
    }
    // One audit line per mutated account, written before anything else can throw: the peer, the account and the parts
    // that changed, never a value.
    const parts = changed.join(",");
    this.#o.log.info("pool push applied", { peer: context.peer, account: job.id, parts });
    try {
      this.#o.onAccepted(job.id);
    } catch {
      // The error is never quoted: it may hold what was pushed.
      this.#o.log.warn("pool push could not report an account it applied", { peer: context.peer, account: job.id, parts });
    }
    return job.isNew ? account : undefined;
  }

  /** Refuses with an internal failure every named part, or only those that have no answer yet. */
  #refuseNamed(job: Job, overwrite: boolean): void {
    const open = (part: keyof Parts): boolean => overwrite || job.parts[part] === undefined;
    if (job.key !== undefined && open("dmarketKey")) this.#refuseKeyWith(job, "INTERNAL", REASON.internal);
    if (job.steam !== undefined && open("steam")) {
      const steamId = job.steam.token?.steamId;
      job.parts.steam = { outcome: "refused", ...(steamId === undefined ? {} : { steamId }), error: "INTERNAL", reason: REASON.internal };
    }
    if (job.writes !== undefined && open("steamWrites")) {
      job.parts.steamWrites = { outcome: "refused", error: "INTERNAL", reason: REASON.internal };
    }
  }

  #nothingPending(job: Job): boolean {
    const keyPending = job.key !== undefined && job.parts.dmarketKey === undefined;
    const steamPending = job.steam !== undefined && job.parts.steam === undefined;
    return !keyPending && !steamPending && (job.writes === undefined || job.dropped);
  }

  #refuseKey(job: Job, error: RegistryError): void {
    if (error === "POOL_FULL") {
      job.refusal = { error: "POOL_FULL", reason: REASON.poolFull };
      this.#rollback(job);
      return;
    }
    if (error === "DMARKET_KEY_ACCOUNT_CHANGED") {
      this.#refuseKeyWith(job, error, REMOVE_FIRST);
      return;
    }
    // A key that lost a race or sits under another id is held elsewhere, whichever identity the registry named.
    this.#refuseKeyWith(job, "DMARKET_ACCOUNT_HELD", HELD_ONCE);
    // A new account refused for its DMarket identity is not made.
    if (job.isNew) job.dropped = true;
  }

  #refuseKeyWith(job: Job, error: string, reason: string): void {
    const key = job.key;
    // The public key of a pair that is not well formed is never echoed.
    const echo = key !== undefined && isKeyPair(key.publicKey, key.secretKey) ? { publicKey: key.publicKey } : {};
    job.parts.dmarketKey = { outcome: "refused", ...echo, error, reason };
  }

  #refuseSteam(job: Job, error: RegistryError): void {
    if (error === "POOL_FULL") {
      job.refusal = { error: "POOL_FULL", reason: REASON.poolFull };
      this.#rollback(job);
      return;
    }
    if (error === "STEAM_WRONG_ACCOUNT") this.#refuseSteamWith(job, error, REMOVE_FIRST, true);
    else if (error === "STEAM_ID_INVALID") this.#refuseSteamWith(job, "INVALID_TOKEN", REASON.badToken, false);
    else this.#refuseSteamWith(job, "STEAM_ACCOUNT_HELD", HELD_ONCE, true);
  }

  /**
   * A new account whose token names a Steam account it cannot hold is not made: its other parts are not applied
   * either. The settling step answers them once every identity has been judged.
   */
  #refuseSteamWith(job: Job, error: string, reason: string, identity: boolean): void {
    const steamId = job.steam?.token?.steamId;
    job.parts.steam = { outcome: "refused", ...(steamId === undefined ? {} : { steamId }), error, reason };
    if (!identity || !job.isNew) return;
    job.dropped = true;
  }

  /**
   * Answers every named part of a dropped new account that has no answer yet: it was not created, so it was not judged.
   * A key not yet checked is left open unless `keyChecked`.
   */
  #settleNotCreated(job: Job, keyChecked: boolean): void {
    const notCreated = { outcome: "refused", error: "ACCOUNT_NOT_CREATED", reason: REASON.notCreated } as const;
    if (job.key !== undefined && job.parts.dmarketKey === undefined && keyChecked) {
      const echo = isKeyPair(job.key.publicKey, job.key.secretKey) ? { publicKey: job.key.publicKey } : {};
      job.parts.dmarketKey = { ...notCreated, ...echo };
    }
    if (job.steam !== undefined && job.parts.steam === undefined) {
      const steamId = job.steam.token?.steamId;
      job.parts.steam = { ...notCreated, ...(steamId === undefined ? {} : { steamId }) };
    }
    if (job.writes !== undefined && job.parts.steamWrites === undefined) job.parts.steamWrites = notCreated;
  }

  async #limited<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await this.#gate(run);
    } catch {
      // Whatever kept DMarket from answering, the key was not checked: the push can be repeated.
      return { type: "unreachable" } as T;
    }
  }

  /** Runs under the shared limit of {@link MAX_KEY_CHECKS} at once. */
  async #gate<T>(run: () => Promise<T>): Promise<T> {
    if (this.#checking >= MAX_KEY_CHECKS) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#checking += 1;
    try {
      return await run();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#checking -= 1;
      else next();
    }
  }
}

/** Waits until each of these accounts is over the stage, one that failed in it included: its failure is its own. */
async function awaitAll(stage: ReadonlyMap<Job, Promise<unknown>>, jobs: readonly Job[]): Promise<void> {
  await Promise.allSettled(jobs.flatMap((job) => stage.get(job) ?? []));
}

/** The result of one job, in the shape the contract answers. */
function answer(job: Job): AccountPushResult {
  const accountId = job.id === "" ? null : job.id;
  if (job.refusal !== null) return { index: job.index, accountId, refusal: job.refusal, parts: {} };
  const parts: Parts = {};
  if (job.parts.dmarketKey !== undefined) parts.dmarketKey = job.parts.dmarketKey;
  if (job.parts.steam !== undefined) parts.steam = job.parts.steam;
  if (job.parts.steamWrites !== undefined) parts.steamWrites = job.parts.steamWrites;
  return { index: job.index, accountId, refusal: null, parts };
}

/** The canonical Steam id the token's subject names, or `undefined` for a token that is not a Steam access token. */
function steamIdOf(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null || !("sub" in claims) || typeof claims.sub !== "string") return undefined;
    return canonicalSteamId(claims.sub);
  } catch {
    return undefined;
  }
}

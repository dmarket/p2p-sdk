import type { PartKind } from "./digest.js";

/** The refusal codes the registry decides. */
export type RegistryError =
  | "POOL_FULL"
  | "DMARKET_ACCOUNT_HELD"
  | "DMARKET_KEY_ACCOUNT_CHANGED"
  | "STEAM_ACCOUNT_HELD"
  | "STEAM_WRONG_ACCOUNT"
  | "STEAM_ID_INVALID";

/** Names the push that made a reservation; only that push's `rollback` undoes it. */
export interface ReservationToken {
  readonly accountId: string;
}

export type RegistryResult = { ok: true } | { ok: false; error: RegistryError };
export type ReserveResult = { ok: true; token: ReservationToken } | { ok: false; error: RegistryError };

/** What a push has learned about an account; the DMarket account id comes from the key check, the Steam id from the token. */
export interface Identity {
  steamId64?: string;
  dmarketAccountId?: string;
  digests?: Partial<Record<PartKind, string>>;
  /** The tracker library's account handle, opaque to the registry. */
  handle?: unknown;
}

const STEAM_ID = /^7656119[0-9]{10}$/;

/** The canonical decimal Steam id, or `undefined` for a leading zero or anything outside the Steam id range. */
export function canonicalSteamId(raw: string): string | undefined {
  return STEAM_ID.test(raw) ? raw : undefined;
}

interface Entry {
  /** `true` once a part was committed; before that the entry is only a reservation. */
  committed: boolean;
  steamId64?: string;
  dmarketAccountId?: string;
  digests: Partial<Record<PartKind, string>>;
  handle?: unknown;
  /** Reserved while a key check is pending, not yet part of the held account. */
  pendingSteamId64?: string | undefined;
  pendingPublicKey?: string | undefined;
  /** Reserved once a key check named the DMarket account, until the key part is committed or refused. */
  pendingDmarketAccountId?: string | undefined;
  /** The pushes holding a reservation on this entry. */
  holders: Set<ReservationToken>;
  pendingSteamOwner?: ReservationToken | undefined;
  pendingKeyOwner?: ReservationToken | undefined;
  pendingDmarketOwner?: ReservationToken | undefined;
}

/**
 * The in-memory registry: Account id to Seller account, with an index per identity so one DMarket account and one Steam
 * account belong to at most one Account id. It holds no credential, only identities, part digests and an opaque handle.
 *
 * `admit` and the `check*` functions decide and change nothing. `reserve`, `rollback` and `release` change the registry
 * in one synchronous step; `commit` runs through a single writer queue, so no two mutations interleave across an await.
 */
export class Registry {
  readonly #limit: number;
  readonly #entries = new Map<string, Entry>();
  readonly #steamIndex = new Map<string, string>();
  readonly #dmarketIndex = new Map<string, string>();
  readonly #keyReservations = new Map<string, string>();
  readonly #dmarketReservations = new Map<string, string>();
  #writer: Promise<unknown> = Promise.resolve();

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** `held` for an Account id the process knows, `new` for one that fits the limit, else `POOL_FULL`. */
  admit(accountId: string): "new" | "held" | "POOL_FULL" {
    if (this.#entries.has(accountId)) return "held";
    return this.#entries.size >= this.#limit ? "POOL_FULL" : "new";
  }

  checkDmarket(accountId: string, dmarketAccountId: string): "DMARKET_ACCOUNT_HELD" | "DMARKET_KEY_ACCOUNT_CHANGED" | undefined {
    const owner = this.#dmarketIndex.get(dmarketAccountId) ?? this.#dmarketReservations.get(dmarketAccountId);
    if (owner !== undefined && owner !== accountId) return "DMARKET_ACCOUNT_HELD";
    const held = this.#entries.get(accountId)?.dmarketAccountId;
    return held !== undefined && held !== dmarketAccountId ? "DMARKET_KEY_ACCOUNT_CHANGED" : undefined;
  }

  /**
   * Whether another Account id holds the DMarket account, counting committed holders only: a reservation of a push that
   * may still fail is not a holder.
   */
  checkDmarketHeld(accountId: string, dmarketAccountId: string): "DMARKET_ACCOUNT_HELD" | undefined {
    const owner = this.#dmarketIndex.get(dmarketAccountId);
    return owner !== undefined && owner !== accountId ? "DMARKET_ACCOUNT_HELD" : undefined;
  }

  checkSteam(accountId: string, raw: string): "STEAM_ACCOUNT_HELD" | "STEAM_WRONG_ACCOUNT" | "STEAM_ID_INVALID" | undefined {
    const steamId64 = canonicalSteamId(raw);
    if (steamId64 === undefined) return "STEAM_ID_INVALID";
    const owner = this.#steamIndex.get(steamId64);
    if (owner !== undefined && owner !== accountId) return "STEAM_ACCOUNT_HELD";
    const held = this.#entries.get(accountId)?.steamId64;
    return held !== undefined && held !== steamId64 ? "STEAM_WRONG_ACCOUNT" : undefined;
  }

  isUnchanged(accountId: string, kind: PartKind, digest: string): boolean {
    const held = this.#entries.get(accountId)?.digests[kind];
    return held !== undefined && held === digest;
  }

  /** Whether a part was accepted for the account and its digest is held. */
  holdsPart(accountId: string, kind: PartKind): boolean {
    return this.#entries.get(accountId)?.digests[kind] !== undefined;
  }

  holds(accountId: string): boolean {
    return this.#entries.get(accountId)?.committed === true;
  }

  /**
   * Records the Steam id, the public key and the DMarket account id a push is about to check or commit, before the
   * caller awaits, so a second push of any of them under another Account id is refused at once. Nothing changes when it
   * refuses. Pass the token of an earlier call to extend that push's reservation; the result's token is what
   * {@link Registry.rollback} undoes, and only that.
   */
  reserve(
    accountId: string,
    claim: { steamId64?: string; publicKey?: string; dmarketAccountId?: string },
    owner?: ReservationToken,
  ): ReserveResult {
    const entry = this.#entries.get(accountId);
    if (entry === undefined && this.admit(accountId) === "POOL_FULL") return { ok: false, error: "POOL_FULL" };
    let steamId64: string | undefined;
    if (claim.steamId64 !== undefined) {
      const refusal = this.checkSteam(accountId, claim.steamId64);
      if (refusal !== undefined) return { ok: false, error: refusal };
      steamId64 = canonicalSteamId(claim.steamId64);
      if (entry?.pendingSteamId64 !== undefined && entry.pendingSteamOwner !== owner) return { ok: false, error: "STEAM_ACCOUNT_HELD" };
    }
    // A public key is hex in either case: one key in two cases is one key.
    const publicKey = claim.publicKey?.toLowerCase();
    if (publicKey !== undefined) {
      const keyOwner = this.#keyReservations.get(publicKey);
      if (keyOwner !== undefined && keyOwner !== accountId) return { ok: false, error: "DMARKET_ACCOUNT_HELD" };
      if (entry?.pendingPublicKey !== undefined && entry.pendingKeyOwner !== owner) return { ok: false, error: "DMARKET_ACCOUNT_HELD" };
    }
    if (claim.dmarketAccountId !== undefined) {
      const refusal = this.checkDmarket(accountId, claim.dmarketAccountId);
      if (refusal !== undefined) return { ok: false, error: refusal };
      if (entry?.pendingDmarketAccountId !== undefined && entry.pendingDmarketOwner !== owner) {
        return { ok: false, error: "DMARKET_ACCOUNT_HELD" };
      }
    }

    const target = entry ?? this.#create(accountId);
    const token: ReservationToken = owner ?? { accountId };
    target.holders.add(token);
    if (steamId64 !== undefined && steamId64 !== target.steamId64) {
      this.#dropPendingSteam(accountId, target);
      target.pendingSteamId64 = steamId64;
      target.pendingSteamOwner = token;
      this.#steamIndex.set(steamId64, accountId);
    }
    if (publicKey !== undefined) {
      this.#dropPendingKey(target);
      target.pendingPublicKey = publicKey;
      target.pendingKeyOwner = token;
      this.#keyReservations.set(publicKey, accountId);
    }
    if (claim.dmarketAccountId !== undefined) {
      this.#dropPendingDmarket(target);
      target.pendingDmarketAccountId = claim.dmarketAccountId;
      target.pendingDmarketOwner = token;
      this.#dmarketReservations.set(claim.dmarketAccountId, accountId);
    }
    return { ok: true, token };
  }

  /**
   * Makes the accepted identities and digests part of the held account, through the writer queue. Every index is
   * checked again here, the DMarket account id learned from the key check included; the loser of a race is refused and
   * its reservation rolled back.
   */
  commit(accountId: string, identity: Identity, owner?: ReservationToken): Promise<RegistryResult> {
    const run = this.#writer.then(() => this.#commit(accountId, identity, owner));
    this.#writer = run.catch(() => undefined);
    return run;
  }

  /**
   * Frees what one push reserved and nothing another push reserved; a held account keeps what it holds, and an entry
   * disappears only when it was never committed and no other push still holds it.
   */
  rollback(token: ReservationToken): void {
    const entry = this.#entries.get(token.accountId);
    if (entry === undefined || !entry.holders.delete(token)) return;
    if (entry.pendingSteamOwner === token) this.#dropPendingSteam(token.accountId, entry);
    if (entry.pendingKeyOwner === token) this.#dropPendingKey(entry);
    if (entry.pendingDmarketOwner === token) this.#dropPendingDmarket(entry);
    if (!entry.committed && entry.holders.size === 0) this.#entries.delete(token.accountId);
  }

  /** Frees the Account id and both identity indices. */
  release(accountId: string): void {
    const entry = this.#entries.get(accountId);
    if (entry === undefined) return;
    this.#dropPendingSteam(accountId, entry);
    this.#dropPendingKey(entry);
    this.#dropPendingDmarket(entry);
    if (entry.steamId64 !== undefined) this.#steamIndex.delete(entry.steamId64);
    if (entry.dmarketAccountId !== undefined) this.#dmarketIndex.delete(entry.dmarketAccountId);
    this.#entries.delete(accountId);
  }

  /** Frees the Account id behind the commits already queued, so a queued commit cannot bring it back. */
  releaseQueued(accountId: string): Promise<void> {
    const run = this.#writer.then(() => {
      this.release(accountId);
    });
    this.#writer = run.catch(() => undefined);
    return run;
  }

  /** The handle the commit stored for this Account id. */
  handle(accountId: string): unknown {
    return this.#entries.get(accountId)?.handle;
  }

  /** Serialises as a count only: no identity, digest or handle leaves the registry. */
  toJSON(): { accounts: number; limit: number } {
    return { accounts: this.#entries.size, limit: this.#limit };
  }

  #create(accountId: string): Entry {
    const entry: Entry = { committed: false, digests: {}, holders: new Set() };
    this.#entries.set(accountId, entry);
    return entry;
  }

  #dropPendingSteam(accountId: string, entry: Entry): void {
    if (entry.pendingSteamId64 !== undefined && this.#steamIndex.get(entry.pendingSteamId64) === accountId) {
      this.#steamIndex.delete(entry.pendingSteamId64);
    }
    entry.pendingSteamId64 = undefined;
    entry.pendingSteamOwner = undefined;
  }

  #dropPendingKey(entry: Entry): void {
    if (entry.pendingPublicKey !== undefined) this.#keyReservations.delete(entry.pendingPublicKey);
    entry.pendingPublicKey = undefined;
    entry.pendingKeyOwner = undefined;
  }

  #dropPendingDmarket(entry: Entry): void {
    if (entry.pendingDmarketAccountId !== undefined) this.#dmarketReservations.delete(entry.pendingDmarketAccountId);
    entry.pendingDmarketAccountId = undefined;
    entry.pendingDmarketOwner = undefined;
  }

  #commit(accountId: string, identity: Identity, owner?: ReservationToken): RegistryResult {
    const refusal = this.#refusal(accountId, identity);
    if (refusal !== undefined) {
      if (owner !== undefined) this.rollback(owner);
      return { ok: false, error: refusal };
    }
    const entry = this.#entries.get(accountId) ?? this.#create(accountId);
    if (identity.steamId64 !== undefined) {
      const steamId64 = canonicalSteamId(identity.steamId64);
      if (steamId64 !== undefined) {
        if (entry.pendingSteamId64 === steamId64) {
          entry.pendingSteamId64 = undefined;
          entry.pendingSteamOwner = undefined;
        }
        entry.steamId64 = steamId64;
        this.#steamIndex.set(steamId64, accountId);
      }
    }
    if (identity.dmarketAccountId !== undefined) {
      if (owner !== undefined && entry.pendingKeyOwner === owner) this.#dropPendingKey(entry);
      if (entry.pendingDmarketAccountId === identity.dmarketAccountId) this.#dropPendingDmarket(entry);
      entry.dmarketAccountId = identity.dmarketAccountId;
      this.#dmarketIndex.set(identity.dmarketAccountId, accountId);
    }
    Object.assign(entry.digests, identity.digests);
    if (identity.handle !== undefined) entry.handle = identity.handle;
    entry.committed = true;
    return { ok: true };
  }

  #refusal(accountId: string, identity: Identity): RegistryError | undefined {
    if (!this.#entries.has(accountId) && this.admit(accountId) === "POOL_FULL") return "POOL_FULL";
    if (identity.steamId64 !== undefined) {
      const refusal = this.checkSteam(accountId, identity.steamId64);
      if (refusal !== undefined) return refusal;
    }
    return identity.dmarketAccountId === undefined ? undefined : this.checkDmarket(accountId, identity.dmarketAccountId);
  }
}

import type { CreateAccountOptions } from "../account/account.js";
import type { AccountIdentity } from "../health/pool-health.js";
import type { Health } from "../health/tracker.js";
import type { PushableAccount } from "./push.js";

/** A deal an account still tracks; `deadline` is `null` when the heartbeat gave none. */
export interface OpenDeal {
  dealId: string;
  deadline: string | null;
}

/** A Seller account as the pool holds it: pushable, with its open deals and a stop. */
export interface StoredAccount extends PushableAccount {
  openDeals(): OpenDeal[];
  /** Who the account is, for Pool health: no secret, token or proxy; and how it is doing. */
  identity(): AccountIdentity;
  health(): Health;
  stop(): Promise<void>;
}

/** Makes the account for an Account id, its tracker built and not started. */
export interface AccountMaker {
  create(accountId: string, options?: CreateAccountOptions): StoredAccount;
}

/** The process's one set of Seller accounts by Account id: push creates and reads them, removal drops them. */
export class AccountStore {
  readonly #maker: AccountMaker;
  /** Every account made, in the order it was made, kept or not. */
  readonly #made = new Map<string, StoredAccount>();
  /** The Account ids kept: nothing lists or reads an account until the push that made it commits. */
  readonly #kept = new Set<string>();

  constructor(maker: AccountMaker) {
    this.#maker = maker;
  }

  /** Makes the account for an Account id; it is held by the store only once {@link keep} is called for it. */
  create(accountId: string, options?: CreateAccountOptions): StoredAccount {
    const account = this.#maker.create(accountId, options);
    this.#made.set(accountId, account);
    this.#kept.delete(accountId);
    return account;
  }

  /** Holds the account made for an Account id, once the registry committed it. */
  keep(accountId: string): void {
    if (this.#made.has(accountId)) this.#kept.add(accountId);
  }

  get(accountId: string): StoredAccount | undefined {
    return this.#kept.has(accountId) ? this.#made.get(accountId) : undefined;
  }

  /** The accounts held, with their Account ids, in the order they were made. */
  entries(): [string, StoredAccount][] {
    return [...this.#made.entries()].filter(([id]) => this.#kept.has(id));
  }

  remove(accountId: string): void {
    this.#made.delete(accountId);
    this.#kept.delete(accountId);
  }
}

import type { Log } from "../log.js";
import type { AccountStore } from "./accounts.js";
import type { Registry } from "./registry.js";

/** A deal an operator's removal abandons or is refused for; `deadline` is `null` when the heartbeat gave none. */
export interface AffectedDeal {
  dealId: string;
  deadline: string | null;
}

export interface RemovalResult {
  accountId: string;
  forced: boolean;
  /** The open deals a forced removal abandoned; empty otherwise. */
  affectedDeals: AffectedDeal[];
}

export type RemovalOutcome =
  | { ok: true; result: RemovalResult }
  | { ok: false; error: "ACCOUNT_NOT_FOUND" }
  | { ok: false; error: "ACCOUNT_HAS_OPEN_DEALS"; details: { openDeals: AffectedDeal[] } };

/**
 * One mutex per Account id: a removal and the pushes of one id run one after the other. A batch push takes its ids'
 * locks one at a time in sorted order, so a later request for an id the batch has not reached yet may run first.
 */
export class AccountLocks {
  readonly #tails = new Map<string, Promise<unknown>>();

  run<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#tails.get(accountId) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    this.#tails.set(accountId, tail);
    void tail.then(() => {
      if (this.#tails.get(accountId) === tail) this.#tails.delete(accountId);
    });
    return run;
  }

  /** Runs `fn` holding every id's lock, taken in sorted order so that two callers naming the same ids never wait on each other. */
  runAll<T>(accountIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(accountIds)].sort();
    return sorted.reduceRight<() => Promise<T>>((inner, id) => () => this.run(id, inner), fn)();
  }
}

export interface RemovalDeps {
  registry: Registry;
  accounts: AccountStore;
  watchdog: { unwatch(accountId: string): void };
  log: Log;
  locks: AccountLocks;
  /** Counts a forced removal in the 10-minute window the health surface reports. */
  recordForcedRemoval: () => void;
}

/** Removal of a Seller account from the process: refused while deals are open, unless forced. The journal on disk stays. */
export class AccountRemoval {
  readonly #deps: RemovalDeps;

  constructor(deps: RemovalDeps) {
    this.#deps = deps;
  }

  removeAccount(accountId: string, force: boolean, context: { peer: string }): Promise<RemovalOutcome> {
    return this.#deps.locks.run(accountId, () => this.#remove(accountId, force, context.peer));
  }

  async #remove(accountId: string, force: boolean, peer: string): Promise<RemovalOutcome> {
    const { registry, accounts, watchdog, log, recordForcedRemoval } = this.#deps;
    const account = accounts.get(accountId);
    if (!registry.holds(accountId) || account === undefined) return { ok: false, error: "ACCOUNT_NOT_FOUND" };
    const openDeals = account.openDeals();
    if (!force && openDeals.length > 0) {
      return { ok: false, error: "ACCOUNT_HAS_OPEN_DEALS", details: { openDeals } };
    }

    try {
      await account.stop();
    } catch (e) {
      // A stop that failed must not wedge the id: the account is released all the same, and the failure is logged.
      log.accountError(accountId, "ACCOUNT_STOP_FAILED", "account stop failed; the account is released all the same", {
        errorClass: e instanceof Error ? e.name : typeof e,
      });
    }
    accounts.remove(accountId);
    watchdog.unwatch(accountId);
    log.removeAccount(accountId);
    await registry.releaseQueued(accountId);

    const affectedDeals = force ? openDeals : [];
    if (force) recordForcedRemoval();
    log.info("account removed", {
      account: accountId,
      peer,
      forced: String(force),
      affectedDeals: String(affectedDeals.length),
    });
    return { ok: true, result: { accountId, forced: force, affectedDeals } };
  }
}

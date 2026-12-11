import type {
  ProofOutcome,
  SteamTokenPushResult,
  TradingApiKeyPushResult,
  TrackerState,
} from "@dmarket/p2p-tracker-headless";

import { HealthTracker, type Health } from "../health/tracker.js";

/**
 * The health of one Seller account: the health reducer over one tracker's events, pushes and state, kept clean of the
 * deals the tracker no longer tracks after every event, not only when health is read. No process-level problem is
 * raised here; Pool health composes those.
 */
export class AccountHealth {
  readonly #reducer: HealthTracker;
  readonly #state: () => TrackerState;

  /** `state` is the account's tracker's state now, read after each event for the deals it tracks. */
  constructor(state: () => TrackerState, nowMs: () => number, accountId?: string) {
    this.#reducer = accountId === undefined ? new HealthTracker(nowMs) : new HealthTracker(nowMs, undefined, undefined, accountId);
    this.#state = state;
  }

  /** One of the tracker's events, the JSON string `onEvent` gives. */
  onEvent(json: string): void {
    this.#reducer.onEvent(json);
    this.#prune();
  }

  /** How a proof ended; the loop's event about it follows and prunes. */
  proofOutcome(outcome: ProofOutcome): void {
    this.#reducer.proofOutcome(outcome);
  }

  steamTokenPushed(result: SteamTokenPushResult): void {
    this.#reducer.steamTokenPushed(result);
  }

  tradingApiKeyPushed(result: TradingApiKeyPushResult): void {
    this.#reducer.tradingApiKeyPushed(result);
  }

  /** The account's health right now. */
  snapshot(): Health {
    const state = this.#state();
    this.#reducer.prune(state.trackedDealIds);
    return this.#reducer.snapshot(state);
  }

  /** The tracker's state is not readable once it is stopped: nothing is tracked then, and nothing is kept. */
  #prune(): void {
    try {
      this.#reducer.prune(this.#state().trackedDealIds);
    } catch {
      this.#reducer.prune([]);
    }
  }
}

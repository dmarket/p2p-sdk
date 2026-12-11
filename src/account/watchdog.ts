/** A cycle that has not progressed for this long is stalled. */
export const STALL_AFTER_MS = 5 * 60_000;
/** How often the process-wide timer checks every account. */
export const CHECK_EVERY_MS = 30_000;

/** The tracker state's cycle timestamps: the only thing the watchdog reads of an account. */
export interface CycleProgress {
  /** When the current cycle started; `null` between cycles. */
  readonly cycleStartedAtMs: number | null;
  /** When the last cycle ended, finished or threw. */
  readonly lastCycleEndedAtMs: number | null;
  /** When the driver's next cycle is due; `null` before start and after stop. */
  readonly nextCycleDueAtMs: number | null;
}

interface Watched {
  readonly progress: () => CycleProgress;
  readonly onStalled: (stalled: boolean) => void;
  stalled: boolean;
}

/**
 * Marks an account's cycle stalled after 5 minutes without progress: a cycle running longer than that (a running proof
 * is part of it), or a next cycle due longer ago than that with none started. A wait for a proof slot is no part of a
 * cycle, so it never stalls one. One timer serves every account; a fault of one account's check stays in it.
 */
export class StallWatchdog {
  readonly #accounts = new Map<string, Watched>();
  readonly #nowMs: () => number;
  #timer: NodeJS.Timeout | null = null;

  constructor(nowMs: () => number = Date.now) {
    this.#nowMs = nowMs;
  }

  /** Watches `id`; `onStalled` hears each change of its verdict. */
  watch(id: string, progress: () => CycleProgress, onStalled: (stalled: boolean) => void): void {
    this.#accounts.set(id, { progress, onStalled, stalled: false });
  }

  unwatch(id: string): void {
    this.#accounts.delete(id);
  }

  isStalled(id: string): boolean {
    return this.#accounts.get(id)?.stalled ?? false;
  }

  /** Checks every watched account now. */
  check(): void {
    const now = this.#nowMs();
    for (const watched of this.#accounts.values()) {
      try {
        const stalled = isStalled(watched.progress(), now);
        if (stalled === watched.stalled) continue;
        watched.stalled = stalled;
        watched.onStalled(stalled);
      } catch {
        // A tracker that cannot be read (stopped) or a callback that threw: nothing to say of this account, and the
        // others are still checked.
      }
    }
  }

  /** Starts the one timer; the process may exit with it running. */
  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      this.check();
    }, CHECK_EVERY_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}

function isStalled(progress: CycleProgress, now: number): boolean {
  const { cycleStartedAtMs, nextCycleDueAtMs } = progress;
  if (cycleStartedAtMs !== null) return now - cycleStartedAtMs > STALL_AFTER_MS;
  return nextCycleDueAtMs !== null && now - nextCycleDueAtMs > STALL_AFTER_MS;
}

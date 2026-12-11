import { monitorEventLoopDelay } from "node:perf_hooks";

import { readMemoryLimit, residentBytes } from "../memory.js";

/** Scheduling lag p99 above this raises `SCHEDULING_LAG`, in milliseconds. */
const LAG_LIMIT_MS = 100;

/** How often the event-loop delay is sampled, in milliseconds. */
const LAG_RESOLUTION_MS = 20;

/** How long a lag sample counts, in milliseconds: the histogram is reset once a window has passed. */
const LAG_WINDOW_MS = 60_000;

/** The problems that belong to the process or the pool rather than to one account. */
export type ProcessProblemCode =
  | "PROVER_MEMORY_LOW"
  | "MEMORY_LIMIT_UNKNOWN"
  | "PROOF_BACKLOG"
  | "SCHEDULING_LAG"
  | "RATE_LIMITED_POOL"
  | "NOTARY_UNAVAILABLE"
  | "ACCOUNTS_WITHOUT_STEAM_PROXY"
  | "PROCESS_PROXY_IGNORED"
  | "MANAGEMENT_NOT_LOCAL";

/** The process's memory against what the prover pool needs; fills `PoolHealth.memory`. */
export interface ProverMemory {
  /** The container's limit, else the machine's memory; `null` when none can be read. */
  limitBytes: number | null;
  residentBytes: number;
  /** Pool size times one proof slot's `prover.peakMemoryMb`; 0 with `prover.enabled: false`. */
  proverBudgetBytes: number;
  /** How much the limit falls short of resident plus the prover budget; 0 when enough or unknown. */
  missingBytes: number;
  problem: Extract<ProcessProblemCode, "PROVER_MEMORY_LOW" | "MEMORY_LIMIT_UNKNOWN"> | null;
}

export interface ProverMemoryReaders {
  readLimit(): Promise<number | null>;
  residentBytes(): number;
}

const defaultMemoryReaders: ProverMemoryReaders = { readLimit: readMemoryLimit, residentBytes };

/** Checks that the memory limit holds this process and a prover budget of `proverBudgetBytes` beside it. */
export async function checkProverMemory(
  proverBudgetBytes: number,
  readers: ProverMemoryReaders = defaultMemoryReaders,
): Promise<ProverMemory> {
  return measured(await readers.readLimit(), readers.residentBytes(), proverBudgetBytes);
}

function measured(limit: number | null, resident: number, proverBudgetBytes: number): ProverMemory {
  if (limit === null) {
    return {
      limitBytes: null,
      residentBytes: resident,
      proverBudgetBytes,
      missingBytes: 0,
      problem: "MEMORY_LIMIT_UNKNOWN",
    };
  }
  const missingBytes = Math.max(0, resident + proverBudgetBytes - limit);
  return {
    limitBytes: limit,
    residentBytes: resident,
    proverBudgetBytes,
    missingBytes,
    problem: missingBytes > 0 ? "PROVER_MEMORY_LOW" : null,
  };
}

/** The prover budget of `poolSize` proof slots of `peakMb` each; none when the process makes no proof. */
export function proverBudgetBytes(enabled: boolean, poolSize: number, peakMb: number): number {
  return enabled ? poolSize * peakMb * 1_000_000 : 0;
}

/**
 * The prover memory check. The limit is read on `refresh` only (at start and after a push that adds accounts), so a
 * health read never touches the file system; the resident size is read again on each `current`, which costs one
 * `process.memoryUsage.rss()`, so health follows the process's memory as it grows.
 */
export class ProverMemoryCache {
  private limit: number | null = null;

  constructor(
    private readonly budgetBytes: number,
    private readonly readers: ProverMemoryReaders = defaultMemoryReaders,
  ) {}

  /** Reads the limit again. */
  async refresh(): Promise<void> {
    this.limit = await this.readers.readLimit();
  }

  current(): ProverMemory {
    return measured(this.limit, this.readers.residentBytes(), this.budgetBytes);
  }
}

/** The part of `perf_hooks.IntervalHistogram` that `SchedulingLag` uses; percentiles are in nanoseconds. */
export interface LagHistogram {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  percentile(percentile: number): number;
}

/** The shared event loop's scheduling lag, p99 over a rolling window. */
export class SchedulingLag {
  private readonly histogram: LagHistogram;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: { histogram?: LagHistogram } = {}) {
    this.histogram = options.histogram ?? monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  }

  start(): void {
    this.histogram.enable();
    this.timer ??= setInterval(() => {
      this.histogram.reset();
    }, LAG_WINDOW_MS).unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.histogram.disable();
  }

  /** The p99 lag in milliseconds. */
  p99Ms(): number {
    return this.histogram.percentile(99) / 1e6;
  }

  problem(): Extract<ProcessProblemCode, "SCHEDULING_LAG"> | null {
    return this.p99Ms() > LAG_LIMIT_MS ? "SCHEDULING_LAG" : null;
  }
}

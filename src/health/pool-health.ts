import type { ProofRequestState, ProverPoolState } from "@dmarket/p2p-tracker-headless";

import type { StartupFinding } from "../startup-checks.js";
import { isoInstant } from "../time.js";
import type { ProcessProblemCode, ProverMemory } from "./process.js";
import { SEVERITY_RANK, type ProblemCode, type Severity } from "./problems.js";
import type { Health, Problem } from "./tracker.js";

/** Scheduling lag p99 above this, in milliseconds, is a slowdown of the whole process (the same limit as `SchedulingLag`). */
const LAG_LIMIT_MS = 100;

/** How long the `security` counters look back, in minutes: one bucket per minute. */
const SECURITY_WINDOW_MINUTES = 10;
const MINUTE_MS = 60_000;

export type { ProcessProblemCode };

/** A deal a pool problem holds up, with the account it belongs to and the time it lapses when known. */
export interface PoolAffectedDeal {
  readonly accountId: string;
  readonly dealId: string;
  readonly deadline: string | null;
}

export interface ProcessProblem {
  readonly code: ProcessProblemCode | ProblemCode;
  readonly severity: Severity;
  /** `process`: the process as a whole; `pool`: raised from the accounts. */
  readonly scope: "process" | "pool";
  readonly since: string;
  readonly message: string;
  /** How many accounts the problem is open on; `null` when it is the process's own. */
  readonly accountsAffected: number | null;
  readonly affectedDeals: readonly PoolAffectedDeal[];
}

/** One proof request of an account, in the SDK's output form. */
export interface ProofRequest {
  readonly dealId: string;
  readonly kind: "status" | "hold_expiry";
  readonly state: "queued" | "proving" | "failing";
  readonly deadline: string | null;
  readonly position: number | null;
  readonly predictedFinishAt: string | null;
  readonly atRisk: boolean;
}

export interface AccountHealth {
  readonly accountId: string;
  readonly status: Health["status"];
  readonly publicKey: string | null;
  readonly steamId: string | null;
  readonly steamWrites: boolean;
  readonly steamTokenExpiresAt: string | null;
  readonly steamProxy: Health["steamProxy"];
  readonly lastHeartbeatAt: string | null;
  readonly problems: readonly Problem[];
  readonly proofs: readonly ProofRequest[];
}

/** The counts the `security` block carries: events in the last ten minutes, never a peer or a value. */
export interface SecurityCounts {
  readonly proxyReplacements10m: number;
  readonly forcedRemovals10m: number;
  readonly unauthorized10m: number;
}

export interface PoolHealth {
  readonly alive: true;
  readonly configured: boolean;
  readonly accountsHeld: number;
  readonly accountsWithProblems: number;
  readonly poolSizeLimit: number;
  readonly version: string;
  readonly libraryVersion: string;
  readonly proofPool: {
    readonly size: number;
    readonly running: number;
    readonly queued: number;
    readonly atRisk: readonly PoolAffectedDeal[];
  };
  readonly schedulingLagP99Ms: number;
  readonly memory: {
    readonly limitBytes: number | null;
    readonly residentBytes: number;
    readonly proverBudgetBytes: number;
    readonly missingBytes: number;
  };
  readonly security: SecurityCounts;
  readonly problems: readonly ProcessProblem[];
  readonly accounts: readonly AccountHealth[];
}

/** Who an account is: never a secret, a token or a proxy. */
export interface AccountIdentity {
  readonly publicKey: string | null;
  readonly steamId: string | null;
  readonly steamWrites: boolean;
}

/** An account the process holds, with its identity and its health. */
export interface HeldAccount extends AccountIdentity {
  readonly accountId: string;
  readonly health: Health;
}

/** The accounts of a store, as `PoolHealthSources.accounts` wants them: read from the one store, never a second map. */
export function heldAccounts(
  store: { entries(): Iterable<readonly [string, { identity(): AccountIdentity; health(): Health }]> },
): HeldAccount[] {
  return [...store.entries()].map(([accountId, account]) => ({ accountId, ...account.identity(), health: account.health() }));
}

/** Everything pool health is composed from; each is read afresh at every `compose`. */
export interface PoolHealthSources {
  accounts(): readonly HeldAccount[];
  readonly poolSizeLimit: number;
  proofPool(): ProverPoolState;
  memory(): ProverMemory;
  schedulingLagP99Ms(): number;
  /** The edge rate guard: set `holdUntilMs` while it holds every account's DMarket requests. */
  rateGuard(): { answers: number; inFlight: number; holdUntilMs: number | null };
  readonly startupFindings: readonly StartupFinding[];
  security(): SecurityCounts;
  nowMs(): number;
  readonly version: string;
  readonly libraryVersion: string;
}

type Counter = "proxyReplacements" | "forcedRemovals" | "unauthorized";

/** Sliding ten-minute event counters in per-minute buckets: bounded memory, counts only. */
export class SecurityCounters {
  private readonly minutes: Record<Counter, number[]> = {
    proxyReplacements: new Array<number>(SECURITY_WINDOW_MINUTES).fill(-1),
    forcedRemovals: new Array<number>(SECURITY_WINDOW_MINUTES).fill(-1),
    unauthorized: new Array<number>(SECURITY_WINDOW_MINUTES).fill(-1),
  };
  private readonly counts: Record<Counter, number[]> = {
    proxyReplacements: new Array<number>(SECURITY_WINDOW_MINUTES).fill(0),
    forcedRemovals: new Array<number>(SECURITY_WINDOW_MINUTES).fill(0),
    unauthorized: new Array<number>(SECURITY_WINDOW_MINUTES).fill(0),
  };

  constructor(private readonly nowMs: () => number = Date.now) {}

  recordProxyReplacement(): void {
    this.record("proxyReplacements");
  }

  recordForcedRemoval(): void {
    this.record("forcedRemovals");
  }

  recordUnauthorized(): void {
    this.record("unauthorized");
  }

  snapshot(): SecurityCounts {
    const now = this.minuteNow();
    return {
      proxyReplacements10m: this.sum("proxyReplacements", now),
      forcedRemovals10m: this.sum("forcedRemovals", now),
      unauthorized10m: this.sum("unauthorized", now),
    };
  }

  private minuteNow(): number {
    return Math.floor(this.nowMs() / MINUTE_MS);
  }

  private record(counter: Counter): void {
    const minute = this.minuteNow();
    const slot = minute % SECURITY_WINDOW_MINUTES;
    const minutes = this.minutes[counter];
    const counts = this.counts[counter];
    if (minutes[slot] !== minute) {
      minutes[slot] = minute;
      counts[slot] = 0;
    }
    counts[slot] = (counts[slot] ?? 0) + 1;
  }

  private sum(counter: Counter, now: number): number {
    const minutes = this.minutes[counter];
    const counts = this.counts[counter];
    let total = 0;
    for (let slot = 0; slot < SECURITY_WINDOW_MINUTES; slot++) {
      const age = now - (minutes[slot] ?? -1);
      if (age >= 0 && age < SECURITY_WINDOW_MINUTES) total += counts[slot] ?? 0;
    }
    return total;
  }
}

/** Composes the Pool health value from the held accounts, the prover pool and the process numbers. */
export class PoolHealthComposer {
  private configured = false;
  /** When each process or pool problem was first seen while open, by scope and code. */
  private readonly firstSeen = new Map<string, number>();

  constructor(private readonly sources: PoolHealthSources) {}

  /** The first push with an accepted account has come in; never goes back while the process runs. */
  markConfigured(): void {
    this.configured = true;
  }

  /**
   * The Pool health now. `problems` lists the accounts with an open problem (the default) or every held account, in
   * Account id order. No account problem makes the process `down`: `alive` is always true.
   */
  compose(filter: "problems" | "all" = "problems"): PoolHealth {
    const s = this.sources;
    const now = s.nowMs();
    const held = [...s.accounts()].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
    const pool = s.proofPool();
    const memory = s.memory();
    const lagMs = s.schedulingLagP99Ms();

    const atRisk = pool.requests.filter((r) => r.atRisk).map(affectedDeal);
    const byAccount = new Map<string, ProofRequest[]>();
    for (const r of pool.requests) {
      const list = byAccount.get(r.accountLabel);
      if (list === undefined) byAccount.set(r.accountLabel, [proofRequest(r)]);
      else list.push(proofRequest(r));
    }

    const withProblems = held.filter((a) => a.health.problems.length > 0);
    const listed = filter === "all" ? held : withProblems;

    const open: Omit<ProcessProblem, "since">[] = [];
    if (memory.problem === "PROVER_MEMORY_LOW") {
      open.push(
        ownProblem("PROVER_MEMORY_LOW", "degraded", `Prover memory is low: ${String(memory.missingBytes)} bytes missing for the proof pool`),
      );
    } else if (memory.problem === "MEMORY_LIMIT_UNKNOWN") {
      open.push(ownProblem("MEMORY_LIMIT_UNKNOWN", "info", "No memory limit can be read, so prover memory cannot be checked"));
    }
    if (lagMs > LAG_LIMIT_MS) {
      open.push(
        ownProblem("SCHEDULING_LAG", "degraded", `Scheduling lag p99 is ${String(Math.round(lagMs))} ms: the whole process is slow`),
      );
    }
    if (pool.notaryBackoffUntilMs !== null && pool.notaryBackoffUntilMs > now) {
      open.push(ownProblem("NOTARY_UNAVAILABLE", "degraded", "The notary cannot be reached or is busy: proofs back off"));
    }
    if (s.rateGuard().holdUntilMs !== null) {
      open.push(
        ownProblem("RATE_LIMITED_POOL", "degraded", "DMarket answered too many requests with 429: every account's requests are held"),
      );
    }
    if (atRisk.length > 0) {
      open.push({
        ...ownProblem("PROOF_BACKLOG", "degraded", `Proof backlog: ${String(atRisk.length)} deal(s) may miss their deadline`),
        affectedDeals: atRisk,
      });
    }
    for (const f of s.startupFindings) open.push(ownProblem(f.code, f.severity, STARTUP_MESSAGES[f.code]));

    // Only an account that holds a Steam token reaches Steam: one with a key alone sends it nothing.
    const withoutProxy = held.filter((a) => a.steamId !== null && a.health.steamProxy === "none").length;
    if (withoutProxy >= 2) {
      open.push({
        ...ownProblem(
          "ACCOUNTS_WITHOUT_STEAM_PROXY",
          "info",
          `${String(withoutProxy)} accounts hold no Steam proxy and reach Steam from this machine's one address`,
        ),
        scope: "pool",
        accountsAffected: withoutProxy,
      });
    }

    const seen = new Set<string>();
    const problems: ProcessProblem[] = open.map((p) => {
      const key = `${p.scope}:${p.code}`;
      seen.add(key);
      let first = this.firstSeen.get(key);
      if (first === undefined) {
        first = now;
        this.firstSeen.set(key, first);
      }
      return { ...p, since: isoInstant(first) };
    });
    for (const key of this.firstSeen.keys()) if (!seen.has(key)) this.firstSeen.delete(key);
    problems.push(...rollUp(held));

    return {
      alive: true,
      configured: this.configured,
      accountsHeld: held.length,
      accountsWithProblems: withProblems.length,
      poolSizeLimit: s.poolSizeLimit,
      version: s.version,
      libraryVersion: s.libraryVersion,
      proofPool: { size: pool.size, running: pool.running, queued: pool.queued, atRisk },
      schedulingLagP99Ms: lagMs,
      memory: {
        limitBytes: memory.limitBytes,
        residentBytes: memory.residentBytes,
        proverBudgetBytes: memory.proverBudgetBytes,
        missingBytes: memory.missingBytes,
      },
      security: s.security(),
      problems,
      accounts: listed.map((a) => accountHealth(a, byAccount.get(a.accountId) ?? [])),
    };
  }
}

const STARTUP_MESSAGES: Record<StartupFinding["code"], string> = {
  PROCESS_PROXY_IGNORED:
    "A process-wide proxy (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY or NODE_USE_ENV_PROXY) is set and ignored: DMarket, the notary and Steam never go through it; each account reaches Steam through its own proxy only, or directly when it has none",
  MANAGEMENT_NOT_LOCAL: "The management API accepts connections that are not local",
};

function ownProblem(code: ProcessProblemCode, severity: Severity, message: string): Omit<ProcessProblem, "since"> {
  return { code, severity, scope: "process", message, accountsAffected: null, affectedDeals: [] };
}

/**
 * Raises each account problem open on half the accounts or more (and at least one) to the pool, with the number of
 * accounts it is open on and the worst severity among them.
 */
function rollUp(held: readonly HeldAccount[]): ProcessProblem[] {
  const total = held.length;
  const byCode = new Map<ProblemCode, { count: number; severity: Severity; since: number; message: string }>();
  for (const account of held) {
    const counted = new Set<ProblemCode>();
    for (const p of account.health.problems) {
      if (counted.has(p.code)) continue;
      counted.add(p.code);
      const since = Date.parse(p.since);
      const entry = byCode.get(p.code);
      if (entry === undefined) {
        byCode.set(p.code, { count: 1, severity: p.severity, since, message: p.message });
        continue;
      }
      entry.count++;
      if (SEVERITY_RANK[p.severity] > SEVERITY_RANK[entry.severity]) entry.severity = p.severity;
      if (since < entry.since) entry.since = since;
    }
  }
  const raised: ProcessProblem[] = [];
  for (const [code, e] of byCode) {
    if (total === 0 || e.count * 2 < total) continue;
    raised.push({
      code,
      severity: e.severity,
      scope: "pool",
      since: isoInstant(e.since),
      message: `${code} is open on ${String(e.count)} of ${String(total)} accounts`,
      accountsAffected: e.count,
      affectedDeals: [],
    });
  }
  return raised;
}

function affectedDeal(r: ProofRequestState): PoolAffectedDeal {
  return { accountId: r.accountLabel, dealId: r.dealId, deadline: r.deadlineMs === null ? null : isoInstant(r.deadlineMs) };
}

function proofRequest(r: ProofRequestState): ProofRequest {
  return {
    dealId: r.dealId,
    kind: r.kind,
    state: r.state,
    deadline: r.deadlineMs === null ? null : isoInstant(r.deadlineMs),
    position: r.position,
    predictedFinishAt: r.predictedFinishMs === null ? null : isoInstant(r.predictedFinishMs),
    atRisk: r.atRisk,
  };
}

function accountHealth(a: HeldAccount, proofs: readonly ProofRequest[]): AccountHealth {
  return {
    accountId: a.accountId,
    status: a.health.status,
    publicKey: a.publicKey,
    steamId: a.steamId,
    steamWrites: a.steamWrites,
    steamTokenExpiresAt: a.health.steamTokenExpiresAt,
    steamProxy: a.health.steamProxy,
    lastHeartbeatAt: a.health.lastHeartbeatAt,
    problems: a.health.problems,
    proofs,
  };
}

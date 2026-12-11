import type { ProverPoolState } from "@dmarket/p2p-tracker-headless";

import { PoolHealthComposer, SecurityCounters, type HeldAccount } from "../health/pool-health.js";
import { PROBLEMS, type ProblemCode } from "../health/problems.js";
import type { ProverMemory } from "../health/process.js";
import type { Health, Problem } from "../health/tracker.js";

export const WRITE = "w".repeat(64);
export const WRITE_NEXT = "n".repeat(64);
export const READ = "r".repeat(64);
export const NOW = Date.parse("2026-12-04T12:00:00Z");

/** A held account with the given open problems, built the way pool-health tests build one. */
export function heldAccount(id: string, codes: ProblemCode[] = []): HeldAccount {
  const problems: Problem[] = codes.map((code) => ({
    code,
    severity: PROBLEMS[code],
    since: "2026-12-04T11:00:00Z",
    message: code,
    affectedDeals: [],
  }));
  const worst = problems.some((p) => p.severity === "down") ? "down" : problems.some((p) => p.severity === "degraded") ? "degraded" : "ok";
  const health: Health = {
    status: worst,
    problems,
    steamTokenExpiresAt: null,
    steamProxy: "set",
    lastHeartbeatAt: null,
    version: "2.0.0",
    libraryVersion: "1.6.0",
  };
  return { accountId: id, publicKey: null, steamId: null, steamWrites: true, health };
}

const IDLE: ProverPoolState = {
  size: 4,
  processes: 0,
  running: 0,
  queued: 0,
  notaryBackoffUntilMs: null,
  recentProofDurationMs: null,
  requests: [],
};

/** A real Pool health composer over `accounts`, counting into `counters`. */
const ENOUGH_MEMORY: ProverMemory = { limitBytes: 16e9, residentBytes: 1e9, proverBudgetBytes: 2.8e9, missingBytes: 0, problem: null };

export function composerOver(
  accounts: HeldAccount[],
  counters = new SecurityCounters(() => NOW),
  memory: () => ProverMemory = () => ENOUGH_MEMORY,
): PoolHealthComposer {
  return new PoolHealthComposer({
    accounts: () => accounts,
    poolSizeLimit: 500,
    proofPool: () => IDLE,
    memory,
    schedulingLagP99Ms: () => 0,
    rateGuard: () => ({ answers: 0, inFlight: 0, holdUntilMs: null }),
    startupFindings: [],
    security: () => counters.snapshot(),
    nowMs: () => NOW,
    version: "2.0.0",
    libraryVersion: "1.6.0",
  });
}

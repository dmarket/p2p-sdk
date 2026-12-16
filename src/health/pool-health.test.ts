import assert from "node:assert/strict";
import { test } from "node:test";

import type { ProofRequestState, ProverPoolState } from "@dmarket/p2p-tracker-headless";

import type { ProverMemory } from "./process.js";
import { PROBLEMS, type ProblemCode, type Severity } from "./problems.js";
import {
  PoolHealthComposer,
  SecurityCounters,
  type HeldAccount,
  type PoolHealth,
  type PoolHealthSources,
} from "./pool-health.js";
import type { Health, Problem } from "./tracker.js";

const T0 = Date.parse("2026-12-04T12:00:00Z");
const MINUTE = 60_000;
const GB = 1_000_000_000;

function problem(code: ProblemCode, since = "2026-12-04T11:00:00Z"): Problem {
  return { code, severity: PROBLEMS[code], since, message: code, affectedDeals: [] };
}

function health(problems: Problem[] = [], steamProxy: "set" | "none" = "set"): Health {
  const rank: Record<Severity, number> = { info: 0, degraded: 1, down: 2 };
  let status: "ok" | "degraded" | "down" = "ok";
  for (const p of problems) {
    if (p.severity !== "info" && rank[p.severity] > rank[status === "ok" ? "info" : status]) status = p.severity;
  }
  return {
    status,
    problems,
    steamTokenExpiresAt: null,
    steamProxy,
    lastHeartbeatAt: null,
    version: "2.0.0",
    libraryVersion: "1.6.0",
  };
}

function account(id: string, problems: Problem[] = [], steamProxy: "set" | "none" = "set", steamId: string | null = null): HeldAccount {
  return { accountId: id, publicKey: null, steamId, steamWrites: true, health: health(problems, steamProxy) };
}

function request(over: Partial<ProofRequestState> & { accountLabel: string; dealId: string }): ProofRequestState {
  return {
    kind: "status",
    read: "trade_offer",
    state: "queued",
    deadlineMs: null,
    position: 1,
    predictedFinishMs: null,
    atRisk: false,
    sinceMs: T0,
    ...over,
  };
}

function poolState(requests: ProofRequestState[] = []): ProverPoolState {
  return {
    size: 4,
    processes: 0,
    running: requests.filter((r) => r.state === "proving").length,
    queued: requests.filter((r) => r.state === "queued").length,
    notaryBackoffUntilMs: null,
    recentProofDurationMs: null,
    requests,
  };
}

const ENOUGH: ProverMemory = {
  limitBytes: 16 * GB,
  residentBytes: 1 * GB,
  proverBudgetBytes: 2.8 * GB,
  missingBytes: 0,
  problem: null,
};

interface Setup {
  accounts?: HeldAccount[];
  requests?: ProofRequestState[];
  memory?: ProverMemory;
  lagMs?: number;
  findings?: PoolHealthSources["startupFindings"];
  security?: PoolHealthSources["security"];
  now?: () => number;
  rateGuardHoldUntilMs?: () => number | null;
  notaryBackoffUntilMs?: number | null;
}

function composer(setup: Setup = {}): PoolHealthComposer {
  return new PoolHealthComposer({
    accounts: () => setup.accounts ?? [],
    poolSizeLimit: 500,
    proofPool: () => ({ ...poolState(setup.requests), notaryBackoffUntilMs: setup.notaryBackoffUntilMs ?? null }),
    memory: () => setup.memory ?? ENOUGH,
    schedulingLagP99Ms: () => setup.lagMs ?? 0,
    rateGuard: () => ({ answers: 0, inFlight: 0, holdUntilMs: setup.rateGuardHoldUntilMs?.() ?? null }),
    startupFindings: setup.findings ?? [],
    security: setup.security ?? (() => ({ proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 })),
    nowMs: setup.now ?? (() => T0),
    version: "2.0.0",
    libraryVersion: "1.6.0",
  });
}

function processCodes(h: PoolHealth): string[] {
  return h.problems.map((p) => p.code);
}

test("a fresh process is not Configured, holds none, lists none and is alive", () => {
  const h = composer().compose();
  assert.equal(h.alive, true);
  assert.equal(h.configured, false);
  assert.equal(h.accountsHeld, 0);
  assert.deepEqual(h.accounts, []);
  assert.equal(h.accountsWithProblems, 0);
  assert.equal(h.poolSizeLimit, 500);
});

test("Configured turns on at the first accepted push and never turns back", () => {
  const c = composer({ accounts: [account("a")] });
  assert.equal(c.compose().configured, false, "held accounts alone do not configure; a push has to be accepted");
  c.markConfigured();
  assert.equal(c.compose().configured, true);
  c.markConfigured();
  assert.equal(c.compose().configured, true);
});

test("lists only accounts with open problems by default, every account in id order on request", () => {
  const c = composer({
    accounts: [account("c"), account("b", [problem("STEAM_TOKEN_EXPIRING")]), account("a"), account("d", [problem("SDK_UPDATE_DUE")])],
  });
  const h = c.compose();
  assert.equal(h.accountsHeld, 4);
  assert.equal(h.accountsWithProblems, 2);
  assert.deepEqual(h.accounts.map((a) => a.accountId), ["b", "d"]);
  assert.deepEqual(c.compose("problems").accounts.map((a) => a.accountId), ["b", "d"]);
  assert.deepEqual(c.compose("all").accounts.map((a) => a.accountId), ["a", "b", "c", "d"]);
  assert.equal(h.accounts[0]?.status, "degraded");
  assert.equal(h.accounts[1]?.status, "ok", "info only is ok");
});

test("every account down is still alive, carried as a pool problem and never as a process down", () => {
  const accounts = ["a", "b", "c"].map((id) => account(id, [problem("DMARKET_UNREACHABLE")]));
  const h = composer({ accounts }).compose();
  assert.equal(h.alive, true);
  const rolled = h.problems.find((p) => p.code === "DMARKET_UNREACHABLE");
  assert.equal(rolled?.scope, "pool");
  assert.equal(rolled.accountsAffected, 3);
  assert.equal(rolled.severity, "down");
  assert.ok(h.problems.every((p) => p.scope === "pool" || p.severity !== "down"), "no process-scope problem is down");
});

test("a problem on half the accounts or more is raised with its count and worst severity", () => {
  const accounts = [
    account("a", [problem("STEAM_PROXY_UNREACHABLE")]),
    account("b", [problem("STEAM_PROXY_UNREACHABLE")]),
    account("c"),
    account("d"),
  ];
  const h = composer({ accounts }).compose();
  const rolled = h.problems.filter((p) => p.code === "STEAM_PROXY_UNREACHABLE");
  assert.equal(rolled.length, 1);
  assert.equal(rolled[0]?.scope, "pool");
  assert.equal(rolled[0].accountsAffected, 2);
  assert.equal(rolled[0].severity, "degraded");
});

test("just under half is not raised", () => {
  const accounts = [account("a", [problem("STEAM_TOKEN_EXPIRING")]), account("b"), account("c")];
  assert.ok(!processCodes(composer({ accounts }).compose()).includes("STEAM_TOKEN_EXPIRING"));
});

test("one account held with a problem is 1 of 1 and raised", () => {
  const h = composer({ accounts: [account("a", [problem("STEAM_TOKEN_EXPIRED")])] }).compose();
  const rolled = h.problems.find((p) => p.code === "STEAM_TOKEN_EXPIRED");
  assert.equal(rolled?.accountsAffected, 1);
});

test("the severity is the worst among the accounts and info problems are raised too", () => {
  const info = { ...problem("STEAM_TOKEN_EXPIRING"), severity: "info" as const };
  const worse = { ...problem("STEAM_TOKEN_EXPIRING"), severity: "down" as const };
  const h = composer({ accounts: [account("a", [info]), account("b", [worse])] }).compose();
  assert.equal(h.problems.find((p) => p.code === "STEAM_TOKEN_EXPIRING")?.severity, "down");
  const onlyInfo = composer({ accounts: [account("a", [info])] }).compose();
  assert.equal(onlyInfo.problems.find((p) => p.code === "STEAM_TOKEN_EXPIRING")?.severity, "info");
});

test("two accounts that hold a Steam token without a proxy warn with their number; one with a key alone is not counted", () => {
  const h = composer({
    accounts: [
      account("a", [], "none", "76561190000000001"),
      account("b", [], "none", "76561190000000002"),
      account("c", [], "set", "76561190000000003"),
      account("key-only", [], "none"),
    ],
  }).compose();
  const warn = h.problems.find((p) => p.code === "ACCOUNTS_WITHOUT_STEAM_PROXY");
  assert.equal(warn?.accountsAffected, 2);
  assert.equal(warn.severity, "info");
  assert.equal(warn.scope, "pool");
});

test("exactly one account without a proxy raises nothing, nor two that hold no Steam token", () => {
  const h = composer({ accounts: [account("a", [], "none", "76561190000000001"), account("b", [], "set", "76561190000000002")] }).compose();
  assert.ok(!processCodes(h).includes("ACCOUNTS_WITHOUT_STEAM_PROXY"));
  const keysOnly = composer({ accounts: [account("a", [], "none"), account("b", [], "none")] }).compose();
  assert.ok(!processCodes(keysOnly).includes("ACCOUNTS_WITHOUT_STEAM_PROXY"), "no token, no Steam traffic from this address");
  assert.ok(!processCodes(h).includes("ACCOUNTS_WITHOUT_STEAM_PROXY"));
});

test("memory below the need warns with the missing amount", () => {
  const memory: ProverMemory = {
    limitBytes: 3.6 * GB,
    residentBytes: 1 * GB,
    proverBudgetBytes: 2.8 * GB,
    missingBytes: 0.2 * GB,
    problem: "PROVER_MEMORY_LOW",
  };
  const h = composer({ memory }).compose();
  assert.ok(processCodes(h).includes("PROVER_MEMORY_LOW"));
  assert.equal(h.problems.find((p) => p.code === "PROVER_MEMORY_LOW")?.scope, "process");
  assert.deepEqual(h.memory, {
    limitBytes: 3.6 * GB,
    residentBytes: 1 * GB,
    proverBudgetBytes: 2.8 * GB,
    missingBytes: 0.2 * GB,
  });
});

test("no readable limit says so instead, with a null limit and nothing missing", () => {
  const memory: ProverMemory = {
    limitBytes: null,
    residentBytes: 1 * GB,
    proverBudgetBytes: 2.8 * GB,
    missingBytes: 0,
    problem: "MEMORY_LIMIT_UNKNOWN",
  };
  const h = composer({ memory }).compose();
  assert.ok(processCodes(h).includes("MEMORY_LIMIT_UNKNOWN"));
  assert.ok(!processCodes(h).includes("PROVER_MEMORY_LOW"));
  assert.equal(h.memory.limitBytes, null);
  assert.equal(h.memory.missingBytes, 0);
});

test("enough memory raises neither", () => {
  const h = composer().compose();
  assert.ok(!processCodes(h).includes("PROVER_MEMORY_LOW"));
  assert.ok(!processCodes(h).includes("MEMORY_LIMIT_UNKNOWN"));
});

test("scheduling lag p99 above 100 ms is a process problem and the value is reported", () => {
  const slow = composer({ lagMs: 140 }).compose();
  assert.equal(slow.schedulingLagP99Ms, 140);
  const p = slow.problems.find((x) => x.code === "SCHEDULING_LAG");
  assert.equal(p?.scope, "process");
  assert.equal(slow.alive, true);
  assert.ok(!processCodes(composer({ lagMs: 100 }).compose()).includes("SCHEDULING_LAG"));
});

test("an at-risk request raises PROOF_BACKLOG and names its deal, account and deadline", () => {
  const deadlineMs = T0 + 10 * MINUTE;
  const requests = [
    request({ accountLabel: "acc-1", dealId: "deal-late", deadlineMs, atRisk: true, predictedFinishMs: deadlineMs + MINUTE }),
    request({ accountLabel: "acc-2", dealId: "deal-fine", deadlineMs: T0 + 600 * MINUTE, position: 2 }),
    request({ accountLabel: "acc-3", dealId: "deal-none", deadlineMs: null, position: 3 }),
  ];
  const h = composer({ requests }).compose();
  const backlog = h.problems.find((p) => p.code === "PROOF_BACKLOG");
  assert.ok(backlog, "PROOF_BACKLOG is raised");
  assert.equal(backlog.scope, "process");
  const expected = [{ accountId: "acc-1", dealId: "deal-late", deadline: new Date(deadlineMs).toISOString().replace(".000Z", "Z") }];
  assert.deepEqual(backlog.affectedDeals, expected);
  assert.deepEqual(h.proofPool.atRisk, expected);
  assert.equal(h.proofPool.size, 4);
  assert.equal(h.proofPool.queued, 3);
  assert.equal(h.proofPool.running, 0);
});

test("a request without a deadline is never flagged and a queue with none at risk has no backlog", () => {
  const requests = [request({ accountLabel: "a", dealId: "d1", deadlineMs: null, atRisk: false })];
  const h = composer({ requests }).compose();
  assert.ok(!processCodes(h).includes("PROOF_BACKLOG"));
  assert.deepEqual(h.proofPool.atRisk, []);
});

test("hold_expiry requests follow the library's atRisk, not every hold expiry", () => {
  const requests = [
    request({ accountLabel: "a", dealId: "calm", kind: "hold_expiry", deadlineMs: T0 + 2 * MINUTE, atRisk: false }),
    request({ accountLabel: "b", dealId: "tight", kind: "hold_expiry", deadlineMs: T0 + 2 * MINUTE, atRisk: true, position: 2 }),
  ];
  const h = composer({ requests }).compose();
  assert.deepEqual(h.proofPool.atRisk.map((d) => d.dealId), ["tight"]);
});

test("an account's proofs show its own requests with ISO times", () => {
  const requests = [
    request({ accountLabel: "a", dealId: "d1", deadlineMs: T0 + MINUTE, predictedFinishMs: T0 + 30_000, position: 1 }),
    request({ accountLabel: "b", dealId: "d2", position: 2 }),
  ];
  const h = composer({ accounts: [account("a", [problem("PROOF_FAILED")]), account("b", [problem("PROOF_FAILED")])], requests }).compose();
  const a = h.accounts.find((x) => x.accountId === "a");
  assert.deepEqual(a?.proofs, [
    {
      dealId: "d1",
      kind: "status",
      state: "queued",
      deadline: "2026-12-04T12:01:00Z",
      position: 1,
      predictedFinishAt: "2026-12-04T12:00:30Z",
      atRisk: false,
    },
  ]);
  assert.equal(h.accounts.find((x) => x.accountId === "b")?.proofs[0]?.deadline, null);
});

test("start-up findings are process problems: proxy ignored is info, management not local is degraded", () => {
  const h = composer({
    findings: [
      { code: "PROCESS_PROXY_IGNORED", severity: "info" },
      { code: "MANAGEMENT_NOT_LOCAL", severity: "degraded" },
    ],
  }).compose();
  const ignored = h.problems.find((p) => p.code === "PROCESS_PROXY_IGNORED");
  const open = h.problems.find((p) => p.code === "MANAGEMENT_NOT_LOCAL");
  assert.equal(ignored?.scope, "process");
  assert.equal(ignored.severity, "info");
  for (const said of ["NODE_USE_ENV_PROXY", "DMarket", "notary", "Steam"]) assert.ok(ignored.message.includes(said), ignored.message);
  assert.equal(open?.scope, "process");
  assert.equal(open.severity, "degraded");
});

test("a removed account is not counted: the held list is the source", () => {
  const held = [account("a", [problem("PROOF_FAILED")]), account("b")];
  const c = composer({ accounts: held });
  assert.equal(c.compose().accountsHeld, 2);
  held.pop();
  assert.equal(c.compose().accountsHeld, 1);
});

test("a process problem keeps the time it was first seen", () => {
  let now = T0;
  const c = composer({ lagMs: 150, now: () => now });
  const first = c.compose().problems.find((p) => p.code === "SCHEDULING_LAG")?.since;
  now += 5 * MINUTE;
  assert.equal(c.compose().problems.find((p) => p.code === "SCHEDULING_LAG")?.since, first);
});

test("the answer carries versions and the security block", () => {
  const h = composer({ security: () => ({ proxyReplacements10m: 3, forcedRemovals10m: 1, unauthorized10m: 5 }) }).compose();
  assert.equal(h.version, "2.0.0");
  assert.equal(h.libraryVersion, "1.6.0");
  assert.deepEqual(h.security, { proxyReplacements10m: 3, forcedRemovals10m: 1, unauthorized10m: 5 });
});

test("the answer has exactly the PoolHealth schema's fields, and each problem and account has theirs", () => {
  const accounts = [account("a", [problem("DMARKET_UNREACHABLE")], "none"), account("b", [problem("DMARKET_UNREACHABLE")], "none")];
  const requests = [request({ accountLabel: "a", dealId: "d", deadlineMs: T0 + MINUTE, atRisk: true })];
  const h = composer({ accounts, requests, lagMs: 200, findings: [{ code: "MANAGEMENT_NOT_LOCAL", severity: "degraded" }] }).compose("all");
  const keys = (o: object): string[] => Object.keys(o).sort();
  assert.deepEqual(keys(h), [
    "accounts", "accountsHeld", "accountsWithProblems", "alive", "configured", "libraryVersion", "memory", "poolSizeLimit",
    "problems", "proofPool", "schedulingLagP99Ms", "security", "version",
  ]);
  assert.deepEqual(keys(h.proofPool), ["atRisk", "queued", "running", "size"]);
  assert.deepEqual(keys(h.memory), ["limitBytes", "missingBytes", "proverBudgetBytes", "residentBytes"]);
  for (const p of h.problems) {
    assert.deepEqual(keys(p), ["accountsAffected", "affectedDeals", "code", "message", "scope", "severity", "since"]);
    assert.match(p.since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  }
  for (const a of h.accounts) {
    assert.deepEqual(keys(a), [
      "accountId", "lastHeartbeatAt", "problems", "proofs", "publicKey", "status", "steamId", "steamProxy",
      "steamTokenExpiresAt", "steamWrites",
    ]);
  }
  assert.equal(h.problems.find((p) => p.code === "MANAGEMENT_NOT_LOCAL")?.accountsAffected, null);
});

test("500 accounts compose well inside the 200 ms budget", () => {
  const accounts = Array.from({ length: 500 }, (_, i) =>
    account(`acc-${String(i).padStart(3, "0")}`, [problem("STEAM_TOKEN_EXPIRING"), problem("STEAM_RATE_LIMITED")], i % 2 === 0 ? "none" : "set"),
  );
  const c = composer({ accounts });
  c.compose("all");
  const start = performance.now();
  const h = c.compose("all");
  const took = performance.now() - start;
  assert.equal(h.accountsHeld, 500);
  assert.equal(h.accounts.length, 500);
  assert.ok(took < 100, `composition took ${took.toFixed(1)} ms`);
});

test("the security counts rise on record and fall out after 10 minutes", () => {
  let now = T0;
  const counters = new SecurityCounters(() => now);
  assert.deepEqual(counters.snapshot(), { proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 });
  for (let i = 0; i < 3; i++) counters.recordProxyReplacement();
  counters.recordForcedRemoval();
  for (let i = 0; i < 5; i++) counters.recordUnauthorized();
  assert.deepEqual(counters.snapshot(), { proxyReplacements10m: 3, forcedRemovals10m: 1, unauthorized10m: 5 });
  now += 9 * MINUTE;
  assert.deepEqual(counters.snapshot(), { proxyReplacements10m: 3, forcedRemovals10m: 1, unauthorized10m: 5 });
  now += 2 * MINUTE;
  assert.deepEqual(counters.snapshot(), { proxyReplacements10m: 0, forcedRemovals10m: 0, unauthorized10m: 0 });
});

test("only the events inside the window count, and the counters never hold a value", () => {
  let now = T0;
  const counters = new SecurityCounters(() => now);
  counters.recordUnauthorized();
  now += 6 * MINUTE;
  counters.recordUnauthorized();
  now += 5 * MINUTE;
  assert.equal(counters.snapshot().unauthorized10m, 1);
  assert.deepEqual(Object.keys(counters.snapshot()).sort(), ["forcedRemovals10m", "proxyReplacements10m", "unauthorized10m"]);
});

test("a notary outage shows as a process problem while the pool's notary backoff is set, and goes when it ends", () => {
  const clock = { now: T0 };
  const c = composer({ now: () => clock.now, notaryBackoffUntilMs: T0 + MINUTE });
  const p = c.compose().problems.find((it) => it.code === "NOTARY_UNAVAILABLE" && it.scope === "process");
  assert.equal(p?.severity, "degraded");
  clock.now = T0 + 2 * MINUTE;
  const after = composer({ now: () => clock.now, notaryBackoffUntilMs: T0 + MINUTE });
  assert.equal(after.compose().problems.some((it) => it.code === "NOTARY_UNAVAILABLE" && it.scope === "process"), false);
});

test("a notary problem on half of the accounts is rolled up to the pool with the count", () => {
  const c = composer({
    accounts: [account("a", [problem("NOTARY_UNAVAILABLE")]), account("b", [problem("NOTARY_UNAVAILABLE")]), account("c"), account("d")],
  });
  const rolled = c.compose().problems.find((it) => it.code === "NOTARY_UNAVAILABLE" && it.scope === "pool");
  assert.equal(rolled?.accountsAffected, 2);
});

test("a thrown cycle on half of the accounts is rolled up to the pool", () => {
  const c = composer({ accounts: [account("a", [problem("CYCLE_FAILED")]), account("b")] });
  const rolled = c.compose().problems.find((it) => it.code === "CYCLE_FAILED");
  assert.equal(rolled?.scope, "pool");
  assert.equal(rolled.severity, "degraded");
});

test("a held rate guard raises RATE_LIMITED_POOL, cleared on the read after the hold ends", () => {
  let hold: number | null = T0 + MINUTE;
  const c = composer({ rateGuardHoldUntilMs: () => hold });
  const raised = c.compose().problems.find((it) => it.code === "RATE_LIMITED_POOL");
  assert.equal(raised?.severity, "degraded");
  assert.equal(raised.scope, "process");
  hold = null;
  assert.equal(c.compose().problems.some((it) => it.code === "RATE_LIMITED_POOL"), false);
});

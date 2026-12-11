import assert from "node:assert/strict";
import { test } from "node:test";

import { checkProverMemory, proverBudgetBytes, ProverMemoryCache, SchedulingLag, type LagHistogram } from "./process.js";

const MB = 1_000_000;
const GB = 1000 * MB;
const PROOF_PEAK = 700 * MB;

/** A check with the limit and resident memory fixed. */
function check(poolSize: number, limit: number | null, rss: number) {
  return checkProverMemory(poolSize * PROOF_PEAK, { readLimit: () => Promise.resolve(limit), residentBytes: () => rss });
}

test("a limit of 3.6 GB, 1 GB resident and a pool of 4 is short by about 0.2 GB", async () => {
  const result = await check(4, 3.6 * GB, 1 * GB);
  assert.equal(result.problem, "PROVER_MEMORY_LOW");
  assert.equal(result.proverBudgetBytes, 4 * PROOF_PEAK);
  assert.equal(result.missingBytes, 1 * GB + 4 * PROOF_PEAK - 3.6 * GB);
  assert.equal(result.limitBytes, 3.6 * GB);
  assert.equal(result.residentBytes, 1 * GB);
  assert.ok(Math.abs(result.missingBytes - 0.2 * GB) < 0.01 * GB);
});

test("enough memory has no problem and nothing missing", async () => {
  const result = await check(16, 16 * GB, 1 * GB);
  assert.equal(result.problem, null);
  assert.equal(result.missingBytes, 0);
});

test("a limit that exactly fits resident plus the prover budget is enough", async () => {
  const result = await check(4, 1 * GB + 4 * PROOF_PEAK, 1 * GB);
  assert.equal(result.problem, null);
  assert.equal(result.missingBytes, 0);
});

test("one byte short is reported as one byte missing", async () => {
  const result = await check(4, 1 * GB + 4 * PROOF_PEAK - 1, 1 * GB);
  assert.equal(result.problem, "PROVER_MEMORY_LOW");
  assert.equal(result.missingBytes, 1);
});

test("a limit that cannot be read says so instead of a low-memory warning", async () => {
  const result = await check(16, null, 1 * GB);
  assert.equal(result.problem, "MEMORY_LIMIT_UNKNOWN");
  assert.equal(result.limitBytes, null);
  assert.equal(result.missingBytes, 0);
});

/** A histogram whose p99 is fixed, in nanoseconds. */
function fixedHistogram(p99Ns: number): LagHistogram {
  return { enable: () => true, disable: () => true, reset: () => undefined, percentile: () => p99Ns };
}

test("scheduling lag above 100 ms raises SCHEDULING_LAG and 100 ms does not", () => {
  const over = new SchedulingLag({ histogram: fixedHistogram(100.5 * 1e6) });
  assert.equal(over.p99Ms(), 100.5);
  assert.equal(over.problem(), "SCHEDULING_LAG");

  const at = new SchedulingLag({ histogram: fixedHistogram(100 * 1e6) });
  assert.equal(at.problem(), null);

  const calm = new SchedulingLag({ histogram: fixedHistogram(12 * 1e6) });
  assert.equal(calm.problem(), null);
});

test("a CPU burn of 200 ms ticks pushes the measured p99 over 100 ms", async () => {
  const lag = new SchedulingLag();
  lag.start();
  try {
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((resolve) =>
        setImmediate(() => {
          const until = Date.now() + 200;
          while (Date.now() < until) {
            /* burn the event loop */
          }
          resolve();
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(lag.p99Ms() > 100, `p99 was ${String(lag.p99Ms())} ms`);
    assert.equal(lag.problem(), "SCHEDULING_LAG");
  } finally {
    lag.stop();
  }
});

test("the limit is read on refresh only; the resident size is read on every health read, so it follows the process", async () => {
  let rss = 1 * GB;
  let limitReads = 0;
  const cache = new ProverMemoryCache(4 * PROOF_PEAK, {
    readLimit: () => {
      limitReads++;
      return Promise.resolve(4 * GB);
    },
    residentBytes: () => rss,
  });
  await cache.refresh();
  assert.equal(cache.current().problem, null);
  assert.equal(cache.current().missingBytes, 0);
  rss = 2 * GB;
  assert.equal(cache.current().problem, "PROVER_MEMORY_LOW", "a grown process is seen without a refresh");
  assert.equal(cache.current().missingBytes, 2 * GB + 4 * PROOF_PEAK - 4 * GB);
  assert.equal(limitReads, 1, "the limit file is not read on a health read");
});

test("the prover budget is pool size times prover.peakMemoryMb, and nothing when the process makes no proof", async () => {
  assert.equal(proverBudgetBytes(true, 4, 700), 4 * PROOF_PEAK);
  assert.equal(proverBudgetBytes(true, 2, 640), 2 * 640 * MB);
  assert.equal(proverBudgetBytes(false, 4, 700), 0);
  // A buy-only process under 768 MiB: no prover, so nothing is missing.
  const cache = new ProverMemoryCache(proverBudgetBytes(false, 1, 700), {
    readLimit: () => Promise.resolve(768 * 1024 * 1024),
    residentBytes: () => 110 * MB,
  });
  await cache.refresh();
  assert.equal(cache.current().problem, null);
  assert.equal(cache.current().proverBudgetBytes, 0);
});

test("an unreadable memory limit is cached as unknown, not as low", async () => {
  const cache = new ProverMemoryCache(4 * PROOF_PEAK, { readLimit: () => Promise.resolve(null), residentBytes: () => 1 * GB });
  await cache.refresh();
  assert.equal(cache.current().problem, "MEMORY_LIMIT_UNKNOWN");
  assert.equal(cache.current().missingBytes, 0);
});

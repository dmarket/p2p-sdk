import assert from "node:assert/strict";
import { test } from "node:test";

import { StallWatchdog, STALL_AFTER_MS, type CycleProgress } from "./watchdog.js";

const T0 = Date.parse("2026-06-16T12:00:00Z");
const MIN = 60_000;

function rig() {
  const clock = { now: T0 };
  const watchdog = new StallWatchdog(() => clock.now);
  const progress: Record<string, CycleProgress> = {};
  const stalled = new Map<string, boolean>();
  const watch = (id: string, p: CycleProgress) => {
    progress[id] = p;
    watchdog.watch(id, () => progress[id] as CycleProgress, (isStalled: boolean) => stalled.set(id, isStalled));
  };
  return { clock, watchdog, progress, stalled, watch };
}

test("stall threshold is 5 minutes", () => {
  assert.equal(STALL_AFTER_MS, 5 * MIN);
});

test("a cycle running 4 min 59 s is not stalled", () => {
  const { clock, watchdog, stalled, watch } = rig();
  watch("A", { cycleStartedAtMs: T0, lastCycleEndedAtMs: null, nextCycleDueAtMs: null });
  clock.now = T0 + 4 * MIN + 59_000;
  watchdog.check();
  assert.equal(stalled.get("A") ?? false, false);
  assert.equal(watchdog.isStalled("A"), false);
});

test("a cycle running longer than 5 minutes is CYCLE_STALLED, a running proof counts toward it", () => {
  const { clock, watchdog, stalled, watch } = rig();
  // a cycle holding a 270 s proof is still a running cycle
  watch("A", { cycleStartedAtMs: T0, lastCycleEndedAtMs: null, nextCycleDueAtMs: null });
  clock.now = T0 + 270_000;
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), false);
  clock.now = T0 + 5 * MIN + 1;
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), true);
  assert.equal(stalled.get("A"), true);
});

test("a proof queued for 20 minutes while cycles keep running never stalls", () => {
  const { clock, watchdog, progress, watch } = rig();
  watch("A", { cycleStartedAtMs: null, lastCycleEndedAtMs: T0, nextCycleDueAtMs: T0 + 10_000 });
  for (let i = 1; i <= 40; i++) {
    clock.now = T0 + i * 30_000;
    progress.A = { cycleStartedAtMs: null, lastCycleEndedAtMs: clock.now - 1000, nextCycleDueAtMs: clock.now + 10_000 };
    watchdog.check();
    assert.equal(watchdog.isStalled("A"), false, `at ${String(i * 30)} s`);
  }
});

test("a next cycle due 6 minutes ago with no cycle started is CYCLE_STALLED", () => {
  const { clock, watchdog, watch } = rig();
  watch("A", { cycleStartedAtMs: null, lastCycleEndedAtMs: T0 - 10 * MIN, nextCycleDueAtMs: T0 });
  clock.now = T0 + 6 * MIN;
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), true);
});

test("a stalled account recovers when a new cycle ends: the problem clears", () => {
  const { clock, watchdog, progress, stalled, watch } = rig();
  watch("A", { cycleStartedAtMs: T0, lastCycleEndedAtMs: null, nextCycleDueAtMs: null });
  clock.now = T0 + 6 * MIN;
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), true);
  progress.A = { cycleStartedAtMs: null, lastCycleEndedAtMs: clock.now, nextCycleDueAtMs: clock.now + 10_000 };
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), false);
  assert.equal(stalled.get("A"), false);
});

test("one stalled account does not mark the others", () => {
  const { clock, watchdog, watch } = rig();
  watch("A", { cycleStartedAtMs: T0, lastCycleEndedAtMs: null, nextCycleDueAtMs: null });
  watch("B", { cycleStartedAtMs: null, lastCycleEndedAtMs: T0, nextCycleDueAtMs: T0 + 60_000 });
  clock.now = T0 + 5 * MIN + 1;
  watchdog.check();
  assert.equal(watchdog.isStalled("A"), true);
  assert.equal(watchdog.isStalled("B"), false);
});

test("an unwatched account is no longer checked", () => {
  const { clock, watchdog, stalled, watch } = rig();
  watch("A", { cycleStartedAtMs: T0, lastCycleEndedAtMs: null, nextCycleDueAtMs: null });
  watchdog.unwatch("A");
  clock.now = T0 + 10 * MIN;
  watchdog.check();
  assert.equal(stalled.has("A"), false);
});

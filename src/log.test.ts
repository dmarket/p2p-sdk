import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { failedCancelKinds } from "@dmarket/p2p-tracker-headless";

import { Log } from "./log.js";
import { isoInstant } from "./time.js";

const T0 = Date.parse("2026-06-16T12:00:00Z");

/** A fixture file's lines: the library's golden files, copied as they are. */
function fixture(name: string): string[] {
  return readFileSync(join(process.cwd(), "fixtures", name), "utf8").split("\n").filter((line) => line !== "");
}

function logTo(lines: string[], nowMs: () => number = () => T0): Log {
  return new Log((line) => lines.push(line), nowMs);
}

function parsed(line: string | undefined): Record<string, unknown> {
  assert.ok(line !== undefined);
  return JSON.parse(line) as Record<string, unknown>;
}

const ERROR = ["CycleFailed", "LinkedSteamIdMismatch", "MarketplaceServerError", "ReLoginNeeded"];
const WARN = [
  "SteamReadFailed",
  "ProofFailed",
  "DirectiveReportFailed",
  "TradeStatusReportFailed",
  "LinkedSteamIdUnknown",
  "SteamWriteDeferred",
  "CreateUnanswered",
  "SteamProxyUnreachable",
  "SteamProxyMissing",
  // The golden directive is a failed one.
  "DirectiveExecuted",
];

test("each event is a line at its level with msg event and the event's own fields", () => {
  const events = fixture("lifecycle-events.golden.jsonl");
  assert.equal(events.length, 26);
  for (const json of events) {
    const lines: string[] = [];
    logTo(lines).event(json);
    const event = parsed(json);
    const name = String(event.event);
    const level = ERROR.includes(name) ? "error" : WARN.includes(name) ? "warn" : "info";
    assert.deepEqual(Object.entries(parsed(lines[0])), [
      ["ts", "2026-06-16T12:00:00Z"],
      ["level", level],
      ["msg", "event"],
      ...Object.entries(event),
    ]);
  }
  for (const name of [...ERROR, ...WARN]) assert.ok(events.some((json) => json.includes(`"event":"${name}"`)), name);
});

test("an executed directive is a warning only when it failed", () => {
  const golden = parsed(fixture("lifecycle-events.golden.jsonl").find((json) => json.includes('"DirectiveExecuted"')));
  assert.equal(golden.status, "FAILED");
  const lines: string[] = [];
  logTo(lines).event(JSON.stringify({ ...golden, status: "SUCCESS", error: null }));
  assert.equal(parsed(lines[0]).level, "info");
});

test("a line is exactly ts, level, msg and the fields in their order", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  log.event('{"event":"HeartbeatSent","ttlSeconds":100,"tracking":2,"directives":1}');
  log.warn("dmarket key refused", { reason: "the key is not hex", publicKey: null });
  log.error("no config");
  assert.deepEqual(lines, [
    '{"ts":"2026-06-16T12:00:00Z","level":"info","msg":"event","event":"HeartbeatSent","ttlSeconds":100,"tracking":2,"directives":1}',
    '{"ts":"2026-06-16T12:00:00Z","level":"warn","msg":"dmarket key refused","reason":"the key is not hex","publicKey":null}',
    '{"ts":"2026-06-16T12:00:00Z","level":"error","msg":"no config"}',
  ]);
});

test("time is written as Kotlin writes an instant: milliseconds only when they are not zero", () => {
  assert.equal(isoInstant(T0), "2026-06-16T12:00:00Z");
  assert.equal(isoInstant(T0 + 500), "2026-06-16T12:00:00.500Z");
  assert.equal(isoInstant(T0 + 1), "2026-06-16T12:00:00.001Z");
  const lines: string[] = [];
  const log = logTo(lines, () => T0 + 500);
  log.info("half a second in");
  assert.equal(parsed(lines[0]).ts, "2026-06-16T12:00:00.500Z");
});

test("a trade after cancel is a warn line naming the deal and the offer", () => {
  const golden = fixture("lifecycle-events.golden.jsonl").find((json) => json.includes('"FailedCancelChecked"'));
  assert.ok(golden !== undefined && golden.includes(`"kind":"${failedCancelKinds().alreadyTraded}"`));
  const lines: string[] = [];
  const log = logTo(lines);
  log.event(golden);
  log.event(
    JSON.stringify({ ...parsed(golden), dealId: "deal-2", steamOfferId: "556", kind: failedCancelKinds().alreadyInactive }),
  );
  assert.deepEqual(
    lines.map((line) => parsed(line).level),
    ["info", "warn", "info"],
  );
  assert.equal(
    lines[1],
    '{"ts":"2026-06-16T12:00:00Z","level":"warn","msg":"offer accepted after cancel","dealId":"deal-1","offerId":"555","offerState":"3"}',
  );
});

test("the prover host's own lines are written with their message, level and fields in order", () => {
  const golden = fixture("prover-host-lines.golden.jsonl");
  assert.equal(golden.length, 6);
  const lines: string[] = [];
  const log = logTo(lines);
  for (const line of golden) log.proverLine("host", line);
  golden.forEach((line, i) => {
    const { msg, level, ...fields } = parsed(line);
    assert.deepEqual(Object.entries(parsed(lines[i])), [
      ["ts", "2026-06-16T12:00:00Z"],
      ["level", level],
      ["msg", msg],
      ...Object.entries(fields),
    ]);
  });
  assert.equal(
    lines[4],
    '{"ts":"2026-06-16T12:00:00Z","level":"warn","msg":"proof failed","dealId":"deal-1","pid":"<pid>","reason":"the prover was killed: still proving at the deadline"}',
  );
  assert.equal(
    lines[5],
    '{"ts":"2026-06-16T12:00:00Z","level":"info","msg":"prover exited","pid":"<pid>","code":null,"signal":"SIGKILL","killedBySdk":"true"}',
  );
});

test("a prover process's output is prover output with its stream, a warning from stderr", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  log.proverLine("stdout", "prover: issuance started");
  log.proverLine("stderr", "panicked at <redacted>");
  assert.deepEqual(lines, [
    '{"ts":"2026-06-16T12:00:00Z","level":"info","msg":"prover output","stream":"stdout","line":"prover: issuance started"}',
    '{"ts":"2026-06-16T12:00:00Z","level":"warn","msg":"prover output","stream":"stderr","line":"panicked at <redacted>"}',
  ]);
});

const MIN = 60_000;

test("1000 repeats of one account's error within a minute write one line; the next carries a suppressed count", () => {
  const lines: string[] = [];
  const clock = { now: T0 };
  const log = logTo(lines, () => clock.now);
  for (let i = 0; i < 1000; i++) log.accountError("A", "TOKEN_EXPIRED", "cycle failed");
  assert.equal(lines.length, 1);
  assert.equal(parsed(lines[0]).account, "A");
  clock.now = T0 + MIN + 1;
  log.accountError("A", "TOKEN_EXPIRED", "cycle failed");
  assert.equal(lines.length, 2);
  assert.equal(parsed(lines[1]).suppressed, "999");
});

test("the limiter keys on account and error code", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  log.accountError("A", "X", "m");
  log.accountError("B", "X", "m");
  log.accountError("A", "Y", "m");
  log.accountError("A", "X", "m");
  assert.equal(lines.length, 3);
});

test("entries older than a minute are evicted, so the map does not grow with uptime", () => {
  const lines: string[] = [];
  const clock = { now: T0 };
  const log = logTo(lines, () => clock.now);
  for (let a = 0; a < 400; a++) for (let c = 0; c < 5; c++) log.accountError(`acc-${String(a)}`, `E${String(c)}`, "m");
  assert.equal(log.limiterSize(), 2000);
  clock.now = T0 + MIN + 1;
  log.accountError("acc-0", "E0", "m");
  assert.equal(log.limiterSize(), 1);
});

test("removing an account removes its limiter entries at once", () => {
  const log = logTo([]);
  log.accountError("A", "X", "m");
  log.accountError("A", "Y", "m");
  log.accountError("B", "X", "m");
  log.removeAccount("A");
  assert.equal(log.limiterSize(), 1);
});

const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1rSECRET"].join(".");
const HEX = "a".repeat(64);

test("the scrub redacts JWTs, URL credentials and 64+ hex runs in every field", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  log.info("m", { one: `t=${JWT}`, two: "http://u:p@proxy:3128", three: `k ${HEX}0`, ok: "plain", none: null });
  log.warn("w", { x: JWT });
  log.error("e", { x: HEX });
  log.accountError("A", "C", "m", { x: JWT });
  log.event(JSON.stringify({ event: "CycleFailed", reason: JWT, proxy: "http://u:p@proxy:3128" }));
  log.proverLine("stderr", `bad ${HEX}`);
  const all = lines.join("\n");
  assert.ok(!all.includes("eyJ"));
  assert.ok(!all.includes("u:p@"));
  assert.ok(!all.includes(HEX));
  assert.equal(parsed(lines[0]).one, "t=[redacted]");
  assert.equal(parsed(lines[0]).two, "http://[redacted]proxy:3128".replace("[redacted]", "[redacted]"));
  assert.equal(parsed(lines[0]).ok, "plain");
});

test("a tracker error or warning event is written once per account and event in a minute, with a count of those held back", () => {
  for (const name of ["CycleFailed", "SteamReadFailed"]) {
    const lines: string[] = [];
    let now = T0;
    const log = logTo(lines, () => now);
    const event = (account: string, extra = {}) => {
      log.event(JSON.stringify({ event: name, accountLabel: account, ...extra }));
    };
    event("a");
    now += 30_000;
    event("a");
    event("a");
    assert.equal(lines.length, 1, `${name}: repeats within the minute are held back`);
    event("b");
    assert.equal(lines.length, 2, `${name}: another account is not held back`);
    now += 30_000;
    event("a");
    assert.equal(lines.length, 3);
    assert.equal(parsed(lines[2]).suppressed, "2");
    assert.equal(parsed(lines[2]).accountLabel, "a");
  }
});

test("a per-deal event is limited per deal: another deal's within the minute is written, the same deal's is held back", () => {
  for (const name of ["CreateUnanswered", "ProofFailed", "SteamWriteDeferred", "TradeStatusReportFailed"]) {
    const lines: string[] = [];
    const log = logTo(lines);
    log.event(JSON.stringify({ event: name, accountLabel: "a", dealId: "deal-1" }));
    log.event(JSON.stringify({ event: name, accountLabel: "a", dealId: "deal-2" }));
    log.event(JSON.stringify({ event: name, accountLabel: "a", dealId: "deal-1" }));
    assert.deepEqual(lines.map((l) => parsed(l).dealId), ["deal-1", "deal-2"], name);
  }
  const lines: string[] = [];
  const log = logTo(lines);
  log.event(JSON.stringify({ event: "DirectiveReportFailed", accountLabel: "a", directiveId: "dir-1" }));
  log.event(JSON.stringify({ event: "DirectiveReportFailed", accountLabel: "a", directiveId: "dir-2" }));
  assert.equal(lines.length, 2, "a directive's event is limited per directive");
});

test("one account's two different error events in a minute are both written", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  log.event(JSON.stringify({ event: "CycleFailed", accountLabel: "a" }));
  log.event(JSON.stringify({ event: "ReLoginNeeded", accountLabel: "a" }));
  assert.equal(lines.length, 2);
});

test("500 accounts failing a cycle in one minute write 500 lines, and a second failure of each writes none", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 500; i++) log.event(JSON.stringify({ event: "CycleFailed", accountLabel: `acct-${String(i)}` }));
  }
  assert.equal(lines.length, 500);
});

test("an event that is only information is never held back", () => {
  const lines: string[] = [];
  const log = logTo(lines);
  for (let i = 0; i < 3; i++) log.event(JSON.stringify({ event: "HeartbeatSent", accountLabel: "a", ttlSeconds: 100 }));
  assert.equal(lines.length, 3);
});

test("a removed account's event limiter state is dropped", () => {
  const log = logTo([]);
  log.event(JSON.stringify({ event: "CycleFailed", accountLabel: "a" }));
  assert.equal(log.limiterSize(), 1);
  log.removeAccount("a");
  assert.equal(log.limiterSize(), 0);
});

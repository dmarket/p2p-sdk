import assert from "node:assert/strict";
import { test } from "node:test";

import { AuthGate, DEFAULT_BODY_LIMIT, readLimited } from "./auth.js";
import { READ, WRITE, WRITE_NEXT } from "../test-support/v2-fixture.js";

const bearer = (secret: string) => `Bearer ${secret}`;

function gate(write: string[] = [WRITE], read: string[] = [READ]): { gate: AuthGate; refused: () => number } {
  let refused = 0;
  return {
    gate: new AuthGate({ writeSecrets: write, readSecrets: read }, () => refused++),
    refused: () => refused,
  };
}

test("no header, a wrong secret and a non-bearer scheme are refused on read and write", () => {
  const { gate: g } = gate();
  for (const need of ["read", "write"] as const) {
    assert.equal(g.authorize(undefined, need), false);
    assert.equal(g.authorize(bearer("x".repeat(64)), need), false);
    assert.equal(g.authorize(`Basic ${WRITE}`, need), false);
    assert.equal(g.authorize("", need), false);
  }
});

test("a secret of another length is refused without throwing", () => {
  const { gate: g } = gate();
  assert.equal(g.authorize(bearer("short"), "read"), false);
  assert.equal(g.authorize(bearer(WRITE + "x"), "write"), false);
  assert.equal(g.authorize("Bearer ", "write"), false);
});

test("the read secret passes reads only; the write secret passes both", () => {
  const { gate: g } = gate();
  assert.equal(g.authorize(bearer(READ), "read"), true);
  assert.equal(g.authorize(bearer(READ), "write"), false);
  assert.equal(g.authorize(bearer(WRITE), "read"), true);
  assert.equal(g.authorize(bearer(WRITE), "write"), true);
});

test("with no read secret configured a write secret passes reads", () => {
  const { gate: g } = gate([WRITE], []);
  assert.equal(g.authorize(bearer(WRITE), "read"), true);
  assert.equal(g.authorize(bearer(WRITE), "write"), true);
  assert.equal(g.authorize(bearer(READ), "read"), false);
});

test("current and next both pass; a swap drops the old one without a restart", () => {
  const { gate: g } = gate([WRITE, WRITE_NEXT], []);
  assert.equal(g.authorize(bearer(WRITE), "write"), true);
  assert.equal(g.authorize(bearer(WRITE_NEXT), "write"), true);
  g.replaceSecrets([WRITE_NEXT], [READ]);
  assert.equal(g.authorize(bearer(WRITE), "write"), false);
  assert.equal(g.authorize(bearer(WRITE_NEXT), "write"), true);
  assert.equal(g.authorize(bearer(READ), "read"), true);
});

test("every refusal is counted once and a pass is not", () => {
  const { gate: g, refused } = gate();
  g.authorize(bearer(WRITE), "write");
  assert.equal(refused(), 0);
  g.authorize(undefined, "read");
  g.authorize(bearer(READ), "write");
  g.authorize(bearer("nope"), "read");
  assert.equal(refused(), 3);
});

test("the body limit is 16 KiB by default", () => {
  assert.equal(DEFAULT_BODY_LIMIT, 16 * 1024);
});

test("the body helper reads up to the limit and refuses a larger body", async () => {
  const { Readable } = await import("node:stream");
  assert.equal(await readLimited(Readable.from([Buffer.from("abc"), Buffer.from("def")]), 6), "abcdef");
  assert.equal(await readLimited(Readable.from([Buffer.from("abc"), Buffer.from("defg")]), 6), null);
  assert.equal(await readLimited(Readable.from([Buffer.alloc(DEFAULT_BODY_LIMIT + 1)]), DEFAULT_BODY_LIMIT), null);
});

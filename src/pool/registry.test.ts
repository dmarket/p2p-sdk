import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalSteamId, Registry } from "./registry.js";

const STEAM_A = "76561190000000001";
const STEAM_B = "76561190000000002";

async function hold(r: Registry, id: string, steam: string, dmarket: string, publicKey = `pk-${id}`): Promise<void> {
  const reserved = r.reserve(id, { steamId64: steam, publicKey });
  assert.ok(reserved.ok);
  const res = await r.commit(id, { steamId64: steam, dmarketAccountId: dmarket, digests: { key: `dk-${id}`, token: `dt-${id}` } }, reserved.token);
  assert.deepEqual(res, { ok: true });
}

test("a Steam or DMarket account held under bot-1 is refused under bot-2 and bot-1 stays untouched", async () => {
  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  assert.equal(r.checkSteam("bot-2", STEAM_A), "STEAM_ACCOUNT_HELD");
  assert.equal(r.checkDmarket("bot-2", "dm-A"), "DMARKET_ACCOUNT_HELD");
  assert.deepEqual(r.reserve("bot-2", { steamId64: STEAM_A }), { ok: false, error: "STEAM_ACCOUNT_HELD" });
  assert.equal(r.checkSteam("bot-1", STEAM_A), undefined);
  assert.equal(r.checkDmarket("bot-1", "dm-A"), undefined);
  assert.equal(r.holds("bot-2"), false);
});

test("another account under a held Account id is refused", async () => {
  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  assert.equal(r.checkDmarket("bot-1", "dm-B"), "DMARKET_KEY_ACCOUNT_CHANGED");
  assert.equal(r.checkSteam("bot-1", STEAM_B), "STEAM_WRONG_ACCOUNT");
  assert.equal(r.checkSteam("bot-1", STEAM_A), undefined);
  assert.equal(r.checkDmarket("bot-1", "dm-A"), undefined);
});

test("new accounts beyond the limit are POOL_FULL in request order, an update never is", async () => {
  const r = new Registry(2);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  assert.equal(r.admit("bot-1"), "held");
  assert.equal(r.admit("bot-2"), "new");
  await hold(r, "bot-2", STEAM_B, "dm-B");
  assert.equal(r.admit("bot-1"), "held", "update of a held account when full");
  assert.equal(r.admit("bot-501"), "POOL_FULL");

  const r2 = new Registry(2);
  await hold(r2, "a", STEAM_A, "dm-A");
  assert.equal(r2.admit("b"), "new", "first in request order takes the free slot");
  assert.equal(r2.reserve("b", {}).ok, true);
  assert.equal(r2.admit("c"), "POOL_FULL", "a reservation counts against the limit");
});

test("an unchanged part digest is recognised, a changed one is not", async () => {
  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  assert.equal(r.isUnchanged("bot-1", "key", "dk-bot-1"), true);
  assert.equal(r.isUnchanged("bot-1", "key", "other"), false);
  assert.equal(r.isUnchanged("bot-1", "steamWrites", "dk-bot-1"), false, "no digest held for that part");
  assert.equal(r.isUnchanged("nobody", "key", "dk-bot-1"), false);
});

test("release frees the id and both indices, a re-push under a new id is admitted", async () => {
  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  r.release("bot-1");
  assert.equal(r.holds("bot-1"), false);
  assert.equal(r.checkSteam("bot-2", STEAM_A), undefined);
  assert.equal(r.checkDmarket("bot-2", "dm-A"), undefined);
  await hold(r, "bot-2", STEAM_A, "dm-A");
  assert.equal(r.checkSteam("bot-1", STEAM_A), "STEAM_ACCOUNT_HELD");
});

test("two concurrent pushes of one Steam account, exactly one accepted, no stale reservation", async () => {
  for (const order of [["bot-1", "bot-2"], ["bot-2", "bot-1"]] as const) {
    const r = new Registry(10);
    const first = r.reserve("bot-1", { steamId64: STEAM_A });
    assert.ok(first.ok);
    assert.deepEqual(r.reserve("bot-2", { steamId64: STEAM_A }), { ok: false, error: "STEAM_ACCOUNT_HELD" });
    const results = [];
    for (const id of order) {
      if (id === "bot-1") results.push(await r.commit("bot-1", { steamId64: STEAM_A, dmarketAccountId: "dm-A" }, first.token));
    }
    assert.deepEqual(results, [{ ok: true }]);
    assert.equal(r.holds("bot-2"), false);
    assert.equal(r.holds("bot-1"), true);
  }
});

test("one DMarket account revealed only by the key check, the first commit wins, the loser is rolled back", async () => {
  const r = new Registry(10);
  const one = r.reserve("bot-1", { steamId64: STEAM_A, publicKey: "pk-1" });
  const two = r.reserve("bot-2", { steamId64: STEAM_B, publicKey: "pk-2" });
  assert.ok(one.ok && two.ok);
  const [first, second] = await Promise.all([
    r.commit("bot-1", { steamId64: STEAM_A, dmarketAccountId: "dm-X" }, one.token),
    r.commit("bot-2", { steamId64: STEAM_B, dmarketAccountId: "dm-X" }, two.token),
  ]);
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(second, { ok: false, error: "DMARKET_ACCOUNT_HELD" });
  assert.equal(r.holds("bot-2"), false);
  assert.equal(r.checkSteam("bot-3", STEAM_B), undefined, "the loser's Steam reservation is freed");
  assert.equal(r.reserve("bot-3", { steamId64: STEAM_B, publicKey: "pk-2" }).ok, true);
});

test("a second reservation of one publicKey under another Account id is refused at once", () => {
  const r = new Registry(10);
  const first = r.reserve("bot-1", { publicKey: "pk" });
  assert.ok(first.ok);
  assert.deepEqual(r.reserve("bot-2", { publicKey: "pk" }), { ok: false, error: "DMARKET_ACCOUNT_HELD" });
  r.rollback(first.token);
  assert.equal(r.reserve("bot-2", { publicKey: "pk" }).ok, true);
});

test("mutations run through one writer queue, never interleaving", async () => {
  const r = new Registry(10);
  assert.equal(r.reserve("bot-1", { steamId64: STEAM_A }).ok, true);
  const p1 = r.commit("bot-1", { steamId64: STEAM_A, dmarketAccountId: "dm-A" });
  const p2 = r.commit("bot-1", { steamId64: STEAM_A, dmarketAccountId: "dm-B" });
  assert.deepEqual(await p1, { ok: true });
  assert.deepEqual(await p2, { ok: false, error: "DMARKET_KEY_ACCOUNT_CHANGED" });
  assert.equal(r.checkDmarket("bot-1", "dm-A"), undefined);
});

test("canonicalSteamId refuses leading zeros and out-of-range values; spellings collide", async () => {
  assert.equal(canonicalSteamId(STEAM_A), STEAM_A);
  assert.equal(canonicalSteamId("076561190000000001"), undefined);
  assert.equal(canonicalSteamId("7656118999999999"), undefined);
  assert.equal(canonicalSteamId("765611900000000011"), undefined);
  assert.equal(canonicalSteamId("7656119000000000a"), undefined);
  assert.equal(canonicalSteamId(""), undefined);

  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A");
  assert.equal(r.checkSteam("bot-2", "076561190000000001"), "STEAM_ID_INVALID");
  assert.deepEqual(r.reserve("bot-2", { steamId64: "076561190000000001" }), { ok: false, error: "STEAM_ID_INVALID" });
  assert.equal(r.holds("bot-2"), false);
});

test("the registry's serialisable state holds no digest or credential", async () => {
  const r = new Registry(10);
  await hold(r, "bot-1", STEAM_A, "dm-A", "PUBLIC-KEY-SECRET");
  const dump = JSON.stringify(r);
  assert.ok(!dump.includes("dk-bot-1"));
  assert.ok(!dump.includes("dt-bot-1"));
  assert.ok(!dump.includes("PUBLIC-KEY-SECRET"));
});

test("rolling back one push's reservation keeps what a concurrent push of the same id reserved", () => {
  const r = new Registry(10);
  const first = r.reserve("bot-1", { steamId64: STEAM_A });
  const second = r.reserve("bot-1", {});
  assert.ok(first.ok && second.ok);
  r.rollback(second.token);
  assert.equal(r.admit("bot-1"), "held", "the entry the first push relies on is still there");
  assert.deepEqual(r.reserve("bot-2", { steamId64: STEAM_A }), { ok: false, error: "STEAM_ACCOUNT_HELD" });
  r.rollback(first.token);
  assert.equal(r.admit("bot-1"), "new");
  assert.equal(r.reserve("bot-2", { steamId64: STEAM_A }).ok, true);
});

test("a second push cannot overwrite another push's pending Steam id for the same id", () => {
  const r = new Registry(10);
  const first = r.reserve("bot-1", { steamId64: STEAM_A });
  assert.ok(first.ok);
  const second = r.reserve("bot-1", { steamId64: STEAM_B });
  if (second.ok) r.rollback(second.token);
  assert.deepEqual(r.reserve("bot-2", { steamId64: STEAM_A }), { ok: false, error: "STEAM_ACCOUNT_HELD" });
});

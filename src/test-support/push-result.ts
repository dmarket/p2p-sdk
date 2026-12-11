import assert from "node:assert/strict";

import type { AccountPushResult, PoolPush } from "../pool/push.js";

const OUTCOMES = ["accepted", "unchanged", "refused"];
const PUBLIC_KEY = /^[0-9a-fA-F]{64}$/;
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const STEAM_ID = /^7656119[0-9]{10}$/;

const REFUSALS = ["INVALID_ACCOUNT_ID", "INVALID_BODY", "DUPLICATE_ACCOUNT_ID", "POOL_FULL"];
const KEY_ERRORS = ["INVALID_KEY", "DMARKET_KEY_ACCOUNT_CHANGED", "DMARKET_ACCOUNT_HELD", "DMARKET_UNREACHABLE", "CLOCK_SKEW", "INTERNAL", "ACCOUNT_NOT_CREATED"];
const STEAM_ERRORS = [
  "INVALID_TOKEN",
  "INVALID_PROXY",
  "STEAM_WRONG_ACCOUNT",
  "STEAM_ACCOUNT_HELD",
  "STEAM_TOKEN_REQUIRED",
  "STEAM_PROXY_LOCKED",
  "STEAM_PROXY_REQUIRED",
  "INTERNAL",
  "ACCOUNT_NOT_CREATED",
];
const WRITES_ERRORS = ["INTERNAL", "ACCOUNT_NOT_CREATED"];

function assertKeys(value: object, allowed: string[], where: string): void {
  for (const name of Object.keys(value)) assert.ok(allowed.includes(name), `${where}: unexpected property ${name}`);
}

function assertPart(part: unknown, where: string, errors: string[], extra: Record<string, (value: unknown) => void>): void {
  assert.ok(typeof part === "object" && part !== null, `${where} is an object`);
  const p = part as Record<string, unknown>;
  assertKeys(p, ["outcome", "error", "reason", ...Object.keys(extra)], where);
  assert.ok(OUTCOMES.includes(p["outcome"] as string), `${where}.outcome is one of ${OUTCOMES.join("/")}`);
  if (p["error"] !== undefined) assert.ok(errors.includes(p["error"] as string), `${where}.error ${JSON.stringify(p["error"])} is in the schema's enum`);
  if (p["reason"] !== undefined) {
    assert.equal(typeof p["reason"], "string", `${where}.reason`);
    assert.ok((p["reason"] as string).length <= 512, `${where}.reason is at most 512 characters`);
  }
  for (const [name, check] of Object.entries(extra)) if (p[name] !== undefined) check(p[name]);
}

/** Checks one push answer against the published `AccountPushResult` schema: shapes, enums and the `PublicKey` pattern. */
export function assertPushResult(result: AccountPushResult): void {
  const r = result as unknown as Record<string, unknown>;
  assertKeys(r, ["index", "accountId", "refusal", "parts"], "result");
  assert.ok(Number.isInteger(r["index"]) && (r["index"] as number) >= 0, "result.index is a non-negative integer");
  if (r["accountId"] !== null) assert.match(r["accountId"] as string, ACCOUNT_ID, "result.accountId");
  if (r["refusal"] !== null) {
    const refusal = r["refusal"] as Record<string, unknown>;
    assertKeys(refusal, ["error", "reason"], "refusal");
    assert.ok(REFUSALS.includes(refusal["error"] as string), `refusal.error ${JSON.stringify(refusal["error"])} is in the schema's enum`);
    assert.equal(typeof refusal["reason"], "string", "refusal.reason");
  }
  const parts = r["parts"] as Record<string, unknown> | null;
  assert.ok(typeof parts === "object" && parts !== null, "result.parts is an object");
  assertKeys(parts, ["dmarketKey", "steam", "steamWrites"], "parts");
  if (parts["dmarketKey"] !== undefined) {
    assertPart(parts["dmarketKey"], "parts.dmarketKey", KEY_ERRORS, {
      publicKey: (v) => {
        assert.match(v as string, PUBLIC_KEY, "parts.dmarketKey.publicKey matches the PublicKey pattern");
      },
    });
  }
  if (parts["steam"] !== undefined) {
    assertPart(parts["steam"], "parts.steam", STEAM_ERRORS, {
      steamId: (v) => {
        assert.match(v as string, STEAM_ID, "parts.steam.steamId");
      },
      steamTokenExpiresAt: (v) => {
        assert.ok(typeof v === "string" && !Number.isNaN(Date.parse(v)), "parts.steam.steamTokenExpiresAt is a date-time");
      },
    });
  }
  if (parts["steamWrites"] !== undefined) assertPart(parts["steamWrites"], "parts.steamWrites", WRITES_ERRORS, {});
}

/** Checks every answer `push` gives against the schema before its caller sees it, whoever calls it; returns `push`. */
export function checkEveryAnswer(push: PoolPush): PoolPush {
  const applyPush = push.applyPush.bind(push);
  push.applyPush = async (...args: Parameters<typeof applyPush>) => {
    const results = await applyPush(...args);
    results.forEach(assertPushResult);
    return results;
  };
  return push;
}

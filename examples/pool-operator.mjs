// A minimal push service for a pool of Seller accounts in one DMarket P2P SDK: Node.js 22 or newer, no dependencies.
//
// The SDK keeps every credential in memory only, so this service is the source of truth. Every POLL_SECONDS it reads
// Pool health and pushes what the SDK is missing, never the whole pool every round:
//
// - `configured: false` (the SDK just started or restarted): the whole pool, in batches.
// - `accountsHeld` differs from the pool file's count (and every RECONCILE_ROUNDS rounds): it pages `GET /v2/accounts`
//   and pushes the accounts the SDK does not hold.
// - a part that changed in the pool file since it was last pushed: that part of that account.
// - an account whose problems say a part is missing (`DMARKET_KEY_MISSING`, `STEAM_TOKEN_MISSING`,
//   `STEAM_PROXY_MISSING`): that part again. A problem that needs a fresh value (`STEAM_TOKEN_EXPIRING`,
//   `DMARKET_AUTH_FAILED`, …) is pushed once the pool file holds a new one; until then it is logged.
//
// It never removes an account: an account the SDK holds and the pool file does not is logged, and removing it is the
// operator's call (`DELETE /v2/accounts/{accountId}`). It never logs a pushed value: a log line names the account, the
// part and the SDK's error code.
//
// Environment:
//   POOL_FILE               the pool, re-read every round; mode 600. JSON:
//                             {"accounts": [{"accountId": "bot-001",
//                                            "dmarketKey": {"publicKey": "<hex>", "secretKey": "<hex>"},
//                                            "steam": {"accessToken": "<token>", "proxy": "http://user:pass@host:port"},
//                                            "steamWrites": true}, …]}
//                           every part is optional; leave `proxy` out only for an account meant to reach Steam from
//                           the SDK host's own address. To rotate a token or a key, write the new value into the file.
//   SDK_WRITE_SECRET_FILE   a file holding one of the SDK's management.writeSecrets, re-read every round: replace it
//                           to move this service to the next secret without a restart
//   SDK_SOCKET              the SDK's management.socketPath on a shared volume (recommended), or
//   SDK_URL                 http://127.0.0.1:8790 when SDK_SOCKET is not set
//   POLL_SECONDS            default 45
//   BATCH_SIZE              accounts per push, default 200 (the SDK takes 1 to 1000)
//   RECONCILE_ROUNDS        list the held accounts at least every this many rounds, default 10

import { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";

function log(level, msg, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}

function fail(msg) {
  log("error", msg);
  process.exit(2);
}

function setting(name, fallback) {
  const value = process.env[name] || fallback;
  if (value === undefined) fail(`${name} is not set`);
  return value;
}

function count(name, fallback, min, max) {
  const value = Number(setting(name, String(fallback)));
  if (!Number.isInteger(value) || value < min || value > max) fail(`${name} is not a whole number from ${min} to ${max}`);
  return value;
}

const POOL_FILE = setting("POOL_FILE");
const SECRET_FILE = setting("SDK_WRITE_SECRET_FILE");
const SDK_SOCKET = process.env.SDK_SOCKET || undefined;
const SDK_URL = new URL(setting("SDK_URL", "http://127.0.0.1:8790"));
const POLL_SECONDS = count("POLL_SECONDS", 45, 5, 600);
const BATCH_SIZE = count("BATCH_SIZE", 200, 1, 1000);
const RECONCILE_ROUNDS = count("RECONCILE_ROUNDS", 10, 1, 1000);
const REQUEST_TIMEOUT_MS = 120_000;
const PUSH_ATTEMPTS = 3;
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const PARTS = ["dmarketKey", "steam", "steamWrites"];

// The SDK lost a part, so it is pushed again even when this service pushed the same value before.
const MISSING = { DMARKET_KEY_MISSING: "dmarketKey", STEAM_TOKEN_MISSING: "steam", STEAM_PROXY_MISSING: "steam" };
// The SDK holds a value that no longer works: pushing it again changes nothing, a new one from the pool file does.
const NEEDS_FRESH = {
  DMARKET_AUTH_FAILED: "dmarketKey",
  STEAM_TOKEN_EXPIRING: "steam",
  STEAM_TOKEN_EXPIRED: "steam",
  STEAM_SESSION_REJECTED: "steam",
  STEAM_WRONG_ACCOUNT: "steam",
  STEAM_PROXY_UNREACHABLE: "steam",
};
// Refusals that say nothing about the value: the part is pushed again next round.
const TRANSIENT = new Set(["DMARKET_UNREACHABLE", "CLOCK_SKEW", "INTERNAL", "ACCOUNT_NOT_CREATED"]);

// What was pushed is remembered as an HMAC under a key of this process alone, never as the value.
const digestKey = randomBytes(32);
const digest = (value) => createHmac("sha256", digestKey).update(JSON.stringify(value)).digest("base64url");

/** accountId → part → digest of the value the SDK holds (accepted or unchanged). */
const held = new Map();
/** accountId → part → digest of a value the SDK refused for itself: not pushed again until it changes. */
const refused = new Map();
/** Account ids refused POOL_FULL: not pushed again while the pool is still full. */
const poolFull = new Set();
/** What was logged once and need not be again: "<accountId> <code>". */
const told = new Set();
let round = 0;
/** Pool health's `configured` last round: a change from true to false is an SDK restart. */
let wasConfigured = true;

// --- The SDK's management API, over the Unix socket or loopback TCP ---

let secret = "";

function sdk(method, path, body) {
  const target = SDK_SOCKET === undefined ? { host: SDK_URL.hostname, port: SDK_URL.port || 80 } : { socketPath: SDK_SOCKET };
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...target,
        method,
        path,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          authorization: `Bearer ${secret}`,
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": payload.length }),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // No JSON body: the status says enough.
          }
          resolve({ status: response.statusCode, headers: response.headers, json });
        });
      },
    );
    req.once("timeout", () => req.destroy(new Error("the SDK did not answer in time")));
    req.once("error", reject);
    req.end(payload);
  });
}

async function get(path) {
  const answer = await sdk("GET", path);
  if (answer.status !== 200) throw Object.assign(new Error(`GET ${path.split("?")[0]} answered ${answer.status}`), { code: answer.json?.error });
  return answer.json;
}

/** Every Account id the SDK holds, a page at a time. */
async function heldIds() {
  const ids = new Set();
  let after = "";
  for (;;) {
    const page = await get(`/v2/accounts?limit=1000${after === "" ? "" : `&after=${encodeURIComponent(after)}`}`);
    for (const item of page.items) ids.add(item.accountId);
    if (!page.hasNext) return ids;
    after = page.nextCursor;
  }
}

// --- The pool file ---

/** accountId → entry. Throws on a file this service cannot use; the error never quotes the file. */
async function readPool() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(POOL_FILE, "utf8"));
  } catch {
    throw new Error("POOL_FILE cannot be read as JSON");
  }
  if (!Array.isArray(parsed?.accounts)) throw new Error("POOL_FILE has no accounts list");
  const pool = new Map();
  parsed.accounts.forEach((entry, index) => {
    const id = entry?.accountId;
    if (typeof id !== "string" || !ACCOUNT_ID.test(id)) throw new Error(`POOL_FILE accounts[${index}] has no valid accountId`);
    if (pool.has(id)) throw new Error(`POOL_FILE names ${id} twice`);
    pool.set(id, entry);
  });
  return pool;
}

async function readSecret() {
  try {
    secret = (await readFile(SECRET_FILE, "utf8")).trim();
  } catch {
    throw new Error("SDK_WRITE_SECRET_FILE cannot be read");
  }
}

// --- Deciding what to push ---

function partsOf(entry) {
  return PARTS.filter((part) => entry[part] !== undefined);
}

function remembered(map, id, part) {
  return map.get(id)?.get(part);
}

function remember(map, id, part, value) {
  if (!map.has(id)) map.set(id, new Map());
  map.get(id).set(part, value);
}

/** Once per account and reason, until it clears. */
function tellOnce(level, id, code, msg, fields = {}) {
  const key = `${id} ${code}`;
  if (told.has(key)) return;
  told.add(key);
  log(level, msg, { account: id, ...fields });
}

/**
 * The push entries for this round: `whole` for the accounts the SDK does not hold, `parts` for the named parts of
 * held ones. A value the SDK refused for itself is not sent again until the pool file changes it.
 */
function plan(pool, whole, parts) {
  const out = [];
  for (const id of whole) {
    const entry = pool.get(id);
    const named = partsOf(entry);
    const stuck = named.find((part) => remembered(refused, id, part) === digest(entry[part]));
    if (stuck !== undefined) {
      tellOnce("warn", id, `stuck:${stuck}`, "account not pushed: the SDK refused this value before; change it in the pool file", { part: stuck });
      continue;
    }
    if (named.length > 0) out.push(entry);
  }
  for (const [id, wanted] of parts) {
    const entry = pool.get(id);
    const push = { accountId: id };
    for (const part of wanted) {
      if (entry[part] === undefined || remembered(refused, id, part) === digest(entry[part])) continue;
      push[part] = entry[part];
    }
    if (Object.keys(push).length > 1) out.push(push);
  }
  return out;
}

// --- Pushing ---

async function push(entries) {
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const batch = entries.slice(i, i + BATCH_SIZE);
    let answer;
    for (let attempt = 1; ; attempt++) {
      answer = await sdk("POST", "/v2/push", { accounts: batch });
      if (answer.status !== 429 || attempt === PUSH_ATTEMPTS) break;
      // Another push is in flight (PUSH_IN_PROGRESS): wait as told, then push the same batch.
      const wait = Number(answer.headers["retry-after"]) || 5;
      log("info", "push busy, waiting", { seconds: wait });
      await sleep(wait * 1000);
    }
    if (answer.status !== 200) {
      log("error", "push not taken", { status: answer.status, error: answer.json?.error, accounts: batch.length });
      continue;
    }
    record(batch, answer.json.results);
  }
}

function record(batch, results) {
  const tally = { accepted: 0, unchanged: 0, refused: 0 };
  for (const result of results) {
    const sent = batch[result.index];
    const id = sent.accountId;
    if (result.refusal !== null) {
      tally.refused++;
      if (result.refusal.error === "POOL_FULL") {
        poolFull.add(id);
        tellOnce("error", id, "POOL_FULL", "account refused: the pool is full; raise pool.maxAccounts or run another SDK", { error: "POOL_FULL" });
      } else {
        log("error", "account refused", { account: id, error: result.refusal.error, reason: result.refusal.reason });
      }
      continue;
    }
    for (const [part, outcome] of Object.entries(result.parts)) {
      tally[outcome.outcome]++;
      const value = digest(sent[part]);
      if (outcome.outcome === "refused") {
        if (!TRANSIENT.has(outcome.error)) remember(refused, id, part, value);
        log("error", "part refused", { account: id, part, error: outcome.error, reason: outcome.reason });
      } else {
        remember(held, id, part, value);
        refused.get(id)?.delete(part);
        for (const key of told) if (key.startsWith(`${id} `)) told.delete(key);
      }
    }
  }
  log("info", "pushed", { accounts: batch.length, ...tally });
}

// --- One round ---

async function tick() {
  round++;
  const pool = await readPool();
  await readSecret();
  const health = await get("/v2/health");

  if (!health.configured) {
    if (wasConfigured) {
      // A fresh SDK holds nothing: whatever this service pushed before went with the process it went to. While it stays
      // unconfigured (every push refused), a value it refused is not sent again until the pool file changes it.
      held.clear();
      refused.clear();
      poolFull.clear();
      told.clear();
    }
    wasConfigured = false;
    log("info", "sdk not configured: pushing the whole pool", { accounts: pool.size });
    await push(plan(pool, [...pool.keys()], new Map()));
    return;
  }
  wasConfigured = true;

  const whole = new Set();
  if (health.accountsHeld !== pool.size || round % RECONCILE_ROUNDS === 0) {
    const ids = await heldIds();
    const full = health.accountsHeld >= health.poolSizeLimit;
    if (!full) poolFull.clear();
    for (const id of pool.keys()) if (!ids.has(id) && !poolFull.has(id)) whole.add(id);
    for (const id of ids) {
      if (!pool.has(id)) tellOnce("warn", id, "extra", "held by the SDK but not in the pool file; remove it with DELETE /v2/accounts/{accountId} if it should go");
    }
    // An account the SDK lost (removed, or never created) starts from nothing on its side.
    for (const id of whole) held.delete(id);
  }

  const parts = new Map();
  const want = (id, part) => {
    if (!parts.has(id)) parts.set(id, new Set());
    parts.get(id).add(part);
  };
  for (const account of health.accounts) {
    const id = account.accountId;
    if (!pool.has(id) || whole.has(id)) continue;
    for (const problem of account.problems) {
      if (MISSING[problem.code] !== undefined) want(id, MISSING[problem.code]);
      const part = NEEDS_FRESH[problem.code];
      if (part !== undefined && remembered(held, id, part) === digest(pool.get(id)[part])) {
        tellOnce("warn", id, problem.code, "the SDK needs a fresh value: put a new one in the pool file", { part, code: problem.code });
      }
    }
  }
  // A part this service has not pushed to this SDK yet (it was itself restarted, say) counts as changed: the SDK answers
  // `unchanged` for what it already holds, without asking DMarket again.
  for (const [id, entry] of pool) {
    if (whole.has(id) || poolFull.has(id)) continue;
    for (const part of partsOf(entry)) if (remembered(held, id, part) !== digest(entry[part])) want(id, part);
  }

  const entries = plan(pool, whole, parts);
  if (entries.length > 0) {
    log("info", "pushing what is missing or changed", { missing: whole.size, accounts: entries.length });
    await push(entries);
  }
}

for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => process.exit(0));
log("info", "pool operator started", { sdk: SDK_SOCKET === undefined ? SDK_URL.origin : "unix socket", pollSeconds: POLL_SECONDS });
for (;;) {
  try {
    await tick();
  } catch (error) {
    // The SDK is restarting, or a file is being replaced: the next round tries again. No message quotes a value.
    log("error", "round failed", { reason: error.message, code: error.code });
  }
  await sleep(POLL_SECONDS * 1000);
}

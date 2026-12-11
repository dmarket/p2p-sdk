import { DEFAULT_ACCOUNT } from "../account/default-account.js";
import type { AccountHealth, ProcessProblem } from "../health/pool-health.js";
import { PROBLEMS, type Severity } from "../health/problems.js";
import type { Health, Problem } from "../health/tracker.js";
import type { KeyPartResult, SteamPartResult } from "../pool/push.js";
import { DEFAULT_BODY_LIMIT, readLimited, type AuthGate, type Need } from "./auth.js";
import type { V2Pool, V2Push, V2Request, V2Response } from "./v2.js";

const KEY_PATH = "/v1/dmarket/key";
const STEAM_PATH = "/v1/steam/session";
const HEALTH_PATH = "/v1/health";

export interface V1Deps {
  readonly gate: AuthGate;
  readonly pool: V2Pool;
  readonly push: V2Push;
  /** The clock for the `since` of the problem a not-yet-held `default` account reports; the wall clock by default. */
  readonly nowMs?: () => number;
}

/** What a push of one part came to: the part's result, the account's own refusal, or nothing at all. */
type Pushed = KeyPartResult | SteamPartResult | { readonly refusal: string; readonly reason: string } | null;

type Handler = (request: V2Request) => V2Response | Promise<V2Response>;

const UNAUTHORIZED: V2Response = {
  status: 401,
  body: JSON.stringify({ error: "UNAUTHORIZED", reason: "a valid bearer is required" }),
  close: true,
};

/**
 * The 1.x management routes as a function of one request, translated onto the Seller account `default`: the same
 * paths, bodies and answers a 1.x bot knows. The gate runs first, before the method or the body is looked at.
 *
 * - `PUT /v1/dmarket/key` and `PUT /v1/steam/session` push one part for `default` and need a write secret; the answer
 *   is `204`, or the part's refusal with its 1.x code: `503` for an unreachable DMarket or a skewed clock, `409` for a
 *   held or changed account, `400` for the rest.
 * - `GET /v1/health` is the Account health of `default` in the 1.x shape, `503` only while it is `down`; a read secret
 *   will do. Before the first push `default` is not held, which is `down` with `DMARKET_KEY_MISSING`.
 */
export class V1Router {
  readonly #gate: AuthGate;
  readonly #pool: V2Pool;
  readonly #push: V2Push;
  readonly #nowMs: () => number;

  constructor(deps: V1Deps) {
    this.#gate = deps.gate;
    this.#pool = deps.pool;
    this.#push = deps.push;
    this.#nowMs = deps.nowMs ?? Date.now;
  }

  async handle(request: V2Request): Promise<V2Response> {
    try {
      return await this.#route(request);
    } catch {
      // The error may quote what was pushed: none of it is answered.
      return INTERNAL;
    }
  }

  #route(request: V2Request): V2Response | Promise<V2Response> {
    const found = this.#match(request.path.replace(/\/+$/, ""));
    if (!this.#gate.authorize(request.authorization, found?.need ?? "read")) return UNAUTHORIZED;
    if (found === null) return NOT_FOUND;
    if (request.method !== found.method) return METHOD_NOT_ALLOWED;
    return found.handle(request);
  }

  #match(route: string): { method: string; need: Need; handle: Handler } | null {
    switch (route) {
      case KEY_PATH:
        return { method: "PUT", need: "write", handle: (r) => this.#putKey(r) };
      case STEAM_PATH:
        return { method: "PUT", need: "write", handle: (r) => this.#putSteam(r) };
      case HEALTH_PATH:
        return { method: "GET", need: "read", handle: () => this.#health() };
      default:
        return null;
    }
  }

  async #putKey(request: V2Request): Promise<V2Response> {
    const text = await readLimited(request.body, DEFAULT_BODY_LIMIT);
    if (text === null) return TOO_LARGE;
    const fields = decode(text);
    if (fields === null || typeof fields.publicKey !== "string" || typeof fields.secretKey !== "string") {
      return invalidBody("expected {publicKey, secretKey}");
    }
    const dmarketKey = { publicKey: fields.publicKey, secretKey: fields.secretKey };
    return answer(await this.#pushOne(request, { dmarketKey }, "dmarketKey"));
  }

  async #putSteam(request: V2Request): Promise<V2Response> {
    const text = await readLimited(request.body, DEFAULT_BODY_LIMIT);
    if (text === null) return TOO_LARGE;
    const fields = decode(text);
    const proxy = fields !== null && Object.hasOwn(fields, "proxy") ? fields.proxy : undefined;
    // A proxy of another type is not dropped as absent: absent keeps the held proxy, which this push did not ask for.
    if (fields === null || typeof fields.accessToken !== "string" || !(proxy === undefined || proxy === null || typeof proxy === "string")) {
      return invalidBody("expected {accessToken, proxy?}, the proxy a string or null");
    }
    const steam = proxy === undefined ? { accessToken: fields.accessToken } : { accessToken: fields.accessToken, proxy };
    return answer(await this.#pushOne(request, { steam }, "steam"));
  }

  /** One part for `default`, handed to the push with the peer for its audit line; a new `default` starts its first cycle at once, as in 1.x. */
  async #pushOne(request: V2Request, part: PushPart, kind: "dmarketKey" | "steam"): Promise<Pushed> {
    const peer = request.viaSocket ? "unix" : (request.peer ?? "unknown");
    const [result] = await this.#push.applyPush([{ accountId: DEFAULT_ACCOUNT, ...part }], { peer, startImmediately: true });
    if (result === undefined) return null;
    if (result.refusal !== null) return { refusal: result.refusal.error, reason: result.refusal.reason };
    return result.parts[kind] ?? null;
  }

  /** `down` answers 503, as in 1.x; the body is the same either way. */
  #health(): V2Response {
    const pool = this.#pool.compose("all");
    const held = pool.accounts.find((a) => a.accountId === DEFAULT_ACCOUNT);
    const health = withProverMemory(held === undefined ? this.#notHeld(pool) : v1Health(held, pool), pool.problems);
    return json(health.status === "down" ? 503 : 200, health);
  }

  /** `default` before its first push: as in 1.x, down for want of a key. */
  #notHeld(pool: Versions): Health {
    const problem: Problem = {
      code: "DMARKET_KEY_MISSING",
      severity: PROBLEMS.DMARKET_KEY_MISSING,
      since: new Date(this.#nowMs()).toISOString(),
      message: "push the Trading API key: PUT /v1/dmarket/key",
      affectedDeals: [],
    };
    return {
      status: "down",
      problems: [problem],
      steamTokenExpiresAt: null,
      steamProxy: "none",
      lastHeartbeatAt: null,
      version: pool.version,
      libraryVersion: pool.libraryVersion,
    };
  }
}

type PushPart =
  | { readonly dmarketKey: { readonly publicKey: string; readonly secretKey: string } }
  | { readonly steam: { readonly accessToken: string; readonly proxy?: string | null } };

interface Versions {
  readonly version: string;
  readonly libraryVersion: string;
}

const INTERNAL = json(500, { error: "INTERNAL", reason: "the request could not be handled" });
const TOO_LARGE = json(413, { error: "BODY_TOO_LARGE", reason: "the body exceeds the limit" });
const NOT_FOUND = json(404, { error: "NOT_FOUND", reason: "no such route" });
const METHOD_NOT_ALLOWED = json(405, { error: "METHOD_NOT_ALLOWED", reason: "method not allowed on this route" });

/** The 1.x `Health` of an account: its own fields and the process's versions, in the 1.x key order. */
function v1Health(account: AccountHealth, pool: Versions): Health {
  return {
    status: account.status,
    problems: account.problems,
    steamTokenExpiresAt: account.steamTokenExpiresAt,
    steamProxy: account.steamProxy,
    lastHeartbeatAt: account.lastHeartbeatAt,
    version: pool.version,
    libraryVersion: pool.libraryVersion,
  };
}

/**
 * A 1.x bot reads only this answer, so the process's `PROVER_MEMORY_LOW` is told here too, for as long as Pool health
 * has it open (checked at start and after each push that adds accounts), with Pool health's message and `since`.
 * Account health and Pool health stay apart: the pool's own problems are not raised on every account.
 */
function withProverMemory(health: Health, processProblems: readonly ProcessProblem[]): Health {
  const low = processProblems.find((p) => p.code === "PROVER_MEMORY_LOW");
  if (low === undefined || health.problems.some((p) => p.code === "PROVER_MEMORY_LOW")) return health;
  const problem: Problem = {
    code: "PROVER_MEMORY_LOW",
    severity: low.severity,
    since: low.since,
    message: low.message,
    affectedDeals: [],
  };
  return { ...health, status: worse(health.status, low.severity), problems: [...health.problems, problem] };
}

function worse(status: Health["status"], severity: Severity): Health["status"] {
  if (status === "down" || severity === "down") return "down";
  if (status === "degraded" || severity === "degraded") return "degraded";
  return status;
}

/** The 1.x answer of a pushed part: `204` when it is held, else its refusal with the 1.x status. */
function answer(pushed: Pushed): V2Response {
  if (pushed === null) return INTERNAL;
  // An account the push refuses as a whole (the pool is full) is a conflict with what the process holds.
  if ("refusal" in pushed) return json(409, { error: pushed.refusal, reason: pushed.reason });
  if (pushed.outcome !== "refused") return { status: 204, body: "" };
  const error = pushed.error ?? "INTERNAL";
  return json(statusOf(error), { error, reason: pushed.reason ?? "" });
}

function statusOf(error: string): number {
  if (error === "INTERNAL") return 500;
  if (error === "DMARKET_UNREACHABLE" || error === "CLOCK_SKEW") return 503;
  if (error.endsWith("_HELD") || error.endsWith("_CHANGED") || error === "STEAM_WRONG_ACCOUNT") return 409;
  return 400;
}

function json(status: number, body: unknown): V2Response {
  return { status, body: JSON.stringify(body) };
}

function invalidBody(reason: string): V2Response {
  return json(400, { error: "INVALID_BODY", reason });
}

/** The body's fields, or `null` when it is not a JSON object. A parse error can quote the body, so it is never surfaced. */
function decode(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}


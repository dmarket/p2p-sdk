import type { Readable } from "node:stream";

import type { PoolHealth } from "../health/pool-health.js";
import type { AccountPushResult, PushContext, PushEntry } from "../pool/push.js";
import type { RemovalOutcome } from "../pool/removal.js";
import { readLimited, type AuthGate, type Need } from "./auth.js";

/** One request to the `/v2` API, as the listener hands it over: the headers have been read, the body has not. */
export interface V2Request {
  readonly method: string;
  /** The path as sent, percent-encoding and all, without the query. */
  readonly path: string;
  /** The query string without the leading `?`. */
  readonly query: string;
  readonly authorization: string | undefined;
  /** The peer's address on a TCP listener; `undefined` on the Unix socket. */
  readonly peer: string | undefined;
  readonly viaSocket: boolean;
  /** The request's body, unread: a route that takes a body reads it only after the gate has passed. */
  readonly body: Readable;
}

/** `close` asks the listener to end the connection after the answer: set on every `401`. */
export interface V2Response {
  readonly status: number;
  readonly body: string;
  readonly close?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

/** What the router reads: Pool health, from which the account list and Account health are cut. */
export interface V2Pool {
  compose(filter: "problems" | "all"): PoolHealth;
}

/** What a push is handed to; `peer` goes to its audit line. */
export interface V2Push {
  applyPush(entries: readonly PushEntry[], context: PushContext): Promise<AccountPushResult[]>;
}

/** What a removal is handed to; `peer` goes to its audit line. */
export interface V2Removal {
  removeAccount(accountId: string, force: boolean, context: { readonly peer: string }): Promise<RemovalOutcome>;
}

export interface V2Deps {
  readonly gate: AuthGate;
  readonly pool: V2Pool;
  readonly push: V2Push;
  readonly removal: V2Removal;
}

const LIVE_PATH = "/v2/live";
const PUSH_PATH = "/v2/push";
const HEALTH_PATH = "/v2/health";
const ACCOUNTS_PATH = "/v2/accounts";
const ACCOUNT_PREFIX = `${ACCOUNTS_PATH}/`;
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const MAX_CURSOR = 256;
/** A full pool in one request; one account's parts are far smaller. */
const PUSH_BODY_LIMIT = 4 * 1024 * 1024;
const PATCH_BODY_LIMIT = 16 * 1024;
const MAX_BATCH = 1000;
const RETRY_AFTER_SECONDS = "5";

const UNAUTHORIZED: V2Response = {
  status: 401,
  body: JSON.stringify({ error: "UNAUTHORIZED", reason: "a valid bearer is required" }),
  close: true,
};

/** The route a path names: the methods it answers, and the secret it needs. */
interface Route {
  readonly methods: readonly string[];
  readonly need: Need;
  readonly handle: (request: V2Request, rest: string) => V2Response | Promise<V2Response>;
}

/**
 * The `/v2` API as a function of one request. The gate runs first, before routing and before the method is looked
 * at, so a caller without a secret learns nothing about which routes or accounts exist. The one exception is
 * `GET /v2/live`, which says only that the process is alive and is answered only over loopback or the Unix socket.
 */
export class V2Router {
  readonly #gate: AuthGate;
  readonly #pool: V2Pool;
  readonly #push: V2Push;
  readonly #removal: V2Removal;
  /** At most one batch push runs at a time: it holds the key checks and the pool's slots. */
  #pushing = false;

  constructor(deps: V2Deps) {
    this.#gate = deps.gate;
    this.#pool = deps.pool;
    this.#push = deps.push;
    this.#removal = deps.removal;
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
    if (request.path === LIVE_PATH && (request.viaSocket || LOOPBACK.has(request.peer ?? ""))) {
      return request.method === "GET" ? json(200, { alive: true }) : METHOD_NOT_ALLOWED;
    }
    const found = this.#match(request.path, request.method);
    // A route needing more than read is not a read route; unknown paths, and Liveness off loopback, need a read secret.
    if (!this.#gate.authorize(request.authorization, found?.route.need ?? "read")) return UNAUTHORIZED;
    if (found === null) return NOT_FOUND;
    if (!found.route.methods.includes(request.method)) return METHOD_NOT_ALLOWED;
    return found.route.handle(request, found.rest);
  }

  #match(path: string, method: string): { route: Route; rest: string } | null {
    if (path === PUSH_PATH) return { route: { methods: ["POST"], need: "write", handle: (r) => this.#batch(r) }, rest: "" };
    if (path === HEALTH_PATH) return { route: { methods: ["GET"], need: "read", handle: (r) => this.#health(r) }, rest: "" };
    if (path === ACCOUNTS_PATH) return { route: { methods: ["GET"], need: "read", handle: (r) => this.#list(r) }, rest: "" };
    if (path.startsWith(ACCOUNT_PREFIX) && path.length > ACCOUNT_PREFIX.length) {
      const rest = path.slice(ACCOUNT_PREFIX.length);
      // Mutating one account needs the write secret; any other method is a read route's 405.
      if (method === "PATCH") return { route: { methods: ["PATCH"], need: "write", handle: (r, id) => this.#patch(r, id) }, rest };
      if (method === "DELETE") return { route: { methods: ["DELETE"], need: "write", handle: (r, id) => this.#remove(r, id) }, rest };
      return { route: { methods: ["GET"], need: "read", handle: (_, id) => this.#account(id) }, rest };
    }
    return null;
  }

  async #batch(request: V2Request): Promise<V2Response> {
    // Refused before the body is read, and the connection ended so none of it is.
    if (this.#pushing) return { ...json(429, { error: "PUSH_IN_PROGRESS", reason: "another batch push is in flight; push again when it has answered" }), close: true, headers: { "retry-after": RETRY_AFTER_SECONDS } };
    this.#pushing = true;
    try {
      const text = await readLimited(request.body, PUSH_BODY_LIMIT);
      if (text === null) return TOO_LARGE;
      const entries = parseBatch(text);
      if (entries === null) return invalidBody("the body is {accounts: [1 to 1000 accounts]}");
      return json(200, { results: await this.#push.applyPush(entries, { peer: peerOf(request) }) });
    } finally {
      this.#pushing = false;
    }
  }

  async #patch(request: V2Request, raw: string): Promise<V2Response> {
    const id = decodeId(raw);
    if (id === null) return INVALID_ACCOUNT_ID;
    const text = await readLimited(request.body, PATCH_BODY_LIMIT);
    if (text === null) return TOO_LARGE;
    const parts = parseParts(parseJson(text));
    if (parts === null) return invalidBody("the body is one or more of dmarketKey, steam, steamWrites");
    const [result] = await this.#push.applyPush([{ accountId: id, ...parts }], { peer: peerOf(request) });
    return result === undefined ? INTERNAL : json(200, { ...result, index: 0 });
  }

  async #remove(request: V2Request, raw: string): Promise<V2Response> {
    const id = decodeId(raw);
    if (id === null) return INVALID_ACCOUNT_ID;
    const force = new URLSearchParams(request.query).get("force") ?? "false";
    if (force !== "true" && force !== "false") return invalidQuery("force is true or false");
    const outcome = await this.#removal.removeAccount(id, force === "true", { peer: peerOf(request) });
    if (outcome.ok) return json(200, outcome.result);
    if (outcome.error === "ACCOUNT_NOT_FOUND") return json(404, { error: "ACCOUNT_NOT_FOUND", reason: "no such account is held" });
    return json(409, { error: "ACCOUNT_HAS_OPEN_DEALS", reason: "the account has open deals; remove it with force=true to abandon them", details: outcome.details });
  }

  #health(request: V2Request): V2Response {
    const accounts = new URLSearchParams(request.query).get("accounts") ?? "problems";
    if (accounts !== "problems" && accounts !== "all") return invalidQuery("accounts is problems or all");
    return json(200, this.#pool.compose(accounts));
  }

  #list(request: V2Request): V2Response {
    const query = new URLSearchParams(request.query);
    const limit = parseLimit(query.get("limit"));
    const after = query.get("after");
    const before = query.get("before");
    if (limit === null || (after?.length ?? 0) > MAX_CURSOR || (before?.length ?? 0) > MAX_CURSOR) {
      return invalidQuery("limit is 1 to 1000 and a cursor is at most 256 characters");
    }
    if (after !== null && before !== null) return invalidQuery("after and before are not given together");

    const all = this.#pool.compose("all").accounts;
    const afterId = after === null ? null : decodeCursor(after);
    const beforeId = before === null ? null : decodeCursor(before);
    if (afterId === undefined || beforeId === undefined) return invalidQuery("the cursor is not one this API issued");

    let start: number;
    let end: number;
    if (beforeId !== null) {
      end = all.filter((a) => a.accountId < beforeId).length;
      start = Math.max(0, end - limit);
    } else {
      start = afterId === null ? 0 : all.filter((a) => a.accountId <= afterId).length;
      end = Math.min(all.length, start + limit);
    }
    const items = all.slice(start, end).map((a) => ({ accountId: a.accountId, status: a.status, publicKey: a.publicKey, steamId: a.steamId }));
    const hasNext = end < all.length;
    const last = items.at(-1);
    return json(200, { items, hasNext, hasPrev: start > 0, nextCursor: hasNext && last !== undefined ? encodeCursor(last.accountId) : null });
  }

  #account(raw: string): V2Response {
    const id = decodeId(raw);
    // The raw value is never echoed: it is the caller's, and may be anything.
    if (id === null) return INVALID_ACCOUNT_ID;
    const held = this.#pool.compose("all").accounts.find((a) => a.accountId === id);
    if (held === undefined) return json(404, { error: "ACCOUNT_NOT_FOUND", reason: "no such account is held" });
    return json(200, held);
  }
}

const INVALID_ACCOUNT_ID = json(400, { error: "INVALID_ACCOUNT_ID", reason: "the account id is 1 to 64 characters of A-Z a-z 0-9 . _ -" });
const TOO_LARGE = json(413, { error: "BODY_TOO_LARGE", reason: "the body exceeds the limit" });
const INTERNAL = json(500, { error: "INTERNAL", reason: "the request could not be handled" });
const METHOD_NOT_ALLOWED = json(405, { error: "METHOD_NOT_ALLOWED", reason: "the route does not answer this method" });
const NOT_FOUND = json(404, { error: "NOT_FOUND", reason: "no such route" });

function json(status: number, body: unknown): V2Response {
  return { status, body: JSON.stringify(body) };
}

function invalidBody(reason: string): V2Response {
  return json(400, { error: "INVALID_BODY", reason });
}

function invalidQuery(reason: string): V2Response {
  return json(400, { error: "INVALID_QUERY", reason });
}

function parseLimit(raw: string | null): number | null {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d{1,4}$/.test(raw)) return null;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_LIMIT ? limit : null;
}

/** The cursor is the last Account id, base64url: an id is never a credential. */
function encodeCursor(accountId: string): string {
  return Buffer.from(accountId, "utf8").toString("base64url");
}

/** The Account id a cursor names; `undefined` for one that is not an Account id's encoding. */
function decodeCursor(cursor: string): string | undefined {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  return ACCOUNT_ID.test(id) && encodeCursor(id) === cursor ? id : undefined;
}

function decodeId(raw: string): string | null {
  try {
    const id = decodeURIComponent(raw);
    return ACCOUNT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The audit line's peer: the remote address on TCP; on the Unix socket the platform gives no peer address. */
function peerOf(request: V2Request): string {
  return request.viaSocket ? "unix" : (request.peer ?? "unknown");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Parts = Omit<PushEntry, "accountId">;

/** The parts of an `AccountParts` body: `null` when it names none, names one this API does not know, or holds a part of the wrong shape. */
function parseParts(value: unknown): Parts | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((k) => k !== "dmarketKey" && k !== "steam" && k !== "steamWrites")) return null;
  const { dmarketKey, steam, steamWrites } = value;
  if (dmarketKey !== undefined && !isRecord(dmarketKey)) return null;
  if (steamWrites !== undefined && typeof steamWrites !== "boolean") return null;
  if (steam !== undefined) {
    if (!isRecord(steam)) return null;
    if (steam.accessToken !== undefined && typeof steam.accessToken !== "string") return null;
    if (steam.proxy !== undefined && steam.proxy !== null && typeof steam.proxy !== "string") return null;
  }
  return {
    ...(dmarketKey === undefined ? {} : { dmarketKey }),
    ...(steam === undefined ? {} : { steam }),
    ...(steamWrites === undefined ? {} : { steamWrites }),
  };
}

/**
 * The entries of a `PushRequest` body; `null` when it is not `{accounts: [1..1000]}`. An entry that is not an object, or
 * whose parts are the wrong shape, is handed over with no parts (or no id) so the push refuses that account on its own.
 */
function parseBatch(text: string): PushEntry[] | null {
  const value = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.accounts)) return null;
  const accounts = value.accounts as unknown[];
  if (accounts.length < 1 || accounts.length > MAX_BATCH) return null;
  return accounts.map((entry): PushEntry => {
    if (!isRecord(entry)) return { accountId: null };
    const { accountId, ...rest } = entry;
    const parts = parseParts(rest);
    return parts === null ? { accountId } : { accountId, ...parts };
  });
}

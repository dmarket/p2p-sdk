import { failedCancelKinds, type ProverLineStream } from "@dmarket/p2p-tracker-headless";

import { isoInstant } from "./time.js";

export type Level = "info" | "warn" | "error";

/** A line's own fields: strings, or `null` for a value there is none of. */
export type Fields = Readonly<Record<string, string | null>>;

const ERROR_EVENTS: ReadonlySet<string> = new Set([
  "CycleFailed",
  "LinkedSteamIdMismatch",
  "MarketplaceServerError",
  "ReLoginNeeded",
]);
const WARN_EVENTS: ReadonlySet<string> = new Set([
  "SteamReadFailed",
  "ProofFailed",
  "DirectiveReportFailed",
  "TradeStatusReportFailed",
  "LinkedSteamIdUnknown",
  "SteamWriteDeferred",
  "CreateUnanswered",
  // Nothing reaches Steam while it lasts; its recovery is news only.
  "SteamProxyUnreachable",
  // A pinned tracker holds no proxy: nothing reaches Steam until one is pushed.
  "SteamProxyMissing",
]);

/** A repeated account error is written at most once per account and error code in this window. */
const REPEAT_WINDOW_MS = 60_000;
const REDACTED = "[redacted]";
/** A JWT-like string, and `://user:pass@` credentials of a URL. */
const SECRET_SHAPES = [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, /(?<=:\/\/)[^\s/?#@:]*:[^\s/?#]*@/g];
/** A run of 64 or more hex characters: a secret key's size. */
const HEX_RUN = /[0-9a-fA-F]{64,}/g;
/**
 * The fields that name a DMarket public key, 64 hex characters by nature: key lines name it, so the hex rule leaves
 * these alone. The other two shapes still apply to them.
 */
const PUBLIC_KEY_FIELDS: ReadonlySet<string> = new Set(["publicKey", "heldPublicKey"]);

interface RepeatEntry {
  /** When the window of the last written line opened. */
  readonly sinceMs: number;
  /** Lines held back since. */
  suppressed: number;
}

/**
 * Structured logs: one JSON object per line, `{ts, level, msg, …fields}`.
 *
 * Callers pass only what is safe to print: a public key, a Steam id, a deal id, never a secret. Every string of every
 * line passes one scrub all the same: JWT-like strings, URL credentials and long hex runs are written as `[redacted]`.
 */
export class Log {
  /** Insertion order is window-start order: an entry is re-inserted when its window reopens, so eviction stops early. */
  readonly #repeats = new Map<string, RepeatEntry>();

  constructor(
    private readonly writeLine: (line: string) => void = (line) => process.stdout.write(line + "\n"),
    private readonly nowMs: () => number = Date.now,
  ) {}

  info(msg: string, fields: Fields = {}): void {
    this.write("info", msg, fields);
  }

  warn(msg: string, fields: Fields = {}): void {
    this.write("warn", msg, fields);
  }

  error(msg: string, fields: Fields = {}): void {
    this.write("error", msg, fields);
  }

  /**
   * An error of one account's own, with its error code. The same account and code write at most one line a minute; the
   * line after a run held back carries how many were, as `suppressed`.
   */
  accountError(account: string, code: string, msg: string, fields: Fields = {}): void {
    const held = this.#admit(account, code);
    if (held === null) return;
    this.write("error", msg, { account, code, ...fields, ...(held > 0 ? { suppressed: String(held) } : {}) });
  }

  /**
   * Admits a line of this account and key, or `null` when one was written in the last minute (the repeat is counted).
   * Otherwise opens a new window and gives the count held back in the one before.
   */
  #admit(account: string, key: string): number | null {
    const now = this.nowMs();
    const mapKey = JSON.stringify([account, key]);
    const previous = this.#repeats.get(mapKey);
    if (previous !== undefined && now - previous.sinceMs < REPEAT_WINDOW_MS) {
      previous.suppressed++;
      return null;
    }
    this.#evictBefore(now - REPEAT_WINDOW_MS);
    this.#repeats.set(mapKey, { sinceMs: now, suppressed: 0 });
    return previous?.suppressed ?? 0;
  }

  /** The account is gone: what the limiter holds for it goes too. */
  removeAccount(account: string): void {
    for (const key of this.#repeats.keys()) {
      if ((JSON.parse(key) as [string, string])[0] === account) this.#repeats.delete(key);
    }
  }

  /** How many (account, error) pairs the limiter holds. */
  limiterSize(): number {
    return this.#repeats.size;
  }

  /** One of the tracker's events, the JSON string `onEvent` gives: `msg: "event"` and the event's own fields. */
  event(json: string): void {
    const payload = asObject(JSON.parse(json));
    const level = levelOf(payload);
    // An error or warning of one account, repeated, is written once a minute; events with no account are not limited.
    // One of one deal (or one directive) is limited with that deal's own: another deal's event is another line, and
    // the line a person checks a deal by (CreateUnanswered, ProofFailed, …) is not held back by a neighbour's.
    const subject = text(payload.dealId) ?? text(payload.directiveId);
    const held =
      level !== "info" && typeof payload.accountLabel === "string" && typeof payload.event === "string"
        ? this.#admit(payload.accountLabel, subject === null ? payload.event : JSON.stringify([payload.event, subject]))
        : 0;
    if (held !== null) this.write(level, "event", { ...payload, ...(held > 0 ? { suppressed: String(held) } : {}) });
    // A trade that went through after DMarket gave up on the deal: no problem code is ever sent to DMarket, so this
    // line is the lasting record a person acts on.
    if (payload.event === "FailedCancelChecked" && payload.kind === failedCancelKinds().alreadyTraded) {
      this.warn("offer accepted after cancel", {
        dealId: text(payload.dealId),
        offerId: text(payload.steamOfferId),
        offerState: text(payload.offerState),
      });
    }
  }

  /**
   * A line `onProverLine` gives. A prover process's output is "prover output", a warning from stderr; the host's own
   * line is a JSON object `{msg, level, …fields}` and is written with that message, level and fields.
   */
  proverLine(stream: ProverLineStream, line: string): void {
    if (stream !== "host") {
      this.write(stream === "stderr" ? "warn" : "info", "prover output", { stream, line });
      return;
    }
    const { msg, level, ...fields } = asObject(JSON.parse(line));
    if (typeof msg !== "string" || (level !== "info" && level !== "warn")) {
      this.write("warn", "prover output", { stream, line });
      return;
    }
    this.write(level, msg, fields);
  }

  #evictBefore(cutoffMs: number): void {
    for (const [key, entry] of this.#repeats) {
      if (entry.sinceMs > cutoffMs) break;
      this.#repeats.delete(key);
    }
  }

  private write(level: Level, msg: string, fields: Readonly<Record<string, unknown>>): void {
    this.writeLine(JSON.stringify(scrub({ ts: isoInstant(this.nowMs()), level, msg, ...fields })));
  }
}

/** `value` with every string in it, however deep, free of the shapes of a secret. */
function scrub(value: unknown, publicKey = false): unknown {
  if (typeof value === "string") {
    const shapes = publicKey ? SECRET_SHAPES : [...SECRET_SHAPES, HEX_RUN];
    return shapes.reduce((text, shape) => text.replace(shape, REDACTED), value);
  }
  if (Array.isArray(value)) return value.map((inner) => scrub(inner));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrub(inner, PUBLIC_KEY_FIELDS.has(key))]));
  }
  return value;
}

function levelOf(event: Readonly<Record<string, unknown>>): Level {
  const name = event.event;
  if (typeof name !== "string") return "info";
  if (ERROR_EVENTS.has(name)) return "error";
  if (WARN_EVENTS.has(name)) return "warn";
  return name === "DirectiveExecuted" && event.status === "FAILED" ? "warn" : "info";
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

/** An event's id or code as a line field: its text, or `null` when the event has none. */
function text(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

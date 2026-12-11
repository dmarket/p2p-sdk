import { createHash, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";

/** The default body limit of a route: a push body is a key pair or one token, and anything past this is not one. */
export const DEFAULT_BODY_LIMIT = 16 * 1024;

const BEARER = "Bearer ";

/** What a route needs: `read` is satisfied by either kind of secret, `write` by a write secret alone. */
export type Need = "read" | "write";

export interface Secrets {
  readonly writeSecrets: readonly string[];
  readonly readSecrets: readonly string[];
}

interface Digests {
  readonly write: readonly Buffer[];
  readonly read: readonly Buffer[];
}

/**
 * The Management-secret gate: one bearer check for every `/v2` route, run from the headers before routing and before
 * any body byte is read. The secrets are compared as SHA-256 digests, which are all of one length, so the comparison
 * takes the same time wherever a wrong bearer differs and a bearer of another length neither throws nor shows.
 * `replaceSecrets` swaps both sets in one assignment, for the reload on `SIGHUP`.
 */
export class AuthGate {
  #sets: Digests;

  constructor(
    secrets: Secrets,
    private readonly onUnauthorized: () => void,
  ) {
    this.#sets = digests(secrets.writeSecrets, secrets.readSecrets);
  }

  /** Replaces the write and the read secrets together; a request in flight sees either the old pair or the new. */
  replaceSecrets(writeSecrets: readonly string[], readSecrets: readonly string[]): void {
    this.#sets = digests(writeSecrets, readSecrets);
  }

  /** Whether the header carries a bearer that satisfies `need`. Each refusal is reported to `onUnauthorized`. */
  authorize(header: string | undefined, need: Need): boolean {
    const sets = this.#sets;
    const presented = header?.startsWith(BEARER) === true ? digest(header.slice(BEARER.length)) : null;
    const allowed = need === "write" ? sets.write : [...sets.write, ...sets.read];
    let match = false;
    // Every candidate is compared, so the time does not tell which of them matched.
    for (const candidate of allowed) {
      if (presented !== null && timingSafeEqual(presented, candidate)) match = true;
    }
    if (!match) this.onUnauthorized();
    return match;
  }
}

/**
 * Reads the body up to `limit` bytes, for use after the gate has passed. `null` when it is larger: what is past the
 * limit is consumed without being kept, so the answer reaches a caller that is still sending. Rejects when the
 * connection drops before the body ends.
 */
export function readLimited(body: Readable, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let ended = false;
    body.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else chunks.length = 0;
    });
    body.once("end", () => {
      ended = true;
      resolve(size > limit ? null : Buffer.concat(chunks).toString("utf8"));
    });
    body.once("error", reject);
    body.once("close", () => {
      if (!ended) reject(new Error("the connection dropped before the body ended"));
    });
  });
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function digests(write: readonly string[], read: readonly string[]): Digests {
  return { write: write.map(digest), read: read.map(digest) };
}

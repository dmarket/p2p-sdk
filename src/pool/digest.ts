import { createHmac, randomBytes } from "node:crypto";

/** The parts of a Seller account whose push the SDK can tell unchanged. */
export type PartKind = "key" | "token" | "proxy" | "steamWrites";

/**
 * One canonical string for a part's fields. Each field is length-framed, so two different field lists never give one
 * string.
 */
export function canonicalPart(fields: readonly string[]): string {
  return fields.map((field) => `${String(field.length)}:${field}`).join("|");
}

/**
 * HMAC-SHA256 digests of the parts the pool holds, under a random key made for this process and never stored. The SDK
 * keeps no credential; it keeps only these digests to tell an unchanged part on a re-push.
 */
export class PartDigester {
  readonly #key = randomBytes(32);

  /** The hex digest of `canonicalPart`, bound to its `kind`. */
  digest(kind: PartKind, canonicalPart: string): string {
    return createHmac("sha256", this.#key).update(`${kind}\0${canonicalPart}`).digest("hex");
  }

  toJSON(): Record<string, never> {
    return {};
  }
}

import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** A value that must never be seen, and a name for it that is safe to print. */
export interface Secret {
  readonly name: string;
  readonly value: string;
}

/** A Trading API key pair that signs: Ed25519, both halves as 64 hex characters, as DMarket issues them. */
export function keyPair(): { publicKey: string; secretKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const hex = (b64url: string | undefined) => Buffer.from(b64url ?? "", "base64url").toString("hex");
  return { publicKey: hex(publicKey.export({ format: "jwk" }).x), secretKey: hex(privateKey.export({ format: "jwk" }).d) };
}

/** A fresh `user:pass` for a proxy URL, unique in the run. */
export function proxyCredentials(tag: string): { user: string; pass: string } {
  return { user: `pu-${tag}-${randomBytes(4).toString("hex")}`, pass: `pp-${randomBytes(8).toString("hex")}` };
}

/** What a secret key is seen as: its hex and the base64 of its bytes. */
export function secretKeyForms(name: string, secretKey: string): Secret[] {
  const forms = [{ name, value: secretKey }];
  if (/^[0-9a-f]+$/i.test(secretKey) && secretKey.length % 2 === 0) {
    const bytes = Buffer.from(secretKey, "hex");
    forms.push({ name: `${name} (base64)`, value: bytes.toString("base64").replace(/=+$/, "") });
    forms.push({ name: `${name} (base64url)`, value: bytes.toString("base64url") });
  }
  return forms;
}

/** What a proxy URL is seen as: the whole URL, its `user:pass` and its password. */
export function proxyForms(name: string, url: string, user: string, pass: string): Secret[] {
  return [
    { name, value: url },
    { name: `${name} user:pass`, value: `${user}:${pass}` },
    { name: `${name} password`, value: pass },
  ];
}

/**
 * Fails when any secret appears in any of `texts`, or in all of them joined, which catches a secret split across two
 * log lines or answers. Names the secret and where, never its value.
 */
export function assertNoSecretIn(where: string, texts: readonly string[], secrets: readonly Secret[]): void {
  const joined = texts.join("");
  for (const secret of secrets) {
    const index = texts.findIndex((text) => text.includes(secret.value));
    assert.equal(index, -1, `${secret.name} found in ${where} #${String(index)}`);
    assert.ok(!joined.includes(secret.value), `${secret.name} found across ${where}`);
  }
}

/** Every regular file under `dir`, recursively. */
async function files(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await files(path)));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/**
 * Walks every file under `dataDir` (journals, the device store, lock and leftovers) and fails on any secret found in
 * it, read as UTF-8 and as Latin-1 so a binary file is searched too. Returns how many files were read, so a caller can
 * tell an empty directory from a clean one.
 */
export async function assertNoSecretOnDisk(dataDir: string, secrets: readonly Secret[]): Promise<number> {
  const all = await files(dataDir);
  for (const path of all) {
    const bytes = await readFile(path);
    const texts = [bytes.toString("utf8"), bytes.toString("latin1")];
    for (const secret of secrets) {
      assert.ok(!texts.some((text) => text.includes(secret.value)), `${secret.name} found on disk in ${path.slice(dataDir.length)}`);
    }
  }
  return all.length;
}

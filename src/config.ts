import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { defaultBaseUrl, defaultNotaryUrl } from "@dmarket/p2p-tracker-headless";

import type { Log } from "./log.js";

/**
 * How the SDK proves: the notary, and the prover processes' limits. The `"prover"` object of the config file.
 *
 * `enabled: false` makes no proof at all: a deal that requires one is reported unproven. `poolSize` is how many proofs
 * run at once (1.x called it `maxConcurrency`, still accepted). `peakMemoryMb` is one proof slot's memory, which the
 * memory check counts `poolSize` times beside the SDK's own against the container's limit (none when not `enabled`).
 */
export interface ProverConfig {
  readonly enabled: boolean;
  readonly notaryUrl: string;
  readonly poolSize: number;
  readonly proofsPerChild: number;
  readonly threadCount: number;
  readonly peakMemoryMb: number;
  readonly assetsDir: string | null;
}

/** A config file the SDK cannot use. The message names the field and never quotes a value or the file. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export const DEFAULT_PORT = 8790;
export const DEFAULT_MAX_ACCOUNTS = 500;
export const MAX_ACCOUNTS_LIMIT = 1000;
const MAX_SECRETS = 2;
const MIN_HEX_SECRET = 64; // 256 bits
const MIN_BASE64URL_SECRET = 43; // 256 bits
const MIN_DISTINCT_CHARS = 10;

const PROVER_DEFAULTS = {
  enabled: true,
  poolSize: 1,
  proofsPerChild: 1,
  // Each thread adds about 12 MB to a proof's peak; four instead of two save about a second of a 6 s proof.
  threadCount: 2,
  // One prover process's peak with the tracker's bundle loaded is 510-610 MB at two threads (598 MB measured in a test
  // environment); 700 leaves headroom, and is the per-slot figure the README's sizing formula uses.
  peakMemoryMb: 700,
} as const;
const MAX_POOL_SIZE = 4;
const MAX_PROOFS_PER_CHILD = 5;
const MAX_THREADS = 16;

/** The values `SdkConfig` is built from. */
export interface SdkSettings {
  readonly writeSecrets: readonly string[];
  readonly readSecrets: readonly string[];
  readonly dataDir: string;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly dmarketBaseUrl: string;
  readonly steamWrites: boolean;
  readonly prover: ProverConfig;
  readonly steamProxyRequired: boolean;
  readonly steamProxyRequiredSet?: boolean;
  readonly maxAccounts: number;
  readonly allowNonLocal: boolean;
  readonly socketPath: string | null;
}

/**
 * The SDK's settings, read once at start; only the Management secrets are re-read on `SIGHUP`. The secrets are the
 * bearers the management API requires; the DMarket key and the Steam token are never configured, only pushed. They stay
 * out of `toString`, `util.inspect` and `JSON.stringify`.
 */
export class SdkConfig {
  #writeSecrets: readonly string[];
  #readSecrets: readonly string[];
  /** Where the loop's state is kept across restarts, one directory per account. No secret is written there. */
  readonly dataDir: string;
  /** The management API's address. Loopback by default: the API accepts a trading key and a Steam token. */
  readonly listenHost: string;
  readonly listenPort: number;
  readonly dmarketBaseUrl: string;
  /** `false` for a buying bot's SDK: it then creates and cancels no Steam offer, whatever DMarket leases it. */
  readonly steamWrites: boolean;
  readonly prover: ProverConfig;
  /** `true` refuses a Steam token without a proxy, for every account of the process. `false` by default. */
  readonly steamProxyRequired: boolean;
  /** Whether the config file sets `steam.proxyRequired` itself, `true` or `false`, rather than leaving the default. */
  readonly steamProxyRequiredSet: boolean;
  /** How many Seller accounts the process holds at most. */
  readonly maxAccounts: number;
  /** `true` lets `listenHost` be a non-loopback address. */
  readonly allowNonLocal: boolean;
  /** The Unix socket the management API also listens on, or `null`. */
  readonly socketPath: string | null;

  constructor(settings: SdkSettings) {
    this.#writeSecrets = [...settings.writeSecrets];
    this.#readSecrets = [...settings.readSecrets];
    this.dataDir = settings.dataDir;
    this.listenHost = settings.listenHost;
    this.listenPort = settings.listenPort;
    this.dmarketBaseUrl = settings.dmarketBaseUrl;
    this.steamWrites = settings.steamWrites;
    this.prover = settings.prover;
    this.steamProxyRequired = settings.steamProxyRequired;
    this.steamProxyRequiredSet = settings.steamProxyRequiredSet ?? false;
    this.maxAccounts = settings.maxAccounts;
    this.allowNonLocal = settings.allowNonLocal;
    this.socketPath = settings.socketPath;
  }

  /** The secrets that allow a write: push, PATCH and removal. One or two (current and next). */
  get writeSecrets(): readonly string[] {
    return [...this.#writeSecrets];
  }

  /** The secrets that allow only a read. None, one or two. */
  get readSecrets(): readonly string[] {
    return [...this.#readSecrets];
  }

  /** The secrets a read is accepted with: the read secrets and, always, the write secrets. */
  get acceptedReadSecrets(): readonly string[] {
    return [...this.#readSecrets, ...this.#writeSecrets];
  }

  /** The first write secret: what a request of the SDK's own, such as the health check, carries. */
  get managementSecret(): string {
    return this.#writeSecrets[0] ?? "";
  }

  /** Swaps the held secrets for new, already validated ones: the one thing `SIGHUP` changes. */
  replaceSecrets(writeSecrets: readonly string[], readSecrets: readonly string[]): void {
    this.#writeSecrets = [...writeSecrets];
    this.#readSecrets = [...readSecrets];
  }

  toString(): string {
    return (
      `SdkConfig(managementSecret=<redacted>, dataDir=${this.dataDir}, listenHost=${this.listenHost}, ` +
      `listenPort=${String(this.listenPort)}, dmarketBaseUrl=${this.dmarketBaseUrl}, ` +
      `steamWrites=${String(this.steamWrites)}, prover=${JSON.stringify(this.prover)}, ` +
      `steamProxyRequired=${String(this.steamProxyRequired)}, maxAccounts=${String(this.maxAccounts)}, ` +
      `allowNonLocal=${String(this.allowNonLocal)}, socketPath=${this.socketPath ?? "null"})`
    );
  }
}

/** Parses the config file's text. Throws `ConfigError`, whose message is safe to print, on anything it cannot use. */
export function parseConfig(text: string): SdkConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse's own message quotes the text around the error, which can be the secret.
    throw new ConfigError("config is not valid JSON");
  }
  const root = object(parsed, "config");
  only(root, "", [
    "managementSecret",
    "management",
    "pool",
    "dataDir",
    "listenHost",
    "listenPort",
    "dmarketBaseUrl",
    "steamWrites",
    "prover",
    "steam",
  ]);

  const management = parseManagement(root);
  const dataDir = string(root, "dataDir");
  check(dataDir.trim() !== "", "dataDir must not be blank");
  const listenPort = integer(root, "listenPort", DEFAULT_PORT);
  check(listenPort >= 1 && listenPort <= 65_535, "listenPort must be a TCP port");

  return new SdkConfig({
    ...management,
    dataDir,
    listenHost: string(root, "listenHost", "127.0.0.1"),
    listenPort,
    dmarketBaseUrl: string(root, "dmarketBaseUrl", defaultBaseUrl()),
    steamWrites: boolean(root, "steamWrites", true),
    prover: parseProver(root.prover === undefined ? {} : object(root.prover, "prover")),
    ...parseSteam(root.steam === undefined ? {} : object(root.steam, "steam")),
    maxAccounts: parsePool(root.pool === undefined ? {} : object(root.pool, "pool")).maxAccounts,
  });
}

/**
 * The `"management"` object and the 1.x `managementSecret`, which is the one write secret. Never quotes a secret: a
 * message names the key and what is wrong with it.
 */
function parseManagement(
  root: Record<string, unknown>,
): Pick<SdkSettings, "writeSecrets" | "readSecrets" | "allowNonLocal" | "socketPath"> {
  const m = root.management === undefined ? {} : object(root.management, "management");
  only(m, "management.", ["allowNonLocal", "socketPath", "writeSecrets", "readSecrets"]);

  let writeSecrets: string[];
  if (root.managementSecret !== undefined) {
    check(
      m.writeSecrets === undefined,
      "managementSecret and management.writeSecrets cannot both be set: use management.writeSecrets",
    );
    writeSecrets = [secret(string(root, "managementSecret"), "managementSecret")];
  } else if (m.writeSecrets !== undefined) {
    writeSecrets = secrets(m, "writeSecrets", 1);
  } else {
    throw new ConfigError(
      root.management === undefined ? "managementSecret is required" : "management.writeSecrets is required",
    );
  }
  const readSecrets = m.readSecrets === undefined ? [] : secrets(m, "readSecrets", 0);
  const all = [...writeSecrets, ...readSecrets];
  check(
    new Set(all).size === all.length,
    "management.writeSecrets and management.readSecrets must not repeat a secret",
  );

  return {
    writeSecrets,
    readSecrets,
    allowNonLocal: boolean(m, "allowNonLocal", false, "management."),
    socketPath: parseSocketPath(m),
  };
}

/** `management.socketPath`: an absolute path whose directory exists, or `null`. */
function parseSocketPath(m: Record<string, unknown>): string | null {
  if (m.socketPath === undefined || m.socketPath === null) return null;
  const path = string(m, "socketPath", undefined, "management.");
  check(isAbsolute(path), "management.socketPath must be an absolute path");
  let isDir = false;
  try {
    isDir = statSync(dirname(path)).isDirectory();
  } catch {
    // not there: refused below
  }
  check(isDir, "management.socketPath must be in a directory that exists");
  return path;
}

/** A list of one secret key, `min` to two long, each secret strong. */
function secrets(m: Record<string, unknown>, key: "writeSecrets" | "readSecrets", min: number): string[] {
  const name = `management.${key}`;
  const list = m[key];
  if (!Array.isArray(list)) throw new ConfigError(`${name} must be a list of strings`);
  check(
    list.length >= min && list.length <= MAX_SECRETS,
    `${name} must hold ${String(min)}..${String(MAX_SECRETS)} secrets`,
  );
  return list.map((v: unknown, i) => {
    if (typeof v !== "string") throw new ConfigError(`${name}[${String(i)}] must be a string`);
    return secret(v, `${name}[${String(i)}]`);
  });
}

/** A secret of at least 256 bits, hex or base64url, that is not low-diversity. The message never quotes it. */
function secret(value: string, name: string): string {
  const longEnough =
    (/^[0-9a-fA-F]+$/.test(value) && value.length >= MIN_HEX_SECRET) ||
    (/^[A-Za-z0-9_-]+$/.test(value) && /[g-zG-Z_-]/.test(value) && value.length >= MIN_BASE64URL_SECRET);
  check(
    longEnough,
    `${name} must be at least 256 bits: ${String(MIN_HEX_SECRET)} hex or ${String(MIN_BASE64URL_SECRET)} base64url characters`,
  );
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  const top = Math.max(...counts.values());
  check(
    counts.size >= MIN_DISTINCT_CHARS && top * 4 <= value.length,
    `${name} must be random: too few distinct characters`,
  );
  return value;
}

/** The `"pool"` object: `maxAccounts`, 1 to 1000, 500 by default. */
function parsePool(p: Record<string, unknown>): { maxAccounts: number } {
  only(p, "pool.", ["maxAccounts"]);
  const maxAccounts = integer(p, "maxAccounts", DEFAULT_MAX_ACCOUNTS, "pool.");
  check(
    maxAccounts >= 1 && maxAccounts <= MAX_ACCOUNTS_LIMIT,
    `pool.maxAccounts must be 1..${String(MAX_ACCOUNTS_LIMIT)}`,
  );
  return { maxAccounts };
}

/** The `"steam"` object: `proxyRequired`, `false` by default, and whether the file sets it. */
function parseSteam(s: Record<string, unknown>): { steamProxyRequired: boolean; steamProxyRequiredSet: boolean } {
  only(s, "steam.", ["proxyRequired"]);
  return {
    steamProxyRequired: boolean(s, "proxyRequired", false, "steam."),
    steamProxyRequiredSet: Object.hasOwn(s, "proxyRequired"),
  };
}

function parseProver(p: Record<string, unknown>): ProverConfig {
  only(p, "prover.", [
    "enabled",
    "notaryUrl",
    "maxConcurrency",
    "poolSize",
    "proofsPerChild",
    "threadCount",
    "peakMemoryMb",
    "assetsDir",
  ]);
  check(
    p.maxConcurrency === undefined || p.poolSize === undefined,
    "prover.maxConcurrency and prover.poolSize cannot both be set: use prover.poolSize",
  );
  const notaryUrl = string(p, "notaryUrl", defaultNotaryUrl(), "prover.");
  check(
    notaryUrl.startsWith("wss://") || notaryUrl.startsWith("ws://"),
    "prover.notaryUrl must be a ws:// or wss:// URL",
  );
  const peakMemoryMb = integer(p, "peakMemoryMb", PROVER_DEFAULTS.peakMemoryMb, "prover.");
  check(peakMemoryMb > 0, "prover.peakMemoryMb must be positive");
  return Object.freeze({
    enabled: boolean(p, "enabled", PROVER_DEFAULTS.enabled, "prover."),
    notaryUrl,
    // 1.x called the pool size `maxConcurrency`.
    poolSize: knob(
      p,
      p.maxConcurrency === undefined ? "poolSize" : "maxConcurrency",
      PROVER_DEFAULTS.poolSize,
      MAX_POOL_SIZE,
    ),
    proofsPerChild: knob(p, "proofsPerChild", PROVER_DEFAULTS.proofsPerChild, MAX_PROOFS_PER_CHILD),
    threadCount: knob(p, "threadCount", PROVER_DEFAULTS.threadCount, MAX_THREADS),
    peakMemoryMb,
    assetsDir: p.assetsDir === undefined || p.assetsDir === null ? null : string(p, "assetsDir", undefined, "prover."),
  });
}

/** A prover limit from 1 to `max`. */
function knob(p: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const v = integer(p, key, fallback, "prover.");
  check(v >= 1 && v <= max, `prover.${key} must be 1..${String(max)}`);
  return v;
}

function check(ok: boolean, message: string): void {
  if (!ok) throw new ConfigError(message);
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function only(o: Record<string, unknown>, prefix: string, known: readonly string[]): void {
  for (const key of Object.keys(o)) check(known.includes(key), `${prefix}${key} is not a config key`);
}

/** The key's value, or its default when the key is absent. `null` is a value, refused by the type check. */
function field(o: Record<string, unknown>, key: string, prefix: string, fallback: unknown): unknown {
  const v = o[key];
  if (v !== undefined) return v;
  if (fallback === undefined) throw new ConfigError(`${prefix}${key} is required`);
  return fallback;
}

function string(o: Record<string, unknown>, key: string, fallback?: string, prefix = ""): string {
  const v = field(o, key, prefix, fallback);
  if (typeof v !== "string") throw new ConfigError(`${prefix}${key} must be a string`);
  return v;
}

function integer(o: Record<string, unknown>, key: string, fallback: number, prefix = ""): number {
  const v = field(o, key, prefix, fallback);
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new ConfigError(`${prefix}${key} must be an integer`);
  return v;
}

function boolean(o: Record<string, unknown>, key: string, fallback: boolean, prefix = ""): boolean {
  const v = field(o, key, prefix, fallback);
  if (typeof v !== "boolean") throw new ConfigError(`${prefix}${key} must be true or false`);
  return v;
}

/**
 * `SIGHUP`: re-reads the config file and takes only the Management secrets into `config`. A file or a secret that is
 * refused keeps the held secrets and logs one error naming the key; a changed key that needs a restart is ignored with
 * a warning naming it. Never throws, never logs a secret.
 */
export async function reloadSecrets(path: string, config: SdkConfig, log: Log): Promise<void> {
  let next: SdkConfig;
  try {
    next = parseConfig(await readFile(path, "utf8"));
  } catch (e) {
    // ConfigError's message names the key and quotes no value; an I/O error's message is not quoted at all.
    log.error("config reload refused, the held secrets are kept", {
      reason: e instanceof ConfigError ? e.message : "config file cannot be read",
    });
    return;
  }
  for (const key of restartKeys(config, next)) {
    log.warn("config key changed, ignored until restart", { key });
  }
  config.replaceSecrets(next.writeSecrets, next.readSecrets);
  log.info("management secrets reloaded", {
    writeSecrets: String(next.writeSecrets.length),
    readSecrets: String(next.readSecrets.length),
  });
}

/** The names of the keys whose value differs between two configs, secrets apart. */
function restartKeys(held: SdkConfig, next: SdkConfig): string[] {
  const flat = (c: SdkConfig): Record<string, unknown> => ({
    dataDir: c.dataDir,
    listenHost: c.listenHost,
    listenPort: c.listenPort,
    dmarketBaseUrl: c.dmarketBaseUrl,
    steamWrites: c.steamWrites,
    "steam.proxyRequired": c.steamProxyRequired,
    "pool.maxAccounts": c.maxAccounts,
    "management.allowNonLocal": c.allowNonLocal,
    "management.socketPath": c.socketPath,
    ...Object.fromEntries(Object.entries(c.prover).map(([k, v]) => [`prover.${k}`, v])),
  });
  const a = flat(held);
  const b = flat(next);
  return Object.keys(a).filter((k) => a[k] !== b[k]);
}

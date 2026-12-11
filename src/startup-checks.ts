import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, rmSync, unlinkSync } from "node:fs";
import { link, mkdir, readFile, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import type { SdkConfig } from "./config.js";
import type { Log } from "./log.js";

/** A start the SDK refuses (exit code 2). The message names the key or the directory and never a value. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

/** A process problem found at start, which Pool health shows. */
export interface StartupFinding {
  readonly code: "PROCESS_PROXY_IGNORED" | "MANAGEMENT_NOT_LOCAL";
  readonly severity: "info" | "degraded";
}

/**
 * The variables that carry a process-wide proxy. No request of the SDK uses them: the tracker library sends DMarket,
 * the notary and Steam on dispatchers of its own, never on Node's global `fetch`, which `NODE_USE_ENV_PROXY` sends
 * through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`.
 */
const PROXY_VARIABLES: readonly string[] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"];

/** The `NODE_OPTIONS` flags that open the inspector or write a heap snapshot, either of which exposes every secret. */
const FORBIDDEN_NODE_FLAGS: readonly string[] = [
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--inspect-wait",
  "--heapsnapshot-signal",
  "--heapsnapshot-near-heap-limit",
];

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

const WILDCARD_HOSTS: ReadonlySet<string> = new Set(["0.0.0.0", "::"]);

/**
 * The 1.x file that pinned its one account to a proxy. Only its presence is looked at; it is removed once the config
 * says `steam.proxyRequired` itself, which then decides for every account.
 */
const LEGACY_PIN_FILE = "steam-proxy-required";

const LOCK_FILE = "sdk.lock";

/**
 * Whether `dataDir` holds the file 1.x pinned its account to a Steam proxy with. While it is there and the config does
 * not set `steam.proxyRequired`, the account `default` (the 1.x account) requires a proxy, as 1.x did: fail-closed.
 */
export function hasLegacyProxyPin(dataDir: string): boolean {
  return existsSync(join(dataDir, LEGACY_PIN_FILE));
}

/**
 * Settles the 1.x pin file once this process holds the data directory's lock, never before: a process the lock refuses
 * must leave the holder's pin alone. With `steam.proxyRequired` in the config, the config decides for every account and
 * the file is removed, with one line; without it, one line says the account `default` stays pinned. Returns whether the
 * pin still holds.
 */
export function settleLegacyProxyPin(config: SdkConfig, dataDir: string, log: Log): boolean {
  if (!hasLegacyProxyPin(dataDir)) return false;
  if (config.steamProxyRequiredSet) {
    // The config decides for every account now: the 1.x pin has nothing left to say, and goes.
    rmSync(join(dataDir, LEGACY_PIN_FILE), { force: true });
    log.info(`${LEGACY_PIN_FILE} from 1.x removed: steam.proxyRequired in the config decides for every account`, {
      steamProxyRequired: String(config.steamProxyRequired),
    });
    return false;
  }
  log.info(
    `${LEGACY_PIN_FILE} from 1.x: the account default requires a Steam proxy, as in 1.x; set steam.proxyRequired to decide for every account`,
  );
  return true;
}

/**
 * The start checks, in order: `NODE_OPTIONS`, the listener, the process-wide proxy variables, the 1.x pin file.
 * Throws `StartupError` for a refusal. Returns the problems Pool health shows; logs nothing that holds a value of the
 * environment or a file's content.
 */
export function startupChecks(
  config: SdkConfig,
  env: Readonly<Record<string, string | undefined>>,
  dataDir: string,
  log: Log,
): StartupFinding[] {
  const findings: StartupFinding[] = [];

  const flag = forbiddenNodeFlag(env.NODE_OPTIONS);
  if (flag !== null) {
    throw new StartupError(`NODE_OPTIONS holds ${flag}, which exposes the process's memory: remove it`);
  }

  const local = LOOPBACK_HOSTS.has(config.listenHost);
  if (!local && !config.allowNonLocal) {
    throw new StartupError(
      "listenHost is not a loopback address: set management.allowNonLocal to true to listen on it, or use a loopback host",
    );
  }

  const proxied = Object.keys(env).filter(
    (name) => PROXY_VARIABLES.includes(name.toUpperCase()) && (env[name] ?? "") !== "",
  );
  if (proxied.length > 0) {
    log.warn(
      "a process-wide proxy variable is set and ignored (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NODE_USE_ENV_PROXY): DMarket, the notary and Steam never go through it",
      { variables: proxied.join(",") },
    );
    findings.push({ code: "PROCESS_PROXY_IGNORED", severity: "info" });
  }

  if (!local && config.socketPath === null && !WILDCARD_HOSTS.has(config.listenHost)) {
    log.warn(
      "listenHost is neither a loopback nor a wildcard address: the container health check cannot reach it; set management.socketPath",
    );
  }

  if (!local) {
    log.error("MANAGEMENT_NOT_LOCAL: the management API listens on a non-loopback address; it has no TLS", {
      listenHost: config.listenHost,
    });
    findings.push({ code: "MANAGEMENT_NOT_LOCAL", severity: "degraded" });
  }
  return findings;
}

/** The first inspector or heap-snapshot flag in a `NODE_OPTIONS` value, without the flag's own value. */
function forbiddenNodeFlag(options: string | undefined): string | null {
  for (const token of (options ?? "").split(/\s+/)) {
    const name = (token.split("=")[0] ?? "").replaceAll("_", "-");
    if (FORBIDDEN_NODE_FLAGS.includes(name)) return name;
  }
  return null;
}

/** The lock files this process holds, so a second take in the same process is refused too. */
const held = new Map<string, Holder>();

/** How long a lease counts as live without a refresh, and how often the holder refreshes it. */
const LEASE_TTL_MS = 30_000;
const LEASE_REFRESH_MS = 5_000;
/**
 * How many refreshes in a row may fail before the lock counts as lost: 3 × 5 s leaves the lease half its TTL, so it
 * cannot lapse, and another process take it over, before this one has stopped.
 */
const LEASE_REFRESH_FAILURES = 3;

/** How long a starter waits for another starter's takeover before it looks at the lock again. */
const TAKEOVER_WAIT_MS = 25;
const TAKEOVER_ATTEMPTS = 40;

/**
 * How long a starter waits before it refuses a fresh lease that its pid cannot judge: the lease's TTL plus one refresh
 * period, so a holder that is alive has refreshed it and one that is gone has let it lapse.
 */
const FOREIGN_LEASE_WAIT_MS = LEASE_TTL_MS + LEASE_REFRESH_MS;

/** The pid namespace id used where the platform has none; it names no namespace, so a pid is never trusted with it. */
const NO_NAMESPACE = "local";

interface Holder {
  readonly pid: number;
  readonly host: string;
  /** The pid namespace id; absent in a lock written by an older version. */
  readonly ns: string | undefined;
  /** The id of the boot of the host; absent where the platform has none, and in a lock written by an older version. */
  readonly bootId: string | undefined;
  readonly nonce: string | undefined;
}

/**
 * The id of this process's pid namespace. Two containers can share a host name and both run as pid 1, but never share
 * a namespace id. Where the platform has none (not Linux), the id names no namespace and a pid is never trusted.
 */
function pidNamespace(): string {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return NO_NAMESPACE;
  }
}

/**
 * The id of the current boot of the host. The initial pid namespace has the same id on every Linux host, so two hosts
 * that share a host name and a data directory tell each other apart by this id alone.
 */
function bootId(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** What the lock reads of the platform, and how long it waits out a lease it cannot judge; each defaults to the real one. */
export interface LockPlatform {
  readonly pidNamespace?: () => string;
  readonly bootId?: () => string | undefined;
  readonly foreignLeaseWaitMs?: number;
  readonly leaseRefreshMs?: number;
  /** For tests: awaited before each lease refresh touches the file, to stand in for a stalled volume. */
  readonly beforeRefresh?: () => Promise<void>;
}

/**
 * Takes the exclusive lock of `dataDir`, before the server listens: two processes on one directory would clone each
 * Steam account's `device_id`. The file holds the holder's pid, host name, pid namespace id, boot id and a random nonce,
 * and no account state; the holder refreshes its modification time while it lives (a lease) and checks the nonce each time.
 * A live holder refuses the start: a running pid when it shares this host name, pid namespace and boot id (the only case
 * where a pid means anything here), otherwise a lease fresher than its TTL, whatever its pid. A fresh lease that the
 * pid cannot judge (a restarted container has a new namespace, a recreated pod a new host name; a platform without
 * /proc has no namespace or boot id) is waited out once, for the TTL plus one refresh period, and judged again. Any other lock is
 * taken over with a warning, by one starter at a time. A holder that finds its lock replaced logs an error and leaves
 * the new owner's file alone.
 *
 * The lock is lost when its file no longer carries this process's nonce, or when its lease could not be refreshed
 * [LEASE_REFRESH_FAILURES] times in a row, a refresh still running when the next is due counting as one: then the lease stops, the loss is logged as an error and `onLost` runs, which
 * must stop every account, since another process may already hold the directory.
 */
export async function acquireDataDirLock(
  dataDir: string,
  log: Log,
  platform: LockPlatform = {},
  onLost: () => void = () => undefined,
): Promise<{ release(): Promise<void> }> {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, LOCK_FILE);
  if (held.has(path)) throw refusedLock(path);
  const me: Holder = {
    pid: process.pid,
    host: hostname(),
    ns: (platform.pidNamespace ?? pidNamespace)(),
    bootId: (platform.bootId ?? bootId)(),
    nonce: randomUUID(),
  };
  const waitMs = platform.foreignLeaseWaitMs ?? FOREIGN_LEASE_WAIT_MS;
  let waited = false;

  for (let attempt = 0; attempt < TAKEOVER_ATTEMPTS; attempt++) {
    if (await createLock(path, me)) {
      held.set(path, me);
      return startLease(path, me, log, platform.leaseRefreshMs ?? LEASE_REFRESH_MS, onLost, platform.beforeRefresh);
    }
    const holder = await readHolder(path);
    if (!existsSync(path)) continue; // taken off between the two calls: try again
    if (await live(path, holder, me)) {
      if (waited || holder === undefined || !pidUnjudgeable(holder, me)) throw refusedLock(path);
      waited = true;
      log.warn(
        "the data directory lock is fresh and its pid cannot be judged here (another host name, pid namespace or boot, or no namespace or boot id): waiting for its lease to be refreshed or to lapse",
        { lock: path, waitMs: String(waitMs) },
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    const outcome = await takeOver(path, holder, me, log);
    if (outcome === "busy") await new Promise((resolve) => setTimeout(resolve, TAKEOVER_WAIT_MS));
  }
  throw refusedLock(path);
}

function startLease(
  path: string,
  me: Holder,
  log: Log,
  refreshMs: number,
  onLost: () => void,
  beforeRefresh: () => Promise<void> = () => Promise.resolve(),
): { release(): Promise<void> } {
  let failures = 0;
  // One refresh at a time, and one loss: a refresh slower than the period (a paused process) does not stack another.
  let refreshing = false;
  let lost = false;
  const lose = (message: string, fields: Record<string, string>) => {
    if (lost) return;
    lost = true;
    clearInterval(timer);
    held.delete(path);
    log.error(message, { lock: path, ...fields });
    onLost();
  };
  const timer = setInterval(() => {
    if (lost) return;
    if (refreshing) {
      // A refresh still running a period later (a stalled volume) counts as a failure: else the lease would lapse
      // unnoticed while this process keeps running.
      failures++;
      if (failures < LEASE_REFRESH_FAILURES) {
        log.error("the data directory lock's refresh has not finished in a refresh period", { lock: path });
        return;
      }
      lose("the data directory lock's refresh has hung and its lease may lapse; stopping every account", {
        failures: String(failures),
      });
      return;
    }
    refreshing = true;
    beforeRefresh()
      .then(() => refreshLease(path, me))
      .finally(() => {
        refreshing = false;
      })
      .then(
        (kept) => {
          if (kept) {
            failures = 0;
            return;
          }
          lose("the data directory lock was lost: another process now holds it; stopping every account", {});
        },
        (e: unknown) => {
          failures++;
          if (failures < LEASE_REFRESH_FAILURES) {
            log.error("the data directory lock could not be refreshed", { lock: path, code: errorCode(e) });
            return;
          }
          lose("the data directory lock could not be refreshed and its lease may lapse; stopping every account", {
            code: errorCode(e),
            failures: String(failures),
          });
        },
      );
  }, refreshMs);
  timer.unref();
  return {
    release: () => {
      // A release is no loss: a refresh still in flight that finds the file gone must not stop the process.
      lost = true;
      clearInterval(timer);
      return releaseLock(path, me);
    },
  };
}

/**
 * Removes every lock this process still holds, at once and synchronously, for an exit that cannot wait (an uncaught
 * exception): a restart then finds no lock to wait out. A lock whose file no longer carries this process's nonce is
 * another process's and is left alone.
 */
export function releaseHeldLocksSync(): void {
  for (const [path, me] of held) {
    try {
      const nonce = (JSON.parse(readFileSync(path, "utf8")) as { nonce?: unknown }).nonce;
      if (nonce === me.nonce) unlinkSync(path);
    } catch {
      // Unreadable or gone: nothing of this process's to remove.
    }
  }
  held.clear();
}

/** Refreshes the lease when the file still carries this process's nonce; false when it was replaced or is gone. */
async function refreshLease(path: string, me: Holder): Promise<boolean> {
  const holder = await readHolder(path);
  if (holder?.nonce !== me.nonce) return false;
  const now = new Date();
  await utimes(path, now, now);
  return true;
}

/**
 * Removes the stale lock `judged`, once, under a short mutex so that two starters cannot both remove and both create.
 * Reports "busy" when another starter is taking over.
 */
async function takeOver(path: string, judged: Holder | undefined, me: Holder, log: Log): Promise<"done" | "busy"> {
  const mutex = `${path}.takeover`;
  try {
    await mkdir(mutex);
  } catch (e) {
    if (!isCode(e, "EEXIST")) throw e;
    // A starter that died inside its takeover leaves the mutex behind; one older than the lease TTL is removed.
    const age = await stat(mutex).then(
      (s) => Date.now() - s.mtimeMs,
      () => 0,
    );
    if (age >= LEASE_TTL_MS) await rmdir(mutex).catch(ignoreMissing);
    return "busy";
  }
  try {
    // Only a lock still as judged, and still not live, is removed.
    const again = await readHolder(path);
    if (again?.nonce === judged?.nonce && again?.pid === judged?.pid && again?.host === judged?.host) {
      if (await live(path, again, me)) return "done";
      log.warn("the data directory lock was left by a process that is gone or whose lease expired: taken over", {
        lock: path,
      });
      await unlink(path).catch(ignoreMissing);
    }
    return "done";
  } finally {
    await rmdir(mutex).catch(ignoreMissing);
  }
}

async function live(path: string, holder: Holder | undefined, me: Holder): Promise<boolean> {
  if (holder === undefined) return false;
  if (trusted(holder, me)) return holder.pid !== me.pid && alive(holder.pid);
  try {
    return Date.now() - (await stat(path)).mtimeMs < LEASE_TTL_MS;
  } catch (e) {
    if (isCode(e, "ENOENT")) return false;
    throw e;
  }
}

/** Whether the holder shares this host name, pid namespace id and boot id. */
function sameContext(holder: Holder, me: Holder): boolean {
  return holder.host === me.host && holder.ns === me.ns && holder.bootId === me.bootId;
}

/** Whether the holder's pid means something here: the same context, and one that names a real namespace and boot. */
function trusted(holder: Holder, me: Holder): boolean {
  return sameContext(holder, me) && holder.ns !== NO_NAMESPACE && holder.bootId !== undefined;
}

/**
 * Whether the holder's pid means nothing here: another host name (a recreated pod), namespace or boot, or no id for one.
 */
function pidUnjudgeable(holder: Holder, me: Holder): boolean {
  return !trusted(holder, me);
}

function refusedLock(path: string): StartupError {
  return new StartupError(
    `the data directory lock ${path} is held by another running process: one process per dataDir`,
  );
}

/** Creates the lock file complete, or reports that it exists: `link` is atomic and never shows a half-written file. */
async function createLock(path: string, me: Holder): Promise<boolean> {
  const tmp = `${path}.${String(me.pid)}.${me.nonce ?? ""}.tmp`;
  await writeFile(
    tmp,
    `${JSON.stringify({ pid: me.pid, host: me.host, ns: me.ns, bootId: me.bootId, nonce: me.nonce })}\n`,
  );
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    if (isCode(e, "EEXIST")) return false;
    throw e;
  } finally {
    await unlink(tmp).catch(ignoreMissing);
  }
}

/** The holder in the lock file, or `undefined` when the file is gone or unreadable as a holder. */
async function readHolder(path: string): Promise<Holder | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if (isCode(e, "ENOENT")) return undefined;
    throw e;
  }
  try {
    const v = JSON.parse(text) as { pid?: unknown; host?: unknown; ns?: unknown; bootId?: unknown; nonce?: unknown };
    if (typeof v.pid === "number" && Number.isSafeInteger(v.pid) && v.pid > 0 && typeof v.host === "string") {
      return {
        pid: v.pid,
        host: v.host,
        ns: typeof v.ns === "string" ? v.ns : undefined,
        bootId: typeof v.bootId === "string" ? v.bootId : undefined,
        nonce: typeof v.nonce === "string" ? v.nonce : undefined,
      };
    }
  } catch {
    // not JSON: treated as no holder
  }
  return undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !isCode(e, "ESRCH");
  }
}

async function releaseLock(path: string, me: Holder): Promise<void> {
  held.delete(path);
  const holder = await readHolder(path);
  if (holder?.nonce === me.nonce) await unlink(path).catch(ignoreMissing);
}

function isCode(e: unknown, code: string): boolean {
  return e instanceof Error && "code" in e && e.code === code;
}

function errorCode(e: unknown): string {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "UNKNOWN";
}

function ignoreMissing(e: unknown): void {
  if (!isCode(e, "ENOENT")) throw e;
}

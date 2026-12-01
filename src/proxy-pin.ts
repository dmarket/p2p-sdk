import { statSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * The file in `dataDir` that pins the account to a Steam proxy across restarts. It holds no part of the proxy: only the
 * fact that the account has had one, which the proxy itself, kept in memory only, does not survive a restart to tell.
 */
export const PROXY_PIN_FILE = "steam-proxy-required";

const PIN_TEXT =
  "This account's Steam traffic goes only through a proxy. After a restart the SDK holds no Steam token until one is\n" +
  "pushed with its proxy. To let the account reach Steam directly again, stop the SDK, delete this file, set\n" +
  "steam.proxyRequired to false in the config if it is set, and start the SDK.\n";

export function proxyPinPath(dataDir: string): string {
  return join(dataDir, PROXY_PIN_FILE);
}

/**
 * Whether `dataDir` holds the pin. Read once at start, before the tracker is built. Only a pin that is not there unpins:
 * one that cannot be looked at counts as there.
 */
export function proxyPinned(dataDir: string): boolean {
  try {
    statSync(proxyPinPath(dataDir));
    return true;
  } catch (e) {
    return !(e instanceof Error && "code" in e && e.code === "ENOENT");
  }
}

/**
 * Writes the pin, `dataDir` too if it is not there yet (owner-only, as the library keeps it), and syncs the pin and its
 * directory to disk before resolving: the proxy is handed on only after, so a power loss cannot leave a held proxy
 * without its pin. A pin already there is synced the same way, in case an earlier write of it was cut short; it
 * resolves `false`. A write that fails takes its partial pin with it.
 */
export async function writeProxyPin(dataDir: string): Promise<boolean> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = proxyPinPath(dataDir);
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    await syncPath(path);
    await syncPath(dataDir);
    return false;
  }
  try {
    try {
      await file.writeFile(PIN_TEXT);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncPath(dataDir);
  } catch (e) {
    await rm(path, { force: true }).catch(() => undefined);
    throw e;
  }
  return true;
}

/** Flushes a file or a directory to disk. */
async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Removes a pin this process wrote for a proxy the library then did not hold. */
export async function removeProxyPin(dataDir: string): Promise<void> {
  await rm(proxyPinPath(dataDir), { force: true });
}

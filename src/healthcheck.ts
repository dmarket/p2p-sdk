import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { parseConfig, type SdkConfig } from "./config.js";

const TIMEOUT_MS = 5_000;

/**
 * Whether the SDK on this machine is healthy: `GET /v1/health` answers 200. The health endpoint answers 503 while the
 * status is `down` (no key pushed, a key DMarket refuses, a skewed clock, no heartbeat for five minutes), so a refused
 * key shows as `unhealthy` in `docker ps`.
 */
export async function isHealthy(config: SdkConfig, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  // A wildcard bind is reachable on loopback; any other bind address is the one to ask.
  const host = config.listenHost === "0.0.0.0" || config.listenHost === "::" ? "127.0.0.1" : config.listenHost;
  const url = new URL("/v1/health", `http://${host.includes(":") ? `[${host}]` : host}:${String(config.listenPort)}`);
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${config.managementSecret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** The container's `HEALTHCHECK`: `node dist/healthcheck.js`, which reads the same config file as the SDK. */
async function main(): Promise<void> {
  const path = process.argv[2] ?? process.env.DMARKET_SDK_CONFIG;
  if (path === undefined) {
    process.exitCode = 1;
    return;
  }
  try {
    const config = parseConfig(await readFile(path, "utf8"));
    process.exitCode = (await isHealthy(config)) ? 0 : 1;
  } catch {
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main();

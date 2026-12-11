import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { parseConfig, type SdkConfig } from "./config.js";

const TIMEOUT_MS = 5_000;
const LIVE_PATH = "/v2/live";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Whether the SDK on this machine is alive: `GET /v2/live` answers 200. Liveness takes no secret and is answered only
 * to a loopback peer or over the Unix socket, so the check asks over `management.socketPath` when one is set and over
 * `listenHost` when that is a loopback name or address, and `127.0.0.1` otherwise (a wildcard bind is reachable there;
 * any other listen address is not, and needs the socket).
 * A container with no account yet is alive, and so is one whose account is down: the check fails only when nothing
 * answers 200.
 */
export function isHealthy(config: SdkConfig): Promise<boolean> {
  const target =
    config.socketPath === null
      ? { host: LOOPBACK_HOSTS.has(config.listenHost) ? config.listenHost : "127.0.0.1", port: config.listenPort }
      : { socketPath: config.socketPath };
  return new Promise((resolve) => {
    const req = request({ ...target, path: LIVE_PATH, method: "GET", timeout: TIMEOUT_MS }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    req.once("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.once("error", () => {
      resolve(false);
    });
    req.end();
  });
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

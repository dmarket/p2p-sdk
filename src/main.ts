#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import { headlessVersion } from "@dmarket/p2p-tracker-headless";

import { startApp, type App } from "./app.js";
import { ConfigError, parseConfig, type SdkConfig } from "./config.js";
import { Log } from "./log.js";
import { installProcessGuards } from "./process-guards.js";
import { StartupError } from "./startup-checks.js";
import { sdkVersion } from "./version.js";

/**
 * The process: `dmarket-p2p-sdk <config.json>`, or the path in `DMARKET_SDK_CONFIG`.
 *
 * Reads the config once, runs the start checks, builds the one prover pool and the empty pool of Seller accounts, and
 * serves the management API; no account exists until a push. Exits 2 on a config or a start it refuses, naming the key
 * and never its value; 1 on an uncaught exception; 0 on SIGTERM or SIGINT once every tracker is stopped and the prover
 * pool closed. SIGHUP re-reads the Management secrets only.
 */
async function main(): Promise<void> {
  const log = new Log();
  const path = process.argv[2] ?? process.env.DMARKET_SDK_CONFIG;
  if (path === undefined) {
    log.error("no config: pass its path as the first argument or in DMARKET_SDK_CONFIG");
    process.exitCode = 2;
    return;
  }
  const config = await readConfig(path, log);
  if (config === null) {
    process.exitCode = 2;
    return;
  }
  installProcessGuards(log);

  // The handlers are in place before anything listens: a signal during the start ends it, as one after it does.
  let app: App | null = null;
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log.info("sdk stopping");
    // Before the start is over nothing is held but the lock's lease, which lapses, and a pool with no prover yet.
    if (app === null) process.exit(0);
    void app.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", () => {
    void app?.reloadSecrets(path);
  });

  try {
    app = await startApp({ config, log });
  } catch (e) {
    if (!(e instanceof StartupError)) throw e;
    // A StartupError names the key or the directory, never a value.
    log.error("start refused", { reason: e.message });
    process.exit(2);
  }
  log.info("sdk started", {
    version: sdkVersion(),
    libraryVersion: headlessVersion(),
    listen: `${config.listenHost}:${String(config.listenPort)}`,
    ...(config.socketPath === null ? {} : { socket: config.socketPath }),
  });
}

/** The parsed config, or `null` after logging why not. */
async function readConfig(path: string, log: Log): Promise<SdkConfig | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    log.error("config file cannot be read", { path });
    return null;
  }
  try {
    return parseConfig(text);
  } catch (e) {
    // A ConfigError names the field and never its value; anything else may quote the file, secret included.
    log.error("config is invalid", { path, reason: e instanceof ConfigError ? e.message : null });
    return null;
  }
}

await main();

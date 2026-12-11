import "./offline.js";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { headlessVersion } from "@dmarket/p2p-tracker-headless";

import { parseConfig } from "../config.js";
import { Log } from "../log.js";
import { DEFAULT_ACCOUNT } from "../account/default-account.js";
import { AccountFactory, trackerLibrary, type SellerAccount } from "../account/account.js";
import { DmarketStub, PUBLIC_KEY, SECRET_KEY, steamToken, T0 } from "./dmarket-stub.js";
import { refusedHosts } from "./offline.js";
import { ProxyStub } from "./proxy-stub.js";

export const MANAGEMENT_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";

export interface Harness {
  /** The SDK running now: `restart` replaces it. */
  readonly sdk: SellerAccount;
  readonly stub: DmarketStub;
  readonly clock: { now: number };
  /** The SDK's data directory, kept across `restart`. */
  readonly dataDir: string;
  /** A Steam proxy on loopback that tunnels nowhere. */
  readonly steamProxy: string;
  /** Stops the SDK and starts another on the same data directory and config, as a restart of the process does. */
  readonly restart: () => Promise<SellerAccount>;
  /** Every log line so far. */
  readonly lines: string[];
  readonly codes: () => string[];
  /** Waits out the cycles pushes start in the background. */
  readonly settle: () => Promise<void>;
  /** Key, token, and the heartbeat they start: the key is bound to `STEAM_ID`. */
  readonly bind: () => Promise<void>;
}

/**
 * An SDK on a fresh data directory, a test clock at T0, a DMarket stub and a Steam proxy stub on loopback, stopped
 * after `run`; `config` adds to its config file. Checks afterwards that nothing left the machine, that nothing was sent
 * to Steam through the proxy, and that every heartbeat reported the library's version, the one DMarket compares with
 * its minimum.
 */
export async function withRuntime(
  run: (h: Harness) => Promise<void> | void,
  config: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  const stub = await DmarketStub.start();
  const proxy = await ProxyStub.start();
  const dataDir = await mkdtemp(join(tmpdir(), "p2p-sdk-runtime-"));
  const clock = { now: T0 };
  const lines: string[] = [];
  const parsed = parseConfig(
    JSON.stringify({ managementSecret: MANAGEMENT_SECRET, dataDir, dmarketBaseUrl: stub.baseUrl, ...config }),
  );
  const create = () =>
    new AccountFactory({
      config: parsed,
      log: new Log((line) => lines.push(line), () => clock.now),
      library: trackerLibrary,
      nowMs: () => clock.now,
    }).create(DEFAULT_ACCOUNT, { startImmediately: true });
  let sdk = create();
  const settle = async () => {
    // A push heartbeats at once in a cycle of its own, which may queue behind a file write: until two more cycles in
    // a row send DMarket as much (nothing with no heartbeat due, one each for a refused heartbeat retried every
    // cycle), one is still on its way.
    let previous = -1;
    for (let i = 0; i < 20; i++) {
      const sent = stub.requests.length;
      await sdk.cycle();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const delta = stub.requests.length - sent;
      if (delta === previous && stub.inFlight === 0) return;
      previous = delta;
    }
    throw new Error("the tracker kept sending");
  };
  try {
    await run({
      get sdk() {
        return sdk;
      },
      stub,
      clock,
      dataDir,
      steamProxy: proxy.url("harness-proxy-user", "harness-proxy-pass"),
      restart: async () => {
        await sdk.stop();
        sdk = create();
        return sdk;
      },
      lines,
      codes: () => sdk.health().problems.map((it) => it.code),
      settle,
      bind: async () => {
        assert.equal((await sdk.putDmarketKey(PUBLIC_KEY, SECRET_KEY)).type, "held");
        assert.equal((await sdk.putSteamToken(steamToken())).type, "held");
        await settle();
      },
    });
    assert.deepEqual(refusedHosts, [], "nothing but the stub was called");
    assert.deepEqual(proxy.connects, [], "nothing was sent to Steam through the proxy");
    for (const version of stub.clientVersions()) assert.equal(version, headlessVersion());
  } finally {
    await sdk.stop();
    await stub.close();
    await proxy.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

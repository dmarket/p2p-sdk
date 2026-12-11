import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { defaultBaseUrl, defaultNotaryUrl } from "@dmarket/p2p-tracker-headless";

import { ConfigError, parseConfig, reloadSecrets } from "./config.js";
import { Log } from "./log.js";

const SECRET = "0123456789012345678901234567890123456789012345678901234567890123";

function configText(overrides: Record<string, unknown> = {}, prover?: Record<string, unknown>): string {
  return JSON.stringify({ managementSecret: SECRET, dataDir: "/data", ...overrides, ...(prover ? { prover } : {}) });
}

/** The error a config is refused with; it must never carry the secret. */
function refusal(text: string): ConfigError {
  try {
    parseConfig(text);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    assert.ok(!e.message.includes(SECRET) && !(e.stack ?? "").includes(SECRET), e.message);
    return e;
  }
  assert.fail(`accepted: ${text.replace(SECRET, "<secret>")}`);
}

test("only the secret and the data directory are required; everything else has the library's defaults", () => {
  const config = parseConfig(configText());
  assert.equal(config.managementSecret, SECRET);
  assert.equal(config.dataDir, "/data");
  assert.equal(config.listenHost, "127.0.0.1");
  assert.equal(config.listenPort, 8790);
  assert.equal(config.dmarketBaseUrl, defaultBaseUrl());
  assert.equal(config.steamWrites, true);
  assert.equal(config.steamProxyRequired, false);
  assert.deepEqual(config.prover, {
    enabled: true,
    notaryUrl: defaultNotaryUrl(),
    poolSize: 1,
    proofsPerChild: 1,
    threadCount: 2,
    peakMemoryMb: 700,
    assetsDir: null,
  });
  assert.equal(defaultNotaryUrl(), "wss://api.dmarket.com/provenance/v1/");
});

test("the prover config defaults to one proof per process and bounds its knobs", () => {
  const prover = parseConfig(
    configText({}, { notaryUrl: "wss://notary.example/provenance/v1/", poolSize: 2, proofsPerChild: 5 }),
  ).prover;
  assert.equal(prover.notaryUrl, "wss://notary.example/provenance/v1/");
  assert.equal(prover.poolSize, 2);
  assert.equal(prover.proofsPerChild, 5);
  assert.match(refusal(configText({}, { poolSize: 5 })).message, /prover\.poolSize/);
  assert.match(refusal(configText({}, { proofsPerChild: 6 })).message, /prover\.proofsPerChild/);
  assert.match(refusal(configText({}, { notaryUrl: "https://notary" })).message, /prover\.notaryUrl/);
});

test("every value set in the file is read", () => {
  const config = parseConfig(
    configText(
      { listenHost: "0.0.0.0", listenPort: 9000, dmarketBaseUrl: "http://127.0.0.1:1", steamWrites: false },
      { enabled: false, notaryUrl: "ws://127.0.0.1:2/", threadCount: 8, peakMemoryMb: 700, assetsDir: "/prover" },
    ),
  );
  assert.deepEqual(
    [config.listenHost, config.listenPort, config.dmarketBaseUrl, config.steamWrites],
    ["0.0.0.0", 9000, "http://127.0.0.1:1", false],
  );
  assert.deepEqual(config.prover, {
    enabled: false,
    notaryUrl: "ws://127.0.0.1:2/",
    poolSize: 1,
    proofsPerChild: 1,
    threadCount: 8,
    peakMemoryMb: 700,
    assetsDir: "/prover",
  });
  assert.equal(parseConfig(configText({}, { assetsDir: null })).prover.assetsDir, null);
});

test("each bound holds on its edge and refuses past it, naming the field", () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown> | undefined, boolean][] = [
    ["managementSecret", { managementSecret: "0123456789012345678901234567890123456789012345678901234567890123" }, undefined, true],
    ["managementSecret", { managementSecret: "0123456789012345678901234567890" }, undefined, false],
    ["dataDir", { dataDir: "d" }, undefined, true],
    ["dataDir", { dataDir: "" }, undefined, false],
    ["dataDir", { dataDir: " \t" }, undefined, false],
    ["listenPort", { listenPort: 1 }, undefined, true],
    ["listenPort", { listenPort: 65_535 }, undefined, true],
    ["listenPort", { listenPort: 0 }, undefined, false],
    ["listenPort", { listenPort: 65_536 }, undefined, false],
    ["listenPort", { listenPort: 8790.5 }, undefined, false],
    ["prover.poolSize", {}, { poolSize: 1 }, true],
    ["prover.poolSize", {}, { poolSize: 4 }, true],
    ["prover.poolSize", {}, { poolSize: 0 }, false],
    ["prover.poolSize", {}, { poolSize: 5 }, false],
    ["pool.maxAccounts", { pool: { maxAccounts: 1 } }, undefined, true],
    ["pool.maxAccounts", { pool: { maxAccounts: 1000 } }, undefined, true],
    ["pool.maxAccounts", { pool: { maxAccounts: 0 } }, undefined, false],
    ["pool.maxAccounts", { pool: { maxAccounts: 1001 } }, undefined, false],
    ["prover.proofsPerChild", {}, { proofsPerChild: 1 }, true],
    ["prover.proofsPerChild", {}, { proofsPerChild: 5 }, true],
    ["prover.proofsPerChild", {}, { proofsPerChild: 0 }, false],
    ["prover.proofsPerChild", {}, { proofsPerChild: 6 }, false],
    ["prover.threadCount", {}, { threadCount: 1 }, true],
    ["prover.threadCount", {}, { threadCount: 16 }, true],
    ["prover.threadCount", {}, { threadCount: 0 }, false],
    ["prover.threadCount", {}, { threadCount: 17 }, false],
    ["prover.peakMemoryMb", {}, { peakMemoryMb: 1 }, true],
    ["prover.peakMemoryMb", {}, { peakMemoryMb: 0 }, false],
    ["prover.notaryUrl", {}, { notaryUrl: "ws://n/" }, true],
    ["prover.notaryUrl", {}, { notaryUrl: "wss://n/" }, true],
    ["prover.notaryUrl", {}, { notaryUrl: "https://n/" }, false],
  ];
  for (const [field, top, prover, accepted] of cases) {
    const text = configText(top, prover);
    if (accepted) {
      assert.doesNotThrow(() => parseConfig(text), `${field} ${JSON.stringify({ ...top, ...prover })}`);
    } else {
      assert.ok(refusal(text).message.startsWith(`${field} `), `${field} ${JSON.stringify({ ...top, ...prover })}`);
    }
  }
});

test("a missing field, a value of the wrong type and null are refused by name", () => {
  const cases: [string, string][] = [
    [JSON.stringify({ dataDir: "/data" }), "managementSecret is required"],
    [JSON.stringify({ managementSecret: SECRET }), "dataDir is required"],
    [configText({ managementSecret: null }), "managementSecret must be a string"],
    [configText({ listenPort: "8790" }), "listenPort must be an integer"],
    [configText({ steamWrites: "yes" }), "steamWrites must be true or false"],
    [configText({ listenHost: null }), "listenHost must be a string"],
    [configText({ prover: [] }), "prover must be an object"],
    [configText({ prover: null }), "prover must be an object"],
    [configText({}, { enabled: 1 }), "prover.enabled must be true or false"],
    [configText({}, { assetsDir: 7 }), "prover.assetsDir must be a string"],
    [configText({ steam: true }), "steam must be an object"],
    [configText({ steam: { proxyRequired: "yes" } }), "steam.proxyRequired must be true or false"],
  ];
  for (const [text, message] of cases) assert.equal(refusal(text).message, message);
});

test("an unknown key is refused by its name, at the top and in the prover", () => {
  assert.equal(refusal(configText({ listenAddress: "x" })).message, "listenAddress is not a config key");
  assert.equal(refusal(configText({}, { notary: "wss://n/" })).message, "prover.notary is not a config key");
  assert.equal(refusal(configText({ steam: { proxy: "http://u:p@h:1" } })).message, "steam.proxy is not a config key");
});

test("steam.proxyRequired pins the account to a Steam proxy from start", () => {
  assert.equal(parseConfig(configText({ steam: { proxyRequired: true } })).steamProxyRequired, true);
  assert.equal(parseConfig(configText({ steam: {} })).steamProxyRequired, false);
});

test("the proof mode and its transport are not config keys: the prover itself reaches Steam", () => {
  assert.equal(refusal(configText({}, { mode: "proxy" })).message, "prover.mode is not a config key");
  assert.equal(refusal(configText({}, { mode: "mpc" })).message, "prover.mode is not a config key");
  assert.equal(refusal(configText({}, { transport: "egress" })).message, "prover.transport is not a config key");
});

test("a file that is not a JSON object is refused without quoting it", () => {
  const broken = `{"managementSecret": "${SECRET}" "dataDir": "/data"}`;
  assert.equal(refusal(broken).message, "config is not valid JSON");
  assert.equal(refusal(`{"managementSecret": "${SECRET}`).message, "config is not valid JSON");
  assert.equal(refusal(`["${SECRET}"]`).message, "config must be an object");
  assert.equal(refusal("null").message, "config must be an object");
});

test("the secret stays out of the config's string, inspection and JSON", () => {
  const config = parseConfig(configText());
  for (const shown of [String(config), inspect(config, { depth: null, showHidden: true }), JSON.stringify(config)]) {
    assert.ok(!shown.includes(SECRET), shown);
  }
  assert.ok(String(config).startsWith("SdkConfig(managementSecret=<redacted>, dataDir=/data,"), String(config));
});

// ---- the 2.0 keys, the alias, the secrets, the reload ----

const W1 = "0123456789012345678901234567890123456789012345678901234567890123";
const W2 = "9b7d2a364e48c29c1fc7faba2a1146d55a977c6f94684bab520c13c23de4579f";
const R1 = "6f1f49735c0ee5ec62fadc1d452633fdc75c6db4bf9f87b93bce6e8ca6de619d";
const B64 = "DoK4h9i_uehGtH0dqgMTCYA2Wg0VSRyLNTiibNxCTAY";

/** A 2.0 config with no 1.x `managementSecret`. */
function poolText(management: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ dataDir: "/data", management, ...extra });
}

/** Refused, the message naming `key` and quoting none of `values`. */
function refusedNaming(text: string, key: string, ...values: string[]): void {
  try {
    parseConfig(text);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    assert.ok(e.message.includes(key), `${key} not named: ${e.message}`);
    for (const v of values) assert.ok(!e.message.includes(v) && !(e.stack ?? "").includes(v), e.message);
    return;
  }
  assert.fail(`accepted: ${key}`);
}

test("the 2.0 keys default: 500 accounts, a proof pool of 1, no non-local listener, no socket", () => {
  const config = parseConfig(configText());
  assert.equal(config.maxAccounts, 500);
  assert.equal(config.prover.poolSize, 1);
  assert.equal(config.allowNonLocal, false);
  assert.equal(config.socketPath, null);
  assert.equal(parseConfig(configText({ pool: { maxAccounts: 1000 } })).maxAccounts, 1000);
  assert.equal(parseConfig(configText({ management: { allowNonLocal: true } })).allowNonLocal, true);
});

test("out-of-range pool values are refused naming the key, never the value", () => {
  for (const [top, prover, key] of [
    [{ pool: { maxAccounts: 0 } }, undefined, "pool.maxAccounts"],
    [{ pool: { maxAccounts: 1001 } }, undefined, "pool.maxAccounts"],
    [{}, { poolSize: 0 }, "prover.poolSize"],
    [{}, { poolSize: 5 }, "prover.poolSize"],
  ] as const) {
    const e = refusal(configText({ ...top }, prover ? { ...prover } : undefined));
    assert.ok(e.message.includes(key), e.message);
    assert.ok(!/\b(1001|5)\b/.test(e.message.replace(key, "")), e.message);
  }
});

test("a 1.x config parses unchanged and prover.maxConcurrency is the pool size", () => {
  const oneX = JSON.stringify({
    managementSecret: SECRET,
    dataDir: "/data",
    listenHost: "127.0.0.1",
    listenPort: 8790,
    steamWrites: true,
    steam: { proxyRequired: false },
    prover: { maxConcurrency: 2, proofsPerChild: 1 },
  });
  const config = parseConfig(oneX);
  assert.equal(config.prover.poolSize, 2);
  assert.deepEqual(config.writeSecrets, [SECRET]);
  assert.equal(config.steamWrites, true);
  assert.equal(parseConfig(configText()).prover.poolSize, 1, "no pool size at all: one proof at a time");
});

test("both prover.maxConcurrency and prover.poolSize are refused naming both", () => {
  const e = refusal(configText({}, { maxConcurrency: 2, poolSize: 2 }));
  assert.ok(e.message.includes("prover.maxConcurrency") && e.message.includes("prover.poolSize"), e.message);
});

test("management.socketPath is an absolute path in a directory that exists", () => {
  assert.equal(parseConfig(configText()).socketPath, null);
  const dir = tmpdir();
  assert.equal(parseConfig(configText({ management: { socketPath: join(dir, "m.sock") } })).socketPath, join(dir, "m.sock"));
  refusedNaming(configText({ management: { socketPath: "relative/m.sock" } }), "management.socketPath");
  refusedNaming(configText({ management: { socketPath: "/no/such/dir-t9/m.sock" } }), "management.socketPath");
});

test("the 1.x managementSecret is the one write secret and serves reads when no read secret is set", () => {
  const config = parseConfig(configText());
  assert.deepEqual(config.writeSecrets, [SECRET]);
  assert.deepEqual(config.acceptedReadSecrets, [SECRET]);
});

test("write and read secret sets: 1-2 write, 0-2 read, read secrets add to what reads accept", () => {
  const config = parseConfig(poolText({ writeSecrets: [W1, W2], readSecrets: [R1] }));
  assert.deepEqual(config.writeSecrets, [W1, W2]);
  assert.deepEqual(config.readSecrets, [R1]);
  assert.ok(config.acceptedReadSecrets.includes(R1));
  assert.deepEqual(parseConfig(poolText({ writeSecrets: [W1] })).acceptedReadSecrets, [W1]);
  assert.deepEqual(parseConfig(poolText({ writeSecrets: [B64] })).writeSecrets, [B64]);
  refusedNaming(poolText({ writeSecrets: [] }), "management.writeSecrets");
  refusedNaming(poolText({ writeSecrets: [W1, W2, R1] }), "management.writeSecrets");
  refusedNaming(poolText({ writeSecrets: [W1], readSecrets: [R1, B64, W2] }), "management.readSecrets");
  refusedNaming(poolText({}), "management.writeSecrets");
});

test("managementSecret together with management.writeSecrets is refused naming both", () => {
  const text = poolText({ writeSecrets: [W1] }, { managementSecret: SECRET });
  refusedNaming(text, "managementSecret", W1, SECRET);
  refusedNaming(text, "management.writeSecrets", W1, SECRET);
});

test("a secret under 256 bits or of low diversity refuses the start, its key named, its value never echoed", () => {
  const weak = [
    "0123456789012345678901234567890", // 31 hex
    "0123456789012345678901234567890e", // 32 hex = 128 bits
    "a".repeat(64),
    "ab".repeat(32),
  ];
  for (const w of weak) {
    refusedNaming(configText({ managementSecret: w }), "managementSecret", w);
    refusedNaming(poolText({ writeSecrets: [w] }), "management.writeSecrets", w);
    refusedNaming(poolText({ writeSecrets: [W1], readSecrets: [w] }), "management.readSecrets", w);
  }
  // 64 hex characters, one making up over a quarter of it
  const skewed = "a".repeat(17) + "0123456789bcdef".repeat(3) + "012";
  refusedNaming(configText({ managementSecret: skewed }), "managementSecret", skewed);
  assert.doesNotThrow(() => parseConfig(configText({ managementSecret: W1 })));
  assert.doesNotThrow(() => parseConfig(configText({ managementSecret: B64 })));
});

test("a secret listed in both the write and the read set is refused", () => {
  refusedNaming(poolText({ writeSecrets: [W1], readSecrets: [W1] }), "management.", W1);
});

test("the secrets stay out of the config's string, inspection and JSON", () => {
  const config = parseConfig(poolText({ writeSecrets: [W1, W2], readSecrets: [R1] }));
  for (const shown of [String(config), inspect(config, { depth: null, showHidden: true }), JSON.stringify(config)]) {
    for (const s of [W1, W2, R1]) assert.ok(!shown.includes(s), shown);
  }
});

async function withConfigFile(
  initial: unknown,
  run: (path: string, write: (next: unknown) => Promise<void>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-cfg-"));
  const path = join(dir, "config.json");
  const write = (next: unknown): Promise<void> =>
    writeFile(path, typeof next === "string" ? next : JSON.stringify(next));
  try {
    await write(initial);
    await run(path, write);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function capture(): { log: Log; lines: string[] } {
  const lines: string[] = [];
  return { log: new Log((l) => lines.push(l)), lines };
}

test("SIGHUP reload: a next write secret is accepted beside the held one", () =>
  withConfigFile({ dataDir: "/data", management: { writeSecrets: [W1] } }, async (path, write) => {
    const config = parseConfig(await readFile(path, "utf8"));
    const { log, lines } = capture();
    await write({ dataDir: "/data", management: { writeSecrets: [W1, W2], readSecrets: [R1] } });
    await reloadSecrets(path, config, log);
    assert.deepEqual(config.writeSecrets, [W1, W2]);
    assert.deepEqual(config.readSecrets, [R1]);
    assert.deepEqual(lines.filter((l) => l.includes('"level":"error"')), []);
  }));

test("SIGHUP reload: a malformed file or a weak secret keeps the held secrets and logs one error naming the key", () =>
  withConfigFile({ dataDir: "/data", management: { writeSecrets: [W1] } }, async (path, write) => {
    const config = parseConfig(await readFile(path, "utf8"));
    const { log, lines } = capture();
    await write("{ not json " + W2);
    await reloadSecrets(path, config, log);
    assert.deepEqual(config.writeSecrets, [W1]);
    await write({ dataDir: "/data", management: { writeSecrets: [W1, "a".repeat(64)] } });
    await reloadSecrets(path, config, log);
    assert.deepEqual(config.writeSecrets, [W1]);
    const errors = lines.filter((l) => l.includes('"level":"error"'));
    assert.equal(errors.length, 2, lines.join("\n"));
    assert.ok(errors[1]?.includes("management.writeSecrets"), errors[1]);
    for (const l of lines) assert.ok(!l.includes(W2) && !l.includes("a".repeat(64)), l);
  }));

test("SIGHUP reload: only the secrets are taken, another changed key is ignored with a warning naming it", () =>
  withConfigFile({ dataDir: "/data", listenPort: 8790, management: { writeSecrets: [W1] } }, async (path, write) => {
    const config = parseConfig(await readFile(path, "utf8"));
    const { log, lines } = capture();
    await write({ dataDir: "/other", listenPort: 9999, management: { writeSecrets: [W1, W2] } });
    await reloadSecrets(path, config, log);
    assert.deepEqual(config.writeSecrets, [W1, W2]);
    assert.equal(config.listenPort, 8790);
    assert.equal(config.dataDir, "/data");
    const warns = lines.filter((l) => l.includes('"level":"warn"')).join("\n");
    assert.ok(warns.includes("listenPort") && warns.includes("dataDir"), warns);
  }));

test("an all-hex secret needs 64 characters; the shorter base64url floor applies only with a non-hex character", () => {
  const hex48 = "0123456789012345678901234567890eba6fa234c30355a2"; // 192 bits, all hex
  const hex44 = "0123456789012345678901234567890eba6fa234c303";
  for (const w of [hex44, hex48]) {
    refusedNaming(configText({ managementSecret: w }), "managementSecret", w);
    refusedNaming(poolText({ writeSecrets: [w] }), "management.writeSecrets", w);
  }
  assert.doesNotThrow(() => parseConfig(configText({ managementSecret: SECRET }))); // 64 hex: openssl rand -hex 32
  const b64 = "Zk3_q8Vn1xT0yPd7LmWc5RbJuH2sAe9GoXi4NtKf6Qw"; // 43 base64url characters with a `_`
  assert.equal(b64.length, 43);
  assert.doesNotThrow(() => parseConfig(configText({ managementSecret: b64 })));
});

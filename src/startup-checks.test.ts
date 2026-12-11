import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseConfig, type SdkConfig } from "./config.js";
import { Log } from "./log.js";
import { acquireDataDirLock, hasLegacyProxyPin, settleLegacyProxyPin, startupChecks, StartupError } from "./startup-checks.js";

const SECRET = "0123456789012345678901234567890123456789012345678901234567890123";

function config(top: Record<string, unknown> = {}, management?: Record<string, unknown>): SdkConfig {
  return parseConfig(
    JSON.stringify({ managementSecret: SECRET, dataDir: "/data", ...top, ...(management ? { management } : {}) }),
  );
}

function capture(): { log: Log; lines: string[] } {
  const lines: string[] = [];
  return { log: new Log((l) => lines.push(l)), lines };
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-start-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The refusal a start check ends in: its message must carry none of `hidden`. */
function refusal(run: () => unknown, ...hidden: string[]): StartupError {
  try {
    run();
  } catch (e) {
    assert.ok(e instanceof StartupError, String(e));
    for (const h of hidden) assert.ok(!e.message.includes(h), e.message);
    return e;
  }
  assert.fail("start was not refused");
}

test("a process-wide proxy variable is ignored for DMarket and Steam: info finding, one warn line naming the variable only", () => {
  for (const name of ["HTTP_PROXY", "https_proxy", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) {
    const { log, lines } = capture();
    const value = "http://user:pass@corp:3128";
    const findings = startupChecks(config(), { [name]: value }, "/nonexistent-data", log);
    assert.deepEqual(
      findings.filter((f) => f.code === "PROCESS_PROXY_IGNORED").map((f) => f.severity),
      ["info"],
      name,
    );
    const warns = lines.filter((l) => l.includes('"level":"warn"'));
    assert.equal(warns.length, 1, lines.join("\n"));
    assert.ok(warns[0]?.includes(name), warns[0]);
    // The one line says what is ignored: DMarket and the notary too, not Steam alone, and NODE_USE_ENV_PROXY by name.
    for (const said of ["DMarket", "notary", "Steam", "NODE_USE_ENV_PROXY"]) assert.ok(warns[0]?.includes(said), warns[0]);
    for (const l of lines) assert.ok(!l.includes("pass") && !l.includes("corp"), l);
    assert.ok(!JSON.stringify(findings).includes("corp"));
  }
});

test("no proxy variable and no pin file: no finding and no line", () => {
  const { log, lines } = capture();
  assert.deepEqual(startupChecks(config(), {}, "/nonexistent-data", log), []);
  assert.deepEqual(lines, []);
});

test("a 1.x steam-proxy-required file with no steam.proxyRequired set stays, unread, and one info line says default is pinned", () =>
  withDir(async (dir) => {
    const pin = join(dir, "steam-proxy-required");
    await writeFile(pin, "PIN-CONTENT-MARKER");
    const { log, lines } = capture();
    assert.deepEqual(startupChecks(config(), {}, dir, capture().log), [], "the file is no problem code");
    assert.equal(settleLegacyProxyPin(config(), dir, log), true, "default stays pinned");
    assert.equal(hasLegacyProxyPin(dir), true);
    assert.ok(lines.some((l) => l.includes('"level":"info"') && l.includes("the account default requires a Steam proxy")), lines.join("\n"));
    assert.ok(lines.every((l) => !l.includes("PIN-CONTENT-MARKER") && !/delete/i.test(l)));
    assert.equal(await readFile(pin, "utf8"), "PIN-CONTENT-MARKER");
  }));

test("with steam.proxyRequired set, true or false, settling removes the 1.x pin file with one line, and a restart finds none", () =>
  withDir(async (dir) => {
    for (const proxyRequired of [true, false]) {
      const pin = join(dir, "steam-proxy-required");
      await writeFile(pin, "");
      const { log, lines } = capture();
      startupChecks(config({ steam: { proxyRequired } }), {}, dir, capture().log);
      assert.equal(hasLegacyProxyPin(dir), true, "the start checks leave it: only the lock's holder settles it");
      assert.equal(settleLegacyProxyPin(config({ steam: { proxyRequired } }), dir, log), false);
      assert.equal(hasLegacyProxyPin(dir), false, `removed with proxyRequired ${String(proxyRequired)}`);
      assert.equal(lines.filter((l) => l.includes("steam-proxy-required from 1.x removed")).length, 1);
      // The next start: nothing to remove, nothing pinned, nothing said.
      const again = capture();
      assert.equal(settleLegacyProxyPin(config(), dir, again.log), false);
      assert.equal(hasLegacyProxyPin(dir), false);
      assert.ok(again.lines.every((l) => !l.includes("steam-proxy-required")));
    }
  }));


test("a non-loopback listenHost without management.allowNonLocal refuses the start naming both keys", () => {
  for (const host of ["0.0.0.0", "198.51.100.5", "::"]) {
    const e = refusal(() => startupChecks(config({ listenHost: host }), {}, "/nonexistent-data", capture().log));
    assert.ok(e.message.includes("listenHost") && e.message.includes("management.allowNonLocal"), e.message);
  }
});

test("127.0.0.1, ::1 and localhost start without a finding", () => {
  for (const host of ["127.0.0.1", "::1", "localhost"]) {
    assert.deepEqual(startupChecks(config({ listenHost: host }), {}, "/nonexistent-data", capture().log), [], host);
  }
});

test("management.allowNonLocal: an error line and MANAGEMENT_NOT_LOCAL at severity degraded", () => {
  const { log, lines } = capture();
  const findings = startupChecks(
    config({ listenHost: "0.0.0.0" }, { allowNonLocal: true }),
    {},
    "/nonexistent-data",
    log,
  );
  assert.deepEqual(
    findings.filter((f) => f.code === "MANAGEMENT_NOT_LOCAL").map((f) => f.severity),
    ["degraded"],
  );
  assert.ok(lines.some((l) => l.includes('"level":"error"') && l.includes("MANAGEMENT_NOT_LOCAL")), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes('"level":"warn"') && l.includes("MANAGEMENT_NOT_LOCAL")));
});

test("NODE_OPTIONS with an inspector or heap-snapshot flag refuses the start naming NODE_OPTIONS and the flag", () => {
  const flags = [
    "--inspect",
    "--inspect-brk",
    "--inspect-port",
    "--inspect-wait",
    "--heapsnapshot-signal",
    "--heapsnapshot-near-heap-limit",
  ];
  for (const flag of flags) {
    const options = `--max-old-space-size=512 ${flag}=0.0.0.0:9229 --trace-warnings`;
    const e = refusal(
      () => startupChecks(config(), { NODE_OPTIONS: options }, "/nonexistent-data", capture().log),
      "0.0.0.0:9229",
      "max-old-space-size",
      "trace-warnings",
    );
    assert.ok(e.message.includes("NODE_OPTIONS") && e.message.includes(flag), e.message);
  }
  assert.doesNotThrow(() =>
    startupChecks(config(), { NODE_OPTIONS: "--max-old-space-size=512" }, "/nonexistent-data", capture().log),
  );
});

test("the data directory lock: taken, released, and taken again", () =>
  withDir(async (dir) => {
    const dataDir = join(dir, "data");
    await mkdir(dataDir);
    const { log } = capture();
    const lock = await acquireDataDirLock(dataDir, log);
    await lock.release();
    const again = await acquireDataDirLock(dataDir, log);
    await again.release();
  }));

test("a second holder on the same dataDir is refused while the first lives; a stale lock is taken over", { timeout: 150_000 }, () =>
  withDir(async (dir) => {
    const dataDir = join(dir, "data");
    await mkdir(dataDir);
    const holder = new URL("./startup-checks.js", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(holder)}); ` +
          `const {Log} = await import(${JSON.stringify(new URL("./log.js", import.meta.url).href)}); ` +
          `await m.acquireDataDirLock(${JSON.stringify(dataDir)}, new Log(() => {})); ` +
          `console.log("held"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (d: Buffer) => {
          if (d.toString().includes("held")) resolve();
        });
        child.on("exit", () => {
          reject(new Error("holder exited before it held the lock"));
        });
      });
      await assert.rejects(
        acquireDataDirLock(dataDir, capture().log),
        (e: unknown) => e instanceof StartupError && e.message.includes(dataDir) && !e.message.includes(SECRET),
      );
      const exited = new Promise<void>((resolve) => child.on("exit", () => {
        resolve();
      }));
      child.kill("SIGKILL"); // a crash: the lock file stays behind
      await exited;
      const { log, lines } = capture();
      const lock = await acquireDataDirLock(dataDir, log);
      assert.ok(lines.some((l) => l.includes('"level":"warn"')), "a stale lock is taken over with a warning");
      await lock.release();
    } finally {
      child.kill("SIGKILL");
    }
  }));

test("the lock file records the holder's pid and host", () =>
  withDir(async (dir) => {
    const lock = await acquireDataDirLock(dir, capture().log);
    try {
      const body = JSON.parse(await readFile(join(dir, "sdk.lock"), "utf8")) as { pid: unknown; host: unknown };
      assert.equal(body.pid, process.pid);
      assert.equal(typeof body.host, "string");
      assert.notEqual(body.host, "");
    } finally {
      await lock.release();
    }
  }));

test("a fresh lock of another host is refused, after its one wait, even when its pid is gone or is 1 in this namespace", () =>
  withDir(async (dir) => {
    for (const pid of [1, 2_147_483_646]) {
      await writeFile(join(dir, "sdk.lock"), `${JSON.stringify({ pid, host: "another-container" })}\n`);
      await assert.rejects(acquireDataDirLock(dir, capture().log, { foreignLeaseWaitMs: 50 }), StartupError, `pid ${String(pid)}`);
    }
  }));

test("a lock of another host whose lease expired is taken over with a warning", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    await writeFile(path, `${JSON.stringify({ pid: 1, host: "another-container" })}\n`);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    const { log, lines } = capture();
    const lock = await acquireDataDirLock(dir, log);
    try {
      assert.ok(lines.some((l) => l.includes('"level":"warn"')), lines.join("\n"));
    } finally {
      await lock.release();
    }
  }));

/** A real child process that takes the lock of `dataDir`, prints "held" and then every log line it writes. */
function spawnHolder(dataDir: string): { child: ChildProcess; out: string[]; held: Promise<void> } {
  const lib = new URL("./startup-checks.js", import.meta.url).href;
  const logLib = new URL("./log.js", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(lib)}); ` +
        `const {Log} = await import(${JSON.stringify(logLib)}); ` +
        `try { await m.acquireDataDirLock(${JSON.stringify(dataDir)}, new Log((l) => console.log(l))); ` +
        `console.log("held"); setInterval(() => {}, 1000); } catch { console.log("refused"); process.exit(3); }`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const out: string[] = [];
  child.stdout.on("data", (d: Buffer) => out.push(...d.toString().split("\n").filter(Boolean)));
  const held = new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (out.includes("held")) {
        clearInterval(timer);
        resolve();
      } else if (child.exitCode !== null || child.signalCode !== null) {
        clearInterval(timer);
        reject(new Error("holder exited before it held the lock"));
      }
    }, 20);
  });
  held.catch(() => undefined); // a starter that is refused exits: callers that only read `out` need no handler
  return { child, out, held };
}

async function waitFor(what: string, ms: number, ok: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test(
  "a lock with this pid and host name but another pid namespace, refreshed by its holder, is refused",
  { timeout: 90_000 },
  () =>
    withDir(async (dir) => {
      const path = join(dir, "sdk.lock");
      await writeFile(
        path,
        `${JSON.stringify({ pid: process.pid, host: hostname(), ns: "pid:[4026539999]", nonce: "other-process" })}\n`,
      );
      // The holder lives in another namespace and keeps its lease fresh.
      const refresh = setInterval(() => {
        const now = new Date();
        void utimes(path, now, now);
      }, 1_000);
      try {
        await assert.rejects(acquireDataDirLock(dir, capture().log), StartupError);
      } finally {
        clearInterval(refresh);
      }
    }),
);

test("the lock file records a pid namespace id and a per-process nonce", () =>
  withDir(async (dir) => {
    const first = await acquireDataDirLock(dir, capture().log);
    let a: { ns?: unknown; nonce?: unknown };
    try {
      a = JSON.parse(await readFile(join(dir, "sdk.lock"), "utf8")) as { ns?: unknown; nonce?: unknown };
    } finally {
      await first.release();
    }
    const second = await acquireDataDirLock(dir, capture().log);
    try {
      const b = JSON.parse(await readFile(join(dir, "sdk.lock"), "utf8")) as { ns?: unknown; nonce?: unknown };
      assert.equal(typeof a.ns, "string");
      assert.notEqual(a.ns, "");
      assert.equal(typeof a.nonce, "string");
      assert.notEqual(a.nonce, "");
      assert.equal(a.ns, b.ns, "the namespace id is stable within one namespace");
    } finally {
      await second.release();
    }
  }));

test("the holder keeps refreshing its lease: a backdated lock file is fresh again within the refresh period", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    const { child, held } = spawnHolder(dir);
    try {
      await held;
      const old = new Date(Date.now() - 20_000);
      await utimes(path, old, old);
      await waitFor("the holder to refresh the lease", 12_000, async () => {
        const { mtimeMs } = await stat(path);
        return Date.now() - mtimeMs < 8_000;
      });
    } finally {
      child.kill("SIGKILL");
    }
  }));

test("a holder whose lock file was replaced by another process logs the loss as an error", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    const { child, out, held } = spawnHolder(dir);
    try {
      await held;
      await writeFile(path, `${JSON.stringify({ pid: 4242, host: "usurper", ns: "pid:[1]", nonce: "usurper" })}\n`);
      await waitFor("the holder to log the lost lease", 12_000, () => out.some((l) => l.includes('"level":"error"')));
      assert.match(await readFile(path, "utf8"), /usurper/, "the holder leaves the new owner's file alone");
    } finally {
      child.kill("SIGKILL");
    }
  }));

test("a holder whose lock file was replaced stops: the lease ends, the loss is an error and onLost runs", () =>
  withDir(async (dir) => {
    const { log, lines } = capture();
    let lost = 0;
    const lock = await acquireDataDirLock(dir, log, { leaseRefreshMs: 20 }, () => lost++);
    try {
      await writeFile(join(dir, "sdk.lock"), `${JSON.stringify({ pid: 4242, host: "usurper", ns: "pid:[1]", nonce: "usurper" })}\n`);
      await waitFor("onLost", 5_000, () => lost > 0);
      assert.equal(lost, 1);
      assert.ok(lines.some((l) => l.includes('"level":"error"') && l.includes("stopping every account")));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(lost, 1, "the lease stopped: the loss is told once");
    } finally {
      await lock.release();
    }
    assert.match(await readFile(join(dir, "sdk.lock"), "utf8"), /usurper/, "the new owner's file stays");
  }));

test("a lease refresh that hangs counts as a failure each period it is still running: the third stops the holder", () =>
  withDir(async (dir) => {
    const { log, lines } = capture();
    let lost = 0;
    let hang = false;
    const stalled = new Promise<void>(() => undefined);
    const lock = await acquireDataDirLock(
      dir,
      log,
      { leaseRefreshMs: 50, beforeRefresh: () => (hang ? stalled : Promise.resolve()) },
      () => lost++,
    );
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(lost, 0, "refreshes that finish keep the lock");
      hang = true;
      await waitFor("onLost", 5_000, () => lost > 0);
      assert.equal(lost, 1);
      assert.ok(lines.filter((l) => l.includes("has not finished in a refresh period")).length >= 2);
      assert.ok(lines.some((l) => l.includes("refresh has hung and its lease may lapse; stopping every account") && l.includes('"failures":"3"')));
    } finally {
      await lock.release();
    }
  }));

test("three failed lease refreshes in a row count as a lost lock; a refresh that succeeds in between resets the count", () =>
  withDir(async (dir) => {
    if (process.getuid?.() === 0) return; // root reads a file with no permissions: this case cannot be made here
    const { log, lines } = capture();
    let lost = 0;
    const path = join(dir, "sdk.lock");
    // A period long beside the poll below: the file is readable again well before the third refresh.
    const lock = await acquireDataDirLock(dir, log, { leaseRefreshMs: 300 }, () => lost++);
    try {
      await chmod(path, 0o000);
      await waitFor("two failed refreshes", 5_000, () => lines.filter((l) => l.includes("could not be refreshed")).length >= 2);
      await chmod(path, 0o644);
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(lost, 0, "two failures and a success: still held");
      await chmod(path, 0o000);
      await waitFor("onLost", 5_000, () => lost > 0);
      assert.ok(lines.some((l) => l.includes("its lease may lapse; stopping every account") && l.includes('"failures":"3"')));
    } finally {
      await chmod(path, 0o644);
      await lock.release();
    }
  }));

test("two real starters racing on one stale lock: exactly one starts", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    await writeFile(path, `${JSON.stringify({ pid: 1, host: "gone-container", ns: "pid:[1]", nonce: "dead" })}\n`);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    const starters = [spawnHolder(dir), spawnHolder(dir), spawnHolder(dir)];
    try {
      await new Promise((r) => setTimeout(r, 2_500));
      const winners = starters.filter((s) => s.out.includes("held"));
      // Where the pid cannot be judged (no /proc), a loser waits out the winner's fresh lease instead of refusing at once.
      const refused = starters.filter((s) =>
        procReadable() ? s.out.includes("refused") : !s.out.includes("held") && s.out.some((l) => l.includes("waitMs")),
      );
      assert.equal(winners.length, 1, `winners ${String(winners.length)}, refused ${String(refused.length)}`);
      assert.equal(refused.length, 2);
    } finally {
      for (const s of starters) s.child.kill("SIGKILL");
    }
  }));

function procReadable(): boolean {
  try {
    readlinkSync("/proc/self/ns/pid");
    return true;
  } catch {
    return false;
  }
}

test(
  "a restarted container takes over its dead holder's fresh lease from another pid namespace after one wait, logging it",
  { timeout: 90_000 },
  () =>
    withDir(async (dir) => {
      const path = join(dir, "sdk.lock");
      await writeFile(
        path,
        `${JSON.stringify({ pid: 1, host: hostname(), ns: "pid:[4026539999]", bootId: "boot-of-the-dead", nonce: "dead" })}\n`,
      );
      const { log, lines } = capture();
      const started = Date.now();
      const lock = await acquireDataDirLock(dir, log);
      try {
        const waited = Date.now() - started;
        assert.ok(waited >= 30_000, `took over after ${String(waited)} ms, without waiting out the lease`);
        assert.ok(
          lines.some((l) => l.includes('"level":"warn"') && l.includes("waiting") && l.includes("waitMs") && l.includes("35000")),
          `the wait is logged with its waitMs: ${lines.join("\n")}`,
        );
        assert.ok(!(await readFile(path, "utf8")).includes("boot-of-the-dead"), "the lock is now this process's");
      } finally {
        await lock.release();
      }
    }),
);

/** A lease written this long ago is still fresh when first judged and has lapsed after a short wait. */
const NEARLY_LAPSED_MS = 27_000;
const SHORT_WAIT_MS = 6_000;

async function writeNearlyLapsedLock(path: string, body: Record<string, unknown>): Promise<void> {
  await writeFile(path, `${JSON.stringify(body)}\n`);
  const at = new Date(Date.now() - NEARLY_LAPSED_MS);
  await utimes(path, at, at);
}

for (const [where, ns] of [
  ["the pid namespace is readable and the boot id is unreadable on both sides", "pid:[4026531836]"],
  ["no pid namespace and no boot id can be read on either side", "local"],
] as const) {
  test(`a crashed holder's fresh lease whose pid cannot be judged because ${where} is waited out once, logged, then taken over`, () =>
    withDir(async (dir) => {
      const path = join(dir, "sdk.lock");
      // The same host name and the same context as far as this process can tell: only the pid cannot be trusted.
      await writeNearlyLapsedLock(path, { pid: 2_147_483_646, host: hostname(), ns, nonce: "dead" });
      const { log, lines } = capture();
      const started = Date.now();
      const lock = await acquireDataDirLock(dir, log, { pidNamespace: () => ns, bootId: () => undefined, foreignLeaseWaitMs: SHORT_WAIT_MS });
      try {
        const waited = Date.now() - started;
        assert.ok(waited >= SHORT_WAIT_MS, `took over after ${String(waited)} ms, without waiting out the lease`);
        assert.ok(
          lines.some((l) => l.includes('"level":"warn"') && l.includes("waiting") && l.includes(`"waitMs":"${String(SHORT_WAIT_MS)}"`)),
          `the wait is logged with its waitMs: ${lines.join("\n")}`,
        );
        assert.ok(!(await readFile(path, "utf8")).includes('"dead"'), "the lock is now this process's");
      } finally {
        await lock.release();
      }
    }));
}

test("a crashed holder's fresh lease under another host name, as a recreated pod leaves it, is waited out once, logged, then taken over", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    await writeNearlyLapsedLock(path, { pid: 1, host: "pod-before-it-was-recreated", ns: "pid:[4026539999]", bootId: "boot-of-the-dead", nonce: "dead" });
    const { log, lines } = capture();
    const started = Date.now();
    const lock = await acquireDataDirLock(dir, log, { foreignLeaseWaitMs: SHORT_WAIT_MS });
    try {
      const waited = Date.now() - started;
      assert.ok(waited >= SHORT_WAIT_MS, `took over after ${String(waited)} ms, without waiting out the lease`);
      assert.ok(
        lines.some((l) => l.includes('"level":"warn"') && l.includes("waiting") && l.includes(`"waitMs":"${String(SHORT_WAIT_MS)}"`)),
        `the wait is logged with its waitMs: ${lines.join("\n")}`,
      );
      assert.ok(!(await readFile(path, "utf8")).includes('"dead"'), "the lock is now this process's");
    } finally {
      await lock.release();
    }
  }));

test(
  "a live holder whose lease is from another pid namespace and keeps refreshing is still refused, after the wait",
  { timeout: 90_000 },
  () =>
    withDir(async (dir) => {
      const path = join(dir, "sdk.lock");
      const { child, held } = spawnHolder(dir);
      try {
        await held;
        const body = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        // The real holder keeps refreshing under its nonce; to this starter it now looks like another namespace.
        await writeFile(path, `${JSON.stringify({ ...body, ns: "pid:[4026539999]", bootId: "other-boot" })}\n`);
        const started = Date.now();
        await assert.rejects(acquireDataDirLock(dir, capture().log), StartupError);
        const waited = Date.now() - started;
        assert.ok(waited >= 30_000, `refused after ${String(waited)} ms, without waiting out the lease`);
      } finally {
        child.kill("SIGKILL");
      }
    }),
);

test("a stale lock on this host name and namespace but another boot id is not trusted by its pid", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    const ns = procReadable() ? readlinkSync("/proc/self/ns/pid") : "local";
    // The parent process is alive in this namespace: a pid-trusting check would call this lock live.
    await writeFile(
      path,
      `${JSON.stringify({ pid: process.ppid, host: hostname(), ns, bootId: "boot-of-another-host", nonce: "foreign" })}\n`,
    );
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    const { log, lines } = capture();
    const lock = await acquireDataDirLock(dir, log);
    try {
      assert.ok(lines.some((l) => l.includes('"level":"warn"')), lines.join("\n"));
    } finally {
      await lock.release();
    }
  }));

test("with no readable /proc the pid is never trusted: a stale lock whose pid is alive is taken over", () =>
  withDir(async (dir) => {
    const path = join(dir, "sdk.lock");
    await writeFile(path, `${JSON.stringify({ pid: process.ppid, host: hostname(), ns: "local", nonce: "foreign" })}\n`);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    const lock = await acquireDataDirLock(dir, capture().log, { pidNamespace: () => "local", bootId: () => undefined });
    await lock.release();
  }));

test("a non-loopback, non-wildcard listenHost without a socket warns at start", () => {
  const { log, lines } = capture();
  startupChecks(config({ listenHost: "192.0.2.3" }, { allowNonLocal: true }), {}, "/nonexistent-data", log);
  assert.ok(
    lines.some((l) => l.includes('"level":"warn"') && l.includes("socketPath")),
    lines.join("\n"),
  );
});

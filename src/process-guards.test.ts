import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { Log } from "./log.js";
import { installProcessGuards } from "./process-guards.js";

const TOKEN = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1rSECRET"].join(".");

function rig() {
  const lines: string[] = [];
  const proc = new EventEmitter();
  const exits: number[] = [];
  const released: number[] = [];
  installProcessGuards(new Log((l) => lines.push(l)), {
    process: proc,
    exit: (code) => void exits.push(code),
    releaseLocks: () => void released.push(exits.length),
  });
  return { lines, proc, exits, released };
}

test("a rejection attributed to account A is logged with account A and the process keeps running", () => {
  const { lines, proc, exits } = rig();
  const error = Object.assign(new TypeError("boom"), { account: "A", code: "E_BOOM" });
  proc.emit("unhandledRejection", error, Promise.resolve());
  assert.equal(exits.length, 0);
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0] as string) as Record<string, unknown>;
  assert.equal(line.account, "A");
  assert.ok(JSON.stringify(line).includes("TypeError"));
  assert.ok(JSON.stringify(line).includes("E_BOOM"));
});

test("an unattributable rejection is logged and the process keeps running", () => {
  const { lines, proc, exits } = rig();
  proc.emit("unhandledRejection", new Error("x"), Promise.resolve());
  assert.equal(exits.length, 0);
  assert.equal(lines.length, 1);
});

test("an unhandled error's message and stack never reach a line", () => {
  const { lines, proc } = rig();
  const error = Object.assign(new Error(`token ${TOKEN}`), { account: "A", code: "E_X" });
  proc.emit("unhandledRejection", error, Promise.resolve());
  proc.emit("uncaughtException", error, "uncaughtException");
  const all = lines.join("\n");
  assert.ok(lines.length >= 2);
  assert.ok(!all.includes("eyJ"));
  assert.ok(!all.includes("token "));
  assert.ok(!all.includes("process-guards.test"), "no stack frames");
});

test("an uncaught exception is logged, releases the data directory lock, then exits with code 1", () => {
  const { lines, proc, exits, released } = rig();
  proc.emit("uncaughtException", new RangeError("bad"), "uncaughtException");
  assert.deepEqual(exits, [1]);
  assert.deepEqual(released, [0], "the lock is released before the exit");
  assert.ok(lines.join("").includes("RangeError"));
});

test("in a real process an uncaught exception exits 1 and a rejection leaves it alive", () => {
  const url = new URL("./process-guards.js", import.meta.url).href;
  const logUrl = new URL("./log.js", import.meta.url).href;
  const script = `
    const { installProcessGuards } = await import(${JSON.stringify(url)});
    const { Log } = await import(${JSON.stringify(logUrl)});
    installProcessGuards(new Log());
    Promise.reject(Object.assign(new Error("secret-message"), { account: "A" }));
    await new Promise((r) => setTimeout(r, 50));
    console.log("alive");
    setTimeout(() => { throw new Error("secret-message"); }, 10);
    await new Promise((r) => setTimeout(r, 500));
    console.log("not reached");
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.ok(run.stdout.includes("alive"));
  assert.ok(!run.stdout.includes("not reached"));
  assert.ok(!run.stdout.includes("secret-message"));
  assert.ok(!run.stderr.includes("secret-message"));
});

test("in a real process an uncaught exception removes the data directory lock it holds, so a restart need not wait", async () => {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-guard-"));
  try {
    const guards = new URL("./process-guards.js", import.meta.url).href;
    const checks = new URL("./startup-checks.js", import.meta.url).href;
    const logUrl = new URL("./log.js", import.meta.url).href;
    const script = `
      const { installProcessGuards } = await import(${JSON.stringify(guards)});
      const { acquireDataDirLock } = await import(${JSON.stringify(checks)});
      const { Log } = await import(${JSON.stringify(logUrl)});
      const log = new Log();
      installProcessGuards(log);
      await acquireDataDirLock(${JSON.stringify(dir)}, log);
      console.log("locked");
      setTimeout(() => { throw new Error("boom"); }, 10);
      await new Promise((r) => setTimeout(r, 500));
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.ok(run.stdout.includes("locked"));
    assert.equal(existsSync(join(dir, "sdk.lock")), false, "the lock is gone with the process");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

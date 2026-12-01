import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { proxyPinned, proxyPinPath, removeProxyPin, writeProxyPin } from "./proxy-pin.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "p2p-sdk-pin-"));
  try {
    await run(dir);
  } finally {
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
  }
}

test("the pin is written once, into a data directory not there yet, and removed", () =>
  withDir(async (dir) => {
    const dataDir = join(dir, "data");
    assert.equal(proxyPinned(dataDir), false);
    assert.equal(await writeProxyPin(dataDir), true);
    assert.equal(proxyPinned(dataDir), true);
    assert.equal(await writeProxyPin(dataDir), false, "a pin already there is left as it is");
    assert.ok((await readFile(proxyPinPath(dataDir), "utf8")).includes("delete this file"));
    await removeProxyPin(dataDir);
    assert.equal(proxyPinned(dataDir), false);
  }));

test("a pin that cannot be looked at counts as there", { skip: process.getuid?.() === 0 }, () =>
  withDir(async (dir) => {
    await chmod(dir, 0o000);
    assert.equal(proxyPinned(dir), true);
  }));

test("a data directory the pin makes is the owner's alone, and so is the pin", () =>
  withDir(async (dir) => {
    const dataDir = join(dir, "data");
    await writeProxyPin(dataDir);
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
    assert.equal((await stat(proxyPinPath(dataDir))).mode & 0o777, 0o600);
  }));

test("a pin left by a write cut short counts as there, and is synced rather than written again", () =>
  withDir(async (dir) => {
    await writeFile(proxyPinPath(dir), "");
    assert.equal(await writeProxyPin(dir), false);
    assert.equal(proxyPinned(dir), true);
  }));

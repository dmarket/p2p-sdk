import assert from "node:assert/strict";
import { test } from "node:test";

import { limitBytes, readMemoryLimit } from "./memory.js";

const MIB = 1024 * 1024;

test("a cgroup limit is read from either version", () => {
  assert.equal(limitBytes("536870912\n", null), 536_870_912);
  assert.equal(limitBytes("max\n", "1"), null);
  assert.equal(limitBytes(null, "805306368"), 805_306_368);
  assert.equal(limitBytes(null, "9223372036854771712"), null);
  assert.equal(limitBytes(null, null), null);
  assert.equal(limitBytes("", "1"), null, "an empty memory.max is not a limit of 0");
});

/** Readers over a fixed map of paths; `totalmem` stands for the machine's memory. */
function readers(files: Record<string, string>, totalmem: number | null) {
  return {
    readText: (path: string) => Promise.resolve(files[path] ?? null),
    totalMemory: () => totalmem,
  };
}

test("readMemoryLimit prefers cgroup v2, then v1, then the machine's memory, then none", async () => {
  const machine = 32 * 1024 * MIB;
  assert.equal(
    await readMemoryLimit(
      readers({ "/sys/fs/cgroup/memory.max": "536870912\n", "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1\n" }, machine),
    ),
    536_870_912,
    "v2",
  );
  assert.equal(
    await readMemoryLimit(readers({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "805306368\n" }, machine)),
    805_306_368,
    "v1",
  );
  assert.equal(await readMemoryLimit(readers({}, machine)), machine, "machine memory with no cgroup file");
  assert.equal(
    await readMemoryLimit(readers({ "/sys/fs/cgroup/memory.max": "max\n" }, machine)),
    machine,
    "v2 max falls through to machine memory",
  );
  assert.equal(
    await readMemoryLimit(
      readers({ "/sys/fs/cgroup/memory.max": "max\n", "/sys/fs/cgroup/memory/memory.limit_in_bytes": "805306368\n" }, machine),
    ),
    805_306_368,
    "v2 max falls through to v1",
  );
  assert.equal(
    await readMemoryLimit(readers({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n" }, machine)),
    machine,
    "a v1 sentinel is no limit",
  );
  assert.equal(await readMemoryLimit(readers({}, null)), null, "nothing readable");
});

import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { join } from "node:path";

/** A cgroup v1 limit at or above this is "no limit" (the kernel writes a page-rounded `LONG_MAX`). */
const V1_UNLIMITED = 2 ** 62;

/**
 * The memory limit in bytes, from the text of cgroup v2's `memory.max` or, without it, v1's `memory.limit_in_bytes`.
 * `null` when neither names a limit.
 */
export function limitBytes(v2MemoryMax: string | null, v1LimitInBytes: string | null): number | null {
  if (v2MemoryMax !== null) {
    const text = v2MemoryMax.trim();
    return text === "max" ? null : bytes(text);
  }
  const v1 = v1LimitInBytes === null ? null : bytes(v1LimitInBytes.trim());
  return v1 !== null && v1 < V1_UNLIMITED ? v1 : null;
}

/** What `readMemoryLimit` reads through: the text of a file, and the machine's memory. */
export interface MemoryLimitReaders {
  readText(path: string): Promise<string | null>;
  totalMemory(): number | null;
}

const defaultReaders: MemoryLimitReaders = {
  readText,
  totalMemory: () => {
    const total = totalmem();
    return total > 0 ? total : null;
  },
};

/**
 * The memory this process may use, in bytes: the container's limit (cgroup v2, then v1) if one is set, else the
 * machine's memory. A v2 `max` or a v1 sentinel is no limit and falls through. `null` only when nothing can be read.
 */
export async function readMemoryLimit(readers: MemoryLimitReaders = defaultReaders): Promise<number | null> {
  const root = "/sys/fs/cgroup";
  const v2 = limitBytes(await readers.readText(join(root, "memory.max")), null);
  if (v2 !== null) return v2;
  const v1 = limitBytes(null, await readers.readText(join(root, "memory", "memory.limit_in_bytes")));
  if (v1 !== null) return v1;
  return readers.totalMemory();
}

/** This process's resident memory, in bytes. */
export function residentBytes(): number {
  return process.memoryUsage.rss();
}

function bytes(text: string): number | null {
  return /^\d+$/.test(text) ? Number(text) : null;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

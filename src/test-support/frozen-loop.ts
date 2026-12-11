import { writeSync } from "node:fs";
import { after, beforeEach } from "node:test";
import { Worker } from "node:worker_threads";

/**
 * Ends the test process when its event loop stops turning for `limitMs`, naming the test that was running, or when it
 * is still running `limitMs` after its last test.
 *
 * A wait that never ends can spin on promises that are already settled: no timer of the test runs any more, so a test
 * timeout never fires and the run hangs. A thread of its own watches a beat the event loop keeps, and kills the process
 * once the beat stops. A wait that never ends on a timer or a socket fails its test at the test's timeout, and then
 * keeps the process alive: it is ended once every test is over. Either way the run fails after a bounded wait.
 */
export function failOnFrozenLoop(limitMs = 10_000): void {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const name = new Uint8Array(new SharedArrayBuffer(512));
  setInterval(() => Atomics.add(beat, 0, 1), 50).unref();
  beforeEach((t) => {
    const bytes = new TextEncoder().encode(t.name).subarray(0, name.length - 1);
    name.fill(0);
    name.set(bytes);
  });
  const watcher = new Worker(
    `
    const { writeSync } = require("node:fs");
    const { workerData } = require("node:worker_threads");
    const { beat, name, limitMs } = workerData;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    let last = Atomics.load(beat, 0);
    let since = Date.now();
    for (;;) {
      Atomics.wait(pause, 0, 0, 200);
      const now = Atomics.load(beat, 0);
      if (now !== last) {
        last = now;
        since = Date.now();
      } else if (Date.now() - since > limitMs) {
        const end = name.indexOf(0);
        const test = new TextDecoder().decode(name.slice(0, end < 0 ? name.length : end));
        writeSync(2, "the event loop froze for over " + limitMs + " ms in: " + test + "\\n");
        process.kill(process.pid, "SIGKILL");
      }
    }
    `,
    { eval: true, workerData: { beat, name, limitMs } },
  );
  watcher.unref();
  after(() => {
    setTimeout(() => {
      writeSync(2, `the test process was still running ${String(limitMs)} ms after its last test: a wait never ended\n`);
      process.exit(1);
    }, limitMs).unref();
  });
}

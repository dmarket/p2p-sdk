import type { EventEmitter } from "node:events";

import type { Log } from "./log.js";
import { releaseHeldLocksSync } from "./startup-checks.js";

export interface ProcessGuardOptions {
  /** The process whose events are guarded; this one by default. */
  readonly process?: Pick<EventEmitter, "on">;
  /** Ends the process; `process.exit` by default. */
  readonly exit?: (code: number) => void;
  /** Removes the data directory lock this process holds, synchronously; `releaseHeldLocksSync` by default. */
  readonly releaseLocks?: () => void;
}

const UNHANDLED = "UNHANDLED_REJECTION";

/**
 * The process's last line of defence. An unhandled rejection is logged and the process keeps running: with its account
 * when the error carries one (`account`), without otherwise. An uncaught exception is a defect outside account
 * isolation: logged, the data directory lock this process holds removed (so the restart does not wait out its lease),
 * then exit code 1, so Liveness fails and the container restarts.
 *
 * A line names the error's class and `code` only, never its message or stack: either may hold a secret.
 */
export function installProcessGuards(log: Log, options: ProcessGuardOptions = {}): void {
  const target = options.process ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const releaseLocks = options.releaseLocks ?? releaseHeldLocksSync;
  target.on("unhandledRejection", (reason: unknown) => {
    const { errorClass, errorCode } = describe(reason);
    const account = attribution(reason);
    if (account === null) {
      log.error("unhandled rejection", { errorClass, errorCode });
    } else {
      log.accountError(account, errorCode ?? UNHANDLED, "unhandled rejection", { errorClass, errorCode });
    }
  });
  target.on("uncaughtException", (error: unknown) => {
    log.error("uncaught exception", describe(error));
    try {
      releaseLocks();
    } catch {
      // The exit goes ahead: a lock left behind is waited out by the restart, as before.
    }
    exit(1);
  });
}

/** The error's class and code, the only two things of it a line may carry. */
function describe(error: unknown): { errorClass: string; errorCode: string | null } {
  if (typeof error !== "object" || error === null) return { errorClass: typeof error, errorCode: null };
  const name: unknown = (error as { name?: unknown }).name;
  const code: unknown = (error as { code?: unknown }).code;
  return {
    errorClass: typeof name === "string" ? name : "Object",
    errorCode: typeof code === "string" || typeof code === "number" ? String(code) : null,
  };
}

/** The Account id a rejected error is tagged with, or `null`. */
function attribution(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const account: unknown = (error as { account?: unknown }).account;
  return typeof account === "string" && account !== "" ? account : null;
}

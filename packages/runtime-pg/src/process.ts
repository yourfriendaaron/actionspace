/**
 * The process wrapper every entry point runs under (`OBS-05c`, `OBS-05d`, `OBS-05e`): a boot
 * or migration failure, a crash, and the exit each leave one line.
 *
 * It observes and never changes how the process ends: `uncaughtExceptionMonitor`
 * cannot prevent the crash (unhandled rejections arrive with
 * `origin: "unhandledRejection"`), a signal is re-raised unless the app handles
 * it, and a failed `main` sets `exitCode = 1` rather than calling `exit()`, so
 * pending writes flush.
 */

import { errorLogFields } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";

export const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const;

type StopSignal = (typeof STOP_SIGNALS)[number];

/** The slice of `process` this wrapper touches, so a test passes its own. */
export interface ProcessLike {
  on(event: "uncaughtExceptionMonitor", listener: (err: unknown, origin: string) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  once(event: StopSignal, listener: (signal: StopSignal) => void): unknown;
  listenerCount(event: StopSignal): number;
  kill(pid: number, signal: StopSignal): unknown;
  readonly pid: number;
  exitCode?: number | string | null | undefined;
}

export interface RunMainOptions {
  logger: Logger;
  /** The event a rejected `main` logs: `boot_failed` (default) or `migrate_failed`. */
  event?: "boot_failed" | "migrate_failed";
  process?: ProcessLike;
}

/** A rejection of `main` is logged, redacted (`ERR-09`), and becomes `exitCode = 1`, never a rethrow. */
export async function runMain(main: () => Promise<void>, options: RunMainOptions): Promise<void> {
  const proc: ProcessLike = options.process ?? (process as unknown as ProcessLike);
  const { logger } = options;

  proc.on("uncaughtExceptionMonitor", (err, origin) => {
    logger.internal("process_crash", { origin, ...errorLogFields(err) });
  });
  proc.on("exit", (code) => {
    logger.internal("process_exit", { code });
  });
  for (const signal of STOP_SIGNALS) {
    proc.once(signal, () => {
      logger.internal("process_exit", { signal });
      // Another listener is the app's graceful shutdown; it owns the exit.
      if (proc.listenerCount(signal) === 0) proc.kill(proc.pid, signal);
    });
  }

  try {
    await main();
  } catch (err) {
    logger.internal(options.event ?? "boot_failed", errorLogFields(err));
    proc.exitCode = 1;
  }
}

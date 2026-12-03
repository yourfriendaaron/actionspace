/** `runMain`: each failure leaves one line and none changes how the process ends (`OBS-05c`, `OBS-05d`, `OBS-05e`). */
import { describe, expect, it } from "vitest";
import { captureLogger } from "../../capability/src/testing.js";
import { runMain } from "../src/process.js";
import type { ProcessLike } from "../src/process.js";

const CANARY = "postgres://app:canary-secret-9f2@db:5432/crm";

function fakeProcess() {
  const listeners = new Map<string, Array<(...args: never[]) => void>>();
  const killed: string[] = [];
  const proc: ProcessLike & { emit(event: string, ...args: unknown[]): void } = {
    pid: 4242,
    exitCode: undefined,
    on(event: string, listener: (...args: never[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return proc;
    },
    once(event: string, listener: (...args: never[]) => void) {
      const wrapped = (...args: never[]) => {
        listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== wrapped));
        listener(...args);
      };
      listeners.set(event, [...(listeners.get(event) ?? []), wrapped]);
      return proc;
    },
    listenerCount(event: string) {
      return (listeners.get(event) ?? []).length;
    },
    kill(_pid: number, signal: string) {
      killed.push(signal);
      return true;
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...(args as never[]));
    },
  } as ProcessLike & { emit(event: string, ...args: unknown[]): void };
  return { proc, killed, listeners };
}

describe("runMain", () => {
  it("logs a rejected main as boot_failed, redacted, and sets exitCode 1 without rethrowing", async () => {
    const log = captureLogger();
    const { proc } = fakeProcess();
    await runMain(async () => Promise.reject(new Error(`cannot connect ${CANARY}`)), {
      logger: log,
      process: proc,
    });
    const line = log.expectEvent("boot_failed", { error_name: "Error" });
    expect(line.level).toBe("error");
    expect(proc.exitCode).toBe(1);
    expect(JSON.stringify(log.lines)).not.toContain("canary-secret-9f2");
  });

  it("logs a failed migration under its own event", async () => {
    const log = captureLogger();
    const { proc } = fakeProcess();
    await runMain(async () => Promise.reject(new Error("checksum mismatch")), {
      logger: log,
      process: proc,
      event: "migrate_failed",
    });
    log.expectEvent("migrate_failed", { error_message: "checksum mismatch" });
    expect(log.events("boot_failed")).toEqual([]);
  });

  it("leaves a clean main alone", async () => {
    const log = captureLogger();
    const { proc } = fakeProcess();
    await runMain(async () => undefined, { logger: log, process: proc });
    expect(log.lines).toEqual([]);
    expect(proc.exitCode).toBeUndefined();
  });

  it("observes an uncaught exception or unhandled rejection through the monitor", async () => {
    const log = captureLogger();
    const { proc } = fakeProcess();
    await runMain(async () => undefined, { logger: log, process: proc });
    proc.emit("uncaughtExceptionMonitor", new TypeError("x is undefined"), "uncaughtException");
    proc.emit("uncaughtExceptionMonitor", new Error("nobody awaited"), "unhandledRejection");
    expect(log.events("process_crash").map((l) => l.fields)).toEqual([
      { origin: "uncaughtException", error_name: "TypeError", error_message: "x is undefined" },
      { origin: "unhandledRejection", error_name: "Error", error_message: "nobody awaited" },
    ]);
    // Observed only: the monitor sets no exit code and kills nothing.
    expect(proc.exitCode).toBeUndefined();
  });

  it("logs the exit code", async () => {
    const log = captureLogger();
    const { proc } = fakeProcess();
    await runMain(async () => undefined, { logger: log, process: proc });
    proc.emit("exit", 0);
    log.expectEvent("process_exit", { code: 0 });
  });

  it.each([
    ["re-raises it when the app has no handler of its own", false, ["SIGTERM"]],
    ["leaves the exit to the app's own signal handler when there is one", true, []],
  ])("logs a stop signal and %s", async (_label, ownHandler, raised) => {
    const log = captureLogger();
    const { proc, killed } = fakeProcess();
    await runMain(
      async () => {
        if (ownHandler) proc.once("SIGTERM", () => undefined);
      },
      { logger: log, process: proc },
    );
    proc.emit("SIGTERM", "SIGTERM");
    log.expectEvent("process_exit", { signal: "SIGTERM" });
    expect(killed).toEqual(raised);
  });
});

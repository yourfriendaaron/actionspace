/* eslint-disable actionspace/no-raw-env -- the stack process inherits the run's environment, LIVE_DB_* included, as Playwright's webServer did */
/**
 * Each spec file's own fixture stack (`start.ts`), started before its first
 * journey and stopped after its last. A file is one serial group of journeys
 * over one stack, and the groups run in parallel workers
 * (`playwright.config.ts`), so each stack listens on its worker's own port
 * block (`constants.ts`) on its own isolated database, and no group reads
 * another's state.
 *
 * It does what Playwright's `webServer` did for the single stack: starts
 * `node dist/server/journeys/start.js` in the package, waits up to 180 s for
 * its health listener, prints its output prefixed, and stops it with SIGTERM,
 * which `start.ts` answers by closing the stack and removing its temporary
 * directories, killing it only after 30 s.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "@playwright/test";
import { HEALTH_PORT, JOURNEY_PORT_BASE } from "./constants.js";

const START_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 30_000;

/** Prints each line of a stream with the worker's prefix, as `webServer` printed its own. */
function relay(stream: NodeJS.ReadableStream | null, prefix: string): void {
  let partial = "";
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) process.stderr.write(`${prefix} ${line}\n`);
  });
  stream?.on("end", () => {
    if (partial !== "") process.stderr.write(`${prefix} ${partial}\n`);
  });
}

async function healthy(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(HEALTH_PORT)}/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitHealthy(child: ChildProcess): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`the fixture stack exited before it was healthy (${String(child.exitCode ?? child.signalCode)})`);
    }
    if (await healthy()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the fixture stack was not healthy on port ${String(HEALTH_PORT)} within ${String(START_TIMEOUT_MS / 1000)} s`);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), STOP_TIMEOUT_MS);
  });
  if ((await Promise.race([exited, late])) === "late") {
    child.kill("SIGKILL");
    await exited;
  }
  clearTimeout(timer);
}

/** Starts this file's stack before its first journey and stops it after its last. */
export function useStack(): void {
  let child: ChildProcess | undefined;
  test.beforeAll(async () => {
    test.setTimeout(START_TIMEOUT_MS + 10_000);
    // The package directory: the spec files' directory's parent, where `webServer` ran.
    const cwd = dirname(test.info().project.testDir);
    if (await healthy()) throw new Error(`port ${String(HEALTH_PORT)} already answers: another fixture stack holds this worker's ports`);
    child = spawn(process.execPath, [join("dist", "server", "journeys", "start.js")], {
      cwd,
      env: { ...process.env, JOURNEY_PORT_BASE: String(JOURNEY_PORT_BASE) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const prefix = `[stack ${String(JOURNEY_PORT_BASE)}]`;
    relay(child.stdout, prefix);
    relay(child.stderr, prefix);
    await waitHealthy(child);
  });
  test.afterAll(async () => {
    test.setTimeout(STOP_TIMEOUT_MS + 10_000);
    if (child !== undefined) await stop(child);
    child = undefined;
  });
}

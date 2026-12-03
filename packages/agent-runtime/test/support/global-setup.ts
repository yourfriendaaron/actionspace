/**
 * The engine project's global setup: no Temporal server a test run started
 * outlives the run. The SDK's core spawns each test server and dev server as
 * a child of the test process, which an env's `teardown()` stops; a test
 * process that dies first (a crash, a timeout, a killed run) leaves its
 * server orphaned. So every server binary under `TEST_SERVER_DIR` inherits
 * the run's marker, which the project's `env` sets in each test process
 * (`vitest.config.ts`), and:
 *
 * - at setup, a marked server whose parent carries no marker (its test
 *   process is gone) is an earlier run's orphan, and is killed;
 * - at teardown, every server carrying this run's marker is killed.
 *
 * Reads `/proc`, so it does nothing where there is none.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import type { TestProject } from "vitest/node";
import { TEST_SERVER_DIR } from "./server-dir.js";

const MARKER = "AGENT_RUNTIME_TEST_RUN";
const SERVER_DIR = `${TEST_SERVER_DIR}/`;

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    // Ended between listing and reading, or not ours to read (the user's
    // service manager an orphan is reparented to): no marker either way.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH" || code === "EACCES") return undefined;
    throw err;
  }
}

function marker(pid: number): string | undefined {
  const environ = read(`/proc/${String(pid)}/environ`);
  return environ
    ?.split("\0")
    .find((entry) => entry.startsWith(`${MARKER}=`))
    ?.slice(MARKER.length + 1);
}

function parent(pid: number): number | undefined {
  const stat = read(`/proc/${String(pid)}/stat`);
  // Field 4, after the command name in parentheses, which may hold spaces.
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields === undefined ? undefined : Number(fields[1]);
}

/** Temporal servers started from this repository's cache, with the run that started each. */
function servers(): { pid: number; run: string; parentRun: string | undefined }[] {
  if (!existsSync("/proc")) return [];
  const found = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    const executable = read(`/proc/${entry}/cmdline`)?.split("\0")[0];
    if (executable === undefined || !executable.startsWith(SERVER_DIR)) continue;
    const run = marker(pid);
    if (run === undefined) continue;
    const ppid = parent(pid);
    found.push({ pid, run, parentRun: ppid === undefined ? undefined : marker(ppid) });
  }
  return found;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    // Gone already.
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

export default function setup(project: TestProject): () => void {
  const run = project.config.env[MARKER];
  if (run === undefined) throw new Error(`The engine project sets ${MARKER} in its env (vitest.config.ts).`);
  for (const server of servers()) if (server.parentRun === undefined) kill(server.pid);
  return () => {
    for (const server of servers()) if (server.run === run) kill(server.pid);
  };
}

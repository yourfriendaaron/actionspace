/**
 * The time-skipping test server and workers for the agent-task tests. The
 * server is a binary the SDK downloads once into `TEST_SERVER_DIR`; time skips while a test awaits
 * a result or calls `env.sleep`, and skipping is global to one server, so
 * the tests in a file run one at a time. Workers here cache no workflow, so
 * every workflow task replays from history, as after a crash.
 */
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IllegalStateError } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { DefaultLogger, Runtime, Worker, bundleWorkflowCode } from "@temporalio/worker";
import type { WorkflowBundle } from "@temporalio/worker";
import { startTestServer } from "../../src/test-server.js";
import { TEST_SERVER_DIR } from "./server-dir.js";

export { TEST_SERVER_DIR };

export const WORKFLOWS = fileURLToPath(new URL("../../src/workflows.ts", import.meta.url));
export const fixturePath = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

/** Recorded in every history: a fixed name, never the default process id and host name. */
export const IDENTITY = "agent-runtime-test";

// Errors only: an activity a test fails on purpose logs a warning at every retry.
const quiet = new DefaultLogger("ERROR");

/** The runtime logs errors only; one runtime per process, so a second install is a no-op. */
export function installQuietRuntime(): void {
  try {
    Runtime.install({ logger: quiet, telemetryOptions: { logging: { filter: { core: "ERROR", other: "ERROR" }, forward: {} } } });
  } catch (err) {
    // Installed already by an earlier file in this worker: one runtime per process.
    if (!(err instanceof IllegalStateError)) throw err;
  }
}

export async function timeSkippingEnvironment(): Promise<TestWorkflowEnvironment> {
  installQuietRuntime();
  mkdirSync(TEST_SERVER_DIR, { recursive: true });
  return startTestServer(() =>
    TestWorkflowEnvironment.createTimeSkipping({
      server: { executable: { type: "cached-download", downloadDir: TEST_SERVER_DIR, ttl: "3650 days" } },
      client: { identity: IDENTITY },
    }),
  );
}

/**
 * A real Temporal dev server (the `temporal` CLI's `server start-dev`, kept
 * beside the test server binary): real time, real sticky queues. For the one
 * test the time-skipping server cannot answer.
 */
export async function devServerEnvironment(): Promise<TestWorkflowEnvironment> {
  installQuietRuntime();
  mkdirSync(TEST_SERVER_DIR, { recursive: true });
  return startTestServer(() =>
    TestWorkflowEnvironment.createLocal({
      server: { executable: { type: "cached-download", downloadDir: TEST_SERVER_DIR, ttl: "3650 days" }, ui: false },
      client: { identity: IDENTITY },
    }),
  );
}

export function bundle(workflowsPath: string): Promise<WorkflowBundle> {
  return bundleWorkflowCode({ workflowsPath, logger: quiet });
}

let queues = 0;

/** A task queue of its own per test, so one test's worker never takes another's task. */
export function freshQueue(): string {
  queues += 1;
  return `agent-tasks-test-${String(process.pid)}-${String(queues)}`;
}

/** Runs a worker until `stop()`; it caches no workflow. */
export async function startWorker(args: {
  env: TestWorkflowEnvironment;
  taskQueue: string;
  workflowBundle: WorkflowBundle;
  activities: object;
}): Promise<{ stop: () => Promise<void> }> {
  const worker = await Worker.create({
    connection: args.env.nativeConnection,
    taskQueue: args.taskQueue,
    workflowBundle: args.workflowBundle,
    activities: args.activities,
    maxCachedWorkflows: 0,
    identity: IDENTITY,
  });
  const running = worker.run();
  return {
    stop: async () => {
      worker.shutdown();
      await running;
    },
  };
}

/**
 * Every payload of a fetched history decoded to text, so a test can say a
 * string appears nowhere in it: `historyToJSON` writes payloads base64, where
 * a plain search finds nothing.
 */
export function historyText(history: unknown): string {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (value instanceof Uint8Array) {
      found.push(new TextDecoder().decode(value));
      return;
    }
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(history);
  return found.join("\n");
}

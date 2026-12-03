/**
 * The agent-task worker an app runs beside its serverless surfaces (as-fsy
 * "Durability", `ARCH-21c`): a long-lived process of the app's worker
 * deployment, polling the app's task queue. Its workflows hold no compute
 * while they wait; its activities reach the app's database, the kernel and
 * the model.
 *
 * The production options keep workflows cached and set a short sticky
 * schedule-to-start timeout, so a task whose cached worker died moves to
 * another worker within seconds rather than waiting on the dead one's queue
 * (spec "Unknowns: Temporal self-hosting"). Tests run workers with
 * `maxCachedWorkflows: 0`.
 */
import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";
import type { NativeConnection, WorkerOptions } from "@temporalio/worker";
import type { AgentTaskActivities } from "./activities.js";
import { AGENT_RUNTIME_NAMES } from "./names.js";

/** How long a workflow task waits on a cached worker's sticky queue before any worker takes it. */
export const AGENT_WORKER_STICKY_TIMEOUT = "3 seconds";

/** The workflow module this package ships, for `workflowsPath`. */
export const AGENT_TASK_WORKFLOWS_PATH: string = fileURLToPath(new URL("./workflows.js", import.meta.url));

export interface AgentWorkerArgs {
  readonly connection: NativeConnection;
  readonly activities: AgentTaskActivities;
  readonly namespace?: string;
  readonly taskQueue?: string;
  /** An app that extends the loop names its own workflow module. Default `AGENT_TASK_WORKFLOWS_PATH`. */
  readonly workflowsPath?: string;
}

export function agentWorkerOptions(args: AgentWorkerArgs): WorkerOptions {
  return {
    connection: args.connection,
    ...(args.namespace === undefined ? {} : { namespace: args.namespace }),
    taskQueue: args.taskQueue ?? AGENT_RUNTIME_NAMES.task_queue,
    workflowsPath: args.workflowsPath ?? AGENT_TASK_WORKFLOWS_PATH,
    activities: args.activities,
    stickyQueueScheduleToStartTimeout: AGENT_WORKER_STICKY_TIMEOUT,
  };
}

export function createAgentWorker(args: AgentWorkerArgs): Promise<Worker> {
  return Worker.create(agentWorkerOptions(args));
}

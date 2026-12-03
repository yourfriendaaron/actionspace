/**
 * Worker-task limits and the started worker's shape (`IDN-14e`), with no
 * import, so the workflow bundle reads them. The kernel holds the same
 * numbers (`WORKER_ENVELOPE_LIMITS` in `@yourfriendaaron/capability`); a test
 * keeps them equal.
 */
import type { DeclaredReadSet } from "@yourfriendaaron/capability";

/** A worker never starts a task. */
export const WORKER_TASK_MAX_DEPTH = 1;
/** The most worker tasks one orchestrator starts. */
export const WORKER_TASK_MAX_FANOUT = 10;

/** What `start_worker_task` answers: the worker's task id and its envelope, which the workflow starts it under. */
export interface StartedWorker {
  readonly worker_task_id: string;
  readonly envelope_id: string;
  readonly capabilities: readonly string[];
  readonly read_set: DeclaredReadSet;
  /** Seconds since the epoch. */
  readonly exp: number;
}

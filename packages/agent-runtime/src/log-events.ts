/**
 * The agent runtime's log events (`OBS-02`): an app that runs agent tasks
 * merges them into its catalog (`mergeLogEvents`). Fields are identifiers,
 * counts and closed reasons (`OBS-09`); a tool name rides a line only when it
 * has `MCP-02`'s shape, because it is model output (`MCP-26`).
 */
import type { LogEventCatalog } from "@yourfriendaaron/capability";

const TASK = ["task_id", "agent_sub", "authority_mode"] as const;

export const AGENT_RUNTIME_LOG_EVENTS = {
  // Triggers and their drain (`ARCH-22`, `ARCH-24`).
  agent_trigger_recorded: { level: "info", fields: ["trigger_id", "kind", "agent_sub"] },
  agent_trigger_duplicate: { level: "debug", fields: ["trigger_id", "kind", "agent_sub"] },
  agent_trigger_dispatched: { level: "info", fields: ["trigger_id", "task_id", "outcome"] },
  agent_trigger_ignored: { level: "info", fields: ["trigger_id"] },
  /** The engine could not be reached: the trigger stays recorded and the run stops. */
  agent_trigger_deferred: { level: "warn", fields: ["trigger_id", "task_id"] },
  agent_trigger_failed: { level: "error", fields: ["trigger_id", "task_id"] },
  agent_trigger_drain_finished: { level: "info" },
  /** A due timer's trigger could not be recorded or the timer marked fired: it stays armed and the pass takes the next. */
  agent_timer_fire_failed: { level: "warn", fields: ["agent_sub", "resource_type", "record_id", "field", "error_name"] },
  /**
   * The timer's trigger dedupe key would pass the trigger table's bound, so
   * it is disarmed and never arms: its record id or field is too long.
   */
  agent_timer_arm_refused: { level: "error", fields: ["agent_sub", "resource_type", "record_id", "field"] },

  // The agent task.
  agent_task_started: { level: "info", fields: TASK },
  /** `SEC-31b`: the harness's profile exceeds the definition's, so the task did not start. A deploy needs a person. */
  agent_task_profile_refused: { level: "error", fields: TASK },
  agent_task_ended: { level: "info", fields: [...TASK, "outcome", "reason"] },
  agent_task_handoff_posted: { level: "info", fields: [...TASK, "inbox_item_id"] },
  /**
   * The kernel refused the handoff for good, holding neither the requester nor
   * a sponsor: the task ends with its row handed off and no inbox item, and
   * this line is the alert.
   */
  agent_task_handoff_refused: { level: "error", fields: [...TASK, "error_code"] },
  agent_task_envelope_revoked: { level: "info", fields: [...TASK, "by_sub"] },

  // A round of the harness.
  agent_model_call_failed: { level: "warn" },
  /** The model's reply was outside the closed shape (`SEC-08`). */
  agent_model_output_refused: { level: "warn" },
  agent_envelope_inactive: { level: "warn", fields: TASK },
  agent_paused_stop: { level: "warn", fields: TASK },

  // An act.
  /** `MCP-26`: `reason` is `unregistered` or `unoffered`; `tool` only when it has `MCP-02`'s shape. */
  agent_tool_refused: { level: "warn", fields: ["turn_id", "reason", "tool"], numbers: ["round"] },
  agent_act_refused: { level: "info", fields: ["task_id", "operation_id"] },
  /** An act threw something it retries; after its last attempt the task hands off `act_failed`. */
  agent_act_retry: { level: "warn", fields: [...TASK, "operation_id", "error_name"] },
  /** A round's reported spend was in another currency or had no amount, so it settled nothing. */
  agent_model_spend_unsettled: { level: "warn", fields: ["run_id"] },

  // The agent sandbox (`SEC-31a`).
  /**
   * A run tried a host outside its declared egress and was refused. The host
   * is the code's own text, so it never rides the line; `refusals` counts them.
   */
  agent_sandbox_egress_refused: { level: "warn" },
  /** Another task holds the act's target (`CAP-32`): refused `409 conflict`, and this task hands off. */
  agent_lease_refused: { level: "warn", fields: [...TASK, "operation_id", "resource_type"] },

  // Worker tasks (`IDN-14e`).
  agent_worker_task_started: { level: "info", fields: [...TASK, "worker_task_id"] },
  /** An orchestrator ended before a worker's end came back: the worker's row is stopped and its leases released with it. */
  agent_worker_task_ended: { level: "info", fields: [...TASK, "worker_task_id"] },
  /**
   * The activities were composed without the lease store while the act
   * surface offers a capability with `resource_id_path` (`CAP-32`): no task's
   * end releases a lease the pipeline took. A composition fault to fix.
   */
  agent_task_leases_unwired: { level: "error", fields: ["capabilities"] },
} as const satisfies LogEventCatalog;

/**
 * Every name this package puts on the wire or in the registry. Capability and
 * scope names wait on the director (ask list: new scope or capability names),
 * so each is a placeholder here and nowhere else. The workflow, signal and
 * activity names are part of every recorded history: renaming one strands the
 * agent tasks in flight, so a rename is a versioned change, never an edit.
 */
export const AGENT_RUNTIME_NAMES = {
  /** The task queue an app's agent-task worker polls. */
  task_queue: "agent-tasks",
  /** The workflow type of one agent task. */
  workflow: "agentTask",
  /** A trigger delivered to a running agent task, or the one it starts with. */
  signal_trigger: "trigger",
  /** A person ends the agent task. */
  signal_stop: "stop",
  /** A person takes the agent task over: the envelope is revoked and a handoff recorded. */
  signal_take_over: "take_over",
  /** The mention trigger capability (placeholder). */
  mention_trigger_capability: "record_agent_mention",
  /** Its scope's action, `<app>:<action>` (placeholder). */
  mention_trigger_scope_action: "agent_mentions.create",
  /** Its resource type's resource, `<app>.<resource>` (placeholder). */
  mention_trigger_resource: "agent_mention",
  /** Approved: the reconciliation drain's capability, on the app's tick (`CONN-19`). */
  reconcile_effect_capability: "reconcile_effect",
  /** Approved: its scope's action, `<app>:effects.reconcile`. */
  reconcile_effect_scope_action: "effects.reconcile",
  /** Its resource type's resource, `<app>.<resource>` (placeholder). */
  reconcile_effect_resource: "held_effect",
  /** An orchestrator starts a worker task (approved, `IDN-14e`). */
  worker_task_capability: "start_worker_task",
  /** Its scope's action, `<app>:agent_tasks.delegate` (approved). */
  worker_task_scope_action: "agent_tasks.delegate",
  /** Its resource type's resource, `<app>.<resource>`. */
  worker_task_resource: "agent_task",
  /** Approved: the live view of one agent task, read by its requester, sponsor and maintainer. */
  read_agent_task_capability: "read_agent_task",
  /** Approved: its scope's action, `<app>:agent_tasks.read`; its resource is `worker_task_resource`. */
  read_agent_task_scope_action: "agent_tasks.read",
  /** Approved: the trigger kind an armed timer starts a task with, and the app table holding armed timers. */
  timer_trigger_kind: "timer",
  timer_table: "agent_timer",
} as const;

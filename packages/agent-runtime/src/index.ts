/**
 * `@yourfriendaaron/agent-runtime`: cloud agents' durable agent tasks (as-fsy
 * slice 1). Triggers and their drain, the agent-task activities and worker,
 * the harness interface and the native harness, and the GenAI spans. The
 * workflow itself is the `./workflows` entry, which a worker bundles; test
 * stand-ins are `./testing`.
 */
export { AGENT_RUNTIME_NAMES } from "./names.js";
export { AGENT_RUNTIME_LOG_EVENTS } from "./log-events.js";
export type {
  ActOutcome,
  AgentTaskSpec,
  ConsentRefusal,
  HandoffReason,
  HarnessTurn,
  HistoryEntry,
  LearningRefusal,
  ModelBackoff,
  RoundOutcome,
  StopSignal,
  TakeOverSignal,
  TaskEnd,
  ToolCall,
  ToolResult,
  TriggerRef,
  TriggerSource,
  ReadSetEntry,
  RecordedCall,
  RecordedEntry,
  TaskHistoryEntry,
  TranscriptKind,
  TranscriptRow,
  TranscriptStore,
} from "./types.js";
export { isRecorded } from "./types.js";
export { UNNAMED_READ, isRead, mergeReadSet, readSetEntriesOf, withDerivedLineage } from "./read-set.js";
export type { DerivedLineageReader } from "./read-set.js";
export { INCOMPLETE_READ, REMOVED_BY_ERASURE, removedByErasure } from "./activities.js";
export type { ActArgs, RecordToolResultArgs } from "./activities.js";
export {
  defineMentionTrigger,
  mentionTrigger,
  recordChangeTrigger,
  recordTrigger,
  scheduleTrigger,
  triggerRef,
} from "./triggers.js";
export type { NewTrigger, RecordChange, TriggerRecord, TriggerStore } from "./triggers.js";
export { contactMessageTrigger, createContactMessageTriggers, routeContactMessages } from "./triggers.js";
export type { ContactTriggerRoute } from "./triggers.js";
export { EngineUnreachable, START_DEADLINE_MS, createTemporalTaskStarter, defineReconcileEffect, drainTriggers } from "./drain.js";
export type { AgentTaskStarter, DrainDeps, DrainResult, TriggerRoute } from "./drain.js";
export { CLOSING_ROUND_NOTE, boundReply, boundReplyFindings, whatWasDone } from "./bound-reply.js";
export type { BoundReplyFinding, BoundTurn } from "./bound-reply.js";
export { AGENT_ACT_SURFACE, TOOL_NAME_SHAPE, checkToolNames, offeredTools, toolNameOf } from "./harness.js";
export type { Harness, HarnessRoundArgs, HarnessRoundResult, OfferedTool, RoundCost } from "./harness.js";
export { createNativeHarness, nativeExecutionProfile, parseTurn } from "./native-harness.js";
export type { NativeHarnessOptions, NativeModel, NativeModelReply, NativeModelRequest } from "./native-harness.js";
export { EXECUTION_PROFILE_REFUSED, HANDOFF_DEADLINE_SECONDS, MAX_ROUNDS_REFUSED, MIN_MAX_ROUNDS, businessOperationId, createAgentTaskActivities, operationIdOf } from "./activities.js";
export { accountableOf, authorityOf } from "./types.js";
export type { ActTokenVerifier, AgentTaskActivities, AgentTaskActivityDeps } from "./activities.js";
export { WORKER_TASK_MAX_DEPTH, WORKER_TASK_MAX_FANOUT } from "./worker-limits.js";
export type { StartedWorker } from "./worker-limits.js";
export { defineStartWorkerTask, workerTaskIdOf } from "./worker-task.js";
export { AGENT_TASK_WORKFLOWS_PATH, AGENT_WORKER_STICKY_TIMEOUT, agentWorkerOptions, createAgentWorker } from "./worker.js";
export type { AgentWorkerArgs } from "./worker.js";
export {
  GEN_AI,
  GEN_AI_OPERATIONS,
  TASK_ATTRIBUTES,
  chatSpan,
  defaultTracer,
  executeToolSpan,
  executionProfileAttribute,
  recordOutcome,
  recordUsage,
  taskTraceContext,
  writeInvokeAgentSpan,
} from "./spans.js";
// as-cxl.5: the live view of one agent task.
export { AGENT_TASK_RELATIONS, agentPeopleOf, defineReadAgentTask, projectAgentTask } from "./task-view.js";
export type { AgentTaskRecord, AgentTaskView, AgentTaskViewReader } from "./task-view.js";
// as-cxl.6: timer triggers.
export { TRIGGER_DEDUPE_KEY_MAX, armTimers, fireDueTimers, timerTrigger } from "./triggers.js";
export type { ArmedTimer, FiredTimers, TimerKey, TimerStore } from "./triggers.js";

// as-cxl.2: the eval runner and the format: 1 eval case (`WF-27`).
export { DEFAULT_EVAL_RUNS, DEFAULT_EVAL_THRESHOLDS, EVAL_TRIGGER_IDS, EvalSetRefused, MIN_EVAL_CASES, checkEvalSet, evalCaseSchema, loadEvalCases, parseEvalCase } from "./eval-case.js";
export type {
  ActOutcomeKind,
  EvalAct,
  EvalCase,
  EvalCaseFile,
  EvalFnPredicate,
  EvalOutcomePredicate,
  EvalPredicate,
  EvalRecord,
  EvalRunEnd,
  EvalRunOutcome,
  EvalTrigger,
} from "./eval-case.js";
export { EVAL_EPOCH_MS, MODEL_ATTEMPTS, holds, readFromWorld, runEvalSet } from "./eval-runner.js";
export type {
  EvalAnswer,
  EvalAnswerer,
  EvalCaseReport,
  EvalModelSource,
  EvalReport,
  EvalRunReport,
  EvalWorld,
  EvalWrite,
  RunEvalSetArgs,
} from "./eval-runner.js";

/**
 * The agent task's activities: everything it does outside the workflow's
 * deterministic code. Temporal runs an activity at least once, so each is
 * idempotent: the task store's writes are keyed (task id, step, operation
 * id), a model round reserves on an operation id stable across retries, and
 * an act calls its capability through the pipeline with the business
 * operation id as its `CAP-23` key, so a retried act replays the stored
 * answer and its effect happens once.
 *
 * Every act is a fresh token under the task's envelope (`IDN-14`):
 * `AgentTokenPort.exchange`, founded on the record the mode names: the
 * request record on request (the stored-consent branch, `IDN-07`), the
 * mandate when mandated, the agent alone in own account; verified by the app's
 * kernel verifier into the context the pipeline admits (`ARCH-23`: the task
 * is a caller of capabilities, never an implementation of one). A failure
 * the act cannot judge (the kernel unreachable, `503`, `429`, a key still in
 * flight) is thrown, and Temporal retries the activity on the same key.
 *
 * After `transcript-store-v1` the activities keep the text out of the
 * workflow's history (`ARCH-21c`): a read grows the task's read set, the
 * round and the act write the turn and the result as transcript rows with
 * that read set as lineage, keyed by step and operation id, and answer their
 * ids; the round reads the rows back to build the model's context, and a row
 * an erasure removed renders as `[removed by erasure]` (`DATA-20`, `SEC-08`).
 *
 * A learning write's lineage is the task's read set (`DATA-25`, `CAP-08`):
 * the act passes it as the `lineage` invoke option to a capability whose
 * side effects include `learning`, and to one that stages contact messages
 * (`contact_kinds`), whose recipient is a contact the task read (`CNT-03`);
 * to no other. A write the pipeline refuses for it (`cross_app`,
 * `lineage_unnamed`, `class_exceeded`) answers `learning_refused` with the
 * code and the source's ids, and the task hands off. A contact message
 * refused `<app>.no_consent` at staging answers `consent_refused` with the
 * contact id and kind, and the task hands off (`CNT-04`).
 */
import { randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/common";
import {
  AgentLeaseRefused,
  CONTACT_KIND_NAME_PATTERN,
  CONTACT_RESOURCE_TYPE,
  Conflict,
  DomainError,
  InboxPostRefused,
  LearningRefused,
  OwnAccountOutwardRefused,
  PayeeRefused,
  RateLimited,
  ServiceUnavailable,
  SpendCapReached,
  codeFor,
  listCompleteness,
  liveAuthorityVerdict,
  policiesOf,
  profileWithin,
  wrapExternal,
} from "@yourfriendaaron/capability";
import type {
  AgentAuthorityPorts,
  AgentTaskStore,
  AuthzContext,
  CursorKey,
  ExecutionProfile,
  HandoffRecord,
  Invoke,
  Logger,
  Registry,
} from "@yourfriendaaron/capability";
import type { Tracer } from "@opentelemetry/api";
import { AGENT_ACT_SURFACE, TOOL_NAME_SHAPE, offeredTools, toolNameOf } from "./harness.js";
import { withUnreadTriggers } from "./bound-reply.js";
import type { Harness } from "./harness.js";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import { listSetReadOf } from "./list-sets.js";
import { checkSetActs, isSetSource, setDigest, setSourceOf } from "./set-acts.js";
import { isRead, readSetEntriesOf, withDerivedLineage } from "./read-set.js";
import type { DerivedLineageReader } from "./read-set.js";
import { defaultTracer, executeToolSpan, recordOutcome, writeInvokeAgentSpan } from "./spans.js";
import { accountableOf, authorityOf, isRecorded } from "./types.js";
import type {
  ActOutcome,
  AgentTaskSpec,
  ConsentRefusal,
  HarnessTurn,
  HistoryEntry,
  LearningRefusal,
  ReadSetEntry,
  RoundOutcome,
  TaskEnd,
  TaskHistoryEntry,
  ToolCall,
  ToolResult,
  TranscriptKind,
  TranscriptRow,
  TranscriptStore,
  TriggerRef,
} from "./types.js";
import type { StartedWorker } from "./worker-limits.js";

/** The app's kernel verifier, or anything shaped like it: a token in, a verified context out. */
export interface ActTokenVerifier {
  verify(token: string, claims: "fresh", options?: { correlation_id?: string }): Promise<AuthzContext>;
}

/** The refusal of an act over a set whose source read was not the whole set (`MCP-32`). */
export const INCOMPLETE_READ = "incomplete_read";

/** How long a handoff waits in the requester's inbox before it is overdue. */
export const HANDOFF_DEADLINE_SECONDS = 7 * 24 * 60 * 60;

export interface AgentTaskActivityDeps {
  readonly registry: Registry;
  /** The app's pipeline (`createInvoker`). */
  readonly invoke: Invoke;
  readonly verifier: ActTokenVerifier;
  readonly authority: Pick<AgentAuthorityPorts, "envelope" | "inbox" | "token"> & Partial<Pick<AgentAuthorityPorts, "leases">>;
  /** The task's rows, its read set and its transcript, in the app's agents schema. */
  readonly store: AgentTaskStore & TranscriptStore;
  readonly harness: Harness;
  readonly logger: Logger;
  readonly tracer?: Tracer;
  readonly now?: () => Date;
  readonly newRequestId?: () => string;
  /**
   * Whether the record a record-change trigger started the task for still
   * exists, read by the app from its own store before each model call.
   * Absent, every subject exists.
   */
  readonly subjectExists?: (subject: ReadSetEntry) => Promise<"exists" | "gone">;
  /**
   * `DATA-25`. The stored lineage of a derived record a read returned, from
   * its domain's lineage table, so the read set carries its sources:
   * runtime-pg's `createPgDerivedLineageReader`. Required once the registry
   * holds a derived type.
   */
  readonly lineage?: DerivedLineageReader;
  /**
   * `MCP-32`. The app's acts over a set, each by capability name with the
   * list capability whose read names the set; both on the agent act surface,
   * the source with a list output. Such an act is refused `incomplete_read`
   * before it runs or stages unless its source's latest set in the task was
   * read whole, page after page from its start (`list-sets.ts`), and the
   * model reads on. A source never read is not complete.
   */
  readonly set_acts?: Readonly<Record<string, string>>;
  /**
   * The key of the set digests a source read answers the workflow
   * (`set-acts.ts`): a secret of at least 32 bytes from the app's secret
   * store, required once `set_acts` names an act. The workflow history then
   * holds no digest of the model's list input that anyone without it could
   * confirm (`ARCH-21c`).
   */
  readonly set_key?: CursorKey;
}

/** What a transcript row an erasure removed renders as, inside the wrapper of its kind. */
export const REMOVED_BY_ERASURE = "[removed by erasure]";

/** The marker in place of a removed row's text (`SEC-08`): the model reads that it is gone, and the round proceeds. */
export function removedByErasure(kind: TranscriptKind): string {
  return wrapExternal(kind, REMOVED_BY_ERASURE);
}

function transcriptKindOf(turn: HarnessTurn): TranscriptKind {
  if (turn.kind === "finish") return "finish_summary";
  if (turn.kind === "handoff") return "handoff_text";
  return "model_turn";
}

/**
 * The record a trigger founds its task on: a record change's or a timer's
 * record, or a contact message's contact (`CNT-08`); a schedule or a mention
 * has none.
 */
export function subjectOfTrigger(trigger: TriggerRef | undefined): ReadSetEntry | undefined {
  const source = trigger?.source;
  if (source?.kind === "record_change" || source?.kind === "timer") return { resource_type: source.resource_type, id: source.id };
  if (source?.kind === "contact_message") return { resource_type: CONTACT_RESOURCE_TYPE, id: source.contact_id };
  return undefined;
}

/** The record the task started on, from its first trigger; a worker task has none. */
function subjectOf(history: readonly TaskHistoryEntry[]): ReadSetEntry | undefined {
  const first = history.find((entry) => entry.kind === "trigger");
  return first?.kind === "trigger" ? subjectOfTrigger(first.trigger) : undefined;
}

/**
 * The model's context from the task's history: a slice-1 entry as it is, a
 * recorded one from the row it names. A row an erasure removed renders as the
 * marker in its place, with the ids and outcome the history keeps.
 */
function renderContext(history: readonly TaskHistoryEntry[], rows: ReadonlyMap<string, TranscriptRow>): HistoryEntry[] {
  const names = new Map<string, string>();
  return history.map((entry): HistoryEntry => {
    if (!isRecorded(entry)) return entry;
    const row = rows.get(entry.transcript_id);
    if (entry.kind === "turn") {
      for (const call of entry.calls) names.set(call.operation_id, call.name);
      if (row !== undefined) return { kind: "turn", round: entry.round, turn: row.body as HarnessTurn };
      switch (entry.turn_kind) {
        case "tool_calls":
          return { kind: "turn", round: entry.round, turn: { kind: "tool_calls", calls: entry.calls.map((call) => ({ name: call.name, input: removedByErasure("model_turn") })) } };
        case "wait":
          return { kind: "turn", round: entry.round, turn: { kind: "wait", seconds: entry.wait_seconds ?? 0 } };
        case "finish":
          return { kind: "turn", round: entry.round, turn: { kind: "finish", summary: removedByErasure("finish_summary") } };
        case "handoff": {
          const gone = removedByErasure("handoff_text");
          return { kind: "turn", round: entry.round, turn: { kind: "handoff", handoff: { ask: gone, collected: gone, found: gone, why_stopped: gone, recommended_step: gone } } };
        }
      }
    }
    if (row !== undefined) return { kind: "tool_result", round: entry.round, result: row.body as ToolResult };
    const { operation_id, outcome, error_code } = entry;
    return {
      kind: "tool_result",
      round: entry.round,
      result: { name: names.get(operation_id) ?? "", operation_id, outcome, ...(error_code === undefined ? {} : { error_code }), output: removedByErasure("tool_result") },
    };
  });
}

/** A handoff whose text an erasure removed: ids and fixed text. */
function removedHandoff(spec: AgentTaskSpec): HandoffRecord {
  return {
    ask: `Agent task ${spec.task_id}.`,
    collected: `The agent's handoff on agent task ${spec.task_id}.`,
    found: REMOVED_BY_ERASURE,
    why_stopped: "The agent asked a person to take over.",
    recommended_step: "Read the agent task's steps and take the next step.",
  };
}

/**
 * The failure type `beginTask` throws, never retried, when the harness's
 * execution profile exceeds the definition's (`SEC-31b`): the task's
 * workflow fails before its row exists.
 */
export const EXECUTION_PROFILE_REFUSED = "ExecutionProfileRefused";

/** The failure type of a task whose spec leaves no round to call a tool: `max_rounds` under 2 (`MCP-31`). */
export const MAX_ROUNDS_REFUSED = "MaxRoundsRefused";

/** The fewest rounds a task takes: the round at `max_rounds` calls no tool, so one before it can. */
export const MIN_MAX_ROUNDS = 2;

/** The business operation id of one act: the `CAP-23` key, the same on every retry and replay. */
export function operationIdOf(task_id: string, round: number, index: number): string {
  return `${task_id}:r${String(round)}:c${String(index)}`;
}

/**
 * A mandated act's business operation id (`CAP-31a`):
 * `bop:<task_id>:<step>:<occurrence>`, where `step` is the workflow's step
 * counter and `occurrence` the call's place in its round. Both are fixed by
 * the history, so the id survives retries, recovery and mandate replacement;
 * the ledger keys the act's reservation on it.
 */
export function businessOperationId(task_id: string, step: number, occurrence: number): string {
  return `bop:${task_id}:${String(step)}:${String(occurrence)}`;
}

/** The founding record a per-act exchange presents, by mode (`IDN-14b` to `IDN-14d`). */
function foundingRecord(spec: AgentTaskSpec): { request_id: string } | { mandate_id: string } | Record<string, never> {
  if (spec.mode === "mandated") return { mandate_id: authorityOf(spec) };
  if (spec.mode === "own_account") return {};
  return { request_id: authorityOf(spec) };
}

/**
 * `CNT-04`, point 21: a contact message refused `<app>.no_consent` at staging,
 * by the contact id and kind its problem carries, each in the core's own
 * shape (`contacts.ts`'s id, a contact kind's `<domain>.<event>` name).
 * Anything else is not one.
 */
const CONSENT_REFUSAL_CONTACT_ID = /^[A-Za-z0-9_-]{1,64}$/;
function consentRefusal(err: unknown): ConsentRefusal | undefined {
  if (!(err instanceof DomainError) || !err.code.endsWith(".no_consent") || err.extensions?.["reason"] !== "no_consent") return undefined;
  const { contact_id, kind } = err.extensions;
  return typeof contact_id === "string" &&
    CONSENT_REFUSAL_CONTACT_ID.test(contact_id) &&
    typeof kind === "string" &&
    kind.length <= 80 &&
    CONTACT_KIND_NAME_PATTERN.test(kind)
    ? { contact_id, kind }
    : undefined;
}

/** What an act's error names the handoff by, before the refused tool result joins it (`types.ts`'s `ActOutcome`). */
type ActRefusal =
  | { readonly kind: "cap_refused" | "outward_refused" | "lease_refused" | "payee_refused" }
  | { readonly kind: "learning_refused"; readonly refusal: LearningRefusal }
  | { readonly kind: "consent_refused"; readonly refusal: ConsentRefusal };

interface ActRefusalHit {
  readonly outcome: ActRefusal;
  /** What the refused result and its log carry. */
  readonly error_code: string;
  /** Set for the lease refusal, which logs its own event and names the resource type. */
  readonly lease?: AgentLeaseRefused;
}

/**
 * The refusals an act records as `refused` and the workflow hands the task
 * off for, one rule each. The error's class picks the rule; a rule answers
 * nothing for any other error.
 */
const ACT_REFUSALS: readonly ((err: unknown) => ActRefusalHit | undefined)[] = [
  // `CAP-18`, `CAP-34c`: outside a cap or bound its mandate or a budget sets; nothing ran.
  (err) => (err instanceof SpendCapReached ? { outcome: { kind: "cap_refused" }, error_code: codeFor(err) } : undefined),
  // `CAP-32`: one writer per target; this task hands the work off rather than write beside the holder.
  (err) => (err instanceof AgentLeaseRefused ? { outcome: { kind: "lease_refused" }, error_code: codeFor(err), lease: err } : undefined),
  // `SEC-21f`: an own-account act that reached outward.
  (err) => (err instanceof OwnAccountOutwardRefused ? { outcome: { kind: "outward_refused" }, error_code: codeFor(err) } : undefined),
  // `SEC-34a`: the payout failed for good at dispatch; the task hands off to its grantor at once.
  (err) => (err instanceof PayeeRefused ? { outcome: { kind: "payee_refused" }, error_code: codeFor(err) } : undefined),
  // `DATA-25`: the handoff names the code and the source's ids.
  (err) =>
    err instanceof LearningRefused
      ? { outcome: { kind: "learning_refused", refusal: { code: err.refusal, source: { ...err.source } } }, error_code: err.refusal }
      : undefined,
  // `CNT-04`: the handoff names the contact id and kind only.
  (err) => {
    const refusal = consentRefusal(err);
    return refusal === undefined ? undefined : { outcome: { kind: "consent_refused", refusal }, error_code: codeFor(err) };
  },
];

function actRefusalOf(err: unknown): ActRefusalHit | undefined {
  for (const rule of ACT_REFUSALS) {
    const hit = rule(err);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** A refusal the act retries rather than judges: nothing about the act itself is known. */
function retryable(err: unknown): boolean {
  if (!(err instanceof DomainError)) return true;
  if (err instanceof ServiceUnavailable || err instanceof RateLimited) return true;
  return err instanceof Conflict && err.extensions?.["reason"] === "idempotency_in_flight";
}

/** The kernel's caps on a posted handoff's fields, and on its rendered text. */
export const HANDOFF_FIELD_CAPS: Readonly<Record<keyof HandoffRecord, number>> = { ask: 4000, collected: 4000, found: 4000, why_stopped: 2000, recommended_step: 2000 };
export const HANDOFF_RENDERED_CAP = 4000;

/** What a trimmed field ends with, and what an empty one says. */
const SEE_STEPS = "… see the agent task's steps.";
const EMPTY_FIELD = "Nothing was recorded here; see the agent task's steps.";

/** `text` cut to `max` characters with the fixed ending, never splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let keep = Math.max(0, max - SEE_STEPS.length);
  if (keep > 0 && /[\uD800-\uDBFF]/.test(text[keep - 1] ?? "")) keep -= 1;
  return `${text.slice(0, keep)}${SEE_STEPS}`.slice(0, max);
}

/**
 * The handoff as the kernel's post accepts it: each field within its cap,
 * none empty, and the rendered text within its own cap, cut in one fixed
 * order (`found`, then `collected`, `ask`, `recommended_step` and
 * `why_stopped`), each field by as much as the render still overflows.
 */
export function fitHandoff(handoff: HandoffRecord): HandoffRecord {
  const fields = Object.keys(HANDOFF_FIELD_CAPS) as (keyof HandoffRecord)[];
  const fit = Object.fromEntries(
    fields.map((field) => {
      const value = typeof handoff[field] === "string" ? handoff[field].trim() : "";
      return [field, cut(value === "" ? EMPTY_FIELD : value, HANDOFF_FIELD_CAPS[field])];
    }),
  ) as Record<keyof HandoffRecord, string>;
  for (const field of ["found", "collected", "ask", "recommended_step", "why_stopped"] as const) {
    const over = renderHandoff(fit).length - HANDOFF_RENDERED_CAP;
    if (over <= 0) break;
    fit[field] = cut(fit[field], Math.max(SEE_STEPS.length, fit[field].length - over));
  }
  return fit;
}

function renderHandoff(handoff: HandoffRecord): string {
  return [
    `Asked: ${handoff.ask}`,
    `Collected: ${handoff.collected}`,
    `Found: ${handoff.found}`,
    `Why it stopped: ${handoff.why_stopped}`,
    `Recommended next step: ${handoff.recommended_step}`,
  ].join("\n");
}

/** One act: a slice-1 call with its input, or after the patch the turn's row and the call's place in it. */
export type ActArgs = {
  spec: AgentTaskSpec;
  round: number;
  index: number;
  step: number;
  offered: readonly string[];
  /** The task's wall-clock limit, ms since the epoch: a lease its act takes ends then (`CAP-32`). */
  deadline_ms?: number;
  /** The trigger the task started on; a worker task has none. Its record is the act's `agent_task.subject`. */
  founding?: TriggerRef;
  /** The tools whose latest set in the task was read whole, from its start (`MCP-32`, `list-sets.ts`). */
  complete_sets?: readonly string[];
} &({ call: ToolCall } | { turn_id: string; name: string });

export interface RecordToolResultArgs {
  spec: AgentTaskSpec;
  round: number;
  /** The row's id, fixed by the history. */
  id: string;
  result: ToolResult;
  /** A worker's end, which the row carries with its text read from the worker's rows, and whose read set the orchestrator's takes in. */
  worker_end?: { task_id: string; end: TaskEnd | null };
}

/** The activities a worker registers; the workflow proxies them by these names. */
export interface AgentTaskActivities {
  beginTask(args: { spec: AgentTaskSpec; trigger_id: string }): Promise<void>;
  recordStep(args: { task_id: string; step: number; kind: "wait" | "signal"; summary: string; status?: "running" | "waiting" }): Promise<void>;
  modelRound(args: {
    spec: AgentTaskSpec;
    round: number;
    attempt: number;
    step: number;
    history: readonly TaskHistoryEntry[];
    /** After `transcript-store-v1`: the turn is written as a transcript row and answered by its id. */
    record?: true;
    /** The round at `max_rounds` (`MCP-31`): sent with no tool to call and the closing note; it offers the act nothing. */
    closing?: true;
  }): Promise<{ outcome: RoundOutcome; offered: string[] }>;
  act(args: ActArgs): Promise<ActOutcome>;
  /** After the patch, a tool result the workflow answered itself (a refused fan-out, a worker's end) as a transcript row. */
  recordToolResult(args: RecordToolResultArgs): Promise<{ transcript_id: string }>;
  endTask(args: {
    spec: AgentTaskSpec;
    end: TaskEnd;
    started_at_ms: number;
    rounds: number;
    /** An orchestrator's workers whose end had not come back: closing it terminates them, so it ends their rows and leases (`IDN-14e`, `CAP-32`). */
    open_worker_task_ids?: readonly string[];
  }): Promise<void>;
}

export function createAgentTaskActivities(deps: AgentTaskActivityDeps): AgentTaskActivities {
  const tracer = deps.tracer ?? defaultTracer();
  const now = deps.now ?? (() => new Date());
  const newRequestId = deps.newRequestId ?? (() => `req_${randomUUID()}`);
  const taskFields = (spec: AgentTaskSpec) => ({
    task_id: spec.task_id,
    agent_sub: spec.agent.sub,
    authority_mode: spec.mode,
    correlation_id: spec.correlation_id,
  });
  // `CAP-32`: the pipeline takes a lease on an act's target; without the store here no end releases it, so the next task on that target is refused until it expires.
  const leased = deps.registry.offeredOn(AGENT_ACT_SURFACE).filter((cap) => cap.resource_id_path !== undefined && cap.resource_id_path !== null);
  if (deps.authority.leases === undefined && leased.length > 0) {
    deps.logger.internal("agent_task_leases_unwired", { capabilities: leased.length });
  }
  // `DATA-25`: a derived record read without its stored lineage leaves a learning write no erasure of its sources finds.
  if (deps.lineage === undefined && deps.registry.derivedTypes().length > 0) {
    throw new Error("The registry holds a derived type and the agent task's activities wire no derived lineage reader (DATA-25).");
  }
  // `DATA-25`, `DATA-20a`: the snapshot shows the agents that write lineage and transcripts, so it holds the app to their erasure.
  if (deps.registry.agentDefinitions().length === 0) {
    throw new Error("The agent task's activities run on a registry that holds no agent definition; register each the app runs with registry.registerAgentDefinitions() (DATA-25, DATA-20a).");
  }
  // `MCP-32`: an act over a set names a list read on the act surface, or its guard would refuse it for ever or follow no set.
  checkSetActs({ registry: deps.registry, set_acts: deps.set_acts, set_key: deps.set_key, requires_key: true, where: "createAgentTaskActivities" });
  const digest = deps.set_key === undefined ? undefined : setDigest(deps.set_key);
  /** A source read's place in its set, from the result as recorded: a retried act answers the row first written. */
  const placedOf = (input: unknown, output: unknown) => {
    const set = digest === undefined ? undefined : listCompleteness(output);
    return set === undefined || digest === undefined ? undefined : listSetReadOf(input, output, set, digest);
  };
  /** A recorded turn's call, from its row; absent once an erasure removed the row. */
  const callOf = async (task_id: string, turn_id: string, index: number): Promise<ToolCall | undefined> => {
    const [row] = await deps.store.readTranscript({ task_id, ids: [turn_id] });
    const turn = row?.body as HarnessTurn | undefined;
    return turn?.kind === "tool_calls" ? turn.calls[index] : undefined;
  };
  /** The task's plan: its spec's, or a worker's from the orchestrator's turn row that `plan_ref` names, the marker once an erasure removed it. */
  const planOf = async (spec: AgentTaskSpec): Promise<string> => {
    if (spec.plan_ref === undefined) return spec.plan;
    const { task_id, transcript_id, index } = spec.plan_ref;
    const plan = ((await callOf(task_id, transcript_id, index))?.input as { plan?: unknown } | null | undefined)?.plan;
    return typeof plan === "string" ? plan : removedByErasure("model_turn");
  };
  /** A handoff the workflow wrote for a worker whose plan it never held: the person reads the plan from its row. */
  const withPlan = async (spec: AgentTaskSpec, handoff: HandoffRecord): Promise<HandoffRecord> =>
    spec.plan_ref === undefined || handoff.ask !== spec.plan ? handoff : { ...handoff, ask: await planOf(spec) };
  /** The agent's own handoff from its row, or ids and fixed text once an erasure removed it. */
  const handoffOf = async (spec: AgentTaskSpec, transcript_id: string): Promise<HandoffRecord> => {
    const [row] = await deps.store.readTranscript({ task_id: spec.task_id, ids: [transcript_id] });
    const turn = row?.body as HarnessTurn | undefined;
    return turn?.kind === "handoff" ? turn.handoff : removedHandoff(spec);
  };
  /** A worker's end as its orchestrator's model reads it: the text of a recorded end from the worker's rows. */
  const endOf = async (task_id: string, end: TaskEnd): Promise<TaskEnd> => {
    if (!("transcript_id" in end)) return end;
    const [row] = await deps.store.readTranscript({ task_id, ids: [end.transcript_id] });
    const turn = row?.body as HarnessTurn | undefined;
    if (end.kind === "completed") return { kind: "completed", summary: turn?.kind === "finish" ? turn.summary : removedByErasure("finish_summary") };
    const gone = removedByErasure("handoff_text");
    const handoff = turn?.kind === "handoff" ? turn.handoff : { ask: gone, collected: gone, found: gone, why_stopped: gone, recommended_step: gone };
    return { kind: "handed_off", reason: end.reason, handoff };
  };

  return {
    /** The task's row, created once whatever the retries. */
    async beginTask(args: { spec: AgentTaskSpec; trigger_id: string }): Promise<void> {
      const { spec } = args;
      // `MCP-31`: the round at max_rounds is the closing round, so a task with fewer than two could never call a tool.
      if (!Number.isInteger(spec.limits.max_rounds) || spec.limits.max_rounds < MIN_MAX_ROUNDS) {
        throw ApplicationFailure.create({
          type: MAX_ROUNDS_REFUSED,
          message: `The agent task's max_rounds is ${String(spec.limits.max_rounds)}: its last round calls no tool, so it takes at least ${String(MIN_MAX_ROUNDS)}, and the task did not start.`,
          nonRetryable: true,
        });
      }
      // `SEC-31b`: no task starts under a harness wider than its definition accepts; nothing is recorded or retried.
      const profile = deps.harness.execution_profile;
      // A spec built without the definition's profile accepts none.
      const accepted: ExecutionProfile | undefined = spec.execution_profile;
      if (accepted === undefined || !profileWithin(profile, accepted)) {
        deps.logger.internal("agent_task_profile_refused", taskFields(spec));
        throw ApplicationFailure.create({
          type: EXECUTION_PROFILE_REFUSED,
          message: "The harness's execution profile exceeds the one the agent definition accepts, so the task did not start.",
          nonRetryable: true,
        });
      }
      await deps.store.create({
        execution_profile: profile,
        task_id: spec.task_id,
        agent_sub: spec.agent.sub,
        definition_hash: spec.agent.definition_hash,
        mode: spec.mode,
        envelope_id: spec.envelope_id,
        requester_sub: accountableOf(spec),
        trigger_id: args.trigger_id,
        // A worker's plan is the orchestrator's model text, beyond any erasure once on its row: the row holds none,
        // and `plan_ref` names the turn row `planOf` reads it from wherever a handoff shows it.
        plan: spec.plan_ref === undefined ? await planOf(spec) : "",
        // Who sees the live view's outline: the agent's people when the task started.
        ...(spec.sponsor_sub === undefined ? {} : { sponsor_sub: spec.sponsor_sub }),
        ...(spec.maintainer_sub === undefined ? {} : { maintainer_sub: spec.maintainer_sub }),
      });
      await deps.store.setStatus({ task_id: spec.task_id, status: "running", at: now() });
      deps.logger.internal("agent_task_started", taskFields(spec));
      // A worker's start, on its orchestrator's line (`IDN-14e`).
      if (spec.parent_task_id !== undefined) {
        deps.logger.internal("agent_worker_task_started", { ...taskFields(spec), task_id: spec.parent_task_id, worker_task_id: spec.task_id });
      }
    },

    /**
     * A step the workflow itself took (a wait, a signal), and the status it
     * leaves. A wait releases every lease the task holds first (`CAP-32`):
     * its next act on a target acquires again, at a new fence.
     */
    async recordStep(args: {
      task_id: string;
      step: number;
      kind: "wait" | "signal";
      summary: string;
      status?: "running" | "waiting";
    }): Promise<void> {
      if (args.kind === "wait") await deps.authority.leases?.release({ task_id: args.task_id, now: now() });
      await deps.store.appendStep({ task_id: args.task_id, step: args.step, kind: args.kind, summary: args.summary, at: now() });
      if (args.status !== undefined) await deps.store.setStatus({ task_id: args.task_id, status: args.status, at: now() });
    },

    /**
     * One round: the envelope read fresh, the tools it allows, and the
     * harness's turn. The tool names offered come back with the turn, so the
     * act refuses any other (`MCP-26`).
     */
    async modelRound(args: {
      spec: AgentTaskSpec;
      round: number;
      attempt: number;
      step: number;
      history: readonly TaskHistoryEntry[];
      record?: true;
      closing?: true;
    }): Promise<{ outcome: RoundOutcome; offered: string[] }> {
      const { spec } = args;
      const envelope = await deps.authority.envelope.introspect({ envelope_id: spec.envelope_id, correlation_id: spec.correlation_id });
      // The one live check at a round: an inactive, mismatched or expired envelope, or an ended mandate, ends the
      // task; a person's pause stops it before it spends another round. A demotion is left to the acts, which
      // admission refuses, so the agent can say what it could not finish.
      const live = liveAuthorityVerdict(envelope, {
        at: now(),
        agent_sub: spec.agent.sub,
        envelope_id: spec.envelope_id,
        point: "round",
        app: spec.app,
        policies: policiesOf(deps.registry),
      });
      if (live.kind === "refused") {
        if (live.reason === "agent_paused") {
          deps.logger.internal("agent_paused_stop", taskFields(spec));
          return { outcome: { kind: "agent_paused" }, offered: [] };
        }
        // A replacement wider than the envelope ends it (`CAP-31b`).
        if (live.reason === "replaced_wider") {
          await deps.authority.envelope.revoke({ envelope_id: spec.envelope_id, reason: "replaced_wider", correlation_id: spec.correlation_id });
        }
        deps.logger.internal("agent_envelope_inactive", taskFields(spec));
        return { outcome: { kind: "envelope_inactive" }, offered: [] };
      }
      // The record a record-change trigger started the task for: gone, the task hands off before the model reads anything of it.
      const subject = subjectOf(args.history);
      if (subject !== undefined && deps.subjectExists !== undefined && (await deps.subjectExists(subject)) === "gone") {
        return { outcome: { kind: "subject_erased", subject }, offered: [] };
      }
      const tools = offeredTools(deps.registry, spec.app, envelope);
      // `ARCH-21c`: the context is read fresh from the transcript each round; a row an erasure removed renders as the marker.
      const ids = args.history.filter(isRecorded).map((entry) => entry.transcript_id);
      const rows = ids.length === 0 ? [] : await deps.store.readTranscript({ task_id: spec.task_id, ids });
      const history = renderContext(args.history, new Map(rows.map((row) => [row.id, row])));
      // `MCP-31`: the closing round still lists the tools, so the cached prefix holds, but lets the model call none.
      const closing = args.closing === true ? { closing: true as const } : {};
      const result = await deps.harness.round({ spec, round: args.round, attempt: args.attempt, tools, history, ...closing });
      if ("cost" in result && result.cost !== undefined) {
        await deps.store.recordCost({ task_id: spec.task_id, ...result.cost });
      }
      const summary =
        result.kind === "turn" ? `round ${String(args.round)}: ${result.turn.kind}` : `round ${String(args.round)}: ${result.kind}`;
      await deps.store.appendStep({ task_id: spec.task_id, step: args.step, kind: "model", summary, at: now() });
      const offered = args.closing === true ? [] : tools.map((tool) => tool.name);
      if (result.kind !== "turn") return { outcome: { kind: result.kind }, offered };
      if (args.record !== true) return { outcome: { kind: "turn", turn: result.turn }, offered };
      // The turn is a row with the read set as its lineage; a retried round answers the row first written.
      const row = await deps.store.writeTranscript({
        id: `${spec.task_id}:s${String(args.step)}`,
        task_id: spec.task_id,
        round: args.round,
        kind: transcriptKindOf(result.turn),
        body: result.turn,
        lineage: await deps.store.readSet({ task_id: spec.task_id }),
        at: now(),
      });
      const turn = row.body as HarnessTurn;
      return {
        outcome: {
          kind: "recorded_turn",
          transcript_id: row.id,
          turn_kind: turn.kind,
          // A name off the tool-name shape never enters the history: the act reads the call from the row.
          calls: turn.kind === "tool_calls" ? turn.calls.map((call) => ({ name: TOOL_NAME_SHAPE.test(call.name) ? call.name : "unknown_tool" })) : [],
          ...(turn.kind === "wait" ? { wait_seconds: turn.seconds } : {}),
          ...(turn.kind === "finish" && turn.summary.trim() === "" ? { blank: true as const } : {}),
        },
        offered,
      };
    },

    /** One act: a token for it, the capability through the pipeline, the outcome recorded once. */
    async act(args: ActArgs): Promise<ActOutcome> {
      const { spec } = args;
      // A mandated act books the ledger under its business operation (`CAP-31a`); slice 1's key stays for the other modes.
      const operation_id =
        spec.mode === "mandated" ? businessOperationId(spec.task_id, args.step, args.index) : operationIdOf(spec.task_id, args.round, args.index);
      // After the patch the call is read from its turn's row: its input never enters the history.
      const recorded = "turn_id" in args;
      const call: ToolCall | undefined = "call" in args ? args.call : await callOf(spec.task_id, args.turn_id, args.index);
      const name = call?.name ?? ("name" in args ? args.name : "");
      // `MCP-02`: the call resolves to its capability through the app's tool names, never by parsing the name.
      const cap = deps.registry.offeredOn(AGENT_ACT_SURFACE).find((one) => toolNameOf(spec.app, one.name) === name);
      /** The act's answer: recorded once; after the patch its whole result is a row with the read set as lineage, and the workflow gets ids. */
      const record = async (
        result: ToolResult,
        outcome: "done" | "staged" | "refused" | "held" | undefined,
        readSet?: readonly ReadSetEntry[],
      ): Promise<{ kind: "result"; result: ToolResult; worker?: { started: StartedWorker; plan?: string } }> => {
        if (outcome !== undefined) {
          await deps.store.recordAct({ task_id: spec.task_id, operation_id, capability: cap?.name ?? name, outcome, at: now() });
        }
        await deps.store.appendStep({ task_id: spec.task_id, step: args.step, kind: "tool", summary: `${operation_id}: ${result.outcome}`, at: now() });
        // `MCP-32`: only a source read is placed in a set, and only the workflow reads the place.
        const source = cap !== undefined && call !== undefined && isSetSource(deps.set_acts, cap.name);
        if (!recorded) {
          const set = source ? placedOf(call.input, result.output) : undefined;
          return { kind: "result", result: set === undefined ? result : { ...result, set } };
        }
        const row = await deps.store.writeTranscript({
          id: `${operation_id}:result`,
          task_id: spec.task_id,
          round: args.round,
          kind: "tool_result",
          body: result,
          lineage: readSet ?? (await deps.store.readSet({ task_id: spec.task_id })),
          at: now(),
        });
        const stored = row.body as ToolResult;
        const set = source ? placedOf(call.input, stored.output) : undefined;
        const answered: ToolResult = {
          // A name off the tool-name shape is model text: it stays in the row.
          name: TOOL_NAME_SHAPE.test(stored.name) ? stored.name : "unknown_tool",
          operation_id,
          outcome: stored.outcome,
          ...(stored.error_code === undefined ? {} : { error_code: stored.error_code }),
          ...(stored.complete === undefined ? {} : { complete: stored.complete }),
          ...(set === undefined ? {} : { set }),
          transcript_id: row.id,
        };
        // A started worker's ids, which the workflow starts it with (`IDN-14e`); its plan stays in the turn's row, which the worker reads.
        if (cap?.name !== AGENT_RUNTIME_NAMES.worker_task_capability || stored.outcome !== "done") return { kind: "result", result: answered };
        const plan = (call?.input as { plan?: unknown } | null | undefined)?.plan;
        return { kind: "result", result: answered, worker: { started: stored.output as StartedWorker, ...(typeof plan === "string" ? { planned: true as const } : {}) } };
      };

      // An erasure removed the turn's row between the round and the act: there is no input, so nothing runs.
      if (call === undefined) return record({ name, operation_id, outcome: "not_run", error_code: "removed_by_erasure" }, undefined);

      // `MCP-26`: closed world. Nothing runs, nothing is matched by similarity.
      if (cap === undefined || !args.offered.includes(call.name)) {
        deps.logger.internal("agent_tool_refused", {
          turn_id: `${spec.task_id}:r${String(args.round)}`,
          round: args.round,
          reason: cap === undefined && !deps.registry.all().some((one) => toolNameOf(spec.app, one.name) === call.name) ? "unregistered" : "unoffered",
          ...(TOOL_NAME_SHAPE.test(call.name) ? { tool: call.name } : {}),
          correlation_id: spec.correlation_id,
        });
        return record({ name: call.name, operation_id, outcome: "not_run", error_code: "unknown_tool" }, undefined);
      }

      // `MCP-32`: an act over a set stages only from a complete read; the model reads the set, or the rest of it, first.
      const source = setSourceOf(deps.set_acts, cap.name);
      if (source !== undefined && !(args.complete_sets ?? []).includes(toolNameOf(spec.app, source))) {
        deps.logger.internal("agent_act_refused", {
          task_id: spec.task_id,
          operation_id,
          capability: cap.name,
          error_code: INCOMPLETE_READ,
          correlation_id: spec.correlation_id,
        });
        return record({ name: call.name, operation_id, outcome: "refused", error_code: INCOMPLETE_READ }, "refused");
      }

      return executeToolSpan(tracer, { spec, round: args.round, tool: call.name, operation_id, execution_profile: deps.harness.execution_profile }, async (span) => {
        // KernelUnreachable propagates: the activity retries.
        const token = await deps.authority.token.exchange({
          ...foundingRecord(spec),
          envelope_id: spec.envelope_id,
          agent_sub: spec.agent.sub,
          audience: spec.app,
          correlation_id: spec.correlation_id,
        });
        const ctx = await deps.verifier.verify(token.access_token, "fresh", { correlation_id: spec.correlation_id });
        try {
          // A mandated act inside its bounds runs, though its capability declares confirmation (`AUTHZ-15b`).
          let within: boolean | undefined;
          // `DATA-25`, `CAP-08`: a learning write's lineage is the task's read set, never anything the model named;
          // `CNT-03`: so is a contact message's, whose recipient must be a contact the task read.
          const carriesReadSet = cap.side_effects.includes("learning") || (cap.contact_kinds?.length ?? 0) > 0;
          const lineage = carriesReadSet ? { lineage: await deps.store.readSet({ task_id: spec.task_id }) } : {};
          const founded = subjectOfTrigger(args.founding);
          const output: unknown = await deps.invoke(cap, call.input, ctx, {
            ...lineage,
            correlation_id: spec.correlation_id,
            request_id: newRequestId(),
            surface: AGENT_ACT_SURFACE,
            idempotency_key: operation_id,
            onMandatedAct: (standing) => {
              within = standing.within;
            },
            // The task's lease on a target ends at its wall-clock limit (`CAP-32`); a worker books its orchestrator's bucket.
            agent_task: {
              task_id: spec.task_id,
              ...(spec.parent_task_id === undefined ? {} : { parent_task_id: spec.parent_task_id }),
              ...(founded === undefined ? {} : { subject: founded }),
              expires_at: new Date(args.deadline_ms ?? now().getTime() + spec.limits.wall_clock_seconds * 1000),
            },
          });
          // A capability that declares confirmation stages its act for a person (`CAP-30`).
          const outcome = cap.confirmation === undefined || within === true ? "done" : "staged";
          recordOutcome(span, outcome);
          // A read grows the task's read set whether it resolved done or staged — its output is answered either way —
          // before anything is written from it, so the row of its answer carries it as lineage.
          const readSet = isRead(cap)
            ? await deps.store.growReadSet({
              task_id: spec.task_id,
              entries: await withDerivedLineage(deps.registry, deps.lineage, readSetEntriesOf(cap, call.input, output)),
            })
            : undefined;
          // `MCP-32`: a list result that is not the whole set says so and carries what the next read adds.
          const set = listCompleteness(output);
          if (set === undefined) return await record({ name: call.name, operation_id, outcome, output }, outcome, readSet);
          const said = { ...(output as object), ...set };
          return await record({ name: call.name, operation_id, outcome, output: said, complete: set.complete }, outcome, readSet);
        } catch (err) {
          if (err instanceof SpendCapReached && err.model_round) {
            recordOutcome(span, "budget_refused");
            return { kind: "budget_refused" } as const;
          }
          const refusal = actRefusalOf(err);
          if (refusal !== undefined) {
            // Recorded as refused; the workflow hands the task off by the outcome's kind (`workflow-core.ts`).
            recordOutcome(span, "refused");
            if (refusal.lease !== undefined) {
              deps.logger.internal("agent_lease_refused", { ...taskFields(spec), operation_id, resource_type: refusal.lease.resource_type });
            } else {
              deps.logger.internal("agent_act_refused", {
                task_id: spec.task_id,
                operation_id,
                capability: cap.name,
                error_code: refusal.error_code,
                correlation_id: spec.correlation_id,
              });
            }
            const refused = await record({ name: call.name, operation_id, outcome: "refused", error_code: refusal.error_code }, "refused");
            return { ...refusal.outcome, result: refused.result } as const;
          }
          if (retryable(err)) {
            deps.logger.internal("agent_act_retry", {
              ...taskFields(spec),
              operation_id,
              error_name: err instanceof Error ? err.name : "unknown",
            });
            throw err;
          }
          recordOutcome(span, "refused");
          deps.logger.internal("agent_act_refused", {
            task_id: spec.task_id,
            operation_id,
            capability: cap.name,
            error_code: codeFor(err),
            correlation_id: spec.correlation_id,
          });
          return await record({ name: call.name, operation_id, outcome: "refused", error_code: codeFor(err) }, "refused");
        }
      });
    },

    /**
     * The task's end. A take-over revokes the envelope first, so no act of
     * the task runs after it; a handoff is posted for the requester, and the
     * kernel gives it to the agent's sponsor when it no longer holds them. The
     * `invoke_agent` span is written here, from the task's start.
     */
    async recordToolResult(args: RecordToolResultArgs): Promise<{ transcript_id: string }> {
      const { spec } = args;
      let result = args.result;
      let lineage: readonly ReadSetEntry[];
      if (args.worker_end === undefined) lineage = await deps.store.readSet({ task_id: spec.task_id });
      else {
        // The worker's end carries text derived from what it read: the orchestrator's read set takes in the worker's.
        const { task_id, end } = args.worker_end;
        const entries = await deps.store.readSet({ task_id });
        lineage = await deps.store.growReadSet({ task_id: spec.task_id, entries });
        result = { ...result, output: { ...(result.output as object), end: end === null ? null : await endOf(task_id, end) } };
      }
      const row = await deps.store.writeTranscript({ id: args.id, task_id: spec.task_id, round: args.round, kind: "tool_result", body: result, lineage, at: now() });
      return { transcript_id: row.id };
    },

    async endTask(args: { spec: AgentTaskSpec; end: TaskEnd; started_at_ms: number; rounds: number; open_worker_task_ids?: readonly string[] }): Promise<void> {
      const { spec, end } = args;
      const at = now();
      // An ended task holds no target (`CAP-32`).
      await deps.authority.leases?.release({ task_id: spec.task_id, now: at });
      // Its workers end with it: terminated, they run no end of their own, so their targets and rows are released here.
      for (const worker_task_id of args.open_worker_task_ids ?? []) {
        await deps.authority.leases?.release({ task_id: worker_task_id, now: at });
        await deps.store.setStatus({ task_id: worker_task_id, status: "stopped", at });
        deps.logger.internal("agent_worker_task_ended", { ...taskFields(spec), worker_task_id });
      }
      let reason = "";
      switch (end.kind) {
        case "completed":
          await deps.store.setStatus({ task_id: spec.task_id, status: "completed", at });
          break;
        case "stopped":
          await deps.store.setStatus({ task_id: spec.task_id, status: "stopped", at });
          break;
        case "taken_over":
          await deps.authority.envelope.revoke({ envelope_id: spec.envelope_id, reason: "take_over", correlation_id: spec.correlation_id });
          deps.logger.internal("agent_task_envelope_revoked", { ...taskFields(spec), by_sub: end.by_sub });
          await deps.store.setStatus({ task_id: spec.task_id, status: "handed_off", at, handoff: await withPlan(spec, end.handoff) });
          break;
        case "handed_off": {
          reason = end.reason;
          // The agent's own handoff after the patch is its transcript row; one an erasure removed hands off ids only.
          const handoff = "handoff" in end ? await withPlan(spec, end.handoff) : withUnreadTriggers(await handoffOf(spec, end.transcript_id), end.unread ?? []);
          await deps.store.setStatus({ task_id: spec.task_id, status: "handed_off", at, handoff });
          // The post holds the handoff the kernel accepts: each field within its cap, the rendered text within its own.
          const fitted = fitHandoff(handoff);
          let posted: { inbox_item_id: string };
          try {
            posted = await deps.authority.inbox.post({
            kind: "handoff",
            app: spec.app,
            ref_id: spec.task_id,
            rendered: renderHandoff(fitted),
            recipient_sub: accountableOf(spec),
            deadline: new Date(at.getTime() + HANDOFF_DEADLINE_SECONDS * 1000),
            handoff: fitted,
            agent_sub: spec.agent.sub,
            requester_sub: accountableOf(spec),
            correlation_id: spec.correlation_id,
          });
          } catch (err) {
            // A refusal the kernel will repeat (it holds neither the requester nor a sponsor) ends the task here, not in retries.
            if (!(err instanceof InboxPostRefused)) throw err;
            deps.logger.internal("agent_task_handoff_refused", { ...taskFields(spec), error_code: err.code });
            break;
          }
          // The kernel picks the recipient; the item id names it.
          deps.logger.internal("agent_task_handoff_posted", { ...taskFields(spec), inbox_item_id: posted.inbox_item_id });
          break;
        }
      }
      deps.logger.internal("agent_task_ended", { ...taskFields(spec), outcome: end.kind, reason, rounds: args.rounds });
      writeInvokeAgentSpan(tracer, {
        spec,
        provider: deps.harness.provider,
        started_at: new Date(args.started_at_ms),
        ended_at: at,
        outcome: end.kind,
        rounds: args.rounds,
        execution_profile: deps.harness.execution_profile,
      });
    },
  };
}

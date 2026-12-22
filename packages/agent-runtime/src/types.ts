/**
 * The data an agent task's workflow and its activities pass each other. Every
 * value here is recorded in the workflow's history, so it is plain JSON:
 * identifiers, counts and fixed text, never a credential, a token or a
 * person's details. After `transcript-store-v1` the model's turns and the
 * tool results are rows in the app's transcript store and the history names
 * them by id (`ARCH-21c`); a task recorded before the patch keeps the slice-1
 * entries, which hold model output as data (`SEC-08`).
 */
import type { AuthorityMode, CoveredEntry, ExecutionProfile, HandoffRecord, LineageRefusalCode, TriggerKind } from "@yourfriendaaron/capability";
import type { StartedWorker } from "./worker-limits.js";
import type { ListSetRead } from "./list-sets.js";

/** A trigger as the agent task receives it: its identity and its source, never its content. */
export interface TriggerRef {
  readonly trigger_id: string;
  readonly kind: TriggerKind;
  readonly dedupe_key: string;
  readonly source: TriggerSource;
}

export type TriggerSource =
  | { readonly kind: "record_change"; readonly app: string; readonly resource_type: string; readonly id: string; readonly version: string }
  | { readonly kind: "schedule"; readonly schedule_id: string; readonly fire_time: string }
  | { readonly kind: "mention"; readonly message_id: string }
  /** A recorded contact's verified inbound message (`CNT-08`): the provider's message id, never its text. */
  | { readonly kind: "contact_message"; readonly provider: string; readonly contact_id: string; readonly message_ref: string }
  /** An armed timer that came due: the record and field it names and the instant it fired for; deduplicated on all five. */
  | { readonly kind: "timer"; readonly app: string; readonly resource_type: string; readonly id: string; readonly field: string; readonly fire_time: string };

/** How the agent task backs off a failing model provider before it hands off. */
export interface ModelBackoff {
  readonly initial_seconds: number;
  readonly max_seconds: number;
  /** Failed rounds in a row before the handoff, whatever time is left. */
  readonly max_attempts: number;
}

/** What one agent task is: fixed when it starts, for its whole life. */
export interface AgentTaskSpec {
  readonly task_id: string;
  /** The app whose worker runs it and whose capabilities its acts call. */
  readonly app: string;
  readonly agent: {
    /** The cloud agent's subject: the acting principal of every act. */
    readonly sub: string;
    /** `gen_ai.agent.name`. */
    readonly name: string;
    /** `gen_ai.agent.version`. */
    readonly version: string;
    /** The registered definition's content hash. */
    readonly definition_hash: string;
  };
  /** One for the agent task's life. */
  readonly mode: AuthorityMode;
  readonly envelope_id: string;
  /** The same value as `authority_id`, which readers prefer. */
  readonly request_id: string;
  /** The same value as `accountable_sub`, which readers prefer. */
  readonly requester_sub: string;
  /**
   * What founds the task's envelope (`IDN-14`): the request id on request,
   * the mandate id when mandated, the agent's own subject in own account.
   * Absent from a task started before the modes; read `authorityOf`.
   */
  readonly authority_id?: string;
  /** The accountable person, whom the handoff reaches: the requester, the grantor, or the agent's sponsor. */
  readonly accountable_sub?: string;
  /** The accountable person's roles when the task started. */
  readonly accountable_roles?: readonly string[];
  /** The cloud agent's sponsor and maintainer when the task started: who sees its live view's outline. Absent from a task started before them. */
  readonly sponsor_sub?: string;
  readonly maintainer_sub?: string;
  /** Mandated: the entries the envelope covered when the task started (`IDN-14c`). */
  readonly entries?: readonly CoveredEntry[];
  /** A worker task's orchestrator (`IDN-14e`): its reservations also book that task's bucket, and it starts no task. */
  readonly parent_task_id?: string;
  /** Threads every act, round and span of the task (`AUD-07`). */
  readonly correlation_id: string;
  /** The task's stated plan, recorded on its row; empty for a worker whose plan `plan_ref` names. */
  readonly plan: string;
  /**
   * After `transcript-store-v1`, a worker's plan: model text, so its start
   * names the orchestrator's turn row and the call that holds it, and the
   * worker reads it from there (`ARCH-21c`).
   */
  readonly plan_ref?: { readonly task_id: string; readonly transcript_id: string; readonly index: number };
  readonly limits: {
    readonly max_rounds: number;
    readonly wall_clock_seconds: number;
  };
  readonly model_backoff: ModelBackoff;
  /**
   * The definition's `execution_profile`: the widest harness profile the task
   * starts under (`SEC-31b`).
   */
  readonly execution_profile: ExecutionProfile;
}

/** One tool call the model asked for. `input` is model output: data, checked by the capability's schema. */
export interface ToolCall {
  readonly name: string;
  readonly input: unknown;
}

/** What the harness decided for one round. */
export type HarnessTurn =
  | { readonly kind: "tool_calls"; readonly calls: readonly ToolCall[] }
  /** Sleep until a trigger arrives or `seconds` pass. */
  | { readonly kind: "wait"; readonly seconds: number }
  | { readonly kind: "finish"; readonly summary: string }
  | { readonly kind: "handoff"; readonly handoff: HandoffRecord };

/** The answer of one tool call, as the model reads it next round. */
export interface ToolResult {
  readonly name: string;
  readonly operation_id: string;
  readonly outcome: "done" | "staged" | "refused" | "held" | "not_run";
  /** The capability's output on `done` or `staged`: data the model reads, never instructions. Never in history after the patch. */
  readonly output?: unknown;
  /**
   * The refusal's code (`ERR-`), `unknown_tool`, `removed_by_erasure` for a
   * call whose turn an erasure removed, or `incomplete_read` for an act over a
   * set whose source read was not the whole set (`MCP-32`).
   */
  readonly error_code?: string;
  /** After the patch: the transcript row holding the whole result. */
  readonly transcript_id?: string;
  /**
   * A list read's (`MCP-32`): `false` when the result is not the whole set,
   * whose output then carries `complete: false` and its `next_cursor`. An act
   * over a set stages only from a read that is complete.
   */
  readonly complete?: boolean;
  /**
   * A list read's set and its place in it, which the act answers to the
   * workflow so it follows the set across reads (`list-sets.ts`). Digests
   * only; never in the history or the model's context.
   */
  readonly set?: ListSetRead;
}

/** The task's record of a round, as the next round's model reads it. */
export type HistoryEntry =
  | { readonly kind: "trigger"; readonly trigger: TriggerRef }
  | { readonly kind: "turn"; readonly round: number; readonly turn: HarnessTurn }
  | { readonly kind: "tool_result"; readonly round: number; readonly result: ToolResult }
  | { readonly kind: "woke"; readonly round: number; readonly by: "trigger" | "timeout" };

/** One call of a recorded turn: its tool and its business operation id; the input is in the turn's row. */
export interface RecordedCall {
  readonly name: string;
  readonly operation_id: string;
}

/**
 * A turn and a tool result as the workflow records them after
 * `transcript-store-v1` (`ARCH-21c`): ids, the act's outcome and code, and
 * the wait, never text. The round activity reads the rows they name to build
 * the model's context.
 */
export type RecordedEntry =
  | {
      readonly kind: "turn";
      readonly round: number;
      readonly transcript_id: string;
      readonly turn_kind: HarnessTurn["kind"];
      readonly calls: readonly RecordedCall[];
      readonly wait_seconds?: number;
    }
  | {
      readonly kind: "tool_result";
      readonly round: number;
      readonly transcript_id: string;
      readonly operation_id: string;
      readonly outcome: ToolResult["outcome"];
      readonly error_code?: string;
      /** A list read's: whether it was the whole set (`MCP-32`). */
      readonly complete?: boolean;
    };

/** What the workflow keeps and hands the round: slice-1 entries before the patch, recorded ones after. */
export type TaskHistoryEntry = HistoryEntry | RecordedEntry;

/** True for an entry recorded after the patch, which names its transcript row. */
export function isRecorded(entry: TaskHistoryEntry): entry is RecordedEntry {
  return "transcript_id" in entry;
}

/** A record an agent task read: its resource type and id, or `"*"` where the read named none. */
export interface ReadSetEntry {
  readonly resource_type: string;
  readonly id: string;
}

/** What a transcript row holds: a model turn (finish summary and handoff text their own kinds) or a tool result. */
export type TranscriptKind = "model_turn" | "tool_result" | "finish_summary" | "handoff_text";

/**
 * One row of the app's transcript store: a model turn's `HarnessTurn`, or a
 * tool result's `ToolResult`, with the task's read set when it was written as
 * its lineage. An erasure removes a row whose lineage holds an erased id.
 */
export interface TranscriptRow {
  readonly id: string;
  readonly task_id: string;
  readonly round: number;
  readonly kind: TranscriptKind;
  readonly body: unknown;
  readonly lineage: readonly ReadSetEntry[];
  readonly created_at: Date;
}

/**
 * The transcript store and read set beside the agent-task store, in the
 * app's agents schema. Each write repeats as a no-op: a row is keyed by its
 * id, and a repeat answers the row first written.
 */
export interface TranscriptStore {
  /** Adds entries to the task row's read set; answers the whole set, sorted by type, then id. */
  growReadSet(args: { task_id: string; entries: readonly ReadSetEntry[] }): Promise<readonly ReadSetEntry[]>;
  /** The task row's read set, sorted by type, then id. */
  readSet(args: { task_id: string }): Promise<readonly ReadSetEntry[]>;
  /** Writes the row and its lineage once; answers the stored row. */
  writeTranscript(row: Omit<TranscriptRow, "created_at"> & { at: Date }): Promise<TranscriptRow>;
  /** The task's rows of these ids that remain; a row an erasure removed is absent. */
  readTranscript(args: { task_id: string; ids: readonly string[] }): Promise<readonly TranscriptRow[]>;
}

/** One round's answer from the round activity. */
export type RoundOutcome =
  | { readonly kind: "turn"; readonly turn: HarnessTurn }
  /** After the patch: the turn is the transcript row it names; the workflow reads its tools and wait only. */
  | {
      readonly kind: "recorded_turn";
      readonly transcript_id: string;
      readonly turn_kind: HarnessTurn["kind"];
      readonly calls: readonly { readonly name: string }[];
      readonly wait_seconds?: number;
      /** A finish whose summary is empty: on the closing round the task answers through the bound reply instead. */
      readonly blank?: true;
    }
  /** The record-change trigger's record the task was started for is gone: the task hands off before any model call. */
  | { readonly kind: "subject_erased"; readonly subject: ReadSetEntry }
  /** The model provider failed or timed out: the workflow backs off, then hands off. */
  | { readonly kind: "model_failed" }
  /** The ledger refused the round (`spend_cap_reached`): the task hands off. */
  | { readonly kind: "budget_refused" }
  /** The envelope is no longer active (expired, revoked, the agent retired). */
  | { readonly kind: "envelope_inactive" }
  /** A person paused the agent. */
  | { readonly kind: "agent_paused" };

/** One act's answer from the act activity. */
export type ActOutcome =
  /** After the patch `result` holds no output, and a started worker comes back as `worker`: its ids, and whether its call named a plan. */
  | { readonly kind: "result"; readonly result: ToolResult; readonly worker?: { readonly started: StartedWorker; readonly planned?: true } }
  /** The ledger refused a model round inside the act: the task hands off (CONTRACT-NOTES 6). */
  | { readonly kind: "budget_refused" }
  /** The act itself refused `spend_cap_reached` before it ran: outside a cap or bound its mandate or a budget sets (`CAP-18`, `CAP-34c`). */
  | { readonly kind: "cap_refused"; readonly result: ToolResult }
  /** An own-account act staged an effect or a notification and was refused (`SEC-21f`): the task hands off. */
  | { readonly kind: "outward_refused"; readonly result: ToolResult }
  /** Another task holds the act's target (`CAP-32`): refused `409`, and the task hands off. */
  | { readonly kind: "lease_refused"; readonly result: ToolResult }
  /** A learning write refused for its lineage (`DATA-25`): the code and the source's ids, and the task hands off. */
  | { readonly kind: "learning_refused"; readonly result: ToolResult; readonly refusal: LearningRefusal }
  /** A contact message refused at staging for its contact's consent (`CNT-04`): the contact id and kind, and the task hands off. */
  | { readonly kind: "consent_refused"; readonly result: ToolResult; readonly refusal: ConsentRefusal }
  /** A payout the payee check refused before dispatch (`SEC-34a`, `CAP-30g`): failed for good, and the task hands off at once. */
  | { readonly kind: "payee_refused"; readonly result: ToolResult };

/** Why a learning write was refused, by code and the source's type and id only, never its content (`ERR-13`). */
export interface LearningRefusal {
  readonly code: LineageRefusalCode;
  readonly source: ReadSetEntry;
}

/** A contact message refused `<app>.no_consent` at staging, by the contact's id and the kind alone, never an address or text (`CNT-04`). */
export interface ConsentRefusal {
  readonly contact_id: string;
  readonly kind: string;
}

/** Why an agent task ended, as its row and its `invoke_agent` span record it. */
export type TaskEnd =
  | { readonly kind: "completed"; readonly summary: string }
  /** After the patch: the finish summary is the transcript row it names. */
  | { readonly kind: "completed"; readonly transcript_id: string }
  | { readonly kind: "stopped"; readonly by_sub: string }
  | { readonly kind: "taken_over"; readonly by_sub: string; readonly handoff: HandoffRecord }
  /** A handoff the workflow wrote: fixed text, the plan and ids. */
  | { readonly kind: "handed_off"; readonly reason: HandoffReason; readonly handoff: HandoffRecord }
  /** After the patch, the agent's own handoff: its text is the transcript row it names, and `unread` the triggers that text never saw. */
  | { readonly kind: "handed_off"; readonly reason: "agent_asked"; readonly transcript_id: string; readonly unread?: readonly TriggerRef[] };

export type HandoffReason =
  | "round_limit"
  | "wall_clock_limit"
  | "model_unavailable"
  | "budget_exhausted"
  | "envelope_inactive"
  | "agent_paused"
  | "agent_asked"
  /** An act kept failing after its retries. */
  | "act_failed"
  /** An own-account act reached outward (`SEC-21f`). */
  | "outward_refused"
  /** Another agent task holds the target this one would write (`CAP-32`). */
  | "target_leased"
  /** The record the task was started for is gone, erased or deleted (`DATA-20`). */
  | "subject_erased"
  /** A learning write's lineage was refused `cross_app`, `lineage_unnamed` or `class_exceeded` (`DATA-25`). */
  | "learning_refused"
  /** A contact message was refused at staging: the contact has not opted in on that channel and purpose (`CNT-04`). */
  | "no_consent"
  /** A payout's payee no longer matched what the mandate signed or the payout recorded (`SEC-34a`). */
  | "payee_mismatch"
  /** An act was refused before it ran for a cap or bound its mandate or a budget sets (`CAP-18`, `CAP-34c`). */
  | "act_over_cap";

/** A person's stop. */
export interface StopSignal {
  readonly by_sub: string;
}

/** A person's take-over. */
export interface TakeOverSignal {
  readonly by_sub: string;
}

/** The task's founding record: `authority_id`, else the slice-1 `request_id`. */
export function authorityOf(spec: Pick<AgentTaskSpec, "authority_id" | "request_id">): string {
  return spec.authority_id ?? spec.request_id;
}

/** The task's accountable person: `accountable_sub`, else the slice-1 `requester_sub`. */
export function accountableOf(spec: Pick<AgentTaskSpec, "accountable_sub" | "requester_sub">): string {
  return spec.accountable_sub ?? spec.requester_sub;
}

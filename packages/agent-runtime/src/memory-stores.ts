/**
 * In-memory trigger, timer and agent-task stores, for an app's tests and this
 * package's. They keep the PostgreSQL stores' keys: a trigger is unique per
 * (agent, dedupe key), an armed timer per (agent, resource type, record,
 * field), a step per (task, step), an act per operation id, a
 * cost per reservation, a transcript row per id, and a second create of one
 * task id changes nothing.
 */
import { wellFormedAuditText } from "@yourfriendaaron/capability";
import type { AgentTaskStatus, AgentTaskStore, AuthorityMode, ExecutionProfile, HandoffRecord } from "@yourfriendaaron/capability";
import { mergeReadSet } from "./read-set.js";
import type { ArmedTimer, TimerKey, TimerStore, TriggerRecord, TriggerStore } from "./triggers.js";
import type { ReadSetEntry, TranscriptRow, TranscriptStore } from "./types.js";

/** Code-unit order, the tie-break the PostgreSQL stores' `ORDER BY` gives identifiers of one case and charset. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every string in `value`, keys included, with the code points PostgreSQL
 * `jsonb` refuses replaced, as the PostgreSQL store keeps model and vendor text.
 */
function storable<T>(value: T): T {
  if (typeof value === "string") return wellFormedAuditText(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => storable(item)) as T;
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [wellFormedAuditText(key), storable(item)])) as T;
  }
  return value;
}

export interface MemoryTriggerStore extends TriggerStore {
  readonly rows: TriggerRecord[];
}

export function createMemoryTriggerStore(): MemoryTriggerStore {
  const rows: TriggerRecord[] = [];
  const update = (trigger_id: string, patch: (row: TriggerRecord) => TriggerRecord): void => {
    const index = rows.findIndex((row) => row.trigger_id === trigger_id);
    const row = rows[index];
    if (row !== undefined) rows[index] = patch(row);
  };
  return {
    rows,
    async record(trigger) {
      const existing = rows.find((row) => row.agent_sub === trigger.agent_sub && row.dedupe_key === trigger.dedupe_key);
      if (existing !== undefined) return { trigger: existing, created: false };
      const { at, ...fields } = trigger;
      const row: TriggerRecord = { ...fields, recorded_at: at, attempts: 0 };
      rows.push(row);
      return { trigger: row, created: true };
    },
    async pending({ limit }) {
      return rows
        .filter((row) => row.dispatched_at === undefined)
        .sort((a, b) => a.attempts - b.attempts || a.recorded_at.getTime() - b.recorded_at.getTime() || compare(a.trigger_id, b.trigger_id))
        .slice(0, limit);
    },
    async markDispatched({ trigger_id, task_id, at }) {
      // The first dispatch stands, as the store's `dispatched_at IS NULL` guard keeps it.
      update(trigger_id, (row) => {
        if (row.dispatched_at !== undefined) return row;
        return task_id === null ? { ...row, dispatched_at: at } : { ...row, dispatched_at: at, task_id };
      });
    },
    async markFailed({ trigger_id, error, at }) {
      // A run that lost the race to another's dispatch writes nothing on it.
      update(trigger_id, (row) => (row.dispatched_at !== undefined ? row : { ...row, attempts: row.attempts + 1, last_error: error, failed_at: at }));
    },
  };
}

export interface MemoryTimerStore extends TimerStore {
  readonly rows: ArmedTimer[];
}

/** The armed timers, one per (agent, resource type, record, field), as runtime-pg's `agent_timer` keeps them. */
export function createMemoryTimerStore(): MemoryTimerStore {
  const rows: ArmedTimer[] = [];
  const indexOf = (key: TimerKey): number =>
    rows.findIndex((row) => row.agent_sub === key.agent_sub && row.resource_type === key.resource_type && row.record_id === key.record_id && row.field === key.field);
  return {
    rows,
    async arm(timer) {
      const { at, ...fields } = timer;
      const index = indexOf(timer);
      const row = rows[index];
      if (row === undefined) {
        rows.push({ ...fields, armed_at: at });
        return "armed";
      }
      if (row.fire_at.getTime() === timer.fire_at.getTime()) return "unchanged";
      rows[index] = { ...fields, armed_at: at };
      return "moved";
    },
    async disarm(key) {
      const index = indexOf(key);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
    async due({ now, limit }) {
      return rows
        .filter((row) => row.fired_at === undefined && row.fire_at.getTime() <= now.getTime())
        .sort(
          (a, b) =>
            a.fire_at.getTime() - b.fire_at.getTime() ||
            compare(a.agent_sub, b.agent_sub) ||
            compare(a.resource_type, b.resource_type) ||
            compare(a.record_id, b.record_id) ||
            compare(a.field, b.field),
        )
        .slice(0, limit);
    },
    async markFired(args) {
      const index = indexOf(args);
      const row = rows[index];
      if (row !== undefined && row.fired_at === undefined && row.fire_at.getTime() === args.fire_at.getTime()) rows[index] = { ...row, fired_at: args.at };
    },
  };
}

export interface MemoryAgentTask {
  task_id: string;
  agent_sub: string;
  definition_hash: string;
  mode: AuthorityMode;
  envelope_id: string;
  requester_sub: string;
  trigger_id: string;
  plan: string;
  /** The profile of the harness it runs under (`SEC-31b`). */
  execution_profile: ExecutionProfile;
  /** The cloud agent's sponsor and maintainer when the task started. */
  sponsor_sub?: string | undefined;
  maintainer_sub?: string | undefined;
  status: AgentTaskStatus;
  status_at?: Date;
  handoff?: HandoffRecord;
  steps: { step: number; kind: "model" | "tool" | "wait" | "signal"; summary: string; at: Date }[];
  acts: { operation_id: string; capability: string; outcome: "done" | "staged" | "refused" | "held"; at: Date }[];
  costs: { reservation_id: string; amount_micro: number; currency: string }[];
  /** The records its acts read, sorted by type, then id: the `read_set` column. */
  read_set: ReadSetEntry[];
}

export interface MemoryAgentTaskStore extends AgentTaskStore, TranscriptStore {
  readonly tasks: Map<string, MemoryAgentTask>;
  /** The transcript store by row id; a test deletes a row here as an erasure would. */
  readonly transcript: Map<string, TranscriptRow>;
}

export function createMemoryAgentTaskStore(): MemoryAgentTaskStore {
  const tasks = new Map<string, MemoryAgentTask>();
  const transcript = new Map<string, TranscriptRow>();
  const task = (task_id: string): MemoryAgentTask => {
    const found = tasks.get(task_id);
    if (found === undefined) throw new Error(`No agent task ${task_id}.`);
    return found;
  };
  return {
    tasks,
    transcript,
    async create(args) {
      if (tasks.has(args.task_id)) return;
      tasks.set(args.task_id, { ...args, plan: wellFormedAuditText(args.plan), status: "pending", steps: [], acts: [], costs: [], read_set: [] });
    },
    async growReadSet({ task_id, entries }) {
      const row = task(task_id);
      row.read_set = mergeReadSet(row.read_set, entries);
      return [...row.read_set];
    },
    async readSet({ task_id }) {
      return [...task(task_id).read_set];
    },
    async writeTranscript({ at, ...row }) {
      task(row.task_id);
      const stored = transcript.get(row.id);
      if (stored !== undefined) {
        if (stored.task_id !== row.task_id) throw new Error(`transcript row ${row.id} is held by another task.`);
        return stored;
      }
      // A copy with its lineage deduplicated and sorted as the read set is, as a row read back from the database is.
      const written: TranscriptRow = structuredClone({ ...row, body: storable(row.body), lineage: mergeReadSet([], row.lineage), created_at: at });
      transcript.set(row.id, written);
      return written;
    },
    async readTranscript({ task_id, ids }) {
      return ids.flatMap((id) => {
        const row = transcript.get(id);
        return row === undefined || row.task_id !== task_id ? [] : [structuredClone(row)];
      });
    },
    async appendStep({ task_id, ...step }) {
      const row = task(task_id);
      if (!row.steps.some((s) => s.step === step.step)) row.steps.push(step);
    },
    async recordAct({ task_id, ...act }) {
      const row = task(task_id);
      if (!row.acts.some((a) => a.operation_id === act.operation_id)) row.acts.push({ ...act, capability: wellFormedAuditText(act.capability) });
    },
    async recordCost({ task_id, ...cost }) {
      const row = task(task_id);
      if (!row.costs.some((c) => c.reservation_id === cost.reservation_id)) row.costs.push(cost);
    },
    async setStatus({ task_id, status, at, handoff }) {
      const row = task(task_id);
      row.status = status;
      row.status_at = at;
      if (handoff !== undefined) row.handoff = storable(handoff);
    },
  };
}

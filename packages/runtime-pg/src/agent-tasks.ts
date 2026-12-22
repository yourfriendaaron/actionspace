// SECURITY: the transcript store's row-level security and the erasure role's delete, `contracts/security.md` "Security-sensitive paths".
/**
 * The agents domain over PostgreSQL (as-fsy slice 1): the migration template
 * of an app's agent tasks and triggers, the `AgentTaskStore` the agent-task
 * worker's activities write through, with the read set and the transcript
 * store beside it, the trigger store the drain and the mention trigger
 * capability use, and the timer store a timer trigger fires from
 * (`@yourfriendaaron/agent-runtime`'s `TriggerStore`, `TimerStore` and
 * `TranscriptStore`, which this matches by shape so runtime-pg depends on no
 * engine).
 *
 * `renderAgentTasksMigration` renders the schema for the app's migrations
 * directory, where it is committed as a numbered file and applied by the
 * runner (`DATA-03`); an app that runs no agent task carries none. An app
 * whose committed one predates the timer trigger commits
 * `renderAgentTriggersTimerMigration`'s upgrade after it, and one that
 * predates the live task view `renderAgentTasksViewersMigration`'s. Every
 * write is keyed and repeats as a no-op, because Temporal runs an activity
 * at least once: a task by its id, a step by (task, step), an act by its
 * operation id, a cost by its reservation, a trigger by (agent, dedupe key),
 * a transcript row by its id, written with its lineage in one statement so
 * no row exists without the read set it was written under (`DATA-20`).
 * The worker and the drain are long-lived callers outside a request, so they
 * hold a pool; a trigger recorded by a capability runs on that capability's
 * unit instead.
 */

import { fileURLToPath } from "node:url";
import { wellFormedAuditText } from "@yourfriendaaron/capability";
import type { AgentTaskStatus, AgentTaskStore, DerivedTranscripts, HandoffRecord, UnitHandle } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { storedJson } from "./stored-json.js";
import type { Queryable } from "./types.js";

export const AGENT_TASKS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/agent-tasks.sql", import.meta.url),
);

/** The timer trigger's upgrade of an app whose agent-tasks migration predates it. */
export const AGENT_TRIGGERS_TIMER_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/agent-triggers-timer.sql", import.meta.url),
);

/** The live task view's upgrade of an app whose agent-tasks migration predates it. */
export const AGENT_TASKS_VIEWERS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/agent-tasks-viewers.sql", import.meta.url),
);

/** The schema the rendered migration creates unless the app names another. */
export const AGENT_TASKS_SCHEMA = "agents";

/** The agents domain's tables, schema-qualified. */
export interface AgentTasksTables {
  agent_triggers: string;
  agent_tasks: string;
  agent_task_steps: string;
  agent_task_acts: string;
  agent_task_costs: string;
  /** The transcript store: a task's model turns and tool results. */
  transcript: string;
  /** Each transcript row's lineage, one row per source, indexed by source. */
  transcript_lineage: string;
  /** The armed timers a timer trigger fires from. */
  agent_timer: string;
}

/** The table names the rendered migration creates in `schema`. */
export function agentTasksTables(schema = AGENT_TASKS_SCHEMA): AgentTasksTables {
  const name = assertIdentifier(schema, "agents schema");
  return {
    agent_triggers: `${name}.agent_triggers`,
    agent_tasks: `${name}.agent_tasks`,
    agent_task_steps: `${name}.agent_task_steps`,
    agent_task_acts: `${name}.agent_task_acts`,
    agent_task_costs: `${name}.agent_task_costs`,
    transcript: `${name}.transcript`,
    transcript_lineage: `${name}.transcript_lineage`,
    agent_timer: `${name}.agent_timer`,
  };
}

/** The table names the rendered migration creates in the default `agents` schema. */
export const AGENT_TASKS_TABLES: Readonly<AgentTasksTables> = Object.freeze(agentTasksTables());

export interface AgentTasksMigrationOptions {
  /** The agents domain's schema. Default `"agents"`; a lowercase identifier. */
  schema?: string;
}

function renderTemplateIn(path: string, label: string, options: AgentTasksMigrationOptions): string {
  return renderTemplate(path, { SCHEMA: assertIdentifier(options.schema ?? AGENT_TASKS_SCHEMA, "agents schema") }, label);
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderAgentTasksMigration(options: AgentTasksMigrationOptions = {}): string {
  return renderTemplateIn(AGENT_TASKS_MIGRATION_TEMPLATE, "agent-tasks", options);
}

/**
 * The upgrade an app whose committed agent-tasks migration predates the timer
 * trigger commits as its next migration, in the same schema: it widens the
 * trigger kinds to the current template's list and creates `agent_timer`.
 */
export function renderAgentTriggersTimerMigration(options: AgentTasksMigrationOptions = {}): string {
  return renderTemplateIn(AGENT_TRIGGERS_TIMER_MIGRATION_TEMPLATE, "agent-triggers-timer", options);
}

/**
 * The upgrade an app whose committed agent-tasks migration predates the live
 * task view commits as its next migration, in the same schema: it adds the
 * task row's `sponsor_sub` and `maintainer_sub`.
 */
export function renderAgentTasksViewersMigration(options: AgentTasksMigrationOptions = {}): string {
  return renderTemplateIn(AGENT_TASKS_VIEWERS_MIGRATION_TEMPLATE, "agent-tasks-viewers", options);
}

export interface AgentTasksTableRoles {
  /** The agent-task worker's role: it writes the task tables and reads its triggers. */
  worker: string;
  /** The roles that record triggers, arm timers and drain them: the app's runtime role, whose capabilities and tick run there. */
  triggers: readonly string[];
  /**
   * The roles an erasure runs as (`DATA-20a`): each domain's runtime role whose
   * `erase_derived` runs there. Each reads and deletes transcript rows and their
   * lineage, and nothing else here.
   */
  erasure?: string | readonly string[];
  /**
   * The roles `read_agent_task` runs as (agent-runtime's live view): each
   * reads a task's id, requester, sponsor, maintainer and status, and its
   * steps, acts and costs, and nothing else here: no plan, envelope or
   * transcript row.
   */
  viewers?: readonly string[];
}

/**
 * Least privilege on the agents tables; every statement is safe to repeat.
 * The erasure role deletes transcript rows and their lineage, and the trigger
 * roles a disarmed timer; nothing else is deleted.
 */
export function agentTasksTableGrants(roles: AgentTasksTableRoles, tables: AgentTasksTables = AGENT_TASKS_TABLES): string[] {
  const worker = assertIdentifier(roles.worker, "agent-task worker role");
  const triggers = roles.triggers.map((name) => assertIdentifier(name, "trigger role"));
  const erasures = (roles.erasure === undefined ? [] : typeof roles.erasure === "string" ? [roles.erasure] : [...roles.erasure]).map((name) =>
    assertIdentifier(name, "erasure role"),
  );
  if (triggers.includes(worker)) {
    throw new Error("runtime-pg: the agent-task worker role must be distinct from the trigger roles.");
  }
  if (erasures.includes(worker)) throw new Error("runtime-pg: the erasure role must be distinct from the agent-task worker role.");
  const viewers = (roles.viewers ?? []).map((name) => assertIdentifier(name, "agent-task viewer role"));
  if (viewers.includes(worker)) throw new Error("runtime-pg: an agent-task viewer role must be distinct from the agent-task worker role.");
  const named = Object.fromEntries(Object.entries(tables).map(([key, value]) => [key, assertTableName(value, `tables.${key}`)])) as unknown as AgentTasksTables;
  const schemas = [...new Set(Object.values(named).map((name) => name.split(".")[0] as string))];
  const taskTables = [named.agent_tasks, named.agent_task_steps, named.agent_task_acts, named.agent_task_costs, named.transcript, named.transcript_lineage];
  const users = [...new Set([worker, ...triggers, ...erasures, ...viewers])];
  return [
    ...schemas.flatMap((schema) => users.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`)),
    ...taskTables.map((table) => `GRANT SELECT, INSERT ON TABLE ${table} TO ${worker}`),
    `GRANT UPDATE (status, status_at, handoff, read_set) ON TABLE ${named.agent_tasks} TO ${worker}`,
    `GRANT SELECT ON TABLE ${named.agent_triggers} TO ${worker}`,
    ...triggers.flatMap((to) => [
      `GRANT SELECT, INSERT ON TABLE ${named.agent_triggers} TO ${to}`,
      `GRANT UPDATE (dispatched_at, task_id, attempts, last_error, failed_at) ON TABLE ${named.agent_triggers} TO ${to}`,
      `GRANT SELECT, INSERT, DELETE ON TABLE ${named.agent_timer} TO ${to}`,
      `GRANT UPDATE (app, fire_at, armed_at, fired_at) ON TABLE ${named.agent_timer} TO ${to}`,
    ]),
    // The row-level security policies read the task's row, so the erasure role sees its id and nothing else of it.
    ...[...new Set(erasures)].flatMap((erasure) => [
      `GRANT SELECT (task_id) ON TABLE ${named.agent_tasks} TO ${erasure}`,
      `GRANT SELECT, DELETE ON TABLE ${named.transcript} TO ${erasure}`,
      `GRANT SELECT, DELETE ON TABLE ${named.transcript_lineage} TO ${erasure}`,
    ]),
    ...[...new Set(viewers)].flatMap((viewer) => [
      `GRANT SELECT (task_id, requester_sub, sponsor_sub, maintainer_sub, status) ON TABLE ${named.agent_tasks} TO ${viewer}`,
      `GRANT SELECT ON TABLE ${named.agent_task_steps} TO ${viewer}`,
      `GRANT SELECT ON TABLE ${named.agent_task_acts} TO ${viewer}`,
      `GRANT SELECT ON TABLE ${named.agent_task_costs} TO ${viewer}`,
    ]),
  ];
}

export interface PgAgentTasksConfig {
  /** A pool: the worker's activities run outside any request. */
  db: Queryable;
  /** Default `AGENT_TASKS_TABLES`; `agentTasksTables(schema)` for another schema. */
  tables?: AgentTasksTables;
}

/** A record an agent task read, or `id: "*"` for a whole type. */
export interface AgentReadSetEntry {
  readonly resource_type: string;
  readonly id: string;
}

export type AgentTranscriptKind = "model_turn" | "tool_result" | "finish_summary" | "handoff_text";

/** One transcript row with its lineage: the task's read set when it was written. */
export interface AgentTranscriptRow {
  readonly id: string;
  readonly task_id: string;
  readonly round: number;
  readonly kind: AgentTranscriptKind;
  readonly body: unknown;
  readonly lineage: readonly AgentReadSetEntry[];
  readonly created_at: Date;
}

/** The read set and the transcript store, as agent-runtime's `TranscriptStore` reads them. */
export interface PgAgentTranscriptStore {
  growReadSet(args: { task_id: string; entries: readonly AgentReadSetEntry[] }): Promise<readonly AgentReadSetEntry[]>;
  readSet(args: { task_id: string }): Promise<readonly AgentReadSetEntry[]>;
  writeTranscript(row: Omit<AgentTranscriptRow, "created_at"> & { at: Date }): Promise<AgentTranscriptRow>;
  readTranscript(args: { task_id: string; ids: readonly string[] }): Promise<readonly AgentTranscriptRow[]>;
}

function readSetOf(value: unknown): AgentReadSetEntry[] {
  return Array.isArray(value)
    ? value.map((entry: Record<string, unknown>) => ({ resource_type: String(entry["resource_type"]), id: String(entry["id"]) }))
    : [];
}

/** The agent-task store: each write repeats as a no-op, so an activity retried after it landed changes nothing. */
export function createPgAgentTaskStore(config: PgAgentTasksConfig): AgentTaskStore & PgAgentTranscriptStore {
  const tables = config.tables ?? AGENT_TASKS_TABLES;
  const tasks = assertTableName(tables.agent_tasks, "tables.agent_tasks");
  const steps = assertTableName(tables.agent_task_steps, "tables.agent_task_steps");
  const acts = assertTableName(tables.agent_task_acts, "tables.agent_task_acts");
  const costs = assertTableName(tables.agent_task_costs, "tables.agent_task_costs");
  const transcript = assertTableName(tables.transcript, "tables.transcript");
  const lineage = assertTableName(tables.transcript_lineage, "tables.transcript_lineage");
  const db = config.db;
  const transcriptRow = (row: Record<string, unknown>): AgentTranscriptRow => ({
    id: String(row["id"]),
    task_id: String(row["task_id"]),
    round: Number(row["round"]),
    kind: row["kind"] as AgentTranscriptKind,
    body: row["body"],
    lineage: readSetOf(row["lineage"]),
    created_at: row["created_at"] as Date,
  });
  /** The task's rows of these ids, each with its lineage sorted as the read set is. */
  const rowsOf = async (task_id: string, ids: readonly string[]): Promise<AgentTranscriptRow[]> => {
    const result = await db.query(
      `SELECT r.id, r.task_id, r.round, r.kind, r.body, r.created_at,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('resource_type', l.source_type, 'id', l.source_id)
                                         ORDER BY l.source_type COLLATE "C", l.source_id COLLATE "C")
                        FROM ${lineage} l WHERE l.transcript_id = r.id), '[]'::jsonb) AS lineage
         FROM ${transcript} r WHERE r.task_id = $1 AND r.id = ANY($2::text[])`,
      [task_id, [...ids]],
    );
    return result.rows.map(transcriptRow);
  };
  return {
    async growReadSet(args) {
      // One statement: a concurrent grow waits on the row's lock and unions onto the set it committed.
      const result = await db.query(
        `UPDATE ${tasks} SET read_set = (
           -- Sorted by type, then id, in code-unit order whatever the database's collation.
           SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'resource_type' COLLATE "C", entry->>'id' COLLATE "C"), '[]'::jsonb) FROM (
             SELECT jsonb_array_elements(read_set) AS entry
             UNION SELECT jsonb_build_object('resource_type', e->>'resource_type', 'id', e->>'id') FROM jsonb_array_elements($2::jsonb) AS e
           ) AS merged)
         WHERE task_id = $1
         RETURNING read_set`,
        [args.task_id, JSON.stringify(args.entries)],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error(`runtime-pg: no agent task ${args.task_id} to grow the read set of.`);
      return readSetOf(row["read_set"]);
    },
    async readSet(args) {
      const result = await db.query(`SELECT read_set FROM ${tasks} WHERE task_id = $1`, [args.task_id]);
      return readSetOf(result.rows[0]?.["read_set"]);
    },
    async writeTranscript(args) {
      // The row and its lineage in one statement: a repeat inserts neither, and answers the row first written.
      await db.query(
        `WITH written AS (
           INSERT INTO ${transcript} (id, task_id, round, kind, body, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           ON CONFLICT (id) DO NOTHING
           RETURNING id, task_id)
         INSERT INTO ${lineage} (transcript_id, task_id, source_type, source_id)
         SELECT DISTINCT w.id, w.task_id, e->>'resource_type', e->>'id' FROM written w, jsonb_array_elements($7::jsonb) AS e`,
        [args.id, args.task_id, args.round, args.kind, storedJson(args.body), args.at, JSON.stringify(args.lineage)],
      );
      const [row] = await rowsOf(args.task_id, [args.id]);
      if (row === undefined) throw new Error(`runtime-pg: transcript row ${args.id} is held by another task.`);
      return row;
    },
    async readTranscript(args) {
      if (args.ids.length === 0) return [];
      return rowsOf(args.task_id, args.ids);
    },
    async create(args) {
      // `SEC-31b`: a task's row records the profile of the harness it ran under; one with none is not recorded.
      if (args.execution_profile === undefined) throw new Error("An agent task is created with the execution profile of its harness (SEC-31b).");
      await db.query(
        `INSERT INTO ${tasks} (task_id, agent_sub, definition_hash, mode, envelope_id, requester_sub, sponsor_sub, maintainer_sub, trigger_id, plan, execution_profile)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (task_id) DO NOTHING`,
        [
          args.task_id,
          args.agent_sub,
          args.definition_hash,
          args.mode,
          args.envelope_id,
          args.requester_sub,
          args.sponsor_sub ?? null,
          args.maintainer_sub ?? null,
          args.trigger_id,
          wellFormedAuditText(args.plan),
          JSON.stringify(args.execution_profile),
        ],
      );
    },
    async appendStep(args) {
      await db.query(
        `INSERT INTO ${steps} (task_id, step, kind, summary, at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (task_id, step) DO NOTHING`,
        [args.task_id, args.step, args.kind, args.summary, args.at],
      );
    },
    async recordAct(args) {
      await db.query(
        `INSERT INTO ${acts} (operation_id, task_id, capability, outcome, at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (operation_id) DO NOTHING`,
        // A call to a tool that does not exist is recorded under the name the model gave it.
        [args.operation_id, args.task_id, wellFormedAuditText(args.capability), args.outcome, args.at],
      );
    },
    async recordCost(args) {
      await db.query(
        `INSERT INTO ${costs} (reservation_id, task_id, amount_micro, currency) VALUES ($1, $2, $3, $4)
         ON CONFLICT (reservation_id) DO NOTHING`,
        [args.reservation_id, args.task_id, args.amount_micro, args.currency],
      );
    },
    async setStatus(args: { task_id: string; status: AgentTaskStatus; at: Date; handoff?: HandoffRecord }) {
      await db.query(
        `UPDATE ${tasks} SET status = $2, status_at = $3, handoff = COALESCE($4::jsonb, handoff) WHERE task_id = $1`,
        [args.task_id, args.status, args.at, args.handoff === undefined ? null : storedJson(args.handoff)],
      );
    },
  };
}

export interface PgTranscriptErasureConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `AGENT_TASKS_TABLES`; `agentTasksTables(schema)` for another schema. */
  tables?: AgentTasksTables;
}

/**
 * `DATA-20a`. The transcript store as a domain's `erase_derived` reaches it,
 * on that erasure's unit, whose role is one of `agentTasksTableGrants`'s
 * erasure roles: one statement deletes every transcript row whose lineage
 * holds one of the sources, found by the source index, and its lineage rows
 * go with it. A task whose row is removed renders the marker in its next
 * round and proceeds.
 */
export function createPgTranscriptErasure(config: PgTranscriptErasureConfig): DerivedTranscripts {
  const tables = config.tables ?? AGENT_TASKS_TABLES;
  const transcript = assertTableName(tables.transcript, "tables.transcript");
  const lineage = assertTableName(tables.transcript_lineage, "tables.transcript_lineage");
  return {
    async removeDerivedFrom({ sources, unit }) {
      if (sources.length === 0) return 0;
      const found = await config.handleOf(unit).query(
        `WITH reached AS (
           SELECT DISTINCT l.transcript_id FROM ${lineage} l
            WHERE (l.source_type, l.source_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))),
         gone AS (DELETE FROM ${transcript} t USING reached r WHERE t.id = r.transcript_id RETURNING 1)
         SELECT count(*)::int AS deleted FROM gone`,
        [sources.map((source) => source.resource_type), sources.map((source) => source.id)],
      );
      return Number(found.rows[0]?.["deleted"] ?? 0);
    },
  };
}

/** A trigger's source: identifiers only. */
export type AgentTriggerSource =
  | { readonly kind: "record_change"; readonly app: string; readonly resource_type: string; readonly id: string; readonly version: string }
  | { readonly kind: "schedule"; readonly schedule_id: string; readonly fire_time: string }
  | { readonly kind: "mention"; readonly message_id: string }
  | { readonly kind: "contact_message"; readonly provider: string; readonly contact_id: string; readonly message_ref: string }
  | { readonly kind: "timer"; readonly app: string; readonly resource_type: string; readonly id: string; readonly field: string; readonly fire_time: string };

export interface AgentTriggerRow {
  readonly trigger_id: string;
  readonly agent_sub: string;
  readonly app: string;
  readonly source: AgentTriggerSource;
  readonly dedupe_key: string;
  readonly correlation_id: string;
  readonly recorded_at: Date;
  readonly dispatched_at?: Date;
  readonly task_id?: string;
  readonly attempts: number;
  readonly last_error?: string;
  readonly failed_at?: Date;
}

export interface PgAgentTriggerStore {
  record(
    trigger: Omit<AgentTriggerRow, "recorded_at" | "dispatched_at" | "task_id" | "attempts" | "last_error" | "failed_at"> & { at: Date },
    db?: unknown,
  ): Promise<{ trigger: AgentTriggerRow; created: boolean }>;
  pending(args: { limit: number }): Promise<readonly AgentTriggerRow[]>;
  markDispatched(args: { trigger_id: string; task_id: string | null; at: Date }): Promise<void>;
  markFailed(args: { trigger_id: string; error: string; at: Date }): Promise<void>;
}

export interface PgAgentTriggerConfig extends PgAgentTasksConfig {
  /** The capability's unit for a trigger it records (`ctx.db`); `(db) => pgHandleOf({ handle: db })`. */
  handleOf?: (db: unknown) => Queryable;
}

function triggerRow(row: Record<string, unknown>): AgentTriggerRow {
  const optional = <K extends string, V>(key: K, value: V | null | undefined): Partial<Record<K, V>> =>
    value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>);
  return {
    trigger_id: String(row["trigger_id"]),
    agent_sub: String(row["agent_sub"]),
    app: String(row["app"]),
    source: row["source"] as AgentTriggerSource,
    dedupe_key: String(row["dedupe_key"]),
    correlation_id: String(row["correlation_id"]),
    recorded_at: row["recorded_at"] as Date,
    attempts: Number(row["attempts"]),
    ...optional("dispatched_at", row["dispatched_at"] as Date | null),
    ...optional("task_id", row["task_id"] as string | null),
    ...optional("last_error", row["last_error"] as string | null),
    ...optional("failed_at", row["failed_at"] as Date | null),
  };
}

/** The trigger store: an insert that a repeat of the same source answers with the stored row. */
export function createPgAgentTriggerStore(config: PgAgentTriggerConfig): PgAgentTriggerStore {
  const triggers = assertTableName((config.tables ?? AGENT_TASKS_TABLES).agent_triggers, "tables.agent_triggers");
  return {
    async record(trigger, unit) {
      const db = unit === undefined || config.handleOf === undefined ? config.db : config.handleOf(unit);
      const inserted = await db.query(
        `INSERT INTO ${triggers} (trigger_id, agent_sub, app, kind, dedupe_key, source, correlation_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         ON CONFLICT (agent_sub, dedupe_key) DO NOTHING
         RETURNING trigger_id, agent_sub, app, source, dedupe_key, correlation_id, recorded_at, dispatched_at, task_id, attempts, last_error, failed_at`,
        [
          trigger.trigger_id,
          trigger.agent_sub,
          trigger.app,
          trigger.source.kind,
          trigger.dedupe_key,
          JSON.stringify(trigger.source),
          trigger.correlation_id,
          trigger.at,
        ],
      );
      const created = inserted.rows[0];
      if (created !== undefined) return { trigger: triggerRow(created), created: true };
      // The same source recorded before, by this caller or a concurrent one that has committed.
      const existing = await db.query(`SELECT trigger_id, agent_sub, app, source, dedupe_key, correlation_id, recorded_at, dispatched_at, task_id, attempts, last_error, failed_at FROM ${triggers} WHERE agent_sub = $1 AND dedupe_key = $2`, [
        trigger.agent_sub,
        trigger.dedupe_key,
      ]);
      const row = existing.rows[0];
      if (row === undefined) throw new Error("runtime-pg: a conflicting trigger insert left no row to answer with.");
      return { trigger: triggerRow(row), created: false };
    },
    async pending({ limit }) {
      const result = await config.db.query(
        `SELECT trigger_id, agent_sub, app, source, dedupe_key, correlation_id, recorded_at, dispatched_at, task_id, attempts, last_error, failed_at FROM ${triggers} WHERE dispatched_at IS NULL ORDER BY attempts, recorded_at, trigger_id LIMIT $1`,
        [limit],
      );
      return result.rows.map(triggerRow);
    },
    async markDispatched({ trigger_id, task_id, at }) {
      await config.db.query(`UPDATE ${triggers} SET dispatched_at = $2, task_id = $3 WHERE trigger_id = $1 AND dispatched_at IS NULL`, [
        trigger_id,
        at,
        task_id,
      ]);
    },
    async markFailed({ trigger_id, error, at }) {
      await config.db.query(`UPDATE ${triggers} SET attempts = attempts + 1, last_error = $2, failed_at = $3 WHERE trigger_id = $1 AND dispatched_at IS NULL`, [
        trigger_id,
        error,
        at,
      ]);
    },
  };
}

/** One cloud agent's armed timer on one record's field, as agent-runtime's `ArmedTimer`. */
export interface AgentTimerRow {
  readonly agent_sub: string;
  readonly app: string;
  readonly resource_type: string;
  readonly record_id: string;
  readonly field: string;
  readonly fire_at: Date;
  readonly armed_at: Date;
  readonly fired_at?: Date;
}

/** What names one armed timer: unique per (agent, resource type, record, field). */
export type AgentTimerKey = Pick<AgentTimerRow, "agent_sub" | "resource_type" | "record_id" | "field">;

export interface PgAgentTimerStore {
  arm(timer: Omit<AgentTimerRow, "armed_at" | "fired_at"> & { at: Date }, db?: unknown): Promise<"armed" | "moved" | "unchanged">;
  disarm(key: AgentTimerKey, db?: unknown): Promise<boolean>;
  due(args: { now: Date; limit: number }): Promise<readonly AgentTimerRow[]>;
  markFired(args: AgentTimerKey & { fire_at: Date; at: Date }): Promise<void>;
}

function timerRow(row: Record<string, unknown>): AgentTimerRow {
  const fired = row["fired_at"] as Date | null;
  return {
    agent_sub: String(row["agent_sub"]),
    app: String(row["app"]),
    resource_type: String(row["resource_type"]),
    record_id: String(row["record_id"]),
    field: String(row["field"]),
    fire_at: row["fire_at"] as Date,
    armed_at: row["armed_at"] as Date,
    ...(fired === null ? {} : { fired_at: fired }),
  };
}

/**
 * The timer store: one row per (agent, resource type, record, field). Arming
 * at the instant the row holds writes nothing, so a change that leaves the
 * time where it was never fires the timer again; arming at another instant
 * moves it and clears `fired_at` in the same statement. Marking fired names
 * the instant read, so a timer moved since stays armed at its new time.
 */
export function createPgAgentTimerStore(config: PgAgentTriggerConfig): PgAgentTimerStore {
  const timers = assertTableName((config.tables ?? AGENT_TASKS_TABLES).agent_timer, "tables.agent_timer");
  const on = (unit: unknown): Queryable => (unit === undefined || config.handleOf === undefined ? config.db : config.handleOf(unit));
  return {
    async arm(timer, unit) {
      const result = await on(unit).query(
        `INSERT INTO ${timers} AS t (agent_sub, app, resource_type, record_id, field, fire_at, armed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (agent_sub, resource_type, record_id, field) DO UPDATE
           SET app = EXCLUDED.app, fire_at = EXCLUDED.fire_at, armed_at = EXCLUDED.armed_at, fired_at = NULL
           WHERE t.fire_at <> EXCLUDED.fire_at
         RETURNING (xmax = 0) AS inserted`,
        [timer.agent_sub, timer.app, timer.resource_type, timer.record_id, timer.field, timer.fire_at, timer.at],
      );
      const row = result.rows[0];
      if (row === undefined) return "unchanged";
      return row["inserted"] === true ? "armed" : "moved";
    },
    async disarm(key, unit) {
      const result = await on(unit).query(
        `DELETE FROM ${timers} WHERE agent_sub = $1 AND resource_type = $2 AND record_id = $3 AND field = $4 RETURNING 1`,
        [key.agent_sub, key.resource_type, key.record_id, key.field],
      );
      return result.rows.length > 0;
    },
    async due({ now, limit }) {
      const result = await config.db.query(
        `SELECT agent_sub, app, resource_type, record_id, field, fire_at, armed_at, fired_at FROM ${timers} WHERE fired_at IS NULL AND fire_at <= $1
         ORDER BY fire_at, agent_sub, resource_type, record_id, field LIMIT $2`,
        [now, limit],
      );
      return result.rows.map(timerRow);
    },
    async markFired(args) {
      await config.db.query(
        `UPDATE ${timers} SET fired_at = $6
          WHERE agent_sub = $1 AND resource_type = $2 AND record_id = $3 AND field = $4 AND fire_at = $5 AND fired_at IS NULL`,
        [args.agent_sub, args.resource_type, args.record_id, args.field, args.fire_at, args.at],
      );
    },
  };
}

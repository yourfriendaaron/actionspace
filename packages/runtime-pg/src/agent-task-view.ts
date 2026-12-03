/**
 * The live view over PostgreSQL (agent-runtime's `read_agent_task`). Its read,
 * `AgentTaskViewReader` by shape: one agent task's state and requester from
 * `agent_tasks`, and its `agent_task_steps`, `agent_task_acts` and
 * `agent_task_costs`. It reads no other table, so no plan, envelope or
 * transcript row reaches the view. Run on the invocation's unit, as a role
 * `agentTasksTableGrants` names among its `viewers`.
 *
 * Its relations (`AUTHZ-11`): the task row's `requester_sub`, `sponsor_sub`
 * and `maintainer_sub` admit the `requester`, `sponsor` and `maintainer`
 * relations, read from the app's own database.
 */
import type { AgentTaskStatus, RelationStore, UnitHandle } from "@yourfriendaaron/capability";
import { AGENT_TASKS_TABLES } from "./agent-tasks.js";
import type { AgentTasksTables } from "./agent-tasks.js";
import { assertTableName } from "./identifier.js";
import type { Queryable } from "./types.js";

export interface PgAgentTaskViewConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `AGENT_TASKS_TABLES`; `agentTasksTables(schema)` for another schema. */
  tables?: AgentTasksTables;
}

/** One agent task as the live view reads it. */
export interface PgAgentTaskViewRecord {
  readonly task_id: string;
  readonly requester_sub: string;
  readonly status: AgentTaskStatus;
  readonly steps: readonly { readonly step: number; readonly kind: "model" | "tool" | "wait" | "signal"; readonly summary: string }[];
  readonly acts: readonly { readonly operation_id: string; readonly capability: string; readonly outcome: "done" | "staged" | "refused" | "held" }[];
  readonly costs: readonly { readonly amount_micro: number; readonly currency: string }[];
}

export function createPgAgentTaskView(config: PgAgentTaskViewConfig): {
  read(args: { task_id: string; unit: UnitHandle }): Promise<PgAgentTaskViewRecord | undefined>;
} {
  const tables = config.tables ?? AGENT_TASKS_TABLES;
  const tasks = assertTableName(tables.agent_tasks, "tables.agent_tasks");
  const steps = assertTableName(tables.agent_task_steps, "tables.agent_task_steps");
  const acts = assertTableName(tables.agent_task_acts, "tables.agent_task_acts");
  const costs = assertTableName(tables.agent_task_costs, "tables.agent_task_costs");
  return {
    async read({ task_id, unit }) {
      const db = config.handleOf(unit);
      const task = await db.query(`SELECT task_id, requester_sub, status FROM ${tasks} WHERE task_id = $1`, [task_id]);
      const row = task.rows[0];
      if (row === undefined) return undefined;
      // One after another: a unit's connection runs one statement at a time.
      const stepRows = await db.query(`SELECT step, kind, summary FROM ${steps} WHERE task_id = $1 ORDER BY step`, [task_id]);
      const actRows = await db.query(`SELECT operation_id, capability, outcome FROM ${acts} WHERE task_id = $1 ORDER BY at, operation_id`, [task_id]);
      const costRows = await db.query(`SELECT amount_micro, currency FROM ${costs} WHERE task_id = $1 ORDER BY reservation_id`, [task_id]);
      return {
        task_id: String(row["task_id"]),
        requester_sub: String(row["requester_sub"]),
        status: row["status"] as AgentTaskStatus,
        steps: stepRows.rows.map((step) => ({
          step: Number(step["step"]),
          kind: step["kind"] as PgAgentTaskViewRecord["steps"][number]["kind"],
          summary: String(step["summary"]),
        })),
        acts: actRows.rows.map((act) => ({
          operation_id: String(act["operation_id"]),
          capability: String(act["capability"]),
          outcome: act["outcome"] as PgAgentTaskViewRecord["acts"][number]["outcome"],
        })),
        costs: costRows.rows.map((cost) => ({ amount_micro: Number(cost["amount_micro"]), currency: String(cost["currency"]) })),
      };
    },
  };
}

export interface PgAgentTaskRelationsConfig {
  /** The governed resource, `<app>.agent_task`; any other resource is unrelated here. */
  resource: string;
  /** The app's database; a relation is read outside any unit. */
  db: Queryable;
  /** Default `AGENT_TASKS_TABLES`; `agentTasksTables(schema)` for another schema. */
  tables?: AgentTasksTables;
}

/**
 * The relation store for an agent task's view: one statement over the task's
 * row. A malformed id, or a relation it does not resolve, is unrelated, never
 * a throw. An app with other visibility-bearing types routes their resources
 * to its own store and `resource` here.
 */
export function createPgAgentTaskRelations(config: PgAgentTaskRelationsConfig): RelationStore {
  const tasks = assertTableName((config.tables ?? AGENT_TASKS_TABLES).agent_tasks, "tables.agent_tasks");
  return {
    async isRelated({ resource, id, relations, subjectSub }) {
      if (resource !== config.resource || typeof id !== "string" || id.length === 0 || id.length > 200) return false;
      // Each relation is the column of the same name on the task's row.
      const found = await config.db.query(
        `SELECT 1 FROM ${tasks}
          WHERE task_id = $1
            AND ((requester_sub = $2 AND 'requester' = ANY($3::text[]))
              OR (sponsor_sub = $2 AND 'sponsor' = ANY($3::text[]))
              OR (maintainer_sub = $2 AND 'maintainer' = ANY($3::text[])))`,
        [id, subjectSub, [...relations]],
      );
      return found.rows.length > 0;
    },
  };
}

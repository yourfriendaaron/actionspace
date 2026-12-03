/**
 * The agents domain's migration and grants (as-fsy.7). The stores' behaviour
 * on a real server is `test/live/agent-tasks.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  AGENT_TASKS_SCHEMA,
  agentTasksTableGrants,
  agentTasksTables,
  createPgAgentTaskStore,
  renderAgentTasksMigration,
  renderAgentTriggersTimerMigration,
  splitOnSemicolons,
} from "../src/index.js";

describe("the timer trigger's upgrade (as-cxl.6)", () => {
  /** The statement of `sql` that starts with `prefix`. */
  const statement = (sql: string, prefix: string) => splitOnSemicolons(sql).find((one) => one.trimStart().replace(/^(--[^\n]*\n)+/, "").startsWith(prefix));

  it("widens the trigger kinds to the template's list by drop and add, and creates agent_timer as the template does", () => {
    const base = renderAgentTasksMigration();
    const upgrade = renderAgentTriggersTimerMigration();
    const kinds = "CHECK (kind IN ('record_change', 'schedule', 'mention', 'contact_message', 'timer'))";
    expect(base).toContain(`CONSTRAINT ck_agent_triggers_kind ${kinds}`);
    expect(upgrade).toContain(`ALTER TABLE ${AGENT_TASKS_SCHEMA}.agent_triggers DROP CONSTRAINT ck_agent_triggers_kind`);
    expect(upgrade).toContain(`ALTER TABLE ${AGENT_TASKS_SCHEMA}.agent_triggers ADD CONSTRAINT ck_agent_triggers_kind ${kinds}`);
    for (const prefix of [`CREATE TABLE ${AGENT_TASKS_SCHEMA}.agent_timer`, `CREATE INDEX idx_agent_timer_due`]) {
      expect(statement(upgrade, prefix)?.trim()).toBeDefined();
      expect(statement(upgrade, prefix)?.trim()).toBe(statement(base, prefix)?.trim());
    }
    expect(base).toContain("CONSTRAINT uq_agent_timer_record UNIQUE (agent_sub, resource_type, record_id, field)");
    expect(renderAgentTriggersTimerMigration({ schema: "ops_agents" })).toContain("ops_agents.agent_timer");
    expect(agentTasksTables("ops_agents").agent_timer).toBe("ops_agents.agent_timer");
  });
});

describe("the agent-tasks migration", () => {
  it("creates the triggers, unique per agent and dedupe key, and the task tables keyed for repeated writes", () => {
    const sql = renderAgentTasksMigration();
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS ${AGENT_TASKS_SCHEMA}`);
    expect(sql).toContain("CONSTRAINT uq_agent_triggers_dedupe UNIQUE (agent_sub, dedupe_key)");
    expect(sql).toContain(`CREATE INDEX idx_agent_triggers_pending ON ${AGENT_TASKS_SCHEMA}.agent_triggers (attempts, recorded_at, trigger_id) WHERE dispatched_at IS NULL`);
    expect(sql).toContain("PRIMARY KEY (task_id, step)");
    expect(sql).toContain("operation_id text PRIMARY KEY");
    expect(sql).toContain("reservation_id text PRIMARY KEY");
  });

  it("renders another schema, and refuses one that is no identifier", () => {
    expect(renderAgentTasksMigration({ schema: "ops_agents" })).toContain("ops_agents.agent_tasks");
    expect(() => agentTasksTables("Bad")).toThrow(/lowercase identifier/);
  });

  it("grants the worker the task tables and the trigger roles the triggers and timers, and no delete but a disarmed timer's", () => {
    const grants = agentTasksTableGrants({ worker: "agents_worker", triggers: ["grants_runtime"] });
    expect(grants).toContain("GRANT SELECT, INSERT ON TABLE agents.agent_tasks TO agents_worker");
    expect(grants).toContain("GRANT UPDATE (status, status_at, handoff, read_set) ON TABLE agents.agent_tasks TO agents_worker");
    expect(grants).toContain("GRANT SELECT, INSERT ON TABLE agents.agent_triggers TO grants_runtime");
    expect(grants).toContain("GRANT UPDATE (app, fire_at, armed_at, fired_at) ON TABLE agents.agent_timer TO grants_runtime");
    expect(grants.filter((g) => g.includes("DELETE"))).toEqual(["GRANT SELECT, INSERT, DELETE ON TABLE agents.agent_timer TO grants_runtime"]);
    expect(grants.some((g) => g.includes("agent_timer") && g.includes("agents_worker"))).toBe(false);
    expect(() => agentTasksTableGrants({ worker: "same", triggers: ["same"] })).toThrow(/distinct/);
  });

  it("adds the read set, the transcript and its lineage indexed by source, under row-level security (ARCH-21c, DATA-20)", () => {
    const sql = renderAgentTasksMigration();
    expect(sql).toContain("read_set jsonb DEFAULT '[]'::jsonb NOT NULL");
    expect(sql).toContain(`CREATE TABLE ${AGENT_TASKS_SCHEMA}.transcript (`);
    expect(sql).toContain("CHECK (kind IN ('model_turn', 'tool_result', 'finish_summary', 'handoff_text'))");
    expect(sql).toContain(`CREATE INDEX idx_transcript_lineage_source ON ${AGENT_TASKS_SCHEMA}.transcript_lineage (source_type, source_id)`);
    expect(sql).toContain(`ALTER TABLE ${AGENT_TASKS_SCHEMA}.transcript ENABLE ROW LEVEL SECURITY`);
    expect(sql).toContain(`ALTER TABLE ${AGENT_TASKS_SCHEMA}.transcript_lineage ENABLE ROW LEVEL SECURITY`);
    expect(agentTasksTables("ops_agents")).toMatchObject({ transcript: "ops_agents.transcript", transcript_lineage: "ops_agents.transcript_lineage" });
  });

  it("grants the worker the read set and the transcript, and the erasure role alone their delete", () => {
    const grants = agentTasksTableGrants({ worker: "agents_worker", triggers: ["grants_runtime"], erasure: "grants_runtime" });
    expect(grants).toContain("GRANT UPDATE (status, status_at, handoff, read_set) ON TABLE agents.agent_tasks TO agents_worker");
    expect(grants).toContain("GRANT SELECT, INSERT ON TABLE agents.transcript TO agents_worker");
    expect(grants).toContain("GRANT SELECT, INSERT ON TABLE agents.transcript_lineage TO agents_worker");
    expect(grants.filter((g) => g.includes("DELETE") && !g.includes("agent_timer"))).toEqual([
      "GRANT SELECT, DELETE ON TABLE agents.transcript TO grants_runtime",
      "GRANT SELECT, DELETE ON TABLE agents.transcript_lineage TO grants_runtime",
    ]);
    expect(() => agentTasksTableGrants({ worker: "same", triggers: ["grants_runtime"], erasure: "same" })).toThrow(/distinct/);
  });
});

describe("the agent task store's create (SEC-31b)", () => {
  it("records the harness's execution profile, and refuses a task with none before it writes", async () => {
    const queries: { text: string; values: unknown[] | undefined }[] = [];
    const db = {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Parameters<typeof createPgAgentTaskStore>[0]["db"];
    const store = createPgAgentTaskStore({ db });
    const task = { task_id: "tsk_1", agent_sub: "agt_a", definition_hash: "b".repeat(64), mode: "on_request", envelope_id: "env_1", requester_sub: "usr_a", trigger_id: "trg_1", plan: "p" } as const;
    await expect(store.create(task as unknown as Parameters<typeof store.create>[0])).rejects.toThrow(/execution profile/);
    expect(queries).toEqual([]);
    const profile = { native_tools: ["grants.read_grant"], network: [], credential_destinations: [], storage: ["grants"], retention_days: 30 };
    await store.create({ ...task, execution_profile: profile });
    expect(queries[0]?.text).toContain("execution_profile");
    expect(queries[0]?.values?.at(-1)).toBe(JSON.stringify(profile));
    expect(renderAgentTasksMigration()).toContain("execution_profile jsonb NOT NULL");
  });
});

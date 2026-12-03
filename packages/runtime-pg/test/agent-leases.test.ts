/**
 * The agent leases (`CAP-32`): the rendered migration, the least-privilege
 * grants, and the statements the store sends. The real server behaviour is
 * `test/live/agent-leases.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  AGENT_LEASES_SCHEMA,
  AGENT_LEASES_TABLES,
  agentLeasesTableGrants,
  agentLeasesTables,
  createPgAgentLeaseStore,
  createPgDomainHandles,
  renderAgentLeasesMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

function recorder(results: Record<string, unknown>[][] = []) {
  const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
  const db: Queryable = {
    query: async (text, values) => {
      calls.push({ text, values });
      return { rows: results.shift() ?? [] };
    },
  };
  return { db, calls };
}

const NOW = new Date("2026-05-08T18:00:00Z");
const LATER = new Date("2026-05-08T19:00:00Z");

describe("the agent-leases migration", () => {
  it("creates the table keyed by the target, with the fence and the expiry", () => {
    const sql = renderAgentLeasesMigration();
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS ${AGENT_LEASES_SCHEMA}`);
    expect(sql).toContain(`CREATE TABLE ${AGENT_LEASES_TABLES.agent_leases}`);
    for (const column of ["resource_type text NOT NULL", "resource_id text NOT NULL", "task_id text NOT NULL", "fence bigint NOT NULL", "expires_at timestamptz NOT NULL"]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("CONSTRAINT pk_agent_leases PRIMARY KEY (resource_type, resource_id)");
    expect(sql).toContain("CHECK (fence > 0)");
    expect(sql).toContain("(task_id)");
    expect(sql).not.toMatch(/__[A-Z_]+__/);
  });

  it("renders another schema, and refuses one that is no identifier", () => {
    expect(renderAgentLeasesMigration({ schema: "ops_agents" })).toContain("ops_agents.agent_leases");
    expect(agentLeasesTables("other")).toEqual({ agent_leases: "other.agent_leases" });
    expect(() => agentLeasesTables('x"; DROP TABLE t; --')).toThrow(/lowercase identifier/);
  });
});

describe("agentLeasesTableGrants", () => {
  it("lets the runtime read, insert and write the holder, the fence and the expiry, and delete nothing", () => {
    expect(agentLeasesTableGrants({ runtime: "crm_invocation" })).toEqual([
      "GRANT USAGE ON SCHEMA agents TO crm_invocation",
      "GRANT SELECT, INSERT, UPDATE (task_id, fence, expires_at) ON TABLE agents.agent_leases TO crm_invocation",
    ]);
    expect(agentLeasesTableGrants({ runtime: "r" }, agentLeasesTables("other"))[0]).toBe("GRANT USAGE ON SCHEMA other TO r");
  });

  it("refuses a name that is no identifier", () => {
    expect(() => agentLeasesTableGrants({ runtime: "x; DROP" })).toThrow(/lowercase identifier/);
  });
});

describe("createPgAgentLeaseStore", () => {
  const args = { resource_type: "firm", resource_id: "frm_01", task_id: "tsk_a", expires_at: LATER, now: NOW };

  it("acquires in one upsert on the caller's now, and answers the fence", async () => {
    const { db, calls } = recorder([[{ fence: "3" }]]);
    expect(await createPgAgentLeaseStore({ client: async () => db }).acquire(args)).toEqual({ ok: true, fence: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("ON CONFLICT (resource_type, resource_id) DO UPDATE");
    expect(calls[0]?.text).toContain("fence = l.fence + 1");
    expect(calls[0]?.text).toContain("l.task_id = EXCLUDED.task_id OR l.expires_at <= $5");
    expect(calls[0]?.values).toEqual(["firm", "frm_01", "tsk_a", LATER, NOW]);
  });

  it("names the holder when another task's lease stands", async () => {
    const { db, calls } = recorder([[], [{ task_id: "tsk_b" }]]);
    expect(await createPgAgentLeaseStore({ client: async () => db }).acquire(args)).toEqual({ ok: false, holder_task_id: "tsk_b" });
    expect(calls[1]?.values).toEqual(["firm", "frm_01"]);
  });

  it("releases the task's unexpired leases and answers how many", async () => {
    const { db, calls } = recorder([[{ "?column?": 1 }, { "?column?": 1 }]]);
    expect(await createPgAgentLeaseStore({ client: async () => db }).release({ task_id: "tsk_a", now: NOW })).toBe(2);
    expect(calls[0]?.text).toContain("SET expires_at = $2::timestamptz WHERE task_id = $1");
    expect(calls[0]?.values).toEqual(["tsk_a", NOW]);
  });

  it("checks the fence with a row lock on the act's own unit handle, and refuses any other", async () => {
    const own = recorder([[], [{ "?column?": 1 }]]);
    const other = recorder();
    const store = createPgAgentLeaseStore({ client: async () => other.db });
    const unit = await createPgDomainHandles({ connect: async () => ({ ...own.db, release: async () => undefined }) }).begin({ domain: "firms", read_only: false });
    const check = { resource_type: "firm", resource_id: "frm_01", task_id: "tsk_a", fence: 2, now: NOW };
    expect(await store.checkFence({ ...check, db: unit.handle })).toBe(true);
    expect(own.calls.map((call) => call.text)[0]).toBe("BEGIN");
    expect(own.calls[1]?.text).toContain("FOR UPDATE");
    expect(own.calls[1]?.values).toEqual(["firm", "frm_01", "tsk_a", 2, NOW]);
    // Outside the act's transaction the lock holds nothing: no handle, or a connection it did not issue, throws before any statement.
    await expect(store.checkFence(check)).rejects.toThrow(/act's own unit handle/);
    await expect(store.checkFence({ ...check, db: other.db })).rejects.toThrow(/act's own unit handle/);
    expect(other.calls).toHaveLength(0);
  });
});

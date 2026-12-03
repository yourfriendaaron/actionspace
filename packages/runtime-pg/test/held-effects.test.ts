/**
 * The held effects (as-fsy.11, `DATA-14`, `ARCH-22`): the rendered
 * migration, the least-privilege grants, and the statements the store sends.
 * The real server behaviour is `test/live/held-effects.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { HELD_EFFECT_DRAIN } from "@yourfriendaaron/capability";
import {
  HELD_EFFECTS_SCHEMA,
  HELD_EFFECTS_TABLES,
  createPgHeldEffectStore,
  heldEffectsTableGrants,
  heldEffectsTables,
  renderHeldEffectsMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

function recorder(result: { rows: Record<string, unknown>[] } = { rows: [] }) {
  const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
  const db: Queryable = {
    query: async (text, values) => {
      calls.push({ text, values });
      return result;
    },
  };
  return { db, calls };
}

describe("the held-effects migration", () => {
  it("creates the table, its one-per-key constraint and the due and subject indexes", () => {
    const sql = renderHeldEffectsMigration();
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS ${HELD_EFFECTS_SCHEMA}`);
    expect(sql).toContain(`CREATE TABLE ${HELD_EFFECTS_TABLES.held_effects}`);
    expect(sql).toContain("CONSTRAINT uq_held_effects_idempotency_key UNIQUE (idempotency_key)");
    expect(sql).toContain("WHERE outcome IS NULL");
    expect(sql).toContain("(requester_sub, held_at)");
    expect(sql).not.toMatch(/__[A-Z_]+__/);
  });

  it("renders another schema, and refuses one that is no identifier", () => {
    expect(renderHeldEffectsMigration({ schema: "ops_agents" })).toContain("ops_agents.held_effects");
    expect(() => heldEffectsTables('x"; DROP TABLE t; --')).toThrow(/lowercase identifier/);
  });
});

describe("heldEffectsTableGrants", () => {
  it("lets the holder insert and read nothing, and the drain read and write the lease, the mark and the resolution", () => {
    expect(heldEffectsTableGrants({ holder: "crm_invocation", drain: "crm_held_drain" })).toEqual([
      "GRANT USAGE ON SCHEMA agents TO crm_invocation",
      "GRANT USAGE ON SCHEMA agents TO crm_held_drain",
      "GRANT INSERT ON TABLE agents.held_effects TO crm_invocation",
      "GRANT SELECT, UPDATE (lease_until, inbox_posted_at, outcome, resolved_at, reason, reconcile_until) ON TABLE agents.held_effects TO crm_held_drain",
    ]);
  });

  it("refuses one role for both, and a name that is no identifier", () => {
    expect(() => heldEffectsTableGrants({ holder: "crm_x", drain: "crm_x" })).toThrow(/distinct/);
    expect(() => heldEffectsTableGrants({ holder: "x; DROP", drain: "crm_y" })).toThrow(/lowercase identifier/);
  });
});

describe("createPgHeldEffectStore", () => {
  it("claims under a lease with SKIP LOCKED, and answers rows in turns by requester", async () => {
    const row = (held_id: string, requester_sub: string, turn: number, minute: number) => ({
      turn,
      held_id,
      app: "crm",
      capability: "create_firm",
      provider: "mailer",
      target: "t",
      idempotency_key: held_id,
      envelope_id: "env_01",
      agent_sub: "agt_watcher",
      requester_sub,
      reason: "agent_paused",
      correlation_id: "cor",
      held_at: new Date(Date.UTC(2026, 4, 8, 18, minute)),
      inbox_posted_at: minute === 0 ? new Date("2026-05-08T19:01:00Z") : null,
    });
    const { db, calls } = recorder({ rows: [row("a2", "usr_a", 2, 1), row("b1", "usr_b", 1, 3), row("a1", "usr_a", 1, 0)] });
    const now = new Date("2026-05-08T19:30:00Z");
    const due = await createPgHeldEffectStore({ client: async () => db }).due({ now, limit: 3 });

    expect(due.map((held) => held.held_id)).toEqual(["a1", "b1", "a2"]);
    expect(due[0]?.inbox_posted_at).toEqual(new Date("2026-05-08T19:01:00Z"));
    expect(due[1]).not.toHaveProperty("inbox_posted_at");
    expect(calls[0]?.text).toContain("FOR UPDATE OF h SKIP LOCKED");
    expect(calls[0]?.text).toContain("PARTITION BY requester_sub");
    expect(calls[0]?.values).toEqual([now, new Date(now.getTime() + HELD_EFFECT_DRAIN.lease_seconds * 1000), 3, false]);
  });

  it("refuses a lease that is no positive whole number of seconds", () => {
    expect(() => createPgHeldEffectStore({ client: async () => recorder().db, lease_seconds: 0 })).toThrow(/ARCH-22g/);
  });
});

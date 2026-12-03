/**
 * The held effects on a real server (as-fsy.11, `DATA-14`, `ARCH-22g`,
 * `ARCH-22k`, `DATA-05b`): the holder role inserts a held effect once per
 * key and reads none; the drain role claims due rows in turns by requester
 * under a lease an overlapping claim cannot take, and writes the inbox mark
 * and the resolution once. Code under test runs as the two roles; the seed
 * side only sets up and inspects.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { HeldEffect } from "@yourfriendaaron/capability";
import {
  HELD_EFFECTS_TABLES,
  applyMigrations,
  assertIdentifier,
  createPgHeldEffectStore,
  heldEffectsTableGrants,
  renderHeldEffectsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = { holder: `hld_holder_${suffix}`, drain: `hld_drain_${suffix}` };
const HELD_AT = new Date("2026-05-08T18:00:00Z");
const minutes = (n: number): Date => new Date(HELD_AT.getTime() + n * 60_000);
const DENIED = /permission denied/;

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4);
  dir = mkdtempSync(join(tmpdir(), "actionspace-held-effects-"));
  writeFileSync(join(dir, "0001_held_effects.sql"), renderHeldEffectsMigration());
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) {
    for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
    writeFileSync(join(dir, "role-split.sql"), heldEffectsTableGrants(ROLES).map((statement) => `${statement};\n`).join(""));
  }
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

beforeEach(async () => {
  await db.raw(`TRUNCATE ${HELD_EFFECTS_TABLES.held_effects}`);
});

const as = (role: keyof typeof ROLES): Queryable => queryAs(() => db.connect(), ROLES[role]);

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

function held(held_id: string, requester_sub: string, minute: number): HeldEffect {
  return {
    held_id,
    app: "crm",
    capability: "create_firm",
    effect: { provider: "mailer", target: `msg_${held_id}`, idempotency_key: `key_${held_id}` },
    envelope_id: "env_01",
    agent_sub: "agt_watcher",
    requester_sub,
    reason: "agent_paused",
    held_at: minutes(minute),
    correlation_id: `cor_${held_id}`,
  };
}

describe("the held-effect store on a real server", () => {
  it("lets the holder insert once per key and read nothing", async (ctx) => {
    needsRoles(ctx);
    const holder = createPgHeldEffectStore({ client: async () => as("holder") });
    await holder.hold(held("h1", "usr_a", 0));
    await holder.hold({ ...held("h1_again", "usr_a", 1), effect: held("h1", "usr_a", 0).effect });
    const rows = await db.raw(`SELECT held_id, lease_until FROM ${HELD_EFFECTS_TABLES.held_effects}`);
    expect(rows.rows).toEqual([{ held_id: "h1", lease_until: minutes(0) }]);
    await expect(as("holder").query(`SELECT held_id FROM ${HELD_EFFECTS_TABLES.held_effects}`)).rejects.toThrow(DENIED);
    await expect(as("holder").query(`UPDATE ${HELD_EFFECTS_TABLES.held_effects} SET outcome = 'sent'`)).rejects.toThrow(DENIED);
  });

  it("claims due rows in turns by requester, oldest first, under a lease an overlapping claim cannot take", async (ctx) => {
    needsRoles(ctx);
    const holder = createPgHeldEffectStore({ client: async () => as("holder") });
    for (const effect of [held("a1", "usr_a", 0), held("a2", "usr_a", 1), held("a3", "usr_a", 2), held("b1", "usr_b", 3)]) {
      await holder.hold(effect);
    }
    const drain = createPgHeldEffectStore({ client: async () => as("drain"), lease_seconds: 120 });

    const first = await drain.due({ now: minutes(10), limit: 3 });
    expect(first.map((row) => row.held_id)).toEqual(["a1", "b1", "a2"]);
    expect(first[0]).toEqual(held("a1", "usr_a", 0));
    expect((await drain.due({ now: minutes(11), limit: 10 })).map((row) => row.held_id)).toEqual(["a3"]);
    expect(await drain.due({ now: minutes(11), limit: 10 })).toEqual([]);
    // Past the lease, every unresolved row is due again.
    expect(await drain.due({ now: minutes(13), limit: 10 })).toHaveLength(4);
  });

  it("writes the inbox mark and the resolution once, and a resolved row is never due", async (ctx) => {
    needsRoles(ctx);
    await createPgHeldEffectStore({ client: async () => as("holder") }).hold(held("h1", "usr_a", 0));
    const drain = createPgHeldEffectStore({ client: async () => as("drain"), lease_seconds: 60 });

    await drain.markInboxPosted({ held_id: "h1", at: minutes(61) });
    await drain.markInboxPosted({ held_id: "h1", at: minutes(70) });
    expect((await drain.due({ now: minutes(80), limit: 1 }))[0]?.inbox_posted_at).toEqual(minutes(61));

    await drain.resolve({ held_id: "h1", outcome: "sent", at: minutes(82) });
    await drain.resolve({ held_id: "h1", outcome: "failed", at: minutes(83) });
    const row = await db.raw(`SELECT outcome, resolved_at FROM ${HELD_EFFECTS_TABLES.held_effects}`);
    expect(row.rows).toEqual([{ outcome: "sent", resolved_at: minutes(82) }]);
    expect(await drain.due({ now: minutes(200), limit: 10 })).toEqual([]);
    await expect(as("drain").query(`UPDATE ${HELD_EFFECTS_TABLES.held_effects} SET target = 'x'`)).rejects.toThrow(DENIED);
  });

  it("keeps an indeterminate effect with its reconcile window for reconciliation alone, asked once an hour (CONN-19)", async (ctx) => {
    needsRoles(ctx);
    const holder = createPgHeldEffectStore({ client: async () => as("holder") });
    const unknown: HeldEffect = {
      ...held("i1", "usr_grantor", 0),
      reason: "indeterminate",
      reconcile_until: minutes(24 * 60),
      reservation_id: "rsv_01",
    };
    await holder.hold(unknown);
    await holder.hold(held("h1", "usr_a", 1));
    // A reason outside the check, or an indeterminate row without its window, is refused.
    await expect(holder.hold({ ...held("bad", "usr_a", 2), reason: "indeterminate" })).rejects.toThrow(/ck_held_effects_reconcile_until/);
    const stored = await db.raw(`SELECT reason, reconcile_until, reservation_id FROM ${HELD_EFFECTS_TABLES.held_effects} WHERE held_id = 'i1'`);
    expect(stored.rows).toEqual([{ reason: "indeterminate", reconcile_until: minutes(24 * 60), reservation_id: "rsv_01" }]);

    const drain = createPgHeldEffectStore({ client: async () => as("drain"), lease_seconds: 120 });
    // The held-effect drain never takes it.
    expect((await drain.due({ now: minutes(10), limit: 10 })).map((row) => row.held_id)).toEqual(["h1"]);
    // The reconciliation drain does, with its window and reservation, then not again for an hour.
    expect(await drain.dueReconcile!({ now: minutes(10), limit: 10, retry_seconds: 3600 })).toEqual([unknown]);
    expect(await drain.dueReconcile!({ now: minutes(69), limit: 10, retry_seconds: 3600 })).toEqual([]);
    expect((await drain.dueReconcile!({ now: minutes(70), limit: 10, retry_seconds: 3600 })).map((row) => row.held_id)).toEqual(["i1"]);
    await drain.resolve({ held_id: "i1", outcome: "sent", at: minutes(71) });
    expect(await drain.dueReconcile!({ now: minutes(500), limit: 10, retry_seconds: 3600 })).toEqual([]);
  });

  it("marks a claimed row whose send went unobserved indeterminate in place, once, keeping its reservation, for reconciliation alone (CONN-19, DATA-14)", async (ctx) => {
    needsRoles(ctx);
    const holder = createPgHeldEffectStore({ client: async () => as("holder") });
    await holder.hold({ ...held("h1", "usr_a", 0), reservation_id: "rsv_01" });
    await holder.hold(held("h2", "usr_b", 1));
    const drain = createPgHeldEffectStore({ client: async () => as("drain"), lease_seconds: 120 });
    expect((await drain.due({ now: minutes(10), limit: 10 })).map((row) => row.held_id)).toEqual(["h1", "h2"]);

    // The drain role writes it, its lease released at the mark.
    expect(await drain.markIndeterminate({ held_id: "h1", at: minutes(11), reconcile_until: minutes(11 + 24 * 60) })).toBe(true);
    expect(await drain.markIndeterminate({ held_id: "h1", at: minutes(12), reconcile_until: minutes(12 + 24 * 60) })).toBe(false);
    await drain.resolve({ held_id: "h2", outcome: "failed", at: minutes(11) });
    expect(await drain.markIndeterminate({ held_id: "h2", at: minutes(12), reconcile_until: minutes(12 + 24 * 60) })).toBe(false);
    const rows = await db.raw(
      `SELECT held_id, reason, reconcile_until, reservation_id, outcome FROM ${HELD_EFFECTS_TABLES.held_effects} ORDER BY held_id`,
    );
    expect(rows.rows).toEqual([
      { held_id: "h1", reason: "indeterminate", reconcile_until: minutes(11 + 24 * 60), reservation_id: "rsv_01", outcome: null },
      { held_id: "h2", reason: "agent_paused", reconcile_until: null, reservation_id: null, outcome: "failed" },
    ]);

    expect(await drain.due({ now: minutes(500), limit: 10 })).toEqual([]);
    expect(await drain.dueReconcile!({ now: minutes(11), limit: 10, retry_seconds: 3600 })).toEqual([
      { ...held("h1", "usr_a", 0), reason: "indeterminate", reconcile_until: minutes(11 + 24 * 60), reservation_id: "rsv_01" },
    ]);
    await expect(as("drain").query(`UPDATE ${HELD_EFFECTS_TABLES.held_effects} SET reservation_id = 'x'`)).rejects.toThrow(DENIED);
  });
});

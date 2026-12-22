/**
 * The notifications domain on a real server (`NTF-03`, `NTF-06`, `NTF-09`,
 * `DATA-05a`): the rendered migration applied by the runner from a migrations
 * directory, `notificationTableGrants` under created roles, the staging call
 * inside a domain's unit of work beside the record's own write, the
 * preference and status reads, a subject's erasure, and the batched prune.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import { defineNotificationKind } from "@yourfriendaaron/capability";
import type { StagedNotification, UnitOfWork } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgNotificationPreferences,
  createPgNotificationStaging,
  createPgNotificationStatus,
  createPgVisibilitySession,
  eraseNotificationSubject,
  notificationTableGrants,
  pgHandleOf,
  pruneNotifications,
  renderNotificationsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
// The pipeline's side of the report, which the package's entry does not export.
import { openUnitWatches } from "../../../capability/src/unit-watch.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  billing: `ntf_billing_${suffix}`,
  notifications: `ntf_domain_${suffix}`,
  reader: `ntf_reader_${suffix}`,
  drain: `ntf_drain_${suffix}`,
  prune: `ntf_prune_${suffix}`,
};
const DOMAIN_DDL = ["CREATE SCHEMA billing", "CREATE TABLE billing.invoices (id text PRIMARY KEY, status text NOT NULL)"];
const DENIED = /permission denied/;
const NOW = "2026-03-01T00:00:00Z";
const DAY = 86_400_000;

const awaitsApproval = defineNotificationKind({
  name: "billing.invoice_awaits_approval",
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: 7 * 24 * 3600,
  parameters: z.strictObject({ submitter_name: z.string().max(200) }),
  link_path: (id) => `/invoices/${id}`,
  render: (p) => ({
    subject: `An invoice from ${p.submitter_name} waits for your approval`,
    text: `${p.submitter_name} submitted an invoice, and it waits for your approval.`,
  }),
});

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

function migrate(): Promise<unknown> {
  return applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
}

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-notifications-"));
  writeFileSync(join(dir, "0001_notifications.sql"), renderNotificationsMigration());
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) {
    await migrate();
    return;
  }
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  const grants = notificationTableGrants({
    notifications: ROLES.notifications,
    reader: ROLES.reader,
    domains: [ROLES.billing],
    drain: ROLES.drain,
    prune: ROLES.prune,
  });
  writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  await migrate();
  const billing = assertIdentifier(ROLES.billing, "role");
  await db.raw(`GRANT USAGE ON SCHEMA billing TO ${billing}`);
  await db.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE billing.invoices TO ${billing}`);
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

/** Each statement on its own connection, as `role`. */
const as = (role: keyof typeof ROLES): Queryable => queryAs(() => db.connect(), ROLES[role]);

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES],
});
const staging = createPgNotificationStaging({ handleOf: pgHandleOf, now: () => new Date(NOW) });
const preferences = createPgNotificationPreferences({ handleOf: pgHandleOf });
const session = createPgVisibilitySession({ handleOf: pgHandleOf });
const status = createPgNotificationStatus({ handleOf: pgHandleOf });

const ORIGIN = { capability: "submit_invoice", origin_sub: "usr_ada", principal_sub: "usr_ada", correlation_id: "cor_1" };

/** A unit the pipeline watches, as it does around a handler that lists `awaitsApproval`. */
async function watched(domain: keyof typeof ROLES = "billing"): Promise<{ unit: UnitOfWork; staged: () => readonly string[] }> {
  const unit = await handles.begin({ domain, read_only: false });
  const read = openUnitWatches(unit.handle, { notifications: { origin: ORIGIN, declared: [awaitsApproval.name] } });
  if (read === undefined || read === "shared") throw new Error("expected a watch");
  return { unit, staged: () => read().notifications };
}

function notice(invoice: string, over: Partial<StagedNotification> = {}): StagedNotification {
  return {
    kind: awaitsApproval,
    recipient_sub: "usr_bob",
    record: { type: "billing.invoice", id: invoice },
    parameters: { submitter_name: "Ada Lovelace" },
    idempotency_key: `billing.invoice:${invoice}:submitted`,
    ...over,
  };
}

/** The invoice's own write and its notification, in one unit. */
async function submit(invoice: string, end: "commit" | "rollback" = "commit", over: Partial<StagedNotification> = {}) {
  const { unit, staged } = await watched();
  try {
    await pgHandleOf(unit).query("INSERT INTO billing.invoices (id, status) VALUES ($1, 'submitted')", [invoice]);
    await staging.stage(unit, notice(invoice, over));
  } catch (error) {
    await unit.rollback();
    throw error;
  }
  await unit[end]();
  return staged();
}

async function rows(): Promise<Record<string, unknown>[]> {
  return (await db.raw("SELECT * FROM notifications.notifications ORDER BY id")).rows;
}

async function reset(): Promise<void> {
  await db.raw("TRUNCATE notifications.notifications, notifications.preferences, billing.invoices");
}

describe("the notifications migration", () => {
  it("creates both tables and the drain, prune and erasure indexes", async () => {
    const indexes = await db.raw(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'notifications' ORDER BY indexname",
    );
    expect(indexes.rows.map((row) => row["indexname"])).toEqual([
      "idx_notifications_attention",
      "idx_notifications_kind_idempotency_key",
      "idx_notifications_outcome",
      "idx_notifications_owed",
      "idx_notifications_recipient_sub",
      "idx_notifications_record",
      "idx_notifications_sent",
      "notifications_pkey",
      "preferences_pkey",
    ]);
  });

  it("refuses an outcome stamp on a row still owed, and a final status without one", async () => {
    await reset();
    const insert = `INSERT INTO notifications.notifications
      (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id,
       parameters, idempotency_key, staged_at, expires_at, status, outcome_at)
      VALUES ('usr_bob', 'billing.invoice_awaits_approval', 'c', 'o', 'p', 'cor', 'billing.invoice', 'i', '{}', $1,
              now(), now() + interval '1 day', $2, $3)`;
    await expect(db.raw(insert, ["k1", "pending", new Date()])).rejects.toThrow(/ck_notifications_outcome_at/);
    await expect(db.raw(insert, ["k2", "sent", null])).rejects.toThrow(/ck_notifications_outcome_at/);
    await expect(db.raw(insert, ["k3", "quarantined", null])).resolves.toBeDefined();
  });
});

describe("staging on the business unit", () => {
  it("commits the row with the business write, owed from its staging, with the pipeline's origin", async (ctx) => {
    needsRoles(ctx);
    await reset();
    expect(await submit("inv_1")).toEqual([awaitsApproval.name]);
    const [row] = await rows();
    expect(row).toMatchObject({
      recipient_sub: "usr_bob",
      kind: awaitsApproval.name,
      staging_capability: "submit_invoice",
      origin_sub: "usr_ada",
      principal_sub: "usr_ada",
      correlation_id: "cor_1",
      record_type: "billing.invoice",
      record_id: "inv_1",
      parameters: { submitter_name: "Ada Lovelace" },
      status: "pending",
      attempt_count: 0,
      outcome_at: null,
    });
    expect((row?.["next_attempt_at"] as Date).toISOString()).toBe(new Date(NOW).toISOString());
    expect((row?.["expires_at"] as Date).getTime() - new Date(NOW).getTime()).toBe(7 * DAY);
  });

  it("commits a notification whose parameters hold a NUL or half a surrogate pair", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_1", "commit", { parameters: { submitter_name: "Ada\u0000 \ud83d" } });
    expect((await rows()).map((row) => row["parameters"])).toEqual([{ submitter_name: "Ada\ufffd \ufffd" }]);
  });

  it("leaves no row after a rollback", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_2", "rollback");
    expect(await rows()).toEqual([]);
    expect((await db.raw("SELECT id FROM billing.invoices")).rows).toEqual([]);
  });

  it("stages nothing new on a repeat key", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_3");
    const { unit } = await watched();
    await staging.stage(unit, notice("inv_3", { parameters: { submitter_name: "Someone Else" } }));
    await unit.commit();
    const found = await rows();
    expect(found).toHaveLength(1);
    expect(found[0]?.["parameters"]).toEqual({ submitter_name: "Ada Lovelace" });
  });

  it("refuses parameters the kind refuses, and a kind the capability does not list, before any insert", async (ctx) => {
    needsRoles(ctx);
    await reset();
    const { unit, staged } = await watched();
    await expect(staging.stage(unit, notice("inv_4", { parameters: { submitter_name: 7 } }))).rejects.toThrow(
      /do not match the kind/,
    );
    const other = defineNotificationKind({ ...awaitsApproval, name: "billing.invoice_paid" });
    await expect(staging.stage(unit, notice("inv_4", { kind: other }))).rejects.toThrow(/notifies does not list/);
    await unit.rollback();
    expect(staged()).toEqual([awaitsApproval.name, "billing.invoice_paid"]);
    expect(await rows()).toEqual([]);
  });
});

describe("notificationTableGrants", () => {
  it("let a staging domain insert and refuse it every read and every outcome", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_5");
    const billing = as("billing");
    for (const statement of [
      "SELECT id FROM notifications.notifications",
      "SELECT parameters FROM notifications.notifications",
      "SELECT kind FROM notifications.preferences",
      "UPDATE notifications.notifications SET status = 'sent', outcome_at = now()",
      "DELETE FROM notifications.notifications",
    ]) {
      await expect(billing.query(statement), statement).rejects.toThrow(DENIED);
    }
    await expect(
      billing.query(
        `INSERT INTO notifications.notifications
           (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id,
            parameters, idempotency_key, staged_at, expires_at, status, outcome_at)
         VALUES ('usr_bob', 'billing.invoice_awaits_approval', 'c', 'o', 'p', 'cor', 'billing.invoice', 'i', '{}', 'k',
                 now(), now() + interval '1 day', 'sent', now())`,
      ),
    ).rejects.toThrow(DENIED);
  });

  it("let only the drain read a row's parameters and origin, and record its outcome", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_6");
    const drain = as("drain");
    const read = await drain.query("SELECT id, parameters, origin_sub FROM notifications.notifications");
    expect(read.rows[0]?.["parameters"]).toEqual({ submitter_name: "Ada Lovelace" });
    await drain.query(
      "UPDATE notifications.notifications SET status = 'sent', attempt_count = 1, outcome_at = now() WHERE id = $1",
      [read.rows[0]?.["id"]],
    );
    await expect(drain.query("SELECT kind, opted_out FROM notifications.preferences")).resolves.toBeDefined();
    await expect(drain.query("UPDATE notifications.notifications SET parameters = '{}'")).rejects.toThrow(DENIED);
    await expect(drain.query("DELETE FROM notifications.notifications")).rejects.toThrow(DENIED);
    for (const role of ["notifications", "reader", "prune"] as const) {
      for (const statement of [
        "SELECT parameters FROM notifications.notifications",
        "SELECT origin_sub FROM notifications.notifications",
        "SELECT correlation_id FROM notifications.notifications",
      ]) {
        await expect(as(role).query(statement), `${role}: ${statement}`).rejects.toThrow(DENIED);
      }
    }
  });
});

describe("preferences and status", () => {
  const caller = (sub: string) => ({ acting_for: { sub } });

  /** A unit of `domain` under the pipeline's visibility session for `sub` (`DATA-21`). */
  async function actingFor(sub: string, domain: keyof typeof ROLES = "notifications", read_only = false): Promise<UnitOfWork> {
    const unit = await handles.begin({ domain, read_only });
    await session.begin({ effectiveSub: sub, bypass: false, unit });
    return unit;
  }
  const RLS = /row-level security/;

  it("write as one user touches only that user's row", async (ctx) => {
    needsRoles(ctx);
    await reset();
    const write = async (sub: string, opted_out: boolean) => {
      const unit = await actingFor(sub);
      await preferences.set(unit, caller(sub), { kind: awaitsApproval.name, opted_out });
      await unit.commit();
    };
    await write("usr_bob", true);
    await write("usr_carol", false);
    await write("usr_bob", false);
    await write("usr_bob", true);
    const found = await db.raw("SELECT user_sub, kind, opted_out FROM notifications.preferences ORDER BY user_sub");
    expect(found.rows).toEqual([
      { user_sub: "usr_bob", kind: awaitsApproval.name, opted_out: true },
      { user_sub: "usr_carol", kind: awaitsApproval.name, opted_out: false },
    ]);
    const carol = await actingFor("usr_carol", "notifications", true);
    expect(await preferences.list(carol, caller("usr_carol"))).toEqual([{ kind: awaitsApproval.name, opted_out: false }]);
    await carol.commit();
    const dave = await actingFor("usr_dave", "notifications", true);
    expect(await preferences.list(dave, caller("usr_dave"))).toEqual([]);
    await dave.commit();
  });

  it("let the notifications role read, insert and update by column only the caller's own preferences, and never delete", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await db.raw(
      "INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_bob', 'billing.invoice_awaits_approval', false), ('usr_carol', 'billing.invoice_awaits_approval', true)",
    );
    /** One statement as `usr_bob` on a notifications unit of its own, rolled back. */
    const asBob = async (statement: string, role: keyof typeof ROLES = "notifications") => {
      const unit = await actingFor("usr_bob", role);
      try {
        return await pgHandleOf(unit).query(statement);
      } finally {
        await unit.rollback();
      }
    };
    expect((await asBob("SELECT user_sub FROM notifications.preferences")).rows).toEqual([{ user_sub: "usr_bob" }]);
    expect((await asBob("SELECT user_sub FROM notifications.preferences", "reader")).rows).toEqual([{ user_sub: "usr_bob" }]);
    expect((await asBob("UPDATE notifications.preferences SET opted_out = true, updated_at = now() WHERE user_sub = 'usr_carol' RETURNING user_sub")).rows).toEqual([]);
    expect((await asBob("UPDATE notifications.preferences SET opted_out = true, updated_at = now() RETURNING user_sub")).rows).toEqual([{ user_sub: "usr_bob" }]);
    await expect(asBob("INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_carol', 'billing.invoice_paid', true)")).rejects.toThrow(RLS);
    await expect(asBob("UPDATE notifications.preferences SET user_sub = 'usr_carol'")).rejects.toThrow(DENIED);
    await expect(asBob("UPDATE notifications.preferences SET kind = 'billing.invoice_paid'")).rejects.toThrow(DENIED);
    await expect(asBob("DELETE FROM notifications.preferences WHERE user_sub = 'usr_bob'")).rejects.toThrow(DENIED);
    await expect(asBob("DELETE FROM notifications.preferences", "reader")).rejects.toThrow(DENIED);
    // A staging domain's role holds nothing on the preferences (`DATA-05a`).
    for (const statement of [
      "SELECT user_sub FROM notifications.preferences",
      "INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_bob', 'billing.invoice_paid', true)",
      "UPDATE notifications.preferences SET opted_out = true",
      "DELETE FROM notifications.preferences",
    ]) {
      await expect(asBob(statement, "billing"), statement).rejects.toThrow(DENIED);
    }
    // With no subject set, the notifications role sees and sets nothing.
    expect((await as("notifications").query("SELECT user_sub FROM notifications.preferences")).rows).toEqual([]);
    await expect(
      as("notifications").query("INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_bob', 'billing.invoice_paid', true)"),
    ).rejects.toThrow(RLS);
    // The drain reads every recipient's preferences, outside any unit.
    expect((await as("drain").query("SELECT user_sub FROM notifications.preferences ORDER BY user_sub")).rows).toEqual([
      { user_sub: "usr_bob" },
      { user_sub: "usr_carol" },
    ]);
  });

  it("refuses to list or set a preference on a unit whose visibility session set no subject, naming the session", async (ctx) => {
    needsRoles(ctx);
    await reset();
    const unit = await handles.begin({ domain: "notifications", read_only: false });
    try {
      const unset = /no subject is set: begin the unit's visibility session \(app\.effective_sub\)/;
      await expect(preferences.list(unit, caller("usr_bob"))).rejects.toThrow(unset);
      await expect(preferences.set(unit, caller("usr_bob"), { kind: awaitsApproval.name, opted_out: true })).rejects.toThrow(unset);
    } finally {
      await unit.rollback();
    }
  });

  it("reads a record's notifications as the notifications domain, without parameters or origin", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_7");
    const reader = createPgNotificationStatus({ handleOf: () => as("reader") });
    expect(await reader.read({ handle: {} }, { type: "billing.invoice", id: "inv_7" })).toHaveLength(1);
    await expect(as("reader").query("DELETE FROM notifications.notifications")).rejects.toThrow(DENIED);
    await expect(as("reader").query("DELETE FROM notifications.preferences")).rejects.toThrow(DENIED);
    const unit = await handles.begin({ domain: "notifications", read_only: true });
    const found = await status.read(unit, { type: "billing.invoice", id: "inv_7" });
    await unit.commit();
    expect(found).toEqual([
      expect.objectContaining({ kind: awaitsApproval.name, recipient_sub: "usr_bob", status: "pending", outcome_at: null }),
    ]);
    expect(Object.keys(found[0] ?? {})).not.toContain("parameters");
  });
});

describe("erasure", () => {
  it("leaves no notification or preference of the erased subject, and every other subject's", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await submit("inv_8");
    await submit("inv_9", "commit", { recipient_sub: "usr_carol", idempotency_key: "inv_9" });
    await db.raw(
      "INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_bob', 'billing.invoice_awaits_approval', true), ('usr_carol', 'billing.invoice_awaits_approval', true)",
    );
    // An erasure capability of another domain, run by an operator: the deletes run as the prune role.
    const unit = await handles.begin({ domain: "billing", read_only: false });
    await session.begin({ effectiveSub: "usr_operator", bypass: false, unit });
    expect(await eraseNotificationSubject({ handleOf: pgHandleOf, role: ROLES.prune }, unit, "usr_bob")).toEqual({
      notifications: 1,
      preferences: 1,
    });
    // The unit runs on as its own domain's role.
    expect((await pgHandleOf(unit).query("SELECT current_user AS role")).rows).toEqual([{ role: ROLES.billing }]);
    await unit.commit();
    expect((await db.raw("SELECT id FROM notifications.notifications WHERE recipient_sub = 'usr_bob'")).rows).toEqual([]);
    expect((await db.raw("SELECT kind FROM notifications.preferences WHERE user_sub = 'usr_bob'")).rows).toEqual([]);
    expect((await rows()).map((row) => row["recipient_sub"])).toEqual(["usr_carol"]);
    expect((await db.raw("SELECT user_sub FROM notifications.preferences")).rows).toEqual([{ user_sub: "usr_carol" }]);
  });

  it("rejects with the delete's own refusal when the role it is given may not delete", async (ctx) => {
    needsRoles(ctx);
    await reset();
    const unit = await handles.begin({ domain: "billing", read_only: false });
    try {
      await expect(eraseNotificationSubject({ handleOf: pgHandleOf, role: ROLES.reader }, unit, "usr_bob")).rejects.toThrow(DENIED);
    } finally {
      await unit.rollback();
    }
  });
});

describe("pruneNotifications", () => {
  /** Rows whose outcome is 40 days old (`old`), 1 day old (`recent`), and rows with no outcome. */
  async function seed(counts: { old: number; recent: number; owed: number; quarantined: number }): Promise<void> {
    await reset();
    await db.raw(
      `INSERT INTO notifications.notifications
         (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id,
          parameters, idempotency_key, staged_at, expires_at, status, outcome_at)
       SELECT 'usr_' || (g % 50), 'billing.invoice_awaits_approval', 'submit_invoice', 'usr_ada', 'usr_ada', 'cor',
              'billing.invoice', 'inv_' || g, '{}', 'k' || g, $1::timestamptz - interval '60 days',
              $1::timestamptz - interval '53 days',
              CASE WHEN g <= $2::int + $3::int THEN (ARRAY['sent','suppressed','expired','failed','undeliverable'])[1 + g % 5]
                   WHEN g <= $2::int + $3::int + $4::int THEN (ARRAY['pending','indeterminate'])[1 + g % 2]
                   ELSE 'quarantined' END,
              CASE WHEN g <= $2::int THEN $1::timestamptz - interval '40 days'
                   WHEN g <= $2::int + $3::int THEN $1::timestamptz - interval '1 day' END
         FROM generate_series(1, $2::int + $3::int + $4::int + $5::int) AS g`,
      [NOW, counts.old, counts.recent, counts.owed, counts.quarantined],
    );
  }

  async function left(): Promise<Record<string, number>> {
    const found = await db.raw(
      `SELECT CASE WHEN outcome_at IS NULL THEN status ELSE 'final' END AS bucket, count(*)::int AS n
         FROM notifications.notifications GROUP BY 1 ORDER BY 1`,
    );
    return Object.fromEntries(found.rows.map((row) => [String(row["bucket"]), Number(row["n"])]));
  }

  const config = (client: Queryable) => ({ client: async () => client, now: () => new Date(NOW) });

  it("removes final rows past 30 days in bounded batches as the prune role, and keeps every row still owed", async (ctx) => {
    needsRoles(ctx);
    await seed({ old: 23, recent: 4, owed: 6, quarantined: 3 });
    const prune = queryAs(() => db.connect(), ROLES.prune);
    const sent: { text: string; limit: unknown }[] = [];
    const counting: Queryable = {
      query: (text, values) => {
        sent.push({ text, limit: values?.[1] });
        return prune.query(text, values);
      },
    };
    expect(await pruneNotifications(config(counting), { batch_size: 10 })).toBe(23);
    // 10, 10, 3: each batch one DELETE of at most batch_size rows.
    expect(sent.map((call) => call.limit)).toEqual([10, 10, 10]);
    expect(await left()).toEqual({ final: 4, indeterminate: 3, pending: 3, quarantined: 3 });
    expect(await pruneNotifications(config(prune), { retain_days: 0 })).toBe(4);
    expect(await left()).toEqual({ indeterminate: 3, pending: 3, quarantined: 3 });
  });

  it("reads each batch by the outcome index and deletes it by ctid, never a sequential scan", async () => {
    await seed({ old: 5000, recent: 10_000, owed: 10_000, quarantined: 100 });
    await db.raw("ANALYZE notifications.notifications");
    const sent: string[] = [];
    const capture: Queryable = {
      query: async (text) => {
        sent.push(text);
        return { rows: [{ n: 0 }] };
      },
    };
    expect(await pruneNotifications(config(capture))).toBe(0);
    expect(sent).toHaveLength(1);
    const cutoff = new Date(new Date(NOW).getTime() - 30 * DAY);
    const explain = `EXPLAIN ${sent[0] ?? ""}`;
    const plan = (await db.raw(explain, [cutoff, 1000])).rows
      .map((row) => String(row["QUERY PLAN"]))
      .join("\n");
    expect(plan).toContain("idx_notifications_outcome");
    expect(plan).toContain("Tid Scan");
    expect(plan).not.toContain("Seq Scan");
  });
});

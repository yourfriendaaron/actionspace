/**
 * The notification drain's store on a real server (`NTF-07`, `NTF-08`,
 * `DATA-05a`, `ARCH-22g`): as the drain role it claims due rows by the owed
 * index, counts the limit windows by the sent index, reads opt-outs and
 * records each outcome; a staging domain's role can do none of it; two
 * overlapping claims never take one row; and the operator re-drive releases a
 * quarantined row.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import { createNotificationDrain, defineNotificationKind } from "@yourfriendaaron/capability";
import { captureLogger, createCaptureMessageProvider, createTestAddressLookup } from "../../../capability/src/testing.js";
import {
  applyMigrations,
  assertIdentifier,
  createPgNotificationDrainStore,
  listQuarantinedNotifications,
  notificationTableGrants,
  redriveQuarantinedNotifications,
  renderNotificationsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  billing: `ntd_billing_${suffix}`,
  notifications: `ntd_domain_${suffix}`,
  reader: `ntd_reader_${suffix}`,
  drain: `ntd_drain_${suffix}`,
  prune: `ntd_prune_${suffix}`,
};
const NOW = new Date("2026-03-02T09:00:00Z");
const DENIED = /permission denied/;
const ADDRESS = "bob.approver@example.test";

const awaits = defineNotificationKind({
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

beforeAll(async () => {
  db = await createPooledDb(4);
  dir = mkdtempSync(join(tmpdir(), "actionspace-notification-drain-"));
  writeFileSync(join(dir, "0001_notifications.sql"), renderNotificationsMigration());
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) {
    for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
    const grants = notificationTableGrants({
      notifications: ROLES.notifications,
      reader: ROLES.reader,
      domains: [ROLES.billing],
      drain: ROLES.drain,
      prune: ROLES.prune,
    });
    writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  }
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

const as = (role: keyof typeof ROLES): Queryable => queryAs(() => db.connect(), ROLES[role]);

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

/** `count` rows for `recipient` in one statement, as the staging call would leave them. */
async function stage(count: number, over: { recipient?: string; origin?: string; status?: string; outcome_at?: Date | null; next_attempt_at?: Date; key?: string } = {}): Promise<void> {
  await db.raw(
    `INSERT INTO notifications.notifications
       (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id,
        parameters, idempotency_key, staged_at, expires_at, status, outcome_at)
     SELECT $2, 'billing.invoice_awaits_approval', 'submit_invoice', $7, $7, 'cor_' || g,
            'billing.invoice', 'inv_' || g, '{"submitter_name": "Ada Lovelace"}', $3 || g, $4::timestamptz,
            $4::timestamptz + interval '7 days', $5, $6::timestamptz
       FROM generate_series(1, $1::int) AS g`,
    [count, over.recipient ?? "usr_bob", over.key ?? `k_${randomBytes(3).toString("hex")}_`, NOW, over.status ?? "pending", over.outcome_at ?? null, over.origin ?? "usr_ada"],
  );
  if (over.next_attempt_at !== undefined) {
    await db.raw("UPDATE notifications.notifications SET next_attempt_at = $1 WHERE status IN ('pending', 'indeterminate') AND idempotency_key LIKE $2", [
      over.next_attempt_at,
      `${over.key ?? ""}%`,
    ]);
  }
}

async function reset(): Promise<void> {
  await db.raw("TRUNCATE notifications.notifications, notifications.preferences");
}

async function statuses(): Promise<Record<string, number>> {
  const found = await db.raw("SELECT status, count(*)::int AS n FROM notifications.notifications GROUP BY 1 ORDER BY 1");
  return Object.fromEntries(found.rows.map((row) => [String(row["status"]), Number(row["n"])]));
}

function drainAs(client: Queryable, now: () => Date = () => NOW) {
  const provider = createCaptureMessageProvider();
  const logger = captureLogger();
  const drain = createNotificationDrain({
    store: createPgNotificationDrainStore({ client: async () => client }),
    provider,
    addresses: createTestAddressLookup({ usr_bob: ADDRESS, usr_carol: "carol@example.test" }),
    kinds: [awaits],
    origin: "https://billing.example.com",
    logger,
    now,
  });
  return { provider, logger, run: () => drain({ correlation_id: "cor_drain" }) };
}

describe("the drain role's store", () => {
  it("delivers, suppresses, defers and records each outcome as the drain role", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await stage(11);
    await stage(1, { recipient: "usr_carol" });
    await stage(1, { recipient: "usr_nomail" });
    await db.raw("INSERT INTO notifications.preferences (user_sub, kind, opted_out) VALUES ('usr_carol', $1, true)", [awaits.name]);
    const { provider, run } = drainAs(as("drain"));
    expect(await run()).toMatchObject({ sent: 10, deferred: 1, suppressed: 1, undeliverable: 1, undeliverable_backlog: 1 });
    expect(provider.calls).toHaveLength(10);
    expect(await statuses()).toEqual({ pending: 1, sent: 10, suppressed: 1, undeliverable: 1 });
    const deferred = await db.raw("SELECT next_attempt_at, attempt_count FROM notifications.notifications WHERE status = 'pending'");
    expect(deferred.rows[0]).toEqual({ next_attempt_at: new Date(NOW.getTime() + 3600_000), attempt_count: 0 });

    const later = drainAs(as("drain"), () => new Date(NOW.getTime() + 3600_000));
    expect(await later.run()).toMatchObject({ sent: 1 });
    expect(await statuses()).toEqual({ sent: 11, suppressed: 1, undeliverable: 1 });
  });

  it("refuses a staging domain's role every read and write the drain makes", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await stage(1);
    const { run } = drainAs(as("billing"));
    await expect(run()).rejects.toThrow(/notification drain stopped/);
    const store = createPgNotificationDrainStore({ client: async () => as("billing") });
    await expect(store.claimDue(NOW, NOW, 1)).rejects.toThrow(DENIED);
    await expect(store.sendsSince(["usr_bob"], NOW)).rejects.toThrow(DENIED);
    await expect(store.backlog()).rejects.toThrow(DENIED);
    expect(await statuses()).toEqual({ pending: 1 });
  });

  it("never hands one row to two overlapping claims", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await stage(40);
    const store = createPgNotificationDrainStore({ client: async () => as("drain") });
    const lease = new Date(NOW.getTime() + 300_000);
    const [a, b] = await Promise.all([store.claimDue(NOW, lease, 30), store.claimDue(NOW, lease, 30)]);
    const ids = [...(a ?? []), ...(b ?? [])].map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(40);
    expect(await store.claimDue(NOW, lease, 30)).toEqual([]);
  });

  it("claims in turns by the person each row was staged for, oldest first within each (ARCH-22k)", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await stage(6, { key: "ada_" });
    await stage(1, { key: "bea_", origin: "usr_bea", next_attempt_at: new Date(NOW.getTime() + 1000) });
    const at = new Date(NOW.getTime() + 2000);
    const store = createPgNotificationDrainStore({ client: async () => as("drain") });
    const claimed = await store.claimDue(at, new Date(at.getTime() + 300_000), 4);
    expect(claimed.map((row) => row.idempotency_key).sort()).toEqual(["ada_1", "ada_2", "ada_3", "bea_1"]);
  });

  it("re-drives a quarantined row a day later back to the drain, and lists it by ids alone", async (ctx) => {
    needsRoles(ctx);
    await reset();
    await stage(1);
    const { provider, run } = drainAs(as("drain"));
    provider.respond({ outcome: "refused", status: 422 });
    expect(await run()).toMatchObject({ quarantined: 1, quarantine_backlog: 1 });
    const dayLater = new Date(NOW.getTime() + 25 * 3600_000);
    const config = { client: async () => as("drain"), now: () => dayLater };
    const [listed] = await listQuarantinedNotifications(config);
    expect(listed).toMatchObject({ kind: awaits.name, recipient_sub: "usr_bob", refusal_status: 422, attempt_count: 1 });
    expect(Object.keys(listed ?? {})).not.toContain("parameters");
    expect(await redriveQuarantinedNotifications(config, { ids: [listed?.id ?? "", "999999"] })).toEqual({
      redriven: [listed?.id],
      not_quarantined: ["999999"],
    });
    expect(await drainAs(as("drain"), () => dayLater).run()).toMatchObject({ sent: 1 });
    expect(await statuses()).toEqual({ sent: 1 });
  });
});

describe("reads by index", () => {
  it("claims due rows by the owed index and counts the limit windows by the sent index, never a sequential scan", async () => {
    await reset();
    await stage(20_000, { status: "sent", outcome_at: new Date(NOW.getTime() - 86_400_000), key: "sent_" });
    await stage(5_000, { recipient: "usr_carol", key: "later_", next_attempt_at: new Date(NOW.getTime() + 86_400_000) });
    await stage(10, { key: "due_" });
    await db.raw("ANALYZE notifications.notifications");
    const sent: { text: string; values: readonly unknown[] }[] = [];
    const capture: Queryable = {
      query: async (text, values) => {
        sent.push({ text, values: values ?? [] });
        return { rows: [] };
      },
    };
    const store = createPgNotificationDrainStore({ client: async () => capture });
    await store.claimDue(NOW, new Date(NOW.getTime() + 300_000), 25);
    await store.sendsSince(["usr_bob"], new Date(NOW.getTime() - 3600_000));
    const plan = async (call: { text: string; values: readonly unknown[] } | undefined): Promise<string> => {
      const explain = `EXPLAIN ${call?.text ?? ""}`;
      return (await db.raw(explain, [...(call?.values ?? [])])).rows.map((row) => String(row["QUERY PLAN"])).join("\n");
    };
    const claim = await plan(sent[0]);
    expect(claim).toContain("idx_notifications_owed");
    expect(claim).not.toContain("Seq Scan");
    const window = await plan(sent[1]);
    expect(window).toContain("idx_notifications_sent");
    expect(window).not.toContain("Seq Scan");
  });
});

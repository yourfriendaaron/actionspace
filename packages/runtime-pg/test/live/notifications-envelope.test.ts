/**
 * The agent-staged notification's upgrade on a real server (`NTF-08b`,
 * `DATA-04`, `DATA-05a`): an app database migrated by the notifications
 * template every release before 4.0 rendered, under that release's role-split
 * grants, takes `renderNotificationsEnvelopeMigration` as its next migration
 * and today's `notificationTableGrants`, and its table then matches a fresh
 * render column for column, constraint for constraint, index for index and
 * grant for grant; a staging domain stages an agent's notification with its
 * envelope and agent, and the drain holds it.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineNotificationKind } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgNotificationStaging,
  notificationsTables,
  notificationTableGrants,
  pgHandleOf,
  renderNotificationsEnvelopeMigration,
  renderNotificationsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
// The pipeline's side of the report, which the package's entry does not export.
import { openUnitWatches } from "../../../capability/src/unit-watch.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { catalogShape } from "./catalog-shape.js";
import { canManageRoles, createPooledDb, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  billing: `nte_billing_${suffix}`,
  notifications: `nte_domain_${suffix}`,
  reader: `nte_reader_${suffix}`,
  drain: `nte_drain_${suffix}`,
  prune: `nte_prune_${suffix}`,
};
const OLD = `ntf_old_${suffix}`;
const FRESH = `ntf_fresh_${suffix}`;
/** The staging columns before 4.0, as that release's `notificationTableGrants` granted them. */
const OLD_STAGED =
  "recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id, parameters, idempotency_key, staged_at, expires_at";

const agentNotice = defineNotificationKind({
  name: "billing.invoice_flagged",
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: 24 * 3600,
  parameters: z.strictObject({ reason: z.string().max(200) }),
  link_path: (id) => `/invoices/${id}`,
  render: (p) => ({ subject: "An invoice was flagged", text: p.reason }),
});

let db: IsolatedDatabase;
let rolesMade = false;
const dirs: string[] = [];

function grantsFor(schema: string): string[] {
  return notificationTableGrants(
    { notifications: ROLES.notifications, reader: ROLES.reader, domains: [ROLES.billing], drain: ROLES.drain, prune: ROLES.prune },
    notificationsTables(schema),
  );
}

function writeRoleSplit(dir: string, grants: readonly string[]): void {
  if (rolesMade) writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
}

function migrate(app: string, dir: string): Promise<unknown> {
  return applyMigrations(db.client, { app, dir, roleSplit: rolesMade });
}

let oldDir: string;

beforeAll(async () => {
  db = await createPooledDb(4);
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);

  const freshDir = mkdtempSync(join(tmpdir(), "actionspace-ntf-fresh-"));
  dirs.push(freshDir);
  writeFileSync(join(freshDir, "0001_notifications.sql"), renderNotificationsMigration({ schema: FRESH }));
  writeRoleSplit(freshDir, grantsFor(FRESH));
  await migrate("fresh", freshDir);

  oldDir = mkdtempSync(join(tmpdir(), "actionspace-ntf-old-"));
  dirs.push(oldDir);
  const old = readFileSync(new URL("./fixtures/notifications-3.25.sql", import.meta.url), "utf8").replaceAll("__SCHEMA__", OLD);
  writeFileSync(join(oldDir, "0001_notifications.sql"), old);
  const oldGrants = grantsFor(OLD).map((statement) =>
    statement.startsWith("GRANT INSERT (") ? statement.replace(/\(([^)]*)\)/, `(${OLD_STAGED})`) : statement,
  );
  expect(oldGrants.filter((statement) => statement.includes(`(${OLD_STAGED})`))).toHaveLength(1);
  writeRoleSplit(oldDir, oldGrants);
  await migrate("upgraded", oldDir);
});

afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  // Without a superuser the unit runs as the connection's own role.
  roleFor: ({ domain }) => (rolesMade ? ROLES[domain as keyof typeof ROLES] : undefined) as string,
});

/** An agent invocation's staging of one notification into `schema`, committed. */
async function stageAgentNotice(schema: string, invoice: string): Promise<void> {
  const staging = createPgNotificationStaging({ handleOf: pgHandleOf, tables: notificationsTables(schema) });
  const unit = await handles.begin({ domain: "billing", read_only: false });
  const origin = { capability: "flag_invoice", origin_sub: "usr_ada", principal_sub: "agt_derived", correlation_id: "cor_e", envelope_id: "env_1", agent_sub: "agt_reviewer" };
  openUnitWatches(unit.handle, { notifications: { origin, declared: [agentNotice.name] } });
  try {
    await staging.stage(unit, {
      kind: agentNotice,
      recipient_sub: "usr_bob",
      record: { type: "billing.invoice", id: invoice },
      parameters: { reason: "Duplicate of inv_0." },
      idempotency_key: `billing.invoice:${invoice}:flagged`,
    });
  } catch (error) {
    await unit.rollback();
    throw error;
  }
  await unit.commit();
}

describe("renderNotificationsEnvelopeMigration on a database the pre-4.0 template migrated", () => {
  it("refuses an agent's notification before the upgrade, which has no envelope_id to hold", async () => {
    await expect(stageAgentNotice(OLD, "inv_early")).rejects.toThrow(/envelope_id/);
  });

  it("brings the table to what a fresh render holds: columns, constraints, indexes, triggers and grants", async () => {
    writeFileSync(join(oldDir, "0002_notification_envelopes.sql"), renderNotificationsEnvelopeMigration({ schema: OLD }));
    writeRoleSplit(oldDir, grantsFor(OLD));
    await migrate("upgraded", oldDir);

    const upgraded = await catalogShape(db.raw, OLD, "nte\\_%");
    const fresh = await catalogShape(db.raw, FRESH, "nte\\_%");
    expect((upgraded["columns"] as { column_name: string }[]).map((row) => row.column_name)).toEqual(
      expect.arrayContaining(["envelope_id", "agent_sub"]),
    );
    expect(upgraded["constraints"]).toContainEqual({ table_name: "notifications", conname: "ck_notifications_status", contype: "c", def: expect.stringContaining("'held'") });
    expect(upgraded["indexes"]).toContainEqual({ table_name: "notifications", indexname: "idx_notifications_owed", def: expect.stringContaining("'held'") });
    expect(upgraded).toEqual(fresh);
    if (rolesMade) {
      expect(upgraded["column_grants"]).toEqual(
        expect.arrayContaining([
          { table_name: "notifications", grantee: ROLES.billing, column_name: "envelope_id", privilege_type: "INSERT" },
          { table_name: "notifications", grantee: ROLES.billing, column_name: "agent_sub", privilege_type: "INSERT" },
        ]),
      );
    }
  });

  it("stages an agent's notification with its envelope and agent, which the drain may hold and the owed index reads", async () => {
    await stageAgentNotice(OLD, "inv_1");
    const drain: Queryable = rolesMade ? queryAs(() => db.connect(), ROLES.drain) : db.client;
    const staged = await drain.query(`SELECT id, envelope_id, agent_sub, principal_sub, status FROM ${OLD}.notifications`);
    expect(staged.rows).toEqual([
      { id: expect.anything(), envelope_id: "env_1", agent_sub: "agt_reviewer", principal_sub: "agt_derived", status: "pending" },
    ]);
    await drain.query(`UPDATE ${OLD}.notifications SET status = 'held' WHERE id = $1`, [staged.rows[0]!["id"]]);
    const owed = await db.raw(
      `SELECT status FROM ${OLD}.notifications WHERE status IN ('pending', 'indeterminate', 'held') ORDER BY next_attempt_at, id`,
    );
    expect(owed.rows).toEqual([{ status: "held" }]);
    await expect(db.raw(`INSERT INTO ${OLD}.notifications (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id,
        record_type, record_id, parameters, idempotency_key, staged_at, expires_at, agent_sub)
      VALUES ('usr_bob', 'billing.invoice_flagged', 'flag_invoice', 'usr_ada', 'usr_ada', 'cor_x', 'billing.invoice', 'inv_2', '{}'::jsonb,
        'k2', now(), now() + interval '1 day', 'agt_reviewer')`)).rejects.toThrow(/ck_notifications_agent_sub/);
  });
});

/**
 * The inbox store on PostgreSQL (as-fsy.6, `0009_inbox.sql`), as the
 * runtime role: a post writes one item and its challenge and a repeat writes
 * nothing; a repost with another payload voids the old challenge; a challenge
 * is spent once and an item resolved once; the drain lapses a due act into a
 * handoff and stages its notification in the kernel's notifications table,
 * which `drain_kernel_notifications` sends once to the address the kernel
 * holds; a contact item is a pointer whose payload hash and handoff the
 * schema refuses, and a kind it does not hold is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import type { AuditEnvelope, HandoffRecord } from "@yourfriendaaron/capability";
import { createCaptureMessageProvider } from "@yourfriendaaron/capability/testing";
import { createPgNotificationDrainStore, notificationsTables, pruneNotifications } from "@yourfriendaaron/runtime-pg";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { inTransaction } from "../../src/db-client.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAuditStore } from "../../src/db/audit/store.js";
import { createKernelAddressLookup } from "../../src/db/identity/addresses.js";
import { appendAuditEntry, fitOwnRow } from "../../src/domain/audit.js";
import { createInboxStore } from "../../src/db/inbox/inbox.js";
import { INBOX_TIMING, postInboxItem, runInboxDrain } from "../../src/domain/inbox.js";
import type { CloudAgentDirectory, InboxTransaction } from "../../src/domain/inbox.js";
import { ConfirmationRefused, decideStagedAct } from "../../src/domain/confirmations.js";
import { drainKernelNotifications } from "../../src/domain/kernel-notifications.js";
import type { KernelAppDefinition } from "../../src/identity/app-definition.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import { createKernelLogger } from "../../src/log-events.js";
import { APP_AUDIENCE, configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_inbox_live_owner",
  runtime: "kernel_inbox_live_runtime",
  operator: "kernel_inbox_live_operator",
  readOnly: "kernel_inbox_live_readonly",
}).roles;

const MANAGER = "usr_01INBOXLIVEMANAGER";
const OFFICER = "usr_01INBOXLIVEOFFICER";
const SERVICE = "svc_01INBOXLIVENOTES";
const APP_ID = "app_01INBOXLIVENOTES";

const APP: KernelAppDefinition = {
  name: "notes",
  label: "Notes",
  scopes: ["notes:write", "notes:settle"],
  roles: [
    { name: "notes.user", label: "notes access", scopes: ["notes:write"] },
    { name: "notes.approver", label: "notes approver", scopes: ["notes:write"] },
  ],
  capabilities: [
    {
      name: "publish_note",
      title: "Publish a note",
      action: "notes.publish_note",
      requiredScope: "notes:write",
      confirmation: { confirmer_role: "notes.approver", four_eyes: true, on_confirm: "settle_publish" },
    },
    { name: "settle_publish", title: "Settle a publish", action: "notes.settle_publish", requiredScope: "notes:settle", rest: { method: "POST", path: "/v1/publish/settle" } },
  ],
};

const HANDOFF: HandoffRecord = {
  ask: "Publish the weekly note.",
  collected: "The draft.",
  found: "It is ready.",
  why_stopped: "Nobody confirmed it.",
  recommended_step: "Publish it by hand.",
};

const DIRECTORY: CloudAgentDirectory = {
  isCloudAgent: async (sub) => sub.startsWith("agt_"),
  sponsorOf: async () => undefined,
  requestedBy: async () => true,
};

let db: IsolatedDatabase;
let runtime: RuntimePgConnection;
let handle: SqlClient;
let transaction: InboxTransaction;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_inbox", maxConnections: 3 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0009_inbox.sql");
  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'notes', $2)`, [APP_ID, APP_AUDIENCE]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ('rol_inbox_user', $1, 'notes.user', '{notes:write}'), ('rol_inbox_approver', $1, 'notes.approver', '{notes:write}')`, [APP_ID]);
  await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ($1, 'idp-manager', 'manager@fixture.test'), ($2, 'idp-officer', 'officer@fixture.test')`, [MANAGER, OFFICER]);
  await db.raw(
    `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by)
     VALUES ($1, $3, 'rol_inbox_approver', 'test'), ($2, $3, 'rol_inbox_user', 'test')`,
    [MANAGER, OFFICER, APP_ID],
  );
  await db.raw(`INSERT INTO kernel.service_principal (id, name) VALUES ($1, 'notes')`, [SERVICE]);
  await db.raw(`ALTER TABLE kernel.service_app_binding DROP CONSTRAINT IF EXISTS ck_service_app_binding_app`);
  await db.raw(`INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by) VALUES ($1, 'notes', now(), 'test')`, [SERVICE]);

  runtime = await db.connect();
  await runtime.query(`SET ROLE ${ROLES.runtime}`);
  handle = { query: (text, values) => runtime.query(text, values) };
  const audits: unknown[] = [];
  transaction = (work) => work({ store: createInboxStore(handle), audit: async (envelope) => void audits.push(envelope) });
  configureFixtureIdentity({ apps: [APP] });
});

afterAll(async () => {
  resetKernelIdentity();
  await runtime?.query("RESET ROLE").catch(() => undefined);
  await runtime?.release();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the inbox store on PostgreSQL", () => {
  const postedAt = new Date("2026-11-02T09:00:00.000Z");
  const item = (payload: string) => ({
    kind: "staged_act" as const,
    app: "notes",
    ref_id: "publish_1",
    payload_hash: payload.repeat(64),
    rendered: "Publish the weekly note.",
    recipient_sub: MANAGER,
    deadline: new Date("2026-12-01T00:00:00.000Z"),
    handoff: HANDOFF,
    agent_sub: "agt_01INBOXLIVE",
    requester_sub: OFFICER,
    capability: "publish_note",
    correlation_id: "cor_inbox_live",
  });

  it("posts once, reposts by voiding the old challenge, spends a challenge once and lapses into a handoff", async () => {
    const store = createInboxStore(handle);
    const { inbox_item_id: id } = await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: item("a"), now: postedAt });
    expect((await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: item("a"), now: postedAt })).inbox_item_id).toBe(id);
    const first = await store.liveChallenge(id);
    expect(first?.payloadHash).toBe("a".repeat(64));
    await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: item("b"), now: new Date(postedAt.getTime() + 1000) });
    expect((await store.findChallenge(first!.id))?.voidAt).toBeDefined();
    const second = await store.liveChallenge(id);
    expect(second?.payloadHash).toBe("b".repeat(64));
    expect((await store.find(id))?.lapsesAt?.getTime()).toBe(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000);
    expect(await store.spendChallenge(first!.id, MANAGER, postedAt)).toBe(false);
    expect((await store.listFor(MANAGER, { limit: 10, offset: 0 })).total).toBe(1);

    const lapse = new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000);
    const delivered: unknown[] = [];
    const report = await runInboxDrain(
      {
        transaction,
        directory: DIRECTORY,
        delivery: { deliver: async (args) => void delivered.push(args) },
        logger: createKernelLogger({ write: () => undefined }),
        app: "kernel",
        build_stamp: "live",
      },
      lapse,
    );
    expect(report).toEqual({ lapsed: 1, unrouted: 0, delivered: 1, delivery_failed: 0 });
    expect((await store.find(id))?.status).toBe("lapsed");
    expect(await store.spendChallenge(second!.id, MANAGER, postedAt)).toBe(false);
    const handoff = (await store.listFor(OFFICER, { limit: 10, offset: 0 })).items[0];
    expect(handoff).toMatchObject({ kind: "handoff", lapsedFrom: id, handoff: HANDOFF });
    const notifications = await db.raw("SELECT recipient_sub, kind, record_id FROM kernel.notifications");
    expect(notifications.rows).toEqual([{ recipient_sub: OFFICER, kind: "kernel_inbox.handoff_received", record_id: handoff?.id }]);
    expect(await store.resolve(id, "confirmed", MANAGER, lapse)).toBe(false);

    // `drain_kernel_notifications` over the kernel's own table and address, as the runtime role: sent once.
    const provider = createCaptureMessageProvider();
    const drainStore = createPgNotificationDrainStore({ client: async () => handle, tables: notificationsTables("kernel") });
    const drainDeps = {
      store: drainStore,
      provider,
      addresses: createKernelAddressLookup(handle),
      origin: "https://kernel.fixture.test",
      logger: createKernelLogger({ write: () => undefined }),
      now: () => new Date(lapse.getTime() + 60_000),
      prune: () => pruneNotifications({ client: async () => handle, tables: notificationsTables("kernel"), now: () => lapse }),
      audit: async (envelope: AuditEnvelope) => void (await appendAuditEntry(createAuditStore(handle), await fitOwnRow(envelope))),
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    };
    expect(await drainKernelNotifications(drainDeps, { correlation_id: "cor_kernel_drain_1" })).toMatchObject({ skipped: false, sent: 1 });
    expect(provider.delivered.map((call) => call.message.to)).toEqual(["officer@fixture.test"]);
    expect(provider.delivered[0]?.message.text).toContain(`https://kernel.fixture.test/inbox/${handoff?.id}`);
    expect(await drainKernelNotifications(drainDeps, { correlation_id: "cor_kernel_drain_2" })).toMatchObject({ sent: 0 });
    expect(provider.calls).toHaveLength(1);
    const sent = await db.raw("SELECT status, attempt_count, outcome_at IS NOT NULL AS done FROM kernel.notifications");
    expect(sent.rows).toEqual([{ status: "sent", attempt_count: 1, done: true }]);
    // One audit row for the run that sent, counts only; none for the run that owed nothing.
    const audited = await db.raw(
      `SELECT envelope FROM kernel.audit_log WHERE action = 'kernel.drain_kernel_notifications'`,
    );
    expect(audited.rows).toHaveLength(1);
    expect(audited.rows[0]?.["envelope"]).toMatchObject({
      principal: { sub: "operator:notifications", type: "service" },
      extra: { "kernel.sent": 1, "kernel.undeliverable": 0 },
    });
    expect(JSON.stringify(audited.rows[0])).not.toContain("officer@fixture.test");
    expect(JSON.stringify(audited.rows[0])).not.toContain(OFFICER);
  });

  it("refuses a confirmation that races a repost, which stands, without a deadlock (SEC-21e)", async () => {
    const pool = runtimeDatabase(db, ROLES.runtime);
    const raced = { ...item("c"), ref_id: "publish_race" };
    const { inbox_item_id: id } = await postInboxItem(createInboxStore(handle), DIRECTORY, { serviceId: SERVICE, item: raced, now: postedAt });
    const challenge = await createInboxStore(handle).liveChallenge(id);
    const at = new Date(postedAt.getTime() + 1000);
    let confirming: Promise<unknown> | undefined;
    let settled = false;
    await inTransaction(pool, async (tx) => {
      const store = createInboxStore(tx);
      await postInboxItem(
        {
          ...store,
          // The confirmation runs while the repost holds the item and has not reached the challenge.
          voidChallenges: async (...args) => {
            confirming = decideStagedAct(
              (work) => inTransaction(pool, (other) => work({ store: createInboxStore(other), audit: async () => undefined })),
              DIRECTORY,
              { inboxItemId: id, challengeId: challenge!.id, displayedHash: "c".repeat(64), subject: MANAGER, decision: "confirmed", now: at, correlationId: "cor_race" },
              { app: "kernel", build_stamp: "live" },
            )
              .catch((error: unknown) => error)
              .finally(() => {
                settled = true;
              });
            await expect
              .poll(async () => settled || (await handle.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND l.locktype IN ('transactionid', 'tuple') AND a.datname = current_database()`)).rows.length > 0)
              .toBe(true);
            await store.voidChallenges(...args);
          },
        },
        DIRECTORY,
        { serviceId: SERVICE, item: { ...raced, payload_hash: "d".repeat(64) }, now: at },
      );
    });
    expect(await confirming).toBeInstanceOf(ConfirmationRefused);
    expect(await createInboxStore(handle).find(id)).toMatchObject({ status: "open", payloadHash: "d".repeat(64) });
  });

  it("holds a contact item as a pointer, and refuses one carrying a payload or handoff and any other new kind", async () => {
    const store = createInboxStore(handle);
    const contact = (kind: "undelivered_message" | "unmatched_inbound") => ({
      kind,
      app: "notes",
      ref_id: `cmsg_live_${kind}`,
      rendered: "A message to a contact was not delivered.",
      recipient_sub: OFFICER,
      deadline: new Date("2026-12-01T00:00:00.000Z"),
      correlation_id: "cor_contact_live",
    });
    for (const kind of ["undelivered_message", "unmatched_inbound"] as const) {
      const { inbox_item_id } = await postInboxItem(store, DIRECTORY, { serviceId: SERVICE, item: contact(kind), now: postedAt });
      expect(await store.find(inbox_item_id)).toMatchObject({ kind, refId: `cmsg_live_${kind}`, payloadHash: undefined, handoff: undefined });
    }
    const insert = (kind: string, extra: string) =>
      db.raw(
        `INSERT INTO kernel.inbox_item (id, kind, app_name, ref_id, rendered, recipient_sub, deadline, posted_at, correlation_id${extra === "" ? "" : `, ${extra}`})
         VALUES ($1, $2, 'notes', $1, 'x', $3, now() + interval '1 day', now(), 'cor_check'${extra === "" ? "" : extra === "payload_hash" ? `, '${"c".repeat(64)}'` : `, '{}'::jsonb`})`,
        [`ibx_check_${kind}_${extra}`, kind, OFFICER],
      );
    await expect(insert("contact_message", "")).rejects.toMatchObject({ constraint: "ck_inbox_item_kind" });
    await expect(insert("undelivered_message", "payload_hash")).rejects.toMatchObject({ constraint: "ck_inbox_item_contact_pointer" });
    await expect(insert("unmatched_inbound", "handoff")).rejects.toMatchObject({ constraint: "ck_inbox_item_contact_pointer" });
    // A money effect's outcome overdue past its rail's window (`0020_agent_ledger_money.sql`, `CONN-22`).
    await expect(insert("payment_outcome_overdue", "")).resolves.toBeDefined();
  });
});

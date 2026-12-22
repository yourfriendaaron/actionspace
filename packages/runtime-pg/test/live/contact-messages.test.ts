/**
 * The contact messages on a real server (`CNT-06`, `CNT-06a`, `CNT-07`,
 * `DATA-14`, `CAP-23`): `contact-messages.sql` applied after `contacts.sql`;
 * a staging on a watched unit keeps one row per business operation id and
 * channel, a rollback leaves none, another payload under the key is a
 * conflict; a claim is one compare-and-set, so concurrent dispatches of one
 * row reach the provider once; receipts follow `receiptChanges`; and
 * `createPgContactMessages` is an `EffectsPort` that sends a staged row
 * through the scripted channel provider, the address read inside the call;
 * and the contact dispatch drain over `createPgContactDrainStore` never sends
 * a row twice under concurrent runs, expires, closes receipt windows, posts
 * each missed delivery once and prunes.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import { contactMessageEffect, contactMessagePayloadHash, createContactDispatchDrain, defineContactKind } from "@yourfriendaaron/capability";
import type { ContactMessageOrigin, InboxItemPost, Logger, StagedContactMessage, UnitOfWork } from "@yourfriendaaron/capability";
import { createScriptedChannelProvider } from "@yourfriendaaron/capability/testing";
import {
  applyMigrations,
  assertIdentifier,
  contactMessagesTableGrants,
  contactsTableGrants,
  createPgContactDrainStore,
  createPgContactMessages,
  createPgContacts,
  createPgDomainHandles,
  pgHandleOf,
  pruneContactMessages,
  renderContactMessagesMigration,
  renderContactsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
// The pipeline's side of the report, which the package's entry does not export.
import { openUnitWatches } from "../../../capability/src/unit-watch.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = { contacts: `cnm_domain_${suffix}`, reader: `cnm_reader_${suffix}`, prune: `cnm_prune_${suffix}` };
const DENIED = /permission denied/;
const SMS = "+15550000001";
const NOW = new Date("2026-11-03T10:00:00.000Z");

const visitBooked = defineContactKind({
  name: "repairs.visit_booked",
  channels: ["sms", "email"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal", email: "internal" },
  ttl_seconds: 6 * 3600,
  parameters: z.strictObject({ visit_time: z.string().max(40) }),
  fallback_locale: "en",
  renderers: { en: (p) => ({ text: `A contractor visits at ${p.visit_time}.` }) },
});

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(6);
  dir = mkdtempSync(join(tmpdir(), "actionspace-contact-messages-"));
  writeFileSync(join(dir, "0001_contacts.sql"), renderContactsMigration());
  writeFileSync(join(dir, "0002_contact_messages.sql"), renderContactMessagesMigration());
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) {
    for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
    const grants = [...contactsTableGrants(ROLES), ...contactMessagesTableGrants(ROLES)];
    writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  }
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

beforeEach(async () => {
  await db.raw("TRUNCATE contacts.contacts, contacts.contact_messages CASCADE");
});

const as = (role: keyof typeof ROLES): Queryable => queryAs(() => db.connect(), ROLES[role]);

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES] });
const contacts = createPgContacts({ handleOf: pgHandleOf, client: async () => as("contacts") });
const provider = createScriptedChannelProvider({ secret: "scripted-channel-live-secret", now: () => NOW });
const lines: { event: string; fields: Record<string, unknown> }[] = [];
let clock = NOW;
const messages = createPgContactMessages({
  handleOf: pgHandleOf,
  client: async () => as("contacts"),
  provider,
  contacts,
  kinds: [visitBooked],
  organisation: "Acme Lettings",
  logger: { internal: (event, fields) => lines.push({ event, fields }) },
  now: () => clock,
});

const ORIGIN: ContactMessageOrigin = { capability: "stage_contact_message", origin_sub: "usr_alice", principal_sub: "usr_alice", correlation_id: "cor_1", agent: false };

async function message(over: Partial<StagedContactMessage> = {}): Promise<StagedContactMessage> {
  const parameters = over.parameters ?? { visit_time: "14:00" };
  return {
    kind: visitBooked,
    contact_id: "ct_01",
    channel: "sms",
    parameters,
    business_operation_id: "op_visit_1",
    payload_hash: await contactMessagePayloadHash({ kind: visitBooked.name, contact_id: "ct_01", channel: over.channel ?? "sms", parameters }),
    drafted_by_agent: false,
    status: "pending",
    staged_at: NOW,
    ...over,
  };
}

async function stage(staged: StagedContactMessage, end: "commit" | "rollback" = "commit") {
  const unit: UnitOfWork = await handles.begin({ domain: "contacts", read_only: false });
  const read = openUnitWatches(unit.handle, { contact_messages: { origin: ORIGIN, declared: [visitBooked.name] } });
  if (read === undefined || read === "shared") throw new Error("expected a watch");
  try {
    const result = await messages.stage(unit, staged);
    await unit[end]();
    return { result, staged: read().contact_messages };
  } catch (error) {
    await unit.rollback();
    read();
    throw error;
  }
}

async function tenant(): Promise<void> {
  const unit = await handles.begin({ domain: "contacts", read_only: false });
  await contacts.create(unit, {
    contact_id: "ct_01",
    write: { display_name: "Tenant", locale: "en", time_zone: "Europe/London", do_not_contact: false, addresses: { sms: SMS } },
    relation: { relation: "contact_manager", subject_sub: "usr_alice" },
  });
  await contacts.recordConsent(unit, {
    contact_id: "ct_01",
    channel: "sms",
    purpose: "repair_updates",
    state: "opted_in",
    evidence: { source: "signed_tenancy_form", at: NOW.toISOString(), recorded_by: "usr_alice" },
  });
  await unit.commit();
}

const count = async (): Promise<number> => Number((await db.raw("SELECT count(*)::int AS n FROM contacts.contact_messages")).rows[0]?.["n"]);

describe("one row per business operation id and channel (CNT-06, CAP-23)", () => {
  it("commits the row with the pipeline's origin, adds none for a repeat, and refuses another payload as a conflict", async (ctx) => {
    needsRoles(ctx);
    const first = await stage(await message());
    expect(first.staged).toEqual([visitBooked.name]);
    expect(first.result.outcome).toBe("staged");
    const again = await stage(await message());
    expect(again.result).toMatchObject({ outcome: "repeat" });
    const other = await stage(await message({ parameters: { visit_time: "16:00" } }));
    expect(other.result).toEqual({ outcome: "conflict" });
    expect(await count()).toBe(1);
    const [row] = (await db.raw("SELECT * FROM contacts.contact_messages")).rows;
    expect(row).toMatchObject({ staging_capability: "stage_contact_message", origin_sub: "usr_alice", agent_staged: false, status: "pending", attempt_count: 0 });
    // A second channel under the same operation is its own row.
    await stage(await message({ channel: "email" }));
    expect(await count()).toBe(2);
  });

  it("stages a message whose parameters and preview hold a NUL or half a surrogate pair, and answers its repeat as one", async (ctx) => {
    needsRoles(ctx);
    const text = "14:00\u0000 \ud83d";
    const staged = await message({ business_operation_id: "op_visit_nul", parameters: { visit_time: text }, preview: `Visit at ${text}` });
    const first = await stage(staged);
    expect(first.result).toMatchObject({ outcome: "staged", row: { parameters: { visit_time: "14:00\ufffd \ufffd" }, preview: "Visit at 14:00\ufffd \ufffd" } });
    expect((await stage(staged)).result).toMatchObject({ outcome: "repeat" });
  });

  it("leaves no row when the unit rolls back", async (ctx) => {
    needsRoles(ctx);
    await stage(await message(), "rollback");
    expect(await count()).toBe(0);
  });

  it("holds no address column, and the read-only role reads no parameters", async (ctx) => {
    needsRoles(ctx);
    const columns = await db.raw("SELECT column_name FROM information_schema.columns WHERE table_schema = 'contacts' AND table_name = 'contact_messages'");
    expect(columns.rows.map((row) => row["column_name"])).not.toContain("address");
    await stage(await message());
    await expect(as("reader").query("SELECT parameters FROM contacts.contact_messages")).rejects.toThrow(DENIED);
    expect((await as("reader").query("SELECT status FROM contacts.contact_messages")).rows).toEqual([{ status: "pending" }]);
  });
});

describe("the claim (CNT-06c)", () => {
  it("lets one of several concurrent claims take a row, and a settle under a lost claim changes nothing", async (ctx) => {
    needsRoles(ctx);
    const { result } = await stage(await message());
    if (result.outcome !== "staged") throw new Error("expected a staged row");
    const { row } = result;
    const lease_until = new Date(NOW.getTime() + 300_000);
    const tokens = await Promise.all(Array.from({ length: 6 }, () => messages.claim({ id: row.id, idempotency_key: row.idempotency_key, at: NOW, lease_until })));
    const won = tokens.filter((token) => token !== undefined);
    expect(won).toHaveLength(1);
    expect(await messages.settle({ id: row.id, claim_token: "not-the-token", patch: { status: "sent" }, release: true })).toBe(false);
    expect(await messages.settle({ id: row.id, claim_token: won[0]!, patch: { status: "failed", outcome_at: NOW }, release: true })).toBe(true);
    expect(await messages.claim({ id: row.id, idempotency_key: row.idempotency_key, at: NOW, lease_until })).toBeUndefined();
  });

  it("sends a row once through the effects port when two dispatches race it", async (ctx) => {
    needsRoles(ctx);
    await tenant();
    const { result } = await stage(await message());
    if (result.outcome !== "staged") throw new Error("expected a staged row");
    const effect = contactMessageEffect(provider.name, result.row);
    const before = provider.sends.length;
    const context = { correlation_id: "cor_send", reportSpend: () => undefined };
    await Promise.all([messages.effects.send(effect, context), messages.effects.send(effect, context), messages.effects.send(effect, context)]);
    const sends = provider.sends.slice(before);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.address).toBe(SMS);
    const [row] = (await db.raw("SELECT status, attempt_count, provider_message_id FROM contacts.contact_messages")).rows;
    expect(row).toMatchObject({ status: "sent", attempt_count: 1 });
    expect(JSON.stringify(lines)).not.toContain(SMS);
  });
});

describe("receipts (CNT-06a)", () => {
  it("records each status once, lets delivered overturn undelivered, and answers unknown for a message no row holds", async (ctx) => {
    needsRoles(ctx);
    const { result } = await stage(await message());
    if (result.outcome !== "staged") throw new Error("expected a staged row");
    await db.raw("UPDATE contacts.contact_messages SET status = 'sent', provider_message_id = 'scm_9', outcome_at = now() WHERE id = $1", [result.row.id]);
    const at = new Date(NOW.getTime() + 60_000);
    expect(await messages.recordReceipt({ provider_message_id: "scm_9", status: "undelivered", at })).toMatchObject({ outcome: "recorded", delivery_outcome: "undelivered" });
    expect(await messages.recordReceipt({ provider_message_id: "scm_9", status: "undelivered", at })).toMatchObject({ outcome: "unchanged" });
    expect(await messages.recordReceipt({ provider_message_id: "scm_9", status: "delivered", at })).toMatchObject({ outcome: "recorded", delivery_outcome: "delivered" });
    expect(await messages.recordReceipt({ provider_message_id: "scm_9", status: "undelivered", at })).toMatchObject({ outcome: "unchanged" });
    expect(await messages.recordReceipt({ provider_message_id: "scm_nobody", status: "delivered", at })).toEqual({ outcome: "unknown" });
  });
});

describe("the prune (CNT-06c)", () => {
  it("removes rows whose outcome is past the retention and keeps owed ones", async (ctx) => {
    needsRoles(ctx);
    await stage(await message());
    await stage(await message({ business_operation_id: "op_visit_2" }));
    await db.raw("UPDATE contacts.contact_messages SET status = 'sent', outcome_at = $1 WHERE business_operation_id = 'op_visit_1'", [new Date(NOW.getTime() - 31 * 86_400_000)]);
    expect(await pruneContactMessages({ client: async () => as("prune"), now: () => NOW })).toBe(1);
    expect(await count()).toBe(1);
  });
});

describe("the contact dispatch drain over PostgreSQL (CNT-06a, CNT-06b, CNT-06c)", () => {
  const inbox = { items: [] as InboxItemPost[], post: async (item: InboxItemPost) => (inbox.items.push(item), { inbox_item_id: `inb_${String(inbox.items.length)}` }) };
  const drainRun = (logger: Logger = { internal: () => undefined }) =>
    createContactDispatchDrain({
      messages,
      drain: createPgContactDrainStore({ client: async () => as("contacts"), prune_client: async () => as("prune") }),
      effects: messages.effects,
      provider,
      inbox,
      app: "fixture",
      coordinator_sub: "usr_coordinator",
      logger,
      now: () => clock,
    });

  beforeEach(() => {
    clock = NOW;
    inbox.items.length = 0;
  });

  it("never sends a row twice under one key when several runs race the same rows", async (ctx) => {
    needsRoles(ctx);
    await tenant();
    const ids: string[] = [];
    for (let at = 0; at < 5; at += 1) {
      const { result } = await stage(await message({ business_operation_id: `op_race_${String(at)}` }), "commit");
      if (result.outcome !== "staged") throw new Error("expected a staged row");
      ids.push(result.row.id);
    }
    // Step 7b never ran: every row is owed to the drain, five inside the per-kind hourly limit (`CNT-09`).
    const before = provider.sends.length;
    const reports = await Promise.all(Array.from({ length: 4 }, () => drainRun()({ correlation_id: "cor_race" })));
    const sends = provider.sends.slice(before);
    expect(sends).toHaveLength(5);
    expect(new Set(sends.map((send) => send.idempotency_key)).size).toBe(5);
    expect(reports.reduce((sum, report) => sum + report.sent, 0)).toBe(5);
    const rows = (await db.raw("SELECT status, attempt_count FROM contacts.contact_messages ORDER BY id")).rows;
    expect(rows).toEqual(ids.map(() => ({ status: "sent", attempt_count: 1 })));
    // A later run finds nothing owed.
    expect(await drainRun()({ correlation_id: "cor_after" })).toMatchObject({ due: 0, sent: 0 });
    expect(provider.sends).toHaveLength(before + 5);
  });

  it("expires a row past its time to live, closes a receipt window, posts each missed delivery once, and prunes 30 days on", async (ctx) => {
    needsRoles(ctx);
    await tenant();
    const lines: string[] = [];
    const logger: Logger = { internal: (event, fields) => void lines.push(JSON.stringify({ event, fields })) };
    const staged = async (op: string) => {
      const { result } = await stage(await message({ business_operation_id: op }), "commit");
      if (result.outcome !== "staged") throw new Error("expected a staged row");
      return result.row;
    };
    const stale = await staged("op_stale");
    const quiet = await staged("op_quiet");
    const lost = await staged("op_lost");
    await db.raw("UPDATE contacts.contact_messages SET status = 'sent', outcome_at = $2, provider_message_id = 'scm_' || id WHERE id = ANY($1)", [[quiet.id, lost.id], NOW]);
    await db.raw("UPDATE contacts.contact_messages SET next_attempt_at = $2 WHERE id = $1", [stale.id, new Date(NOW.getTime() + 7 * 3_600_000)]);
    await messages.recordReceipt({ provider_message_id: `scm_${lost.id}`, status: "undelivered", at: NOW });

    clock = new Date(NOW.getTime() + 24 * 3_600_000 + 60_000);
    const report = await drainRun(logger)({ correlation_id: "cor_drain" });
    expect(report).toMatchObject({ expired: 1, unconfirmed: 1, inbox_posted: 2, sent: 0 });
    const status = async (id: string) => (await db.raw("SELECT status, delivery_outcome, inbox_posted_at IS NOT NULL AS posted FROM contacts.contact_messages WHERE id = $1", [id])).rows[0];
    expect(await status(stale.id)).toEqual({ status: "expired", delivery_outcome: null, posted: true });
    expect(await status(quiet.id)).toEqual({ status: "sent", delivery_outcome: "unconfirmed", posted: false });
    expect(await status(lost.id)).toEqual({ status: "sent", delivery_outcome: "undelivered", posted: true });
    const posted = inbox.items.map((item) => [item.kind, item.ref_id, item.recipient_sub]);
    expect(posted).toHaveLength(2);
    expect(posted).toEqual(
      expect.arrayContaining([
        ["undelivered_message", stale.id, "usr_alice"],
        ["undelivered_message", lost.id, "usr_alice"],
      ]),
    );
    expect(await drainRun(logger)({ correlation_id: "cor_again" })).toMatchObject({ expired: 0, unconfirmed: 0, inbox_posted: 0 });
    expect(JSON.stringify([lines, inbox.items])).not.toContain(SMS);

    clock = new Date(NOW.getTime() + 32 * 86_400_000);
    expect(await drainRun(logger)({ correlation_id: "cor_prune" })).toMatchObject({ pruned: 3 });
    expect(await count()).toBe(0);
  });
});

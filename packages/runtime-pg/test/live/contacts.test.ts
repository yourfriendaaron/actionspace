/**
 * The contacts domain on a real server (`CNT-01`, `CNT-04`, `DATA-05`,
 * `AUTHZ-10`): `contacts.sql` applied by the runner beside
 * `contact-messages.sql`, `contactsTableGrants` under created roles, so only
 * the contacts domain's runtime role reads an address and neither its
 * read-only role nor another domain's does; and `createPgContacts` on a
 * unit: relationship rows decide visibility, consent's latest answer stands,
 * do-not-contact refuses everything, and an erasure hard-deletes the
 * contact's addresses and consent and nulls its inbound bodies.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { ContactRecordWrite, InboundDeliveryWrite, UnitOfWork, VisibilityPredicate } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  contactMessagesTableGrants,
  contactsTableGrants,
  createPgContacts,
  createPgDomainHandles,
  pgHandleOf,
  renderContactMessagesMigration,
  renderContactsMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  contacts: `cnt_domain_${suffix}`,
  reader: `cnt_reader_${suffix}`,
  prune: `cnt_prune_${suffix}`,
  billing: `cnt_billing_${suffix}`,
};
const DENIED = /permission denied/;
const SMS = "+15550000001";
const EMAIL = "tenant@example.test";

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4);
  dir = mkdtempSync(join(tmpdir(), "actionspace-contacts-"));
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
  await db.raw("TRUNCATE contacts.contacts, contacts.inbound_deliveries, contacts.unmatched_inbound, contacts.contact_messages CASCADE");
});

const as = (role: keyof typeof ROLES): Queryable => queryAs(() => db.connect(), ROLES[role]);

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES],
});
const store = createPgContacts({ handleOf: pgHandleOf, client: async () => as("contacts") });

const WRITE: ContactRecordWrite = {
  display_name: "Tenant",
  locale: "pl",
  time_zone: "Europe/Warsaw",
  do_not_contact: false,
  addresses: { sms: SMS, email: EMAIL },
};
const MANAGER: VisibilityPredicate = { resource: "contacts.contact", relations: ["contact_manager"], subject: "usr_alice", bypass: false };
const STRANGER: VisibilityPredicate = { ...MANAGER, subject: "usr_mallory" };

async function inUnit<T>(work: (unit: UnitOfWork) => Promise<T>, end: "commit" | "rollback" = "commit"): Promise<T> {
  const unit = await handles.begin({ domain: "contacts", read_only: false });
  try {
    const result = await work(unit);
    await unit[end]();
    return result;
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

async function recorded(contact_id = "ct_01"): Promise<string> {
  await inUnit(async (unit) => {
    await store.create(unit, { contact_id, write: WRITE, relation: { relation: "contact_manager", subject_sub: "usr_alice" } });
    await store.recordConsent(unit, {
      contact_id,
      channel: "sms",
      purpose: "repair_updates",
      state: "opted_in",
      evidence: { source: "signed_tenancy_form", at: "2026-11-01T10:00:00.000Z", recorded_by: "usr_alice" },
    });
  });
  return contact_id;
}

describe("the contacts migrations", () => {
  it("apply in order and create the tables the store and grants name", async () => {
    const tables = await db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'contacts' ORDER BY tablename");
    expect(tables.rows.map((row) => row["tablename"])).toEqual([
      "contact_addresses",
      "contact_channels",
      "contact_consent",
      "contact_messages",
      "contact_relations",
      "contacts",
      "inbound_deliveries",
      "unmatched_inbound",
    ]);
  });

  it("refuses a second address on one channel and a channel outside the four", async () => {
    await db.raw("INSERT INTO contacts.contacts (contact_id, display_name, locale, time_zone) VALUES ('ct_x', 'X', 'en', 'UTC')");
    await db.raw("INSERT INTO contacts.contact_addresses (contact_id, channel, address) VALUES ('ct_x', 'sms', $1)", [SMS]);
    await expect(db.raw("INSERT INTO contacts.contact_addresses (contact_id, channel, address) VALUES ('ct_x', 'sms', '+15550000009')")).rejects.toThrow(/duplicate key/);
    await expect(db.raw("INSERT INTO contacts.contact_addresses (contact_id, channel, address) VALUES ('ct_x', 'fax', '1')")).rejects.toThrow(/ck_contact_addresses_channel/);
  });
});

describe("only the contacts runtime role reads an address (CNT-01, DATA-05)", () => {
  it("lets the contacts role read it, and refuses the read-only role and another domain's role", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const read = await as("contacts").query("SELECT address FROM contacts.contact_addresses WHERE contact_id = 'ct_01' AND channel = 'sms'");
    expect(read.rows[0]?.["address"]).toBe(SMS);
    await expect(as("reader").query("SELECT address FROM contacts.contact_addresses")).rejects.toThrow(DENIED);
    await expect(as("billing").query("SELECT address FROM contacts.contact_addresses")).rejects.toThrow(DENIED);
    await expect(as("prune").query("SELECT address FROM contacts.contact_addresses")).rejects.toThrow(DENIED);
    await expect(as("reader").query("SELECT body FROM contacts.inbound_deliveries")).rejects.toThrow(DENIED);
    await expect(as("reader").query("SELECT sender FROM contacts.unmatched_inbound")).rejects.toThrow(DENIED);
    // The read-only role reads which channels a contact has, never the address on one.
    const channels = await as("reader").query("SELECT channel FROM contacts.contact_addresses WHERE contact_id = 'ct_01' ORDER BY channel");
    expect(channels.rows.map((row) => row["channel"])).toEqual(["email", "sms"]);
    const named = await as("reader").query("SELECT display_name FROM contacts.contacts");
    expect(named.rows).toEqual([{ display_name: "Tenant" }]);
  });

  it("resolves the address only through the dispatch read, under the contacts role", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    expect(await store.resolveAddress("ct_01", "sms")).toBe(SMS);
    expect(await store.resolveAddress("ct_01", "voice")).toBeUndefined();
    const reader = createPgContacts({ handleOf: pgHandleOf, client: async () => as("reader") });
    await expect(reader.resolveAddress("ct_01", "sms")).rejects.toThrow(DENIED);
  });
});

describe("the contacts store on a unit (CNT-01, CNT-04, AUTHZ-10)", () => {
  it("shows a contact only through a relationship row, and names its channels, never its addresses", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const seen = await inUnit((unit) => store.find(unit, MANAGER, "ct_01"));
    expect(seen).toEqual({ contact_id: "ct_01", display_name: "Tenant", locale: "pl", time_zone: "Europe/Warsaw", do_not_contact: false, channels: ["email", "sms"], version: 1 });
    expect(JSON.stringify(seen)).not.toContain(SMS);
    expect(await inUnit((unit) => store.find(unit, STRANGER, "ct_01"))).toBeUndefined();
    expect(await inUnit((unit) => store.find(unit, { ...STRANGER, bypass: true }, "ct_01"))).toBeDefined();
  });

  it("leaves nothing after a rollback", async (ctx) => {
    needsRoles(ctx);
    await inUnit((unit) => store.create(unit, { contact_id: "ct_rb", write: WRITE, relation: { relation: "contact_manager", subject_sub: "usr_alice" } }), "rollback");
    expect((await db.raw("SELECT count(*)::int AS n FROM contacts.contact_addresses")).rows[0]?.["n"]).toBe(0);
  });

  it("updates at the expected version only, and removes an address set to null", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const updated = await inUnit((unit) => store.update(unit, MANAGER, { contact_id: "ct_01", expected_version: 1, write: { ...WRITE, addresses: { email: null } } }));
    expect(updated).toMatchObject({ version: 2, channels: ["sms"] });
    expect(await inUnit((unit) => store.update(unit, MANAGER, { contact_id: "ct_01", expected_version: 1, write: WRITE }))).toBe("stale");
    expect(await inUnit((unit) => store.update(unit, STRANGER, { contact_id: "ct_01", expected_version: 2, write: WRITE }))).toBe("not_found");
  });

  it("answers the latest consent per channel and purpose, absent elsewhere, and do_not_contact over everything", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const ask = (channel: "sms" | "email", purpose = "repair_updates") => inUnit((unit) => store.consent(unit, { contact_id: "ct_01", channel, purpose }));
    expect(await ask("sms")).toBe("opted_in");
    expect(await ask("email")).toBe("absent");
    expect(await ask("sms", "marketing")).toBe("absent");
    await inUnit((unit) =>
      store.recordConsent(unit, {
        contact_id: "ct_01",
        channel: "sms",
        purpose: "repair_updates",
        state: "opted_out",
        evidence: { source: "phone_call", at: "2026-11-02T10:00:00.000Z", recorded_by: "usr_alice" },
      }),
    );
    expect(await ask("sms")).toBe("opted_out");
    expect((await store.dispatchView({ contact_id: "ct_01", channel: "sms", purpose: "repair_updates" }))?.consent).toBe("opted_out");
    await inUnit((unit) => store.update(unit, MANAGER, { contact_id: "ct_01", expected_version: 1, write: { ...WRITE, do_not_contact: true, addresses: {} } }));
    expect(await ask("email")).toBe("do_not_contact");
  });

  it("keeps the latest inbound per channel for the dispatch's whatsapp window", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    await inUnit((unit) => store.noteInbound(unit, { contact_id: "ct_01", channel: "whatsapp", at: new Date("2026-11-03T10:00:00.000Z") }));
    await inUnit((unit) => store.noteInbound(unit, { contact_id: "ct_01", channel: "whatsapp", at: new Date("2026-11-03T09:00:00.000Z") }));
    const view = await store.dispatchView({ contact_id: "ct_01", channel: "whatsapp", purpose: "repair_updates" });
    expect(view?.last_inbound_at?.toISOString()).toBe("2026-11-03T10:00:00.000Z");
    expect(view).toMatchObject({ locale: "pl", time_zone: "Europe/Warsaw", consent: "absent" });
  });

  it("erases a contact at its version: addresses, consent and relationship rows gone, inbound bodies nulled, ids kept", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    await db.raw(
      "INSERT INTO contacts.inbound_deliveries (provider, delivery_id, kind, provider_message_id, channel, contact_id, body, received_at) VALUES ('scripted-channel', 'sci_1', 'message', 'sci_1', 'sms', 'ct_01', 'no heating', now())",
    );
    expect(await inUnit((unit) => store.erase(unit, MANAGER, { contact_id: "ct_01", expected_version: 2 }))).toBe("stale");
    expect(await inUnit((unit) => store.erase(unit, STRANGER, { contact_id: "ct_01", expected_version: 1 }))).toBe("not_found");
    expect(await inUnit((unit) => store.erase(unit, MANAGER, { contact_id: "ct_01", expected_version: 1 }))).toEqual({ addresses: 2, consent: 1 });
    for (const table of ["contacts", "contact_addresses", "contact_consent", "contact_relations", "contact_channels"]) {
      expect((await db.raw(`SELECT count(*)::int AS n FROM contacts.${table}`)).rows[0]?.["n"], table).toBe(0);
    }
    const kept = await db.raw("SELECT delivery_id, contact_id, body FROM contacts.inbound_deliveries");
    expect(kept.rows).toEqual([{ delivery_id: "sci_1", contact_id: "ct_01", body: null }]);
  });
});

describe("verified inbound (CNT-05, CNT-08, CONN-20b)", () => {
  const delivery = (delivery_id: string, overrides: Partial<InboundDeliveryWrite> = {}): InboundDeliveryWrite => ({
    provider: "scripted-channel",
    delivery_id,
    kind: "message",
    provider_message_id: delivery_id,
    channel: "sms",
    contact_id: "ct_01",
    body: "no heating",
    received_at: new Date("2026-11-03T10:00:00.000Z"),
    ...overrides,
  });

  it("keeps inbound_deliveries unique on provider and delivery id, the same id under another provider apart", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const ref = await inUnit((unit) => store.recordInbound(unit, delivery("sci_1")));
    expect(ref).toMatch(/^ind_\d+$/);
    await expect(inUnit((unit) => store.recordInbound(unit, delivery("sci_1")))).rejects.toThrow(/idx_inbound_deliveries_delivery|duplicate key/);
    await inUnit((unit) => store.recordInbound(unit, delivery("sci_1", { provider: "other-channel" })));
    expect(await inUnit((unit) => store.inboundRecorded(unit, { provider: "scripted-channel", delivery_id: "sci_1" }))).toBe(true);
    expect(await inUnit((unit) => store.inboundRecorded(unit, { provider: "scripted-channel", delivery_id: "sci_2" }))).toBe(false);
    expect(await store.inboundByRef(ref)).toEqual({ ref, channel: "sms", received_at: new Date("2026-11-03T10:00:00.000Z"), matched: true });
  });

  it("reads a contact's held message by its provider message id, for that contact alone, until an erasure nulls it (SEC-21f)", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    await inUnit((unit) => store.recordInbound(unit, delivery("sci_1")));
    await inUnit((unit) => store.recordInbound(unit, delivery("rcp_1", { kind: "receipt", provider_message_id: "sci_r", channel: null, body: null })));
    const held = { channel: "sms", body: "no heating", received_at: new Date("2026-11-03T10:00:00.000Z") };
    expect(await inUnit((unit) => store.inboundMessage(unit, { contact_id: "ct_01", message_ref: "sci_1" }))).toEqual(held);
    expect(await inUnit((unit) => store.inboundMessage(unit, { contact_id: "ct_02", message_ref: "sci_1" }))).toBeUndefined();
    expect(await inUnit((unit) => store.inboundMessage(unit, { contact_id: "ct_01", message_ref: "sci_r" }))).toBeUndefined();
    expect(await inUnit((unit) => store.erase(unit, MANAGER, { contact_id: "ct_01", expected_version: 1 }))).toMatchObject({ addresses: 2 });
    expect(await inUnit((unit) => store.inboundMessage(unit, { contact_id: "ct_01", message_ref: "sci_1" }))).toBeUndefined();
  });

  it("holds a delivery id for the unit, so a concurrent request with it waits and then sees it recorded", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    const first = await handles.begin({ domain: "contacts", read_only: false });
    expect(await store.inboundRecorded(first, { provider: "scripted-channel", delivery_id: "sci_race" })).toBe(false);
    await store.recordInbound(first, delivery("sci_race"));
    const second = inUnit((unit) => store.inboundRecorded(unit, { provider: "scripted-channel", delivery_id: "sci_race" }));
    await first.commit();
    expect(await second).toBe(true);
  });

  it("records an inbound whose sender or body holds U+0000, replaced, so its delivery is kept", async (ctx) => {
    needsRoles(ctx);
    const at = new Date("2026-11-03T11:00:00.000Z");
    expect(await inUnit((unit) => store.matchSender(unit, { channel: "sms", address: "+1555\u0000" }))).toEqual([]);
    const contact_id = await recorded();
    await inUnit((unit) => store.recordInbound(unit, delivery("sci_nul", { contact_id, body: "STOP\u0000 \ud83d\ude00" })));
    await inUnit((unit) => store.recordUnmatched(unit, { provider: "scripted-channel", delivery_id: "sci_nul_2", channel: "sms", sender: "+1555\u0000", body: "hi\u0000", received_at: at }));
    expect((await as("contacts").query("SELECT body FROM contacts.inbound_deliveries WHERE delivery_id = 'sci_nul'")).rows).toEqual([{ body: "STOP\ufffd \ud83d\ude00" }]);
    expect((await as("contacts").query("SELECT sender, body FROM contacts.unmatched_inbound WHERE delivery_id = 'sci_nul_2'")).rows).toEqual([{ sender: "+1555\ufffd", body: "hi\ufffd" }]);
  });

  it("records an unmatched inbound linked to no contact, its sender and body read by the contacts role alone", async (ctx) => {
    needsRoles(ctx);
    const ref = await inUnit((unit) =>
      store.recordUnmatched(unit, {
        provider: "scripted-channel",
        delivery_id: "sci_9",
        channel: "sms",
        sender: "+15550000099",
        body: "who is this?",
        received_at: new Date("2026-11-03T11:00:00.000Z"),
      }),
    );
    expect(ref).toMatch(/^unm_\d+$/);
    expect(await store.inboundByRef(ref)).toEqual({ ref, channel: "sms", received_at: new Date("2026-11-03T11:00:00.000Z"), matched: false });
    expect(await store.inboundByRef("unm_999999")).toBeUndefined();
    expect(await store.inboundByRef("ind_x")).toBeUndefined();
    const read = await as("contacts").query("SELECT sender, body FROM contacts.unmatched_inbound");
    expect(read.rows).toEqual([{ sender: "+15550000099", body: "who is this?" }]);
    await expect(as("reader").query("SELECT body FROM contacts.unmatched_inbound")).rejects.toThrow(DENIED);
    await expect(db.raw("INSERT INTO contacts.unmatched_inbound (provider, delivery_id, channel, received_at) VALUES ('scripted-channel', 'sci_9', 'sms', now())")).rejects.toThrow(/uq_unmatched_inbound_delivery/);
  });

  it("matches a sender under the contacts role, every contact sharing the address, and none for another channel", async (ctx) => {
    needsRoles(ctx);
    await recorded("ct_01");
    await recorded("ct_02");
    expect(await inUnit((unit) => store.matchSender(unit, { channel: "sms", address: SMS }))).toEqual(["ct_01", "ct_02"]);
    expect(await inUnit((unit) => store.matchSender(unit, { channel: "whatsapp", address: SMS }))).toEqual([]);
    expect(await inUnit((unit) => store.matchSender(unit, { channel: "sms", address: "+15550000099" }))).toEqual([]);
  });

  it("matches an email sender in any letter case, and every other channel exactly (CNT-05)", async (ctx) => {
    needsRoles(ctx);
    await recorded("ct_01");
    await inUnit((unit) => store.create(unit, { contact_id: "ct_02", write: { ...WRITE, addresses: { email: EMAIL.toUpperCase(), sms: "SENDER-NAME" } }, relation: { relation: "contact_manager", subject_sub: "usr_alice" } }));
    const match = (channel: "email" | "sms", address: string) => inUnit((unit) => store.matchSender(unit, { channel, address }));
    expect(await match("email", EMAIL.toUpperCase())).toEqual(["ct_01", "ct_02"]);
    expect(await match("email", EMAIL.toLowerCase())).toEqual(["ct_01", "ct_02"]);
    expect(await match("sms", "sender-name")).toEqual([]);
  });

  it("makes a sender match racing an erasure wait for it, then answer no contact (CNT-01a)", async (ctx) => {
    needsRoles(ctx);
    await recorded("ct_01");
    // The erasure holds the contact row locked, uncommitted.
    const erasure = await handles.begin({ domain: "contacts", read_only: false });
    expect(await store.erase(erasure, MANAGER, { contact_id: "ct_01", expected_version: 1 })).toEqual({ addresses: 2, consent: 1 });
    // A concurrent match on the same address blocks on the key share, and sees the committed erasure.
    const matched = inUnit((unit) => store.matchSender(unit, { channel: "sms", address: SMS }));
    await erasure.commit();
    expect(await matched).toEqual([]);
  });

  it("records an opt-out for every purpose given and every purpose answered on the channel, and nothing on another", async (ctx) => {
    needsRoles(ctx);
    await recorded();
    await inUnit((unit) =>
      store.recordConsent(unit, {
        contact_id: "ct_01",
        channel: "sms",
        purpose: "marketing",
        state: "opted_in",
        evidence: { source: "web_form", at: "2026-11-01T10:00:00.000Z", recorded_by: "usr_alice" },
      }),
    );
    const purposes = await inUnit((unit) =>
      store.recordOptOut(unit, {
        contact_id: "ct_01",
        channel: "sms",
        purposes: ["repair_updates", "visit_reminders"],
        evidence: { source: "inbound_opt_out:scripted-channel", at: "2026-11-03T10:00:00.000Z", recorded_by: "svc_crm" },
      }),
    );
    expect(purposes).toEqual(["marketing", "repair_updates", "visit_reminders"]);
    for (const purpose of purposes) expect(await inUnit((unit) => store.consent(unit, { contact_id: "ct_01", channel: "sms", purpose }))).toBe("opted_out");
    expect(await inUnit((unit) => store.consent(unit, { contact_id: "ct_01", channel: "email", purpose: "repair_updates" }))).toBe("absent");
  });
});

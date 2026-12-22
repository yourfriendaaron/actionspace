/**
 * The fixture app mounts the contacts domain and `/webhooks/scripted-channel`
 * on a real PostgreSQL (as-snp.8): its migrations lay out the `contacts`
 * schema; a verified delivery from a number no contact holds is recorded as
 * an `unmatched_inbound` row and reaches the coordinator's inbox with no
 * reply (`CNT-08`); a tampered one records nothing; a person's contact
 * message to a recorded, consenting contact leaves through the scripted
 * channel provider once, after commit (`CNT-06`). Its invoice writes run on
 * the same database: a repeated create is one invoice (`CAP-23`), and an audit
 * mark names an invoice that exists.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryInboxPort } from "@yourfriendaaron/capability";
import type { Logger, MemoryInboxPort } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import { applyMigrations, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import { createIsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { writeAppMigrations } from "../../src/app/migrations.js";
import { createAppServer } from "../../src/surfaces/app-server.js";
import type { AppServer } from "../../src/surfaces/app-server.js";
import { liveDbConfig } from "./env.js";

const APP = "https://app.fixture.test";
const COORDINATOR = "usr_fixture_coordinator";
const STRANGER = "+15550000099";
const TENANT = "+15550000021";
const logger: Logger = { internal: () => undefined };

let db: IsolatedDatabase;
let dir: string;
let server: AppServer;
let inbox: MemoryInboxPort;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_fixture_contacts" });
  dir = mkdtempSync(join(tmpdir(), "kernel-fixture-contacts-"));
  writeAppMigrations(dir);
  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    await applyMigrations(connection, { app: "invoices", dir, roleSplit: false });
  } finally {
    await connection.release();
  }
  inbox = createMemoryInboxPort();
  server = createAppServer({
    db: { query: (text, values) => db.raw(text, values), connect: () => db.connect() },
    kernel: "https://kernel.fixture.test",
    appBase: APP,
    clientId: "cli_fixture",
    clientSecret: () => "fixture-secret",
    uiDir: "/nonexistent",
    nextUiDir: "/nonexistent-next",
    build: "a1b2c3d4e5f60718.000000000000.000000000000",
    compat: 1,
    logger,
    testMode: true,
    contacts: { channelSecret: () => "fixture-live-scripted-channel-secret", coordinatorSub: COORDINATOR, inbox },
  });
}, 60_000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await db?.close();
});

const post = (request: { headers: Record<string, string>; body: string }) =>
  server.app.request(`${APP}/webhooks/scripted-channel`, { method: "POST", headers: request.headers, body: request.body });

describe("the fixture app's contacts domain on PostgreSQL", () => {
  it("records a verified unknown sender's message as unmatched, posts it to the coordinator and replies nothing", async () => {
    const signed = await server.channel.inboundMessage({ from: STRANGER, channel: "sms", text: "is anyone there?" });
    expect((await post(server.channel.tamper(signed))).status).toBe(401);
    expect((await db.raw("SELECT count(*)::int AS n FROM contacts.unmatched_inbound")).rows).toEqual([{ n: 0 }]);

    expect((await post(signed)).status).toBe(200);
    // A replay of the same signed delivery adds nothing (`CONN-20b`).
    expect((await post(signed)).status).toBe(200);
    expect((await db.raw("SELECT count(*)::int AS n FROM contacts.unmatched_inbound")).rows).toEqual([{ n: 1 }]);
    expect(inbox.items.map((item) => [item.kind, item.recipient_sub, item.app])).toEqual([["unmatched_inbound", COORDINATOR, "invoices"]]);
    expect(JSON.stringify(inbox.items)).not.toContain(STRANGER);
    expect(server.channel.sends).toEqual([]);
  });

  it("sends a person's message to a recorded, consenting contact once through the scripted channel provider", async () => {
    const { registry, invoke } = server.current.runtime;
    const person = buildAuthzContext({
      principal: { sub: COORDINATOR, type: "user" },
      acting_for: { sub: COORDINATOR, type: "user" },
      roles: [],
      scopes: ["invoices:contacts.write", "invoices:contacts.consent", "invoices:contacts.message"],
      claims: "fresh",
      token: { jti: "tok_fixture_coordinator", iss: "https://kernel.fixture.test", aud: "invoices", exp: 4102444800 },
    });
    let n = 0;
    const call = (name: string, input: unknown) =>
      invoke(registry.get(name)!, input, person, { correlation_id: "cor_fixture_contacts", request_id: `req_fixture_contacts_${String((n += 1))}`, surface: "rest", idempotency_key: `op_fixture_contacts_${String(n)}` });
    const contact = (await call("record_contact", {
      display_name: "Tenant",
      locale: "en",
      time_zone: "Europe/London",
      do_not_contact: false,
      addresses: { sms: TENANT },
    })) as { contact_id: string };
    await call("record_consent", { contact_id: contact.contact_id, channel: "sms", purpose: "billing_updates", state: "opted_in", evidence: { source: "signed_form", at: "2026-11-03T10:00:00.000Z" } });
    const staged = (await call("stage_contact_message", { contact_id: contact.contact_id, kind: "billing.invoice_due", channel: "sms", parameters: { reference: "INV-7" } })) as {
      contact_message_id: string;
    };
    expect(server.channel.sends.map((send) => [send.request.contact_id, send.address, send.request.rendered.text])).toEqual([
      [contact.contact_id, TENANT, "Invoice INV-7 falls due this week."],
    ]);
    const { rows } = await db.raw("SELECT status FROM contacts.contact_messages WHERE id = $1", [staged.contact_message_id]);
    expect(rows).toEqual([{ status: "sent" }]);
  });
});

describe("the fixture app's invoice writes on PostgreSQL", () => {
  const writer = () =>
    buildAuthzContext({
      principal: { sub: "usr_fixture_writer", type: "user" },
      acting_for: { sub: "usr_fixture_writer", type: "user" },
      roles: [],
      scopes: ["invoices:write"],
      claims: "fresh",
      token: { jti: "tok_fixture_writer", iss: "https://kernel.fixture.test", aud: "invoices", exp: 4102444800 },
    });
  const write = (name: string, input: unknown, request_id: string, key?: string) => {
    const { registry, invoke } = server.current.runtime;
    return invoke(registry.get(name)!, input, writer(), {
      correlation_id: "cor_fixture_invoices",
      request_id,
      surface: "rest",
      ...(key === undefined ? {} : { idempotency_key: key }),
    });
  };
  const PURCHASE = { purchase_order_id: "PO-TWICE", amount_minor: 1250, currency: "USD" };

  it("writes one invoice for a create sent twice under one key", async () => {
    const first = await write("create_invoice", PURCHASE, "req_invoice_1", "create-1");
    expect(await write("create_invoice", PURCHASE, "req_invoice_2", "create-1")).toEqual(first);
    expect((await db.raw("SELECT amount_minor FROM billing.invoices WHERE purchase_order_id = 'PO-TWICE'")).rows).toHaveLength(1);
  });

  it("refuses an audit mark on an invoice that does not exist, and writes none", async () => {
    await expect(write("record_invoice_audit", { invoice_id: "inv_missing", note: "seen" }, "req_audit_1")).rejects.toMatchObject({ code: "not_found" });
    expect((await db.raw("SELECT count(*)::int AS n FROM billing.invoice_audit")).rows).toEqual([{ n: 0 }]);
    const { id } = (await write("create_invoice", { ...PURCHASE, purchase_order_id: "PO-MARKED" }, "req_audit_2", "create-2")) as { id: string };
    await expect(write("record_invoice_audit", { invoice_id: id, note: "seen" }, "req_audit_3")).resolves.toMatchObject({ invoice_id: id, note: "seen" });
  });
});

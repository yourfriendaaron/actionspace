/**
 * File intake on a real server (`SEC-29`, `SEC-25`, `MCP-33`): an upload
 * ticket issued through the pipeline, spent by the upload route's work
 * (`FileIntake.receive`, which `mountRest` frames; the framing is the unit
 * file's) on the rendered table under its grants, once even when two uploads race, and the
 * file reference resolved by a consuming capability for its principal alone.
 * Code under test runs under the domain's real role split: a writable unit as
 * its runtime role, a read-only unit as a reader role the tickets table never
 * grants, so an intake read that strays onto a read-only unit is refused.
 * The seed side only sets up and inspects.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  Registry,
  createFileIntake,
  createInvoker,
  defineFileIntake,
  defineFileKind,
  fileRef,
} from "../../../capability/src/index.js";
import type { CapabilityRuntimePorts, FileIntakeStore, InvocationContext, InvocationMeta, RegisteredCapability } from "../../../capability/src/index.js";
import { buildAuthzContext, createMemoryDirectUpload, createMemoryFileIntakeStore, createMemoryFreezeStore } from "../../../capability/src/testing.js";
import {
  createPgDomainHandles,
  createPgUploadTickets,
  pgHandleOf,
  renderUploadTicketsMigration,
  splitOnSemicolons,
  uploadTicketsTable,
  uploadTicketsTableGrants,
} from "../../src/index.js";
import { createPooledDb, canManageRoles, NEEDS_SUPERUSER } from "./support.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";

const suffix = randomBytes(4).toString("hex");
const RUNTIME = `crm_runtime_${suffix}`;
const READER = `crm_read_${suffix}`;
const TABLE = uploadTicketsTable("crm");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const BUILD_STAMP = "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2";
const META: InvocationMeta = { correlation_id: "cor_intake", request_id: "req_intake", surface: "mcp" };

const KIND = defineFileKind({
  name: "firm_attachment",
  resource_type: "crm.firm",
  max_bytes: 4096,
  content_types: ["application/pdf"],
  scan: { none: true, reason: "test-only: no scanner in this fixture" },
  data_class: "internal",
});

let db: IsolatedDatabase;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(6, [
    "CREATE SCHEMA crm",
    "CREATE TABLE crm.firm (id text PRIMARY KEY)",
    "CREATE TABLE crm.attachment_bytes (id text PRIMARY KEY, file_ref text NOT NULL, content_type text NOT NULL, bytes bytea NOT NULL)",
  ]);
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  await db.raw(`CREATE ROLE ${RUNTIME} NOLOGIN`);
  await db.raw(`CREATE ROLE ${READER} NOLOGIN`);
  // The reader sees the schema, as an app's read-only role does, and no grant names it on the tickets table.
  await db.raw(`GRANT USAGE ON SCHEMA crm TO ${READER}`);
  for (const statement of splitOnSemicolons(renderUploadTicketsMigration({ schema: "crm" }))) await db.raw(statement);
  for (const grant of uploadTicketsTableGrants({ runtime: RUNTIME }, TABLE)) await db.raw(grant);
  await db.raw(`GRANT SELECT, INSERT, DELETE ON TABLE crm.attachment_bytes TO ${RUNTIME}`);
});

afterAll(() => db?.close({ dropRoles: rolesMade ? [RUNTIME, READER] : [] }));

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

let tokens = 0;
const authz = (sub: string) =>
  buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: [],
    scopes: ["crm:attach"],
    claims: "fresh",
    token: { jti: `tok_${String(++tokens)}`, iss: "issuer", aud: "audience", exp: 4102444800 },
  });

/** `direct`: every upload goes straight to this in-memory store, and `adopt` copies into `adopted`. */
function world(options: { direct?: { upload: ReturnType<typeof createMemoryDirectUpload>; adopted: FileIntakeStore } } = {}) {
  const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor: ({ read_only }) => (read_only ? READER : RUNTIME) });
  const bytesStore: FileIntakeStore = {
    put: async (unit, file) => {
      const id = `att_${randomBytes(8).toString("hex")}`;
      await pgHandleOf(unit).query("INSERT INTO crm.attachment_bytes (id, file_ref, content_type, bytes) VALUES ($1, $2, $3, $4)", [
        id,
        file.file_ref,
        file.content_type,
        Buffer.from(file.bytes),
      ]);
      return { stored_id: id };
    },
    remove: async (unit, ids) => {
      await pgHandleOf(unit).query("DELETE FROM crm.attachment_bytes WHERE id = ANY($1::text[])", [ids]);
    },
  };
  const store = options.direct?.adopted ?? bytesStore;
  const tickets = createPgUploadTickets({ handleOf: pgHandleOf, table: TABLE });
  const intake = createFileIntake({
    kinds: [KIND],
    tickets,
    store,
    handles,
    domain: "crm",
    public_origin: "https://crm.acme.com",
    logger: { internal: () => undefined },
    ...(options.direct === undefined ? {} : { direct: options.direct.upload }),
  });
  const registry = new Registry();
  const upload = defineFileIntake(registry, {
    name: "upload_attachment",
    title: "Upload an attachment",
    summary: "Start uploading a PDF.",
    required_scope: "crm:attach",
    kind: KIND,
    intake,
  });
  const attach = registry.define({
    name: "attach_file",
    title: "Attach a file",
    summary: "Attach an uploaded file.",
    required_scope: "crm:attach",
    side_effects: ["write"],
    data_class: "internal",
    resource_type: "crm.firm",
    surfaces: ["mcp"],
    file_kind: KIND,
    concurrency: { none: true, reason: "a test fixture" },
    reversal: { none: true, reason: "a test fixture" },
    failure_states: [],
    input: z.strictObject({ file: fileRef(KIND) }),
    output: z.object({ stored_id: z.string() }),
    handler: async (input, ctx: InvocationContext) => ({ stored_id: (await intake.resolve(ctx, KIND, input.file)).stored_id }),
  });
  // A read capability's unit is read-only, so it runs as the reader role.
  const preview = registry.define({
    name: "preview_file",
    title: "Preview a file",
    summary: "Read an uploaded file.",
    required_scope: "crm:attach",
    side_effects: ["read"],
    data_class: "internal",
    resource_type: "crm.firm",
    surfaces: ["mcp"],
    file_kind: KIND,
    failure_states: [],
    input: z.strictObject({ file: fileRef(KIND) }),
    output: z.object({ stored_id: z.string() }),
    handler: async (input, ctx: InvocationContext) => ({ stored_id: (await intake.resolve(ctx, KIND, input.file)).stored_id }),
  });
  const ports: CapabilityRuntimePorts = {
    app: "crm",
    build_stamp: BUILD_STAMP,
    freeze: createMemoryFreezeStore(),
    limiter: { take: async () => ({ allowed: true }) },
    budget: { hasRoom: async () => true, record: async () => undefined },
    audit: { emit: async () => undefined },
    logger: { internal: () => undefined },
    handles,
    outbox: { stage: async () => undefined },
    // real time: the prune compares the server's now() stamps with this clock.
    now: () => new Date(),
    newId: () => `aud_${randomBytes(6).toString("hex")}`,
  };
  const invoke = createInvoker(ports, { registry });
  const issue = async (sub = "usr_live") =>
    (await invoke(
      upload as RegisteredCapability,
      { file_name: "Q3.pdf", size_bytes: PDF.length, media_type: "application/pdf", sha256: sha(PDF) },
      authz(sub),
      META,
    )) as { file_ref: string; upload: { url: string }; command: string };
  const put = async (url: string, body: Uint8Array) => {
    const answer = await intake.receive({ ticket: url.slice(url.lastIndexOf("/") + 1), body: new Response(body).body, correlation_id: "cor_upload" });
    return answer.ok ? 201 : answer.error.status;
  };
  return { intake, tickets, invoke, attach: attach as RegisteredCapability, preview: preview as RegisteredCapability, issue, put, handles };
}

describe("upload tickets on PostgreSQL (SEC-29)", () => {
  it("stores the ticket's hash alone, spends it once, and resolves the reference for its principal", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const issued = await w.issue();
    const ticket = issued.upload.url.slice(issued.upload.url.lastIndexOf("/") + 1);
    const before = await db.raw(`SELECT ticket_hash, state FROM ${TABLE} WHERE id = $1`, [issued.file_ref]);
    expect(before.rows[0]).toEqual({ ticket_hash: sha(new TextEncoder().encode(ticket)), state: "issued" });
    const dump = await db.raw(`SELECT * FROM ${TABLE}`);
    expect(JSON.stringify(dump.rows)).not.toContain(ticket);

    expect(await w.put(issued.upload.url, PDF)).toBe(201);
    expect(await w.put(issued.upload.url, PDF)).toBe(410);
    const bytes = await db.raw("SELECT bytes FROM crm.attachment_bytes WHERE file_ref = $1", [issued.file_ref]);
    expect(new Uint8Array(bytes.rows[0]?.["bytes"] as Buffer)).toEqual(PDF);

    await expect(
      w.invoke(w.attach, { file: { file_ref: issued.file_ref, file_name: "Q3.pdf", size_bytes: PDF.length } }, authz("usr_other"), META),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      w.invoke(w.attach, { file: { file_ref: issued.file_ref, file_name: "Q3.pdf", size_bytes: PDF.length } }, authz("usr_live"), META),
    ).resolves.toMatchObject({ stored_id: expect.stringMatching(/^att_/) });
    const after = await db.raw(`SELECT state FROM ${TABLE} WHERE id = $1`, [issued.file_ref]);
    expect(after.rows[0]?.["state"]).toBe("attached");
  });

  it("resolves a reference in a read capability, whose read-only unit runs as a role the tickets table never grants", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const issued = await w.issue();
    expect(await w.put(issued.upload.url, PDF)).toBe(201);
    const ref = { file_ref: issued.file_ref, file_name: "Q3.pdf", size_bytes: PDF.length };
    await expect(w.invoke(w.preview, { file: ref }, authz("usr_live"), META)).resolves.toMatchObject({ stored_id: expect.stringMatching(/^att_/) });
    expect((await db.raw(`SELECT state FROM ${TABLE} WHERE id = $1`, [issued.file_ref])).rows[0]?.["state"]).toBe("attached");
    await expect(w.invoke(w.preview, { file: ref }, authz("usr_other"), META)).rejects.toMatchObject({ code: "not_found" });
  });

  it.each(["before the attach writes", "while the attach waits on its row"] as const)(
    "answers no reference to a file a prune removed %s, after the resolve read it",
    async (when, ctx) => {
      needsRoles(ctx);
      const w = world();
      const issued = await w.issue();
      expect(await w.put(issued.upload.url, PDF)).toBe(201);
      const attach = w.tickets.attach.bind(w.tickets);
      w.tickets.attach = async (writer, args) => {
        // The reference passes a day old here, and the app's prune takes its row first.
        await db.raw(`UPDATE ${TABLE} SET uploaded_at = now() - interval '25 hours' WHERE id = $1`, [args.id]);
        const unit = await w.handles.begin({ domain: "crm", read_only: false });
        await w.intake.prune(unit, { limit: 100 });
        if (when === "before the attach writes") {
          await unit.commit();
          return attach(writer, args);
        }
        const attaching = attach(writer, args);
        await vi.waitUntil(
          async () => (await db.raw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows.length > 0,
          { timeout: 5_000 },
        );
        await unit.commit();
        return attaching;
      };
      await expect(
        w.invoke(w.attach, { file: { file_ref: issued.file_ref, file_name: "Q3.pdf", size_bytes: PDF.length } }, authz("usr_live"), META),
      ).rejects.toMatchObject({ code: "not_found" });
    },
  );

  it("lets one of two concurrent uploads on a ticket win, across two replicas", async (ctx) => {
    needsRoles(ctx);
    // Two intakes on one database, as two replicas are: neither sees the
    // other's in-process guard, so the conditional UPDATE alone decides.
    const w = world();
    const replica = world();
    const issued = await w.issue();
    const statuses = await Promise.all([w.put(issued.upload.url, PDF), replica.put(issued.upload.url, PDF)]);
    expect(statuses.sort()).toEqual([201, 410]);
    const stored = await db.raw("SELECT count(*)::int AS n FROM crm.attachment_bytes WHERE file_ref = $1", [issued.file_ref]);
    expect(stored.rows[0]?.["n"]).toBe(1);
  });

  it("spends a refused body's ticket and prunes expired rows as the runtime role", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const issued = await w.issue();
    expect(await w.put(issued.upload.url, PDF.subarray(0, 5))).toBe(422);
    expect((await db.raw(`SELECT state FROM ${TABLE} WHERE id = $1`, [issued.file_ref])).rows[0]?.["state"]).toBe("refused");
    await db.raw(`UPDATE ${TABLE} SET expires_at = now() - interval '1 minute' WHERE id = $1`, [issued.file_ref]);
    const unit = await w.handles.begin({ domain: "crm", read_only: false });
    const pruned = await w.intake.prune(unit, { limit: 100 });
    await unit.commit();
    expect(pruned.deleted).toBeGreaterThanOrEqual(1);
    expect((await db.raw(`SELECT 1 FROM ${TABLE} WHERE id = $1`, [issued.file_ref])).rows).toEqual([]);
  });

  it("resolves a direct ticket once across two replicas: one consumes, adopts and attaches it, the other reads that row", async (ctx) => {
    needsRoles(ctx);
    const upload = createMemoryDirectUpload("https://crm.acme.com", { threshold_bytes: 1 });
    const adopted = createMemoryFileIntakeStore({ direct: upload });
    const w = world({ direct: { upload, adopted } });
    const replica = world({ direct: { upload, adopted } });
    const issued = await w.issue();
    expect(issued.command).toContain("curl --fail -g -T");
    const ref = { file_ref: issued.file_ref, file_name: "Q3.pdf", size_bytes: PDF.length };
    await expect(w.invoke(w.attach, { file: ref }, authz("usr_live"), META)).rejects.toMatchObject({ code: "not_found" });
    upload.objects.set(`intake/${issued.file_ref}`, PDF);
    const answers = await Promise.all([
      w.invoke(w.attach, { file: ref }, authz("usr_live"), META),
      replica.invoke(replica.attach, { file: ref }, authz("usr_live"), META),
    ]);
    expect(answers).toEqual([{ stored_id: "file_1" }, { stored_id: "file_1" }]);
    expect(adopted.files.size).toBe(1);
    const row = await db.raw(`SELECT state, stored_id, content_type, uploaded_at IS NOT NULL AS uploaded FROM ${TABLE} WHERE id = $1`, [issued.file_ref]);
    expect(row.rows[0]).toEqual({ state: "attached", stored_id: "file_1", content_type: "application/pdf", uploaded: true });
    await expect(w.invoke(w.attach, { file: ref }, authz("usr_other"), META)).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps an unspent ticket a day past its expiry, when a direct upload may still resolve, then answers it as ticketed", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const recent = await w.issue();
    const old = await w.issue();
    const at = new Date("2026-11-11T10:00:00.000Z");
    await db.raw(`UPDATE ${TABLE} SET expires_at = $2::timestamptz - interval '1 minute' WHERE id = $1`, [recent.file_ref, at]);
    await db.raw(`UPDATE ${TABLE} SET expires_at = $2::timestamptz - interval '25 hours' WHERE id = $1`, [old.file_ref, at]);
    const unit = await w.handles.begin({ domain: "crm", read_only: false });
    const pruned = await w.tickets.prune(unit, { now: at, limit: 100 });
    await unit.commit();
    expect(pruned.ticketed).toContainEqual({ id: old.file_ref, size_bytes: PDF.length, stored_id: null });
    expect(pruned.ticketed.map((row) => row.id)).not.toContain(recent.file_ref);
    expect((await db.raw(`SELECT 1 FROM ${TABLE} WHERE id = $1`, [recent.file_ref])).rows).toHaveLength(1);
  });
});

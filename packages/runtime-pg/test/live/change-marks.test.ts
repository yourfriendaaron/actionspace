/**
 * The change marks and the change read on a real server (`DATA-14`, `CAP-29`,
 * `AUD-05`, `ARCH-21a`, `DATA-05b`): a write through the pipeline inserts one
 * mark naming its resource type, and one for each type it touches, with the
 * writing transaction's id, a rollback
 * leaves none, a transaction that took its id first and committed late is
 * still answered by the next call, a type the caller cannot read is never
 * named, an old cursor answers every readable type, and the tick's prune
 * removes marks older than a day. Code under test runs as the runtime roles;
 * the seed side only sets up and inspects.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  Registry,
  createInvoker,
  defineListChanges,
} from "../../../capability/src/index.js";
import type { AuditEnvelope, AuthzContext, Capability, CapabilityRuntimePorts, InvocationMeta, QualifiedResourceType, RegisteredCapability } from "../../../capability/src/index.js";
import { buildAuthzContext, createMemoryFreezeStore } from "../../../capability/src/testing.js";
import {
  CHANGE_MARK_TABLES,
  changeMarksTableGrants,
  createPgChangeMarks,
  createPgDomainHandles,
  pgHandleOf,
  pruneChangeMarks,
  renderChangeMarksMigration,
  splitOnSemicolons,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import { createPooledDb, canManageRoles, NEEDS_SUPERUSER, queryAs } from "./support.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  writer: `chg_writer_${suffix}`,
  reader: `chg_reader_${suffix}`,
  prune: `chg_prune_${suffix}`,
} as const;

const WATCH = [
  { resource_type: "crm.firm", read_scope: "crm:firm.read" },
  { resource_type: "crm.contact", read_scope: "crm:contact.read" },
] as const;

const BUILD_STAMP = "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2";

const DOMAIN_DDL = [
  "CREATE SCHEMA crm",
  "CREATE TABLE crm.firm (id text PRIMARY KEY)",
  "CREATE TABLE crm.contact (id text PRIMARY KEY)",
];

const META: InvocationMeta = { correlation_id: "cor_changes", request_id: "req_changes", surface: "rest" };

let db: IsolatedDatabase;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(6, DOMAIN_DDL);
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${name} NOLOGIN`);
  for (const statement of splitOnSemicolons(renderChangeMarksMigration())) await db.raw(statement);
  for (const grant of changeMarksTableGrants({ writers: [ROLES.writer], reader: ROLES.reader, prune: ROLES.prune })) {
    await db.raw(grant);
  }
  for (const grant of [
    `GRANT USAGE ON SCHEMA crm TO ${ROLES.writer}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE crm.firm TO ${ROLES.writer}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE crm.contact TO ${ROLES.writer}`,
  ]) {
    await db.raw(grant);
  }
});

afterAll(() => db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] }));

beforeEach(async () => {
  await db.raw("TRUNCATE changes.change_marks RESTART IDENTITY");
  await db.raw("TRUNCATE crm.firm, crm.contact");
  // Zero, so an ordinary cursor is never below it; a test that wants the
  // watermark's "answer every readable type" raises it itself.
  await db.raw("UPDATE changes.change_mark_watermark SET pruned_below = '0'::xid8");
});

/** The superuser harness creates the roles; without one the grants are untested. */
function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = (): ReturnType<typeof createPgDomainHandles> =>
  createPgDomainHandles({
    connect: () => db.connect(),
    roleFor: ({ domain }) => (domain === "changes" ? ROLES.reader : ROLES.writer),
  });

const changeMarks = createPgChangeMarks({ handleOf: pgHandleOf, tables: CHANGE_MARK_TABLES });

/** A write capability on one table; it returns the writing transaction's id. */
function writeCapability(name: string, resource_type: QualifiedResourceType, table: string, scope: string, throwAfter = false): Capability<z.ZodType, z.ZodType> {
  return {
    name,
    title: `Create ${resource_type}`,
    summary: `Create a ${resource_type} record.`,
    required_scope: scope,
    side_effects: ["write"],
    data_class: "internal",
    resource_type,
    audit_action: `${resource_type.slice(0, resource_type.indexOf("."))}.${name}`,
    rest: { method: "POST", path: `/v1/${name.replaceAll("_", "-")}`, success: 201 },
    input: z.strictObject({ id: z.string().min(1).max(200) }),
    output: z.object({ id: z.string(), xid: z.string() }),
    handler: async (raw, ctx) => {
      const input = raw as { id: string };
      const tx = ctx.db as Queryable;
      await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, [input.id]);
      const found = await tx.query("SELECT pg_current_xact_id()::text AS xid");
      if (throwAfter) throw new Error("handler failed after the write");
      return { id: input.id, xid: String(found.rows[0]?.["xid"]) };
    },
  } as Capability<z.ZodType, z.ZodType>;
}

/** A read capability that makes its resource type watchable (`CAP-29`). */
function listCapability(name: string, resource_type: QualifiedResourceType, scope: string): Capability<z.ZodType, z.ZodType> {
  return {
    name,
    title: `List ${resource_type}`,
    summary: `List ${resource_type} records.`,
    required_scope: scope,
    side_effects: ["read"],
    data_class: "internal",
    resource_type,
    rest: { method: "GET", path: `/v1/${resource_type.replaceAll(".", "/")}` },
    input: z.strictObject({}),
    output: z.object({ ids: z.array(z.string()) }),
    handler: async () => ({ ids: [] }),
  } as Capability<z.ZodType, z.ZodType>;
}

interface World {
  registry: Registry;
  invoke: ReturnType<typeof createInvoker>;
  rows: AuditEnvelope[];
}

/** The app's registry and ports over this file's database; `auditFails` breaks the success row's staging. */
function world(options: { auditFails?: boolean } = {}): World {
  const rows: AuditEnvelope[] = [];
  let ids = 0;
  const registry = new Registry();
  registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
  registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
  registry.define(writeCapability("create_firm", "crm.firm", "crm.firm", "crm:firm.create"));
  registry.define(writeCapability("create_contact", "crm.contact", "crm.contact", "crm:contact.create"));
  registry.define(writeCapability("create_firm_failing", "crm.firm", "crm.firm", "crm:firm.create", true));
  registry.define({ ...writeCapability("import_firm", "crm.firm", "crm.firm", "crm:firm.create"), touches: ["crm.contact"] });
  defineListChanges({ watch: WATCH, changes: changeMarks, registry });
  const ports: CapabilityRuntimePorts = {
    app: "crm",
    build_stamp: BUILD_STAMP,
    freeze: createMemoryFreezeStore(),
    limiter: { take: async () => ({ allowed: true }) },
    budget: { hasRoom: async () => true, record: async () => undefined },
    audit: { emit: async () => undefined },
    logger: { internal: () => undefined },
    handles: handles(),
    outbox: {
      stage: async ({ envelope, unit }) => {
        // The success row rides the unit; the error row written after a rollback does not.
        if (options.auditFails === true && unit !== undefined) throw new Error("outbox unavailable");
        rows.push(envelope);
      },
    },
    changeMarks,
    now: () => new Date(),
    newId: () => `aud_${String(++ids).padStart(3, "0")}`,
  };
  return { registry, invoke: createInvoker(ports, { registry }), rows };
}

let tokens = 0;

function authz(scopes: string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_live", type: "user" },
    acting_for: { sub: "usr_live", type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: `tok_live_${String(++tokens)}`, iss: "issuer", aud: "audience", exp: 4102444800 },
  });
}

function cap(registry: Registry, name: string): RegisteredCapability<z.ZodType, z.ZodType> {
  return registry.all().find((entry) => entry.name === name) as RegisteredCapability<z.ZodType, z.ZodType>;
}

/**
 * Bounded: a long transaction elsewhere in the server holds the horizon back, never loses a mark.
 * The horizon is the whole server's, and the live files share one server, so a sibling file's open
 * transaction can hold it for seconds under load: the wait takes most of the test's 30 s budget,
 * and a timeout names the transactions holding it.
 */
async function waitForHorizon(after: string): Promise<void> {
  try {
    await vi.waitFor(
      async () => {
        const found = await db.raw("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS horizon");
        expect(BigInt(String(found.rows[0]?.["horizon"])) > BigInt(after)).toBe(true);
      },
      { timeout: 25_000, interval: 25 },
    );
  } catch {
    const holders = await db.raw(
      `SELECT pid, application_name, state, backend_xid::text AS xid, round(extract(epoch FROM now() - xact_start))::int AS seconds, left(query, 120) AS query
         FROM pg_stat_activity
        WHERE backend_xid IS NOT NULL AND pid <> pg_backend_pid()
        ORDER BY xact_start LIMIT 3`,
    );
    throw new Error(`the snapshot horizon did not pass ${after} within 25 s; held by ${JSON.stringify(holders.rows)}`);
  }
}

async function listChanges(
  w: World,
  cursor: string | undefined,
  scopes: string[],
  types = ["crm.firm", "crm.contact"],
): Promise<{ cursor: string; changed: string[] }> {
  return (await w.invoke(
    cap(w.registry, "list_changes"),
    { ...(cursor === undefined ? {} : { cursor }), types },
    authz(scopes),
    META,
  )) as { cursor: string; changed: string[] };
}

describe("a write leaves one mark in its own transaction (DATA-14)", () => {
  it("names the write's resource type and the writing transaction's id", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const out = (await w.invoke(
      cap(w.registry, "create_firm"),
      { id: "frm_1" },
      authz(["crm:firm.create"]),
      META,
    )) as { id: string; xid: string };
    const marks = await db.raw("SELECT resource_type, xid::text AS xid, at FROM changes.change_marks");
    expect(marks.rows).toHaveLength(1);
    expect(marks.rows[0]?.["resource_type"]).toBe("crm.firm");
    // The mark's xid is the handler's: one transaction, not one after the commit.
    expect(String(marks.rows[0]?.["xid"])).toBe(out.xid);
  });

  // Catches a touched type marked outside the write's transaction, or not at all: its open lists would stay stale.
  it("marks its own type and each type it touches with the writing transaction's id, and the change read answers the touched type", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const before = await listChanges(w, undefined, ["crm:contact.read"], ["crm.contact"]);
    const out = (await w.invoke(cap(w.registry, "import_firm"), { id: "frm_t" }, authz(["crm:firm.create"]), META)) as {
      xid: string;
    };
    const marks = await db.raw("SELECT resource_type, xid::text AS xid FROM changes.change_marks ORDER BY resource_type");
    expect(marks.rows).toEqual([
      { resource_type: "crm.contact", xid: out.xid },
      { resource_type: "crm.firm", xid: out.xid },
    ]);
    await waitForHorizon(out.xid);
    const after = await listChanges(w, before.cursor, ["crm:contact.read"], ["crm.contact"]);
    expect(after.changed).toEqual(["crm.contact"]);
  });

  it("leaves no mark, and no record, when the handler throws", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    await expect(
      w.invoke(cap(w.registry, "create_firm_failing"), { id: "frm_2" }, authz(["crm:firm.create"]), META),
    ).rejects.toThrow(/handler failed after the write/);
    expect((await db.raw("SELECT count(*)::int AS n FROM changes.change_marks")).rows[0]?.["n"]).toBe(0);
    expect((await db.raw("SELECT count(*)::int AS n FROM crm.firm")).rows[0]?.["n"]).toBe(0);
  });

  it("leaves no mark when the audit row fails after the insert, and rolls the record back", async (ctx) => {
    needsRoles(ctx);
    const w = world({ auditFails: true });
    await expect(
      w.invoke(cap(w.registry, "create_firm"), { id: "frm_3" }, authz(["crm:firm.create"]), META),
    ).rejects.toThrow(/outbox unavailable/);
    expect((await db.raw("SELECT count(*)::int AS n FROM changes.change_marks")).rows[0]?.["n"]).toBe(0);
    expect((await db.raw("SELECT count(*)::int AS n FROM crm.firm")).rows[0]?.["n"]).toBe(0);
    // Denial and error rows are still written (AUD-03), outside the rolled-back unit.
    expect(w.rows.at(-1)?.result).toBe("error");
  });
});

describe("the cursor never skips a late commit (DATA-14)", () => {
  it("answers a transaction that took its id first and committed after a later one", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const first = await db.connect();
    const second = await db.connect();
    try {
      await first.query("BEGIN");
      await first.query(`SET LOCAL ROLE ${ROLES.writer}`);
      const early = await first.query("SELECT pg_current_xact_id()::text AS xid");
      const earlyXid = String(early.rows[0]?.["xid"]);
      await first.query("INSERT INTO changes.change_marks (resource_type) VALUES ('crm.firm')");

      await second.query("BEGIN");
      await second.query(`SET LOCAL ROLE ${ROLES.writer}`);
      const later = await second.query("SELECT pg_current_xact_id()::text AS xid");
      const laterXid = String(later.rows[0]?.["xid"]);
      expect(BigInt(laterXid)).toBeGreaterThan(BigInt(earlyXid));
      await second.query("INSERT INTO changes.change_marks (resource_type) VALUES ('crm.contact')");
      await second.query("COMMIT");

      // A holds the horizon: its own uncommitted mark is not answered.
      const before = await listChanges(w, undefined, ["crm:firm.read", "crm:contact.read"]);
      expect(before.changed).not.toContain("crm.firm");
      expect(BigInt(before.cursor)).toBeLessThanOrEqual(BigInt(earlyXid));

      await first.query("COMMIT");
      // Other sessions' transactions may hold the horizon back; wait for it to pass B.
      await waitForHorizon(laterXid);

      const after = await listChanges(w, before.cursor, ["crm:firm.read", "crm:contact.read"]);
      // A's id is below B's, yet the cursor from before A committed still answers it.
      expect(after.changed).toContain("crm.firm");
      expect(after.changed).toContain("crm.contact");
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      await second.query("ROLLBACK").catch(() => undefined);
      await first.release();
      await second.release();
    }
  });
});

describe("a burst of writes between two reads (DATA-14, DSN-18)", () => {
  // Catches the change read answering a type once per mark: 5,000 writes would cost the page 5,000 refetches.
  it("answers 5,000 committed writes of one type as that type once, and nothing on the next read", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const scopes = ["crm:firm.read", "crm:contact.read"];
    const before = await listChanges(w, undefined, scopes);
    const writer = await db.connect();
    try {
      await writer.query(`SET ROLE ${ROLES.writer}`);
      // Each insert outside a transaction block is its own committed write, with its own id.
      for (let write = 0; write < 5_000; write += 1) {
        await writer.query("INSERT INTO changes.change_marks (resource_type) VALUES ('crm.firm')");
      }
    } finally {
      await writer.query("RESET ROLE").catch(() => undefined);
      await writer.release();
    }
    const marks = await db.raw("SELECT count(DISTINCT xid)::int AS n, max(xid)::text AS last FROM changes.change_marks");
    expect(marks.rows[0]?.["n"]).toBe(5_000);
    await waitForHorizon(String(marks.rows[0]?.["last"]));

    const after = await listChanges(w, before.cursor, scopes);
    expect(after.changed).toEqual(["crm.firm"]);
    const next = await listChanges(w, after.cursor, scopes);
    expect(next.changed).toEqual([]);
  });
});

describe("the change read's scopes (CAP-29)", () => {
  it("names only the requested type whose read scope the caller holds, and denies a caller holding none", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const before = await listChanges(w, undefined, ["crm:firm.read"]);
    await w.invoke(cap(w.registry, "create_firm"), { id: "frm_1" }, authz(["crm:firm.create"]), META);
    const written = (await w.invoke(
      cap(w.registry, "create_contact"),
      { id: "con_1" },
      authz(["crm:contact.create"]),
      META,
    )) as { xid: string };
    // Another suite's long transaction delays the horizon; the answer waits for it, never loses a mark.
    await waitForHorizon(written.xid);

    const answer = await listChanges(w, before.cursor, ["crm:firm.read"]);
    expect(answer.changed).toEqual(["crm.firm"]);

    const rowsBefore = w.rows.length;
    await expect(listChanges(w, undefined, ["crm:other.read"])).rejects.toMatchObject({ status: 403 });
    expect(w.rows).toHaveLength(rowsBefore + 1);
    expect(w.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "missing_scope", action: "changes.list_changes" });
  });

  it("leaves an unreadable type out even when the caller asks for both", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const before = await listChanges(w, undefined, ["crm:firm.read", "crm:contact.read"]);
    const written = (await w.invoke(
      cap(w.registry, "create_contact"),
      { id: "con_1" },
      authz(["crm:contact.create"]),
      META,
    )) as { xid: string };
    await waitForHorizon(written.xid);
    const answer = await listChanges(w, before.cursor, ["crm:firm.read"]);
    expect(answer.changed).toEqual([]);
    const both = await listChanges(w, before.cursor, ["crm:firm.read", "crm:contact.read"]);
    expect(both.changed).toEqual(["crm.contact"]);
  });

  it("writes no success row (AUD-05)", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    await listChanges(w, undefined, ["crm:firm.read"]);
    expect(w.rows.filter((row) => row.action === "changes.list_changes")).toHaveLength(0);
  });
});

describe("a cursor older than the oldest mark (DATA-14)", () => {
  it("answers every requested readable type, and never an unreadable one", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    await w.invoke(cap(w.registry, "create_firm"), { id: "frm_1" }, authz(["crm:firm.create"]), META);
    // A prune leaves the watermark above every surviving mark; cursor 1 is below it.
    await db.raw("UPDATE changes.change_mark_watermark SET pruned_below = pg_current_xact_id()");
    const both = await listChanges(w, "1", ["crm:firm.read", "crm:contact.read"]);
    expect(both.changed).toEqual(["crm.contact", "crm.firm"]);
    const firmOnly = await listChanges(w, "1", ["crm:firm.read"]);
    expect(firmOnly.changed).toEqual(["crm.firm"]);
  });
});

describe("a missing watermark row (DATA-14)", () => {
  it("refuses the change read and the prune rather than pruning without a watermark", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    const seeded = await db.raw(
      `INSERT INTO changes.change_marks (resource_type, at)
       VALUES ('crm.firm', now() - interval '25 hours')
       RETURNING xid::text AS xid`,
    );
    await waitForHorizon(String(seeded.rows[0]?.["xid"]));
    await db.raw("DELETE FROM changes.change_mark_watermark");
    try {
      // The read answers its horizon row, so the missing watermark is named by a flag, not a missing row.
      await expect(listChanges(w, "1", ["crm:firm.read"])).rejects.toThrow(/watermark row/);
      await expect(
        pruneChangeMarks({
          client: async () => queryAs(db.connect, ROLES.prune),
          tables: CHANGE_MARK_TABLES,
        }),
      ).rejects.toThrow(/watermark row/);
    } finally {
      await db.raw("INSERT INTO changes.change_mark_watermark (pruned_below) VALUES ('0'::xid8)");
    }
  });
});

describe("pruning on the tick (DATA-14)", () => {
  it("removes marks older than a day, keeps the rest, and raises the watermark", async (ctx) => {
    needsRoles(ctx);
    const seeded = await db.raw(
      `INSERT INTO changes.change_marks (resource_type, at) VALUES
         ('crm.firm', now() - interval '25 hours'),
         ('crm.contact', now() - interval '1 hour')
       RETURNING xid::text AS xid`,
    );
    const newest = String(seeded.rows.at(-1)?.["xid"]);
    await waitForHorizon(newest);
    const before = String((await db.raw("SELECT pruned_below::text AS below FROM changes.change_mark_watermark")).rows[0]?.["below"]);

    const removed = await pruneChangeMarks({
      client: async () => queryAs(db.connect, ROLES.prune),
      tables: CHANGE_MARK_TABLES,
    });
    expect(removed).toBe(1);
    const kept = await db.raw("SELECT resource_type FROM changes.change_marks");
    expect(kept.rows.map((row) => String(row["resource_type"]))).toEqual(["crm.contact"]);
    const after = BigInt(String((await db.raw("SELECT pruned_below::text AS below FROM changes.change_mark_watermark")).rows[0]?.["below"]));
    expect(after).toBeGreaterThan(BigInt(before));

    // The pruned mark's cursor can no longer skip it: below the watermark, every readable type answers.
    const w = world();
    const answer = await listChanges(w, before, ["crm:firm.read", "crm:contact.read"]);
    expect(answer.changed).toEqual(["crm.contact", "crm.firm"]);
  });

  it("answers a cursor newer than the newest pruned mark exactly, and every readable type at or below a deleted one", async (ctx) => {
    needsRoles(ctx);
    const w = world();
    // Two old marks, each in its own transaction so each takes its own id; both go.
    const older = await db.raw(
      `INSERT INTO changes.change_marks (resource_type, at)
       VALUES ('crm.contact', now() - interval '26 hours')
       RETURNING xid::text AS xid`,
    );
    const newer = await db.raw(
      `INSERT INTO changes.change_marks (resource_type, at)
       VALUES ('crm.firm', now() - interval '25 hours')
       RETURNING xid::text AS xid`,
    );
    const newestOld = String(newer.rows[0]?.["xid"]);
    expect(BigInt(newestOld)).toBeGreaterThan(BigInt(String(older.rows[0]?.["xid"])));
    await waitForHorizon(newestOld);

    // A page's cursor after the newest mark the prune will remove.
    const page = await listChanges(w, undefined, ["crm:firm.read", "crm:contact.read"]);
    // One write since the cursor; the prune keeps it.
    const written = (await w.invoke(
      cap(w.registry, "create_contact"),
      { id: "con_1" },
      authz(["crm:contact.create"]),
      META,
    )) as { xid: string };
    await waitForHorizon(written.xid);

    expect(
      await pruneChangeMarks({
        client: async () => queryAs(db.connect, ROLES.prune),
        tables: CHANGE_MARK_TABLES,
      }),
    ).toBe(2);

    // The page's cursor is above every deleted mark, so only the write since is answered.
    const exact = await listChanges(w, page.cursor, ["crm:firm.read", "crm:contact.read"]);
    expect(exact.changed).toEqual(["crm.contact"]);
    // A cursor at or below a deleted mark answers every requested readable type.
    const below = await listChanges(w, "1", ["crm:firm.read", "crm:contact.read"]);
    expect(below.changed).toEqual(["crm.contact", "crm.firm"]);
  });

  it("keeps a mark whose transaction is still in progress", async (ctx) => {
    needsRoles(ctx);
    // The seed side holds the transaction: the point is an id still in progress, not a role's insert.
    const held = await db.connect();
    try {
      await held.query("BEGIN");
      const xid = String((await held.query("SELECT pg_current_xact_id()::text AS xid")).rows[0]?.["xid"]);
      await held.query(
        `INSERT INTO changes.change_marks (resource_type, at) VALUES ('crm.firm', now() - interval '2 days')`,
      );
      // The insert is inside the open transaction, so only it can see the row; the prune runs elsewhere.
      const removed = await pruneChangeMarks({
        client: async () => queryAs(db.connect, ROLES.prune),
        tables: CHANGE_MARK_TABLES,
      });
      expect(removed).toBe(0);
      await held.query("COMMIT");
      const kept = await db.raw("SELECT resource_type, xid::text AS xid FROM changes.change_marks");
      expect(kept.rows.map((row) => String(row["xid"]))).toEqual([xid]);
    } finally {
      await held.query("ROLLBACK").catch(() => undefined);
      await held.release();
    }
  });
});

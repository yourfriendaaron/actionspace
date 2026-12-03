/**
 * as-vuf.5 on a real server (`DATA-20a`): a throwaway `learn` domain's
 * rendered migrations (firms and two derived tables under the stock owner
 * policy, its files table under visibility, its lineage table, the search
 * tables and the agents schema) applied by the runner under created roles,
 * and the pipeline over runtime-pg's ports. Alice owns a firm; Alice's note
 * and Bob's note are derived from it, Bob's digest from the two notes alone,
 * and a generated letter is filed under the firm; an agent task's transcript
 * rows name the firm, the whole firm type, the digest and another firm.
 *
 * Alice's erase_firm deletes the firm and the pipeline chains erase_derived after it, as her,
 * with no bypass: every derived row goes, Bob's included, through the
 * erasure policies; search by keyword and by meaning finds none of their
 * cards for Alice, Bob or a bypass holder; the letter's object deletion is
 * staged in the erasure's unit; the embedder is never called. A remover that
 * answers zero fails the erasure with everything kept; a failed commit of the
 * erasure path after erase_derived committed is completed by a repeat.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  NotFound,
  Registry,
  createInvoker,
  defineDerivedRecord,
  defineEraseDerived,
  defineGeneratedDocuments,
  defineSearch,
} from "../../../capability/src/index.js";
import type {
  AuditEnvelope,
  AuthzContext,
  Capability,
  CapabilityRuntimePorts,
  EmbedContext,
  Embedder,
  InvocationContext,
  InvocationMeta,
  LineageEntry,
  UnitOfWork,
} from "../../../capability/src/index.js";
import { buildAuthzContext, captureLogger, createFakeObjectStore, createMemoryFreezeStore, createTestEmbedder } from "../../../capability/src/testing.js";
import {
  agentTasksTableGrants,
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgEmbeddingFill,
  createPgLineageStore,
  createPgSearch,
  createPgSearchProjection,
  createPgStoredFiles,
  createPgTranscriptErasure,
  createPgVisibilitySession,
  keywordLeg,
  lineageTable,
  lineageTableGrants,
  pgHandleOf,
  renderAgentTasksMigration,
  renderFilesMigration,
  renderLineageMigration,
  renderOwnerPolicy,
  renderSearchMigration,
  searchTableGrants,
  vectorLeg,
} from "../../src/index.js";
import type { SearchCaller, SearchPage } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  runtime: `erase_learn_${suffix}`,
  search: `erase_search_${suffix}`,
  worker: `erase_worker_${suffix}`,
};
const FIRM = "learn.firm";
const NOTE = "learn.note";
const DIGEST = "learn.digest";
const LETTER = "learn.letter";
const WIDTH = 64;
const TOPICS = { heart: ["cardiologist", "cardiac", "heart"], doctor: ["physician", "doctor", "clinician"] };
const base = createTestEmbedder({ width: WIDTH, model_id: "model-a", topics: TOPICS });
let embedCalls = 0;
const embedder: Embedder = { ...base, embed: (texts, ctx) => ((embedCalls += 1), base.embed(texts, ctx)) };
const noSpend: EmbedContext = { correlation_id: "cor_test", reportSpend: () => undefined };

const owned = (table: string) => [
  `CREATE TABLE ${table} (id text PRIMARY KEY, owner_sub text NOT NULL, body text NOT NULL);`,
  "--> statement-breakpoint",
  `CREATE INDEX idx_${table.split(".")[1] ?? ""}_owner_sub ON ${table} (owner_sub);`,
  "--> statement-breakpoint",
  renderOwnerPolicy({ table, column: "owner_sub" }),
];

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(6, ["CREATE SCHEMA learn"]);
  dir = mkdtempSync(join(tmpdir(), "actionspace-derived-erasure-"));
  writeFileSync(
    join(dir, "0001_learn.sql"),
    [
      ...owned("learn.firms"),
      "--> statement-breakpoint",
      ...owned("learn.notes"),
      "--> statement-breakpoint",
      ...owned("learn.digests"),
      "--> statement-breakpoint",
      // The effects port's intents, staged on the unit that removed their rows (DATA-14).
      "CREATE TABLE learn.staged_effects (idempotency_key text PRIMARY KEY, target text NOT NULL);",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "0002_files.sql"),
    renderFilesMigration({
      domain: "learn",
      visibility: [{ resource: FIRM, relationships: [{ table: "learn.firms", resource_column: "id", subject_column: "owner_sub" }] }],
    }),
  );
  writeFileSync(
    join(dir, "0003_lineage.sql"),
    renderLineageMigration("learn", {
      derived: [
        { resource_type: NOTE, table: "learn.notes" },
        { resource_type: DIGEST, table: "learn.digests" },
        { resource_type: LETTER, table: "learn.files" },
      ],
    }),
  );
  writeFileSync(join(dir, "0004_search.sql"), renderSearchMigration({ embeddingWidth: WIDTH }));
  writeFileSync(join(dir, "0005_agents.sql"), renderAgentTasksMigration());
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  const grants = [
    `GRANT USAGE ON SCHEMA learn TO ${ROLES.runtime}`,
    ...["learn.firms", "learn.notes", "learn.digests", "learn.files"].map((table) => `GRANT SELECT, INSERT, DELETE ON TABLE ${table} TO ${ROLES.runtime}`),
    `GRANT INSERT ON TABLE learn.staged_effects TO ${ROLES.runtime}`,
    ...lineageTableGrants({ runtime: ROLES.runtime }, lineageTable("learn")),
    ...searchTableGrants({ search: ROLES.search, domains: [{ role: ROLES.runtime, resource_types: [NOTE, DIGEST] }], relationships: [], embeddings: {} }),
    ...agentTasksTableGrants({ worker: ROLES.worker, triggers: [], erasure: [ROLES.runtime] }),
  ];
  writeFileSync(join(dir, "role-split.sql"), ["REVOKE ALL ON SCHEMA public FROM PUBLIC", ...grants].map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

beforeEach(async () => {
  if (!rolesMade) return;
  await db.raw("TRUNCATE learn.firms, learn.notes, learn.digests, learn.files, learn.lineage, learn.staged_effects");
  await db.raw("TRUNCATE search.shared_keys, search.search_entries");
  await db.raw("TRUNCATE agents.transcript_lineage, agents.transcript, agents.agent_tasks CASCADE");
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => (domain === "search" ? ROLES.search : ROLES.runtime),
});
const session = createPgVisibilitySession({ handleOf: pgHandleOf });
const lineage = createPgLineageStore({ handleOf: pgHandleOf });
const projection = createPgSearchProjection({ handleOf: pgHandleOf });
const files = createPgStoredFiles({ handleOf: pgHandleOf, domain: "learn" });
const search = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), vectorLeg(embedder)] });
const fill = createPgEmbeddingFill({ handleOf: pgHandleOf });

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return Number((await db.raw(sql, values)).rows[0]?.["n"] ?? 0);
}

/** A unit of the learn domain as the pipeline leaves it for `sub`. */
async function as<T>(sub: string, run: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const unit = await handles.begin({ domain: "learn", read_only: false });
  await session.begin({ effectiveSub: sub, bypass: false, unit });
  try {
    const result = await run(unit);
    await unit.commit();
    return result;
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

interface World {
  registry: Registry;
  invoke: ReturnType<typeof createInvoker>;
  rows: AuditEnvelope[];
  logger: ReturnType<typeof captureLogger>;
}

function world(options: { failRemover?: () => boolean; failOuterCommit?: () => boolean } = {}): World {
  const rows: AuditEnvelope[] = [];
  const logger = captureLogger();
  let ids = 0;
  const registry = new Registry();
  const deleteFrom = (table: string) => async (ids: readonly string[], ctx: InvocationContext) => {
    if (options.failRemover?.() === true) return 0;
    const gone = await pgHandleOf({ handle: ctx.db }).query(`WITH d AS (DELETE FROM ${table} WHERE id = ANY ($1::text[]) RETURNING 1) SELECT count(*)::int AS n FROM d`, [[...ids]]);
    return Number(gone.rows[0]?.["n"] ?? 0);
  };
  const card = {
    read_scope: "learn:read",
    row_id: (row: { id: string }) => row.id,
    updated_at: () => new Date(),
    card: (row: { id: string }) => ({ title: row.id, card_text: row.id }),
    deep_link: (row: { id: string }) => `/learn/${row.id}`,
  };
  const note = defineDerivedRecord(registry, { domain: "learn", resource_type: NOTE, data_class: "internal", remover: deleteFrom("learn.notes"), search: card });
  const digest = defineDerivedRecord(registry, { domain: "learn", resource_type: DIGEST, data_class: "internal", remover: deleteFrom("learn.digests"), search: card });
  defineGeneratedDocuments(registry, {
    domain: "learn",
    resource_type: LETTER,
    data_class: "internal",
    files,
    store: createFakeObjectStore(),
    logger,
    lineage,
    object_deletion: (key) => ({ provider: "objects", target: "delete_object", idempotency_key: `del:${key}` }),
  });
  if (note.search === undefined || digest.search === undefined) throw new Error("the derived types declare their search");
  defineSearch({ resource_types: [note.search, digest.search], search: { legs: [{ name: "keyword", reasons: ["keyword"], rank: () => undefined }], search: async () => ({ items: [] }) as never }, registry });
  defineEraseDerived(registry, {
    domain: "learn",
    required_scope: "learn:derived.erase",
    store: lineage,
    search: projection,
    transcripts: createPgTranscriptErasure({ handleOf: pgHandleOf }),
    logger,
    reattest_by: "2027-10-01",
  });
  registry.define({
    name: "erase_firm",
    title: "Erase a firm",
    summary: "Erase a firm and everything made from it.",
    required_scope: "learn:firm.erase",
    visibility: { none: true, reason: "the firms table's owner policy admits the caller's own firm", reattest_by: "2027-10-01" },
    side_effects: ["destructive"],
    data_class: "internal",
    resource_type: FIRM,
    resource_id_path: "firm_id",
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/firms/{firm_id}/erase" },
    concurrency: { none: true, reason: "an erasure removes the record whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    failure_states: [{ code: "not_found", status: 404, when: "the caller holds no firm with that id" }],
    input: z.strictObject({ firm_id: z.string().max(40) }),
    output: z.object({ erased: z.string() }),
    handler: async (input: unknown, ctx: InvocationContext) => {
      const { firm_id } = input as { firm_id: string };
      const gone = await pgHandleOf({ handle: ctx.db }).query("DELETE FROM learn.firms WHERE id = $1 RETURNING id", [firm_id]);
      if (gone.rows.length === 0) throw new NotFound(FIRM, firm_id);
      return { erased: firm_id };
    },
  } as unknown as Capability);

  const ports: CapabilityRuntimePorts = {
    app: "learn",
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    freeze: createMemoryFreezeStore(),
    limiter: { take: async () => ({ allowed: true }) },
    budget: { hasRoom: async () => true, record: async () => undefined },
    audit: { emit: async () => undefined },
    logger,
    handles,
    visibilitySession: session,
    lineage,
    outbox: {
      stage: async ({ envelope, unit }) => {
        if (options.failOuterCommit?.() === true && unit !== undefined && envelope.action === "learn.erase_firm" && envelope.result === "success") {
          throw new Error("outbox unavailable");
        }
        rows.push(envelope);
      },
    },
    effects: {
      stage: async ({ effect, unit }) => {
        if (unit === undefined) throw new Error("an object's deletion is staged on the unit that removed its row (DATA-14)");
        await pgHandleOf(unit).query("INSERT INTO learn.staged_effects (idempotency_key, target) VALUES ($1, $2)", [effect.idempotency_key, effect.target]);
      },
      send: async () => undefined,
      record: async () => undefined,
    },
    now: () => new Date(),
    newId: () => `aud_${suffix}_${String(++ids)}`,
  };
  return { registry, invoke: createInvoker(ports, { registry }), rows, logger };
}

function caller(sub: string, scopes: string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: `tok_${sub}_${randomBytes(4).toString("hex")}`, iss: "issuer", aud: "audience", exp: 4102444800 },
  });
}

const META: InvocationMeta = { correlation_id: "cor_erase", request_id: "req_erase", surface: "rest" };

function eraseFirm(w: World, firmId: string, scopes = ["learn:firm.erase", "learn:derived.erase"]): Promise<unknown> {
  const cap = w.registry.get("erase_firm");
  if (cap === undefined) throw new Error("no erase_firm");
  return w.invoke(cap, { firm_id: firmId }, caller("alice", scopes), META);
}

/** One derived record, owned by `owner`, with its stored (flattened) lineage and its search entry. */
async function derived(owner: string, type: string, table: string, id: string, text: string, sources: LineageEntry[]): Promise<void> {
  await as(owner, async (unit) => {
    await pgHandleOf(unit).query(`INSERT INTO ${table} (id, owner_sub, body) VALUES ($1, $2, $3)`, [id, owner, text]);
    const stored = await lineage.sourcesOf({ domain: "learn", records: sources.filter((source) => source.resource_type !== FIRM), unit });
    await lineage.record({ domain: "learn", record: { resource_type: type, id }, sources: [...sources, ...stored], unit });
    await projection.project(unit, {
      resource_type: type,
      row_id: id,
      data_class: "internal",
      title: id,
      card_text: text,
      deep_link: `/learn/${id}`,
      source_updated_at: new Date("2026-11-01T00:00:00Z"),
    });
  });
}

const OBJECT_KEY = "learn/aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TRANSCRIPTS = ["trn_named", "trn_whole_type", "trn_digest", "trn_other"];

/** Alice's firm and everything made from it, Bob's records among them, and another firm's note. */
async function seed(): Promise<void> {
  await db.raw("INSERT INTO learn.firms (id, owner_sub, body) VALUES ('frm_1', 'alice', 'Acme'), ('frm_2', 'alice', 'Globex')");
  const firm = { resource_type: FIRM, id: "frm_1" };
  await derived("alice", NOTE, "learn.notes", "nte_alice", "cardiologist referral for Acme", [firm]);
  await derived("bob", NOTE, "learn.notes", "nte_bob", "cardiac follow-up at Acme", [firm]);
  // Made from the two notes alone: the firm reaches it through their flattened lineage.
  await derived("bob", DIGEST, "learn.digests", "dig_bob", "cardiologist digest", [
    { resource_type: NOTE, id: "nte_alice" },
    { resource_type: NOTE, id: "nte_bob" },
  ]);
  await derived("alice", NOTE, "learn.notes", "nte_kept", "cardiologist at Globex", [{ resource_type: FIRM, id: "frm_2" }]);
  await db.raw(
    `INSERT INTO learn.files (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, sniffed_content_type, byte_size, filename, state, data_class)
     VALUES ('fil_letter', $1, 'frm_1', $2, 'text/html', 'text/html', 120, 'letter.html', 'ready', 'internal')`,
    [FIRM, OBJECT_KEY],
  );
  await db.raw("INSERT INTO learn.lineage (record_type, record_id, source_type, source_id) VALUES ($1, 'fil_letter', $2, 'frm_1')", [LETTER, FIRM]);
  await db.raw(
    `INSERT INTO agents.agent_tasks (task_id, agent_sub, definition_hash, mode, envelope_id, requester_sub, trigger_id, plan, execution_profile)
     VALUES ('tsk_1', 'agent:learn', $1, 'on_request', 'env_1', 'alice', 'trg_1', 'plan', '{}'::jsonb)`,
    ["0".repeat(64)],
  );
  const lineageOf: Record<string, LineageEntry> = {
    trn_named: firm,
    trn_whole_type: { resource_type: FIRM, id: "*" },
    trn_digest: { resource_type: DIGEST, id: "dig_bob" },
    trn_other: { resource_type: "learn.contact", id: "con_1" },
  };
  for (const [index, id] of TRANSCRIPTS.entries()) {
    await db.raw("INSERT INTO agents.transcript (id, task_id, round, kind, body) VALUES ($1, 'tsk_1', $2, 'model_turn', '{}'::jsonb)", [id, index + 1]);
    const source = lineageOf[id] as LineageEntry;
    await db.raw("INSERT INTO agents.transcript_lineage (transcript_id, task_id, source_type, source_id) VALUES ($1, 'tsk_1', $2, $3)", [id, source.resource_type, source.id]);
  }
  // The embedding fill as the search role runs it, so a search by meaning finds the cards.
  const unit = await handles.begin({ domain: "search", read_only: false });
  const pending = await fill.pending(unit, { model_id: base.model_id, resource_types: [NOTE, DIGEST], limit: 100 });
  const vectors = await base.embed(pending.map((entry) => entry.card_text), noSpend);
  await fill.store(unit, { model_id: base.model_id, entries: pending.map((entry, index) => ({ ...entry, vector: vectors[index] ?? [] })) });
  await unit.commit();
}

const ERASED = ["nte_alice", "nte_bob", "dig_bob", "fil_letter"];

async function derivedLeft(): Promise<Record<string, number>> {
  return {
    notes: await count("SELECT count(*)::int AS n FROM learn.notes WHERE id = ANY ($1::text[])", [ERASED]),
    digests: await count("SELECT count(*)::int AS n FROM learn.digests WHERE id = ANY ($1::text[])", [ERASED]),
    files: await count("SELECT count(*)::int AS n FROM learn.files WHERE id = ANY ($1::text[])", [ERASED]),
    lineage: await count("SELECT count(*)::int AS n FROM learn.lineage WHERE record_id = ANY ($1::text[])", [ERASED]),
    search_entries: await count("SELECT count(*)::int AS n FROM search.search_entries WHERE row_id = ANY ($1::text[])", [ERASED]),
    transcript: await count("SELECT count(*)::int AS n FROM agents.transcript WHERE id = ANY ($1::text[])", [TRANSCRIPTS.slice(0, 3)]),
    transcript_lineage: await count("SELECT count(*)::int AS n FROM agents.transcript_lineage WHERE transcript_id = ANY ($1::text[])", [TRANSCRIPTS.slice(0, 3)]),
  };
}

const NONE_LEFT = { notes: 0, digests: 0, files: 0, lineage: 0, search_entries: 0, transcript: 0, transcript_lineage: 0 };
const ALL_KEPT = { notes: 2, digests: 1, files: 1, lineage: 6, search_entries: 3, transcript: 3, transcript_lineage: 3 };

/** The cards a reader finds by keyword and by meaning, as the search domain's role reads them. */
async function found(who: SearchCaller): Promise<string[]> {
  const unit = await handles.begin({ domain: "search", read_only: true });
  try {
    await session.begin({ effectiveSub: who.effective_sub, bypass: who.bypass, unit });
    const ids = (page: SearchPage) => page.items.map((item) => item.row_id);
    const [vector] = await base.embed(["heart doctor"], noSpend);
    const byKeyword = await search.search(unit, { text: "cardiologist", page_size: 20 }, who);
    const byMeaning = await search.search(unit, { text: "heart doctor", embedding: { model_id: base.model_id, vector: vector ?? [] }, page_size: 20 }, who);
    return [...new Set([...ids(byKeyword), ...ids(byMeaning)])].sort();
  } finally {
    await unit.rollback();
  }
}

const READERS: SearchCaller[] = [
  { effective_sub: "alice", bypass: false, readable: [{ resource_type: NOTE }, { resource_type: DIGEST }] },
  { effective_sub: "bob", bypass: false, readable: [{ resource_type: NOTE }, { resource_type: DIGEST }] },
  { effective_sub: "mallory", bypass: true, readable: [{ resource_type: NOTE }, { resource_type: DIGEST }] },
];

describe("an erasure path's erase_derived removes everything derived, across owners (DATA-20a)", () => {
  it("leaves no derived row, search entry or transcript row of the firm, Bob's included, and stages the object's deletion", async (ctx) => {
    needsRoles(ctx);
    await seed();
    expect(await derivedLeft()).toEqual(ALL_KEPT);
    for (const reader of READERS) expect(await found(reader)).toEqual(["dig_bob", "nte_alice", "nte_bob", "nte_kept"]);
    const w = world();
    const calls = embedCalls;
    await expect(eraseFirm(w, "frm_1")).resolves.toEqual({ erased: "frm_1" });
    // DATA-20a: erase_derived never calls the embedder.
    expect(embedCalls).toBe(calls);
    expect(await derivedLeft()).toEqual(NONE_LEFT);
    for (const reader of READERS) expect(await found(reader)).toEqual(["nte_kept"]);
    expect(await count("SELECT count(*)::int AS n FROM learn.firms WHERE id = 'frm_1'")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM learn.notes WHERE id = 'nte_kept'")).toBe(1);
    expect((await db.raw("SELECT id FROM agents.transcript ORDER BY id")).rows.map((row) => row["id"])).toEqual(["trn_other"]);
    expect((await db.raw("SELECT idempotency_key FROM learn.staged_effects")).rows).toEqual([{ idempotency_key: `del:${OBJECT_KEY}` }]);
    expect(w.rows.filter((row) => row.result === "success").map((row) => row.action)).toEqual(["learn.erase_derived", "learn.erase_firm"]);
  });

  it("crosses owners by the erasure policies alone: without the admission, Alice's unit reaches none of Bob's rows", async (ctx) => {
    needsRoles(ctx);
    await seed();
    const tried = await as("alice", async (unit) => {
      const handle = pgHandleOf(unit);
      return {
        notes: (await handle.query("DELETE FROM learn.notes WHERE id = 'nte_bob' RETURNING id")).rows.length,
        lineage: (await lineage.derivedFrom({ domain: "learn", sources: [{ resource_type: FIRM, id: "frm_1" }], unit })).map((entry) => entry.id).sort(),
      };
    });
    expect(tried).toEqual({ notes: 0, lineage: ["fil_letter", "nte_alice"] });
    // The erasure runs as Alice with a bypass scope in hand, and the pipeline sets none for it.
    const w = world();
    await expect(eraseFirm(w, "frm_1", ["learn:firm.erase", "learn:derived.erase", "learn:visibility.bypass"])).resolves.toEqual({ erased: "frm_1" });
    expect(await derivedLeft()).toEqual(NONE_LEFT);
  });

  it("fails the erasure with the firm and every derived row kept when a remover answers zero", async (ctx) => {
    needsRoles(ctx);
    await seed();
    const w = world({ failRemover: () => true });
    await expect(eraseFirm(w, "frm_1")).rejects.toMatchObject({ code: "internal_error" });
    expect(await count("SELECT count(*)::int AS n FROM learn.firms WHERE id = 'frm_1'")).toBe(1);
    expect(await derivedLeft()).toEqual(ALL_KEPT);
    expect(await count("SELECT count(*)::int AS n FROM learn.staged_effects")).toBe(0);
    w.logger.expectEvent("derived_erasure_failed", { domain: "learn" });
  });

  it("completes on a repeat an erasure whose own commit failed after erase_derived committed, which then reports success", async (ctx) => {
    needsRoles(ctx);
    await seed();
    let failCommit = true;
    const w = world({ failOuterCommit: () => failCommit });
    await expect(eraseFirm(w, "frm_1")).rejects.toThrow();
    expect(await count("SELECT count(*)::int AS n FROM learn.firms WHERE id = 'frm_1'")).toBe(1);
    expect(await derivedLeft()).toEqual(NONE_LEFT);
    failCommit = false;
    await expect(eraseFirm(w, "frm_1")).resolves.toEqual({ erased: "frm_1" });
    expect(await count("SELECT count(*)::int AS n FROM learn.firms WHERE id = 'frm_1'")).toBe(0);
    expect(await derivedLeft()).toEqual(NONE_LEFT);
  });
});

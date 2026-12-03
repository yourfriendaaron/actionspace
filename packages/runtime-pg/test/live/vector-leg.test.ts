/**
 * The vector leg and the embedding fill on a real server, as the search
 * domain's runtime role under `searchTableGrants` with `embeddings`: a
 * paraphrase finds a record once the fill ran, the permission holds for the
 * vector leg as for the keyword leg, two models coexist, the fill writes no
 * vector for text that changed, and the rendered index follows the width and
 * the distance. The embedder is the deterministic test embedder: no provider
 * is called.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { EmbedContext, Embedder, SearchEmbedding, UnitHandle, UnitOfWork } from "@yourfriendaaron/capability";
import { createTestEmbedder } from "../../../capability/src/testing.js";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgEmbeddingFill,
  createPgSearch,
  createPgSearchProjection,
  createPgVisibilitySession,
  DEFAULT_BINARY_CANDIDATES,
  keywordLeg,
  MAX_INDEXED_EMBEDDING_WIDTH,
  NO_TRANSACTION_MARKER,
  pgHandleOf,
  renderSearchMigration,
  renderVectorIndex,
  renderVectorIndexSwitch,
  SEARCH_CANDIDATE_CEILING,
  searchTableGrants,
  splitOnBreakpoints,
  VECTOR_INDEX_NAME,
  VECTOR_SCAN_SETTINGS,
  vectorLeg,
  vectorScanSettings,
} from "../../src/index.js";
import type { PgSearch, SearchCaller, SearchPage, SearchProjection, SearchReadableType, SearchRelationship } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  contacts: `vector_contacts_${suffix}`,
  clinical: `vector_clinical_${suffix}`,
  search: `vector_search_${suffix}`,
};
const DOMAIN_DDL = [
  "CREATE SCHEMA contacts",
  "CREATE TABLE contacts.firms (id text PRIMARY KEY, name text NOT NULL, owner_sub text NOT NULL)",
  "CREATE INDEX idx_firms_owner_sub ON contacts.firms (owner_sub)",
  "ALTER TABLE contacts.firms ENABLE ROW LEVEL SECURITY",
  `CREATE POLICY firms_visible ON contacts.firms
     USING (owner_sub = current_setting('app.effective_sub', true) OR current_setting('app.visibility_bypass', true) = 'on')`,
  `CREATE TABLE contacts.firm_members (
     firm_id text NOT NULL REFERENCES contacts.firms (id) ON DELETE CASCADE,
     user_sub text NOT NULL,
     PRIMARY KEY (firm_id, user_sub)
   )`,
  "CREATE INDEX idx_firm_members_user_sub ON contacts.firm_members (user_sub)",
  "CREATE SCHEMA clinical",
];
const DENIED = /permission denied|row-level security/;
const WIDTH = 256;

const MEMBERS: SearchRelationship = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
const OWNER: SearchRelationship = { table: "contacts.firms", resource_column: "id", subject_column: "owner_sub" };
const PERSON: SearchReadableType = {
  resource_type: "contacts.person",
  visibility: { resource: "contacts.firm", relationships: [MEMBERS, OWNER] },
};
const SITE: SearchReadableType = { resource_type: "clinical.site" };

/** The paraphrases these tests name. No query below shares a word with the card it is meant to find. */
const TOPICS = {
  heart: ["cardiologist", "cardiac", "heart"],
  doctor: ["physician", "doctor", "clinician"],
  ward: ["ward", "bay", "unit"],
  children: ["paediatric", "children", "kids"],
  money: ["treasurer", "finance", "money"],
};
const embedder = createTestEmbedder({ width: WIDTH, model_id: "model-a", topics: TOPICS });
const other = createTestEmbedder({ width: WIDTH, model_id: "model-b", topics: TOPICS });
const noSpend: EmbedContext = { correlation_id: "cor_test", reportSpend: () => undefined };

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-vector-leg-"));
  writeFileSync(join(dir, "0001_search.sql"), renderSearchMigration({ embeddingWidth: WIDTH }));
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  const grants = searchTableGrants({
    search: ROLES.search,
    domains: [
      { role: ROLES.contacts, resource_types: ["contacts.person"] },
      { role: ROLES.clinical, resource_types: ["clinical.site"] },
    ],
    relationships: [MEMBERS, OWNER],
    embeddings: {},
  });
  // As an app's role split leaves it: `public`, where both extensions are installed, closed to `PUBLIC`.
  const split = ["REVOKE ALL ON SCHEMA public FROM PUBLIC", ...grants];
  writeFileSync(join(dir, "role-split.sql"), split.map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES],
});
const projection = createPgSearchProjection({ handleOf: pgHandleOf });
const session = createPgVisibilitySession({ handleOf: pgHandleOf });
const fill = createPgEmbeddingFill({ handleOf: pgHandleOf });

/** Every statement the search sent in its last call, for reading its shape and its plan. */
let sent: { text: string; values: readonly unknown[] }[] = [];
const recording = (unit: UnitHandle) => {
  const handle = pgHandleOf(unit);
  return {
    query: (text: string, values?: readonly unknown[]) => {
      sent.push({ text, values: values ?? [] });
      return handle.query(text, values);
    },
  };
};
const search = createPgSearch({ handleOf: recording, legs: [keywordLeg(), vectorLeg(embedder)] });
const searchOther = createPgSearch({ handleOf: recording, legs: [keywordLeg(), vectorLeg(other)] });
const keywordOnly = createPgSearch({ handleOf: recording });

function caller(sub: string, over: Partial<SearchCaller> = {}): SearchCaller {
  return { effective_sub: sub, bypass: false, readable: [PERSON, SITE], ...over };
}

/** One snapshot (`DATA-14`): a case's planner settings and its `EXPLAIN` read the transaction the search ran in. */
async function asSearch<T>(who: SearchCaller, work: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const unit = await handles.begin({ domain: "search", read_only: true, snapshot: true });
  try {
    await session.begin({ effectiveSub: who.effective_sub, bypass: who.bypass, unit });
    return await work(unit);
  } finally {
    await unit.rollback();
  }
}

async function embeddingOf(text: string, from: Embedder = embedder): Promise<SearchEmbedding> {
  const [vector] = await from.embed([text], noSpend);
  return { model_id: from.model_id, vector: vector ?? [] };
}

/** One search by meaning: the text embedded as the builder embeds it, and handed to the port. */
async function ask(text: string, who: SearchCaller, engine: PgSearch = search, from: Embedder = embedder, pageSize = 10): Promise<SearchPage> {
  const embedding = await embeddingOf(text, from);
  sent = [];
  return asSearch(who, (unit) => engine.search(unit, { text, embedding, page_size: pageSize }, who));
}

const ids = (page: SearchPage): string[] => page.items.map((item) => item.row_id);

/** One fill run as the capability makes it: read what is owed, embed it, write it, in one unit of the search role. */
async function runFill(types: readonly string[], from: Embedder = embedder, limit = 500): Promise<{ read: number; written: number }> {
  const unit = await handles.begin({ domain: "search", read_only: false });
  try {
    const pending = await fill.pending(unit, { model_id: from.model_id, resource_types: types, limit });
    const vectors = await from.embed(pending.map((entry) => entry.card_text), noSpend);
    const written = await fill.store(unit, {
      model_id: from.model_id,
      entries: pending.map((entry, index) => ({ ...entry, vector: vectors[index] ?? [] })),
    });
    await unit.commit();
    return { read: pending.length, written };
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

async function firm(id: string, owner: string, members: readonly string[] = []): Promise<void> {
  await db.raw("INSERT INTO contacts.firms (id, name, owner_sub) VALUES ($1, $1, $2)", [id, owner]);
  for (const member of members) await db.raw("INSERT INTO contacts.firm_members (firm_id, user_sub) VALUES ($1, $2)", [id, member]);
}

async function person(id: string, firmId: string, card: string, over: Partial<SearchProjection> = {}): Promise<void> {
  const unit = await handles.begin({ domain: "contacts", read_only: false });
  await projection.project(unit, {
    resource_type: "contacts.person",
    row_id: id,
    governing_resource: { type: "contacts.firm", id: firmId },
    data_class: "confidential",
    // The name alone: no word of a query below is near a title, so the trigram match stays out of it.
    title: card.split(",")[0] ?? id,
    card_text: card,
    deep_link: `/contacts/people/${id}`,
    source_updated_at: new Date("2026-06-01T00:00:00Z"),
    ...over,
  });
  await unit.commit();
}

async function site(id: string, card: string): Promise<void> {
  const unit = await handles.begin({ domain: "clinical", read_only: false });
  await projection.project(unit, {
    resource_type: "clinical.site",
    row_id: id,
    data_class: "restricted",
    // The name alone: no word of a query below is near a title, so the trigram match stays out of it.
    title: card.split(",")[0] ?? id,
    card_text: card,
    deep_link: `/clinical/sites/${id}`,
    source_updated_at: new Date("2026-06-01T00:00:00Z"),
  });
  await unit.commit();
}

const embedded = async (rowId: string): Promise<string | null> => {
  const found = await db.raw("SELECT model_id FROM search.search_entries WHERE row_id = $1 ORDER BY chunk", [rowId]);
  return (found.rows[0]?.["model_id"] as string | null | undefined) ?? null;
};

const EVERY_TYPE = ["contacts.person", "clinical.site"];

describe("the rendered vector index", () => {
  it("is an HNSW index of the distance's operator class up to 2,000 dimensions, and none past it", async (ctx) => {
    needsRoles(ctx);
    const indexOf = async (schema: string): Promise<string[]> =>
      (await db.raw("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_search_entries_embedding'", [schema])).rows.map(
        (row) => String(row["indexdef"]),
      );
    expect(await indexOf("search")).toEqual([expect.stringMatching(/USING hnsw \(embedding vector_cosine_ops\)/)]);

    for (const statement of splitOnBreakpoints(renderSearchMigration({ embeddingWidth: 8, schema: "flat", distance: "l2" }))) await db.raw(statement);
    expect(await indexOf("flat")).toEqual([expect.stringMatching(/USING hnsw \(embedding vector_l2_ops\)/)]);

    const widest = renderSearchMigration({ embeddingWidth: MAX_INDEXED_EMBEDDING_WIDTH, schema: "widest" });
    for (const statement of splitOnBreakpoints(widest)) await db.raw(statement);
    expect(await indexOf("widest")).toHaveLength(1);

    // One dimension more is past what the index takes: the migration applies, and no vector index exists.
    for (const statement of splitOnBreakpoints(renderSearchMigration({ embeddingWidth: MAX_INDEXED_EMBEDDING_WIDTH + 1, schema: "wide" }))) {
      await db.raw(statement);
    }
    expect(await indexOf("wide")).toEqual([]);
    const column = await db.raw(
      "SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = 'wide.search_entries'::regclass AND a.attname = 'embedding'",
    );
    expect(column.rows[0]?.["type"]).toBe(`vector(${MAX_INDEXED_EMBEDDING_WIDTH + 1})`);
  });

  it("is a half-precision index of a cast to 4,000 dimensions, and a binary index of the sign bits past that, on the same column", async (ctx) => {
    needsRoles(ctx);
    const indexes = async (schema: string): Promise<string[]> =>
      (await db.raw("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE 'idx_search_entries_embedding%'", [schema])).rows.map(
        (row) => String(row["indexdef"]),
      );
    for (const statement of splitOnBreakpoints(renderSearchMigration({ embeddingWidth: 4000, schema: "halved", vectorIndex: "half" }))) await db.raw(statement);
    expect(await indexes("halved")).toEqual([
      expect.stringMatching(/^CREATE INDEX idx_search_entries_embedding_half .+ USING hnsw \(\(\(embedding\)::halfvec\(4000\)\) halfvec_cosine_ops\)$/),
    ]);
    for (const statement of splitOnBreakpoints(renderSearchMigration({ embeddingWidth: 8000, schema: "signed", vectorIndex: "binary" }))) await db.raw(statement);
    expect(await indexes("signed")).toEqual([
      expect.stringMatching(/^CREATE INDEX idx_search_entries_embedding_binary .+ USING hnsw \(\(\(binary_quantize\(embedding\)\)::bit\(8000\)\) bit_hamming_ops\)$/),
    ]);
    const column = await db.raw(
      "SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = 'signed.search_entries'::regclass AND a.attname = 'embedding'",
    );
    expect(column.rows[0]?.["type"]).toBe("vector(8000)");
  });
});

describe("by meaning", () => {
  it("finds a record by a paraphrase that shares no word with it, only after the fill ran", async (ctx) => {
    needsRoles(ctx);
    await firm("f-heart", "u-owner", ["u-ada"]);
    await person("p-heart", "f-heart", "Marta Reis, cardiologist");
    await person("p-money", "f-heart", "Joao Pinto, treasurer");
    const who = caller("u-ada");

    // Findable by keyword from its commit, and by meaning not yet: no entry carries an embedding.
    expect(ids(await asSearch(who, (unit) => keywordOnly.search(unit, { text: "cardiologist" }, who)))).toEqual(["p-heart"]);
    expect(await ask("heart doctor", who)).toMatchObject({ items: [], more: false });

    expect(await runFill(EVERY_TYPE)).toEqual({ read: 2, written: 2 });
    const found = await ask("heart doctor", who);
    expect(ids(found)[0]).toBe("p-heart");
    expect(found.items[0]?.match_reason).toBe("meaning");
    // The keyword leg alone still finds nothing for the paraphrase: the vector leg is what answered.
    expect(await asSearch(who, (unit) => keywordOnly.search(unit, { text: "heart doctor" }, who))).toMatchObject({ items: [] });
    // And a call that carries no embedding is answered by the keyword leg alone, with no setting written.
    sent = [];
    expect(await asSearch(who, (unit) => search.search(unit, { text: "heart doctor" }, who))).toMatchObject({ items: [] });
    expect(sent.some((statement) => statement.text.includes("set_config"))).toBe(false);
  });

  it("sends the measured shape: the three settings for the transaction, then the permission in the same SELECT as the distance order", async (ctx) => {
    needsRoles(ctx);
    const who = caller("u-ada");
    await ask("heart doctor", who);
    expect(sent).toHaveLength(2);
    const [settings, statement] = sent;
    expect(settings?.text).toBe(
      "SELECT set_config($1::text, $2::text, true), set_config($3::text, $4::text, true), set_config($5::text, $6::text, true)",
    );
    expect(settings?.values).toEqual(["hnsw.iterative_scan", "relaxed_order", "hnsw.max_scan_tuples", "100000", "hnsw.scan_mem_multiplier", "8"]);
    expect(Object.entries(VECTOR_SCAN_SETTINGS).flat()).toEqual(settings?.values);
    const text = (statement?.text ?? "").replace(/\s+/g, " ");
    // The permission, the order and the limit in one SELECT, and nothing but the distance in that order: the
    // output column that holds the distance, so the walk orders by the index's own operator.
    expect(text).toMatch(
      /e\.embedding OPERATOR\(public\.<=>\) \$\d+::public\.vector AS distance, 'meaning' AS reason FROM search\.search_entries_read e WHERE e\.deleted_at IS NULL AND \(e\.embedding IS NOT NULL AND e\.model_id = \$\d+::text\) AND e\.resource_type = \$\d+::text AND e\.governing_resource_type = \$\d+::text AND e\.governing_resource_id IN \(.+?\) ORDER BY distance LIMIT 200 \) SELECT \* FROM walked UNION ALL/,
    );
    // The exact read below it, gated on that read coming back short, the permission again in its own SELECT.
    expect(text).toMatch(
      /AND e\.governing_resource_id IN \(.+?\) AND \(SELECT count\(\*\) FROM walked\) < 200 AND \(SELECT count\(\*\) FROM walked\) < \(SELECT count\(\*\) FROM \(SELECT FROM search\.search_entries_read e WHERE .+? LIMIT 200\) a\) AND e\.id NOT IN \(SELECT w\.id FROM walked w\) ORDER BY \(e\.embedding OPERATOR\(public\.<=>\) \$\d+::public\.vector\) \+ 0, e\.id LIMIT 200\)\)/,
    );
    expect(text).toMatch(/\) u ORDER BY u\.distance, u\.id LIMIT 200/);
    expect(text).not.toMatch(/enable_|SET LOCAL/);
    // As the search role, which is no superuser, and the settings do not outlive the transaction.
    const role = await asSearch(who, async (unit) => {
      const handle = pgHandleOf(unit);
      await search.search(unit, { text: "heart doctor", embedding: await embeddingOf("heart doctor") }, who);
      const set = await handle.query("SELECT current_user AS role, current_setting('hnsw.iterative_scan') AS scan");
      return set.rows[0];
    });
    expect(role).toEqual({ role: ROLES.search, scan: "relaxed_order" });
    const after = await db.raw("SELECT current_setting('hnsw.iterative_scan', true) AS scan");
    expect(after.rows[0]?.["scan"]).not.toBe("relaxed_order");
  });

  it("puts a record both legs answer before one a single leg answers, and returns a chunked record once, as its nearest chunk", async (ctx) => {
    needsRoles(ctx);
    await firm("f-both", "u-owner", ["u-bea"]);
    await person("p-both", "f-both", "Ines Faro, physician");
    await person("p-meaning", "f-both", "Rui Lobo, clinician");
    await person("p-long", "f-both", "Lia Sarmento", { chunks: ["Runs the cardiac ward.", "Keeps bees at the weekend."] });
    await runFill(EVERY_TYPE);
    const who = caller("u-bea");

    const found = await ask("physician", who);
    // `p-both` holds the word and the meaning; `p-meaning` the meaning alone.
    expect(ids(found).slice(0, 2)).toEqual(["p-both", "p-meaning"]);
    expect(found.items.map((item) => item.match_reason).slice(0, 2)).toEqual(["keyword", "meaning"]);

    const long = await ask("heart bay", who);
    expect(ids(long).filter((id) => id === "p-long")).toHaveLength(1);
    expect(ids(long)[0]).toBe("p-long");
    expect(long.items[0]?.card_text).toContain("cardiac ward");
  });
});

describe("who sees what, by meaning", () => {
  it("returns nothing of a resource type whose read scope the caller lacks", async (ctx) => {
    needsRoles(ctx);
    await site("s-kids", "North paediatric ward");
    await runFill(EVERY_TYPE);
    const holder = caller("u-nobody");
    expect(ids(await ask("children bay", holder))).toContain("s-kids");
    // Without the site read scope the type is not among `readable`, and the vector leg reads none of its entries.
    const without = caller("u-nobody", { readable: [PERSON] });
    expect(ids(await ask("children bay", without))).not.toContain("s-kids");
    expect(await ask("children bay", caller("u-nobody", { readable: [] }))).toMatchObject({ items: [], more: false });
    expect(ids(await ask("children bay", holder, search, embedder))).toContain("s-kids");
    // Narrowing to a type the caller cannot read returns nothing of it either.
    const narrowed = await asSearch(without, async (unit) =>
      search.search(unit, { text: "children bay", embedding: await embeddingOf("children bay"), resource_types: ["clinical.site"] }, without),
    );
    expect(narrowed.items).toEqual([]);
  });

  it("checks live relationship rows: a removed membership hides entries on the next call with no reindex, and a bypass holder sees them", async (ctx) => {
    needsRoles(ctx);
    await firm("f-closed", "u-owner", ["u-cai"]);
    const address = { key_kind: "email", normalised_value: "nuno@closed.example" };
    await person("p-closed", "f-closed", "Nuno Vale, treasurer", { shared_keys: [address] });
    await runFill(EVERY_TYPE);

    expect(ids(await ask("finance", caller("u-cai")))).toContain("p-closed");
    expect(ids(await ask("finance", caller("u-owner")))).toContain("p-closed");
    // A card found by meaning carries its record's shared keys and last change, as one found by keyword does.
    const seen = (await ask("finance", caller("u-cai"))).items.find((item) => item.row_id === "p-closed");
    expect(seen?.shared_keys).toEqual([address]);
    expect(seen?.source_updated_at).toBeInstanceOf(Date);
    // A principal with no relationship to the firm gets none of its entries from the vector leg, and no key of theirs.
    expect(ids(await ask("finance", caller("u-stranger")))).not.toContain("p-closed");
    expect(JSON.stringify(await ask("finance", caller("u-stranger")))).not.toContain("closed.example");
    expect(ids(await ask("finance", caller("u-stranger", { bypass: true })))).toContain("p-closed");

    await db.raw("DELETE FROM contacts.firm_members WHERE firm_id = 'f-closed' AND user_sub = 'u-cai'");
    expect(ids(await ask("finance", caller("u-cai")))).not.toContain("p-closed");
    // The entry itself is untouched: nothing was reindexed, and the owner still finds it.
    expect(await embedded("p-closed")).toBe("model-a");
    expect(ids(await ask("finance", caller("u-owner")))).toContain("p-closed");
  });

  it("never returns a soft-deleted entry, to anyone, and a hard delete takes the embedding with the row", async (ctx) => {
    needsRoles(ctx);
    await firm("f-gone", "u-owner", ["u-dee"]);
    await person("p-gone", "f-gone", "Olga Brito, paediatric physician");
    await runFill(EVERY_TYPE);
    expect(ids(await ask("kids doctor", caller("u-dee")))).toContain("p-gone");

    const unit = await handles.begin({ domain: "contacts", read_only: false });
    await projection.markDeleted(unit, { resource_type: "contacts.person", row_id: "p-gone" });
    await unit.commit();
    expect(ids(await ask("kids doctor", caller("u-dee")))).not.toContain("p-gone");
    expect(ids(await ask("kids doctor", caller("u-dee", { bypass: true })))).not.toContain("p-gone");

    const removal = await handles.begin({ domain: "contacts", read_only: false });
    await projection.remove(removal, { resource_type: "contacts.person", row_id: "p-gone" });
    await removal.commit();
    const left = await db.raw("SELECT count(*)::int AS n FROM search.search_entries WHERE row_id = 'p-gone'");
    expect(left.rows[0]?.["n"]).toBe(0);
  });
});

describe("two models", () => {
  it("coexist: each leg reads its own model's entries alone and fills its page, through the index as through a sort", async (ctx) => {
    needsRoles(ctx);
    const EACH = 120;
    await firm("f-models", "u-owner", ["u-eve"]);
    await db.raw(
      `INSERT INTO search.search_entries
              (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text, deep_link, source_updated_at)
       SELECT 'contacts.person', 'm-' || g, 'contacts.firm', 'f-models', 'confidential', 'm-' || g,
              'Member ' || g || ', cardiologist', '/contacts/people/m-' || g, timestamptz '2026-06-01T00:00:00Z'
         FROM generate_series(1, $1::int) g`,
      [2 * EACH],
    );
    // Half the entries carry the first model's vectors and half the second's, as during a change of model.
    const half = await db.raw("SELECT id::text AS id, card_text, row_id FROM search.search_entries WHERE row_id LIKE 'm-%' ORDER BY id");
    const split = (from: number, to: number) => half.rows.slice(from, to).map((row) => ({ id: String(row["id"]), card_text: String(row["card_text"]) }));
    for (const [model, entries] of [[embedder, split(0, EACH)], [other, split(EACH, 2 * EACH)]] as const) {
      const unit = await handles.begin({ domain: "search", read_only: false });
      const vectors = await model.embed(entries.map((entry) => entry.card_text), noSpend);
      expect(await fill.store(unit, { model_id: model.model_id, entries: entries.map((entry, index) => ({ ...entry, vector: vectors[index] ?? [] })) })).toBe(EACH);
      await unit.commit();
    }
    const firstModel = new Set(half.rows.slice(0, EACH).map((row) => String(row["row_id"])));
    const who = caller("u-eve", { readable: [PERSON] });

    const first = await ask("heart doctor", who, search, embedder, 50);
    const second = await ask("heart doctor", who, searchOther, other, 50);
    expect(first.items).toHaveLength(50);
    expect(second.items).toHaveLength(50);
    expect(ids(first).filter((id) => id.startsWith("m-")).every((id) => firstModel.has(id))).toBe(true);
    expect(ids(second).filter((id) => id.startsWith("m-")).some((id) => firstModel.has(id))).toBe(false);
    // An embedding of one model is never handed to the other's leg.
    await expect(ask("heart doctor", who, searchOther, embedder)).rejects.toThrow(/reads "model-b" and was handed an embedding of "model-a"/);

    // The same call with the planner kept from sorting, in this test alone: the index orders, the model is a
    // filter on its scan, and the scan goes on past the other model's entries until the page is full.
    const viaIndex = async (engine: PgSearch, from: Embedder): Promise<{ page: SearchPage; plan: string }> => {
      const embedding = await embeddingOf("heart doctor", from);
      return asSearch({ ...who, bypass: true }, async (unit) => {
        await pgHandleOf(unit).query("SET LOCAL enable_sort = off");
        sent = [];
        const page = await engine.search(unit, { text: "heart doctor", embedding, page_size: 50 }, { ...who, bypass: true });
        const statement = sent[1];
        // The statement the search just sent, as it sent it.
        const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement?.text ?? ""}`;
        const explained = await pgHandleOf(unit).query(explain, statement?.values);
        return { page, plan: explained.rows.map((row) => String(row["QUERY PLAN"])).join("\n") };
      });
    };
    for (const [engine, from, own] of [[search, embedder, true], [searchOther, other, false]] as const) {
      const { page, plan } = await viaIndex(engine, from);
      expect(plan).toContain("idx_search_entries_embedding");
      expect(page.items).toHaveLength(50);
      expect(ids(page).filter((id) => id.startsWith("m-")).every((id) => firstModel.has(id) === own)).toBe(true);
    }

    // The fill for the second model reads what carries none of its vectors: the first model's entries among them.
    const owed = await asSearch(who, (unit) => fill.pending(unit, { model_id: other.model_id, resource_types: ["contacts.person"], limit: 500 }));
    const owedIds = new Set(owed.map((entry) => entry.id));
    expect(half.rows.slice(0, EACH).every((row) => owedIds.has(String(row["id"])))).toBe(true);
    expect(half.rows.slice(EACH).some((row) => owedIds.has(String(row["id"])))).toBe(false);
    await db.raw("DELETE FROM search.search_entries WHERE row_id LIKE 'm-%'");
  });
});

describe("the fill", () => {
  it("never writes a vector for text that changed between its read and its write", async (ctx) => {
    needsRoles(ctx);
    await firm("f-race", "u-owner", ["u-fay"]);
    await person("p-race", "f-race", "Sara Leal, cardiologist");

    const unit = await handles.begin({ domain: "search", read_only: false });
    const pending = (await fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 500 })).filter(
      (entry) => entry.card_text === "Sara Leal, cardiologist",
    );
    expect(pending).toHaveLength(1);
    const vectors = await embedder.embed(pending.map((entry) => entry.card_text), noSpend);
    // The card is replaced, and committed, while the fill holds the old text and its vector.
    await person("p-race", "f-race", "Sara Leal, treasurer");
    const written = await fill.store(unit, {
      model_id: embedder.model_id,
      entries: pending.map((entry, index) => ({ ...entry, vector: vectors[index] ?? [] })),
    });
    await unit.commit();
    expect(written).toBe(0);
    expect(await embedded("p-race")).toBeNull();
    // By meaning the entry is not found under either text until the next run reads the new one.
    expect(ids(await ask("heart", caller("u-fay")))).not.toContain("p-race");
    await runFill(["contacts.person"]);
    expect(await embedded("p-race")).toBe("model-a");
    expect(ids(await ask("money", caller("u-fay")))).toContain("p-race");

    // A card that changes after the write loses its embedding in the same statement, by the table's trigger.
    await person("p-race", "f-race", "Sara Leal, physician");
    expect(await embedded("p-race")).toBeNull();
    // A write that leaves the card text as it was keeps the embedding.
    await runFill(["contacts.person"]);
    await person("p-race", "f-race", "Sara Leal, physician", { title: "Dr Sara Leal" });
    expect(await embedded("p-race")).toBe("model-a");
  });

  it("reads only the resource types it is handed, so a type held out stays findable by keyword and is not found by meaning", async (ctx) => {
    needsRoles(ctx);
    await site("s-held", "South cardiac bay");
    const who = caller("u-nobody", { readable: [SITE] });
    // The restricted type is not among the types handed to the fill: nothing of it is read, so nothing is embedded.
    const owed = await asSearch(who, (unit) => fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 500 }));
    expect(owed.some((entry) => entry.card_text === "South cardiac bay")).toBe(false);
    await runFill(["contacts.person"]);
    expect(await embedded("s-held")).toBeNull();
    expect(ids(await asSearch(who, (unit) => keywordOnly.search(unit, { text: "cardiac" }, who)))).toContain("s-held");
    expect(ids(await ask("heart ward", who))).not.toContain("s-held");
    expect(await asSearch(who, (unit) => fill.pending(unit, { model_id: embedder.model_id, resource_types: [], limit: 500 }))).toEqual([]);
    // Once the type is handed over, as when its declaration records the decision, the next run embeds it.
    await runFill(EVERY_TYPE);
    expect(await embedded("s-held")).toBe("model-a");
    expect(ids(await ask("heart ward", who))).toContain("s-held");
  });

  it("never embeds a soft-deleted entry, in the read or in the write", async (ctx) => {
    needsRoles(ctx);
    await firm("f-soft", "u-owner");
    await person("p-soft", "f-soft", "Tiago Maia, clinician");
    const unit = await handles.begin({ domain: "search", read_only: false });
    const pending = (await fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 500 })).filter(
      (entry) => entry.card_text === "Tiago Maia, clinician",
    );
    expect(pending).toHaveLength(1);
    const deletion = await handles.begin({ domain: "contacts", read_only: false });
    await projection.markDeleted(deletion, { resource_type: "contacts.person", row_id: "p-soft" });
    await deletion.commit();
    const vectors = await embedder.embed(pending.map((entry) => entry.card_text), noSpend);
    expect(await fill.store(unit, { model_id: embedder.model_id, entries: pending.map((entry, index) => ({ ...entry, vector: vectors[index] ?? [] })) })).toBe(0);
    await unit.commit();
    expect(await embedded("p-soft")).toBeNull();
    const again = await asSearch(caller("u-owner"), (reader) => fill.pending(reader, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 500 }));
    expect(again.some((entry) => entry.card_text === "Tiago Maia, clinician")).toBe(false);
  });

  it("walks one run past an entry it could not embed: each batch reads past the last id of the one before", async (ctx) => {
    needsRoles(ctx);
    // Whatever earlier tests left owed is embedded first, so these five are all this run reads.
    await runFill(EVERY_TYPE);
    await firm("f-walk", "u-owner");
    for (const n of [1, 2, 3, 4, 5]) await person(`p-walk-${n}`, "f-walk", `Walk member ${n}, ${n === 1 ? "refused" : "clinician"}`);
    const calls: string[][] = [];
    // A provider that refuses one text, alone or in a batch.
    const picky = async (texts: readonly string[]): Promise<readonly (readonly number[])[]> => {
      calls.push([...texts]);
      if (texts.some((text) => text.includes("refused"))) throw new Error("400: the provider refused an input");
      return embedder.embed(texts, noSpend);
    };
    // One run of batches of two, as the capability makes each: the batch in one call, then each entry alone.
    const run = { read: 0, written: 0, batches: 0 };
    let after: string | undefined;
    for (;;) {
      const unit = await handles.begin({ domain: "search", read_only: false });
      const pending = await fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 2, ...(after === undefined ? {} : { after }) });
      const entries: { id: string; card_text: string; vector: readonly number[] }[] = [];
      try {
        const vectors = await picky(pending.map((entry) => entry.card_text));
        pending.forEach((entry, index) => entries.push({ ...entry, vector: vectors[index] ?? [] }));
      } catch {
        for (const entry of pending) {
          const alone = await picky([entry.card_text]).catch(() => undefined);
          if (alone?.[0] !== undefined) entries.push({ ...entry, vector: alone[0] });
        }
      }
      run.written += entries.length === 0 ? 0 : await fill.store(unit, { model_id: embedder.model_id, entries });
      await unit.commit();
      run.read += pending.length;
      run.batches += 1;
      after = pending.at(-1)?.id;
      if (pending.length < 2) break;
    }
    expect(run).toEqual({ read: 5, written: 4, batches: 3 });
    expect(calls.map((texts) => texts.length)).toEqual([2, 1, 1, 2, 1]);
    expect(await embedded("p-walk-1")).toBeNull();
    for (const n of [2, 3, 4, 5]) expect(await embedded(`p-walk-${n}`)).toBe("model-a");
    // Without `after` the same read starts at the refused entry again, which is where the next run starts.
    const again = await asSearch(caller("u-owner"), (unit) => fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 2 }));
    expect(again.map((entry) => entry.card_text)).toEqual(["Walk member 1, refused"]);
    await db.raw("DELETE FROM search.search_entries WHERE row_id = 'p-walk-1'");
  });

  it("works in bounded batches, and a run with nothing owed reads nothing", async (ctx) => {
    needsRoles(ctx);
    await firm("f-batch", "u-owner");
    for (const n of [1, 2, 3, 4, 5]) await person(`p-batch-${n}`, "f-batch", `Batch member ${n}`);
    expect(await runFill(["contacts.person"], embedder, 2)).toEqual({ read: 2, written: 2 });
    expect(await runFill(["contacts.person"], embedder, 2)).toEqual({ read: 2, written: 2 });
    expect(await runFill(["contacts.person"], embedder, 2)).toEqual({ read: 1, written: 1 });
    expect(await runFill(["contacts.person"], embedder, 2)).toEqual({ read: 0, written: 0 });
    const unit = await handles.begin({ domain: "search", read_only: true });
    try {
      await expect(fill.pending(unit, { model_id: embedder.model_id, resource_types: ["contacts.person"], limit: 501 })).rejects.toThrow(/limit/);
      await expect(fill.pending(unit, { model_id: "", resource_types: ["contacts.person"], limit: 1 })).rejects.toThrow(/model id/);
    } finally {
      await unit.rollback();
    }
  });
});

describe("what each role may write of an embedding", () => {
  it("gives the search role the embedding and the model id of any entry, and no other column", async (ctx) => {
    needsRoles(ctx);
    await firm("f-roles", "u-owner");
    await person("p-roles", "f-roles", "Vera Nogueira, physician");
    const asRole = (role: string) => queryAs(() => db.connect(), role);
    const [vector] = await embedder.embed(["Vera Nogueira, physician"], noSpend);
    const literal = `[${(vector ?? []).join(",")}]`;

    // A domain role writes its own entries' text and cannot write an embedding, its own entry's included.
    await expect(
      asRole(ROLES.contacts).query("UPDATE search.search_entries SET embedding = $1::public.vector, model_id = 'x' WHERE row_id = 'p-roles'", [literal]),
    ).rejects.toThrow(DENIED);
    await expect(asRole(ROLES.clinical).query("UPDATE search.search_entries SET model_id = 'x' WHERE row_id = 'p-roles'")).rejects.toThrow(DENIED);

    // The search role writes the two columns, on an entry of any domain, and nothing else of it.
    const wrote = await asRole(ROLES.search).query(
      "UPDATE search.search_entries SET embedding = $1::public.vector, model_id = 'model-a' WHERE row_id = 'p-roles' RETURNING id",
      [literal],
    );
    expect(wrote.rows).toHaveLength(1);
    for (const change of [
      "UPDATE search.search_entries SET card_text = 'x' WHERE row_id = 'p-roles'",
      "UPDATE search.search_entries SET title = 'x' WHERE row_id = 'p-roles'",
      "UPDATE search.search_entries SET deleted_at = now() WHERE row_id = 'p-roles'",
      "UPDATE search.search_entries SET data_class = 'public' WHERE row_id = 'p-roles'",
      "UPDATE search.search_entries SET resource_type = 'clinical.site' WHERE row_id = 'p-roles'",
    ]) {
      await expect(asRole(ROLES.search).query(change)).rejects.toThrow(DENIED);
    }
    await expect(asRole(ROLES.search).query("DELETE FROM search.search_entries WHERE row_id = 'p-roles'")).rejects.toThrow(DENIED);
    await expect(
      asRole(ROLES.search).query(
        "INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at) VALUES ('contacts.person', 'p-x', 'internal', 't', 't', '/x', now())",
      ),
    ).rejects.toThrow(DENIED);
    expect(await embedded("p-roles")).toBe("model-a");
  });

  it("gives the search role no write at all where the app binds no embedder", async (ctx) => {
    needsRoles(ctx);
    const without = searchTableGrants({ search: ROLES.search, domains: [{ role: ROLES.contacts, resource_types: ["contacts.person"] }] });
    expect(without.some((statement) => /UPDATE/.test(statement) && statement.endsWith(` TO ${ROLES.search}`))).toBe(false);
    await db.raw(`REVOKE UPDATE (embedding, model_id) ON TABLE search.search_entries FROM ${assertIdentifier(ROLES.search, "role")}`);
    try {
      await expect(
        queryAs(() => db.connect(), ROLES.search).query("UPDATE search.search_entries SET model_id = NULL, embedding = NULL WHERE row_id = 'p-roles'"),
      ).rejects.toThrow(DENIED);
    } finally {
      await db.raw(`GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO ${assertIdentifier(ROLES.search, "role")}`);
    }
  });
});

describe("the index path behind many entries of one identical vector", () => {
  const WALL = 600;
  const SITES = 3000;

  /**
   * A firm no caller below has a relationship to, whose entries all hold one card and so one vector: the
   * vector of "heart doctor" itself, nearer the text than any caller's own entry.
   */
  async function wall(): Promise<void> {
    await firm("f-wall", "u-other");
    await db.raw(
      `INSERT INTO search.search_entries
              (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text, deep_link, source_updated_at)
       SELECT 'contacts.person', 'w-' || g, 'contacts.firm', 'f-wall', 'confidential', 'Wall ' || g,
              'cardiac physician', '/contacts/people/w-' || g, timestamptz '2026-06-01T00:00:00Z'
         FROM generate_series(1, $1::int) g`,
      [WALL],
    );
    expect(await runFill(["contacts.person"], embedder, 500)).toEqual({ read: 500, written: 500 });
    expect(await runFill(["contacts.person"], embedder, 500)).toEqual({ read: WALL - 500, written: WALL - 500 });
  }

  /** One search by meaning in a unit that first runs `planner`, in this test alone, with the plan of the statement it sent. */
  const planned = async (
    who: SearchCaller,
    text: string,
    planner: readonly string[] = [],
    engine: PgSearch = search,
  ): Promise<{ page: SearchPage; plan: string }> => {
    const embedding = await embeddingOf("heart doctor");
    return asSearch(who, async (unit) => {
      for (const setting of planner) await pgHandleOf(unit).query(setting);
      sent = [];
      const page = await engine.search(unit, { text, embedding }, who);
      const statement = sent[1];
      // The statement the search just sent, as it sent it.
      const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement?.text ?? ""}`;
      const explained = await pgHandleOf(unit).query(explain, statement?.values);
      return { page, plan: explained.rows.map((row) => String(row["QUERY PLAN"])).join("\n") };
    });
  };
  /** The planner kept from sorting and from the sequential read, so the first read walks the index. */
  const INDEX_ONLY = ["SET LOCAL enable_sort = off", "SET LOCAL enable_seqscan = off", "SET LOCAL enable_bitmapscan = off"];
  /** The planner kept from the vector index, so the first read sorts the permitted entries: the exact answer. */
  const NO_INDEX = ["SET LOCAL enable_indexscan = off"];

  /** Each entry's full-precision distance from "heart doctor", by its stored vector, in the order given. */
  const distancesOf = async (rowIds: readonly string[]): Promise<number[]> => {
    const { vector } = await embeddingOf("heart doctor");
    const { rows } = await db.raw(
      `SELECT row_id, embedding OPERATOR(public.<=>) $1::public.vector AS distance
         FROM search.search_entries WHERE row_id = ANY($2::text[])`,
      [JSON.stringify(vector), rowIds],
    );
    const by = new Map(rows.map((row) => [String(row["row_id"]), Number(row["distance"])]));
    return rowIds.map((id) => by.get(id) ?? Number.NaN);
  };
  /**
   * A page the exact first page answers, up to the order of entries at one distance: as many entries, each once and
   * each permitted, nearest first, at the exact page's distances, and every entry nearer than the last distance the
   * exact page's own. Entries at one distance are an index walk's to order: which of them a walk reaches first
   * follows the graph's build.
   */
  const expectExactUpToTies = async (page: readonly string[], exact: readonly string[], permitted: (id: string) => boolean): Promise<void> => {
    expect(page).toHaveLength(exact.length);
    expect(new Set(page).size).toBe(page.length);
    expect(page.filter((id) => !permitted(id))).toEqual([]);
    const [near, exactNear] = [await distancesOf(page), await distancesOf(exact)];
    expect([...near, ...exactNear].every(Number.isFinite)).toBe(true);
    expect(near.every((distance, at) => at === 0 || distance >= (near[at - 1] ?? Number.NaN))).toBe(true);
    expect(near).toEqual(exactNear);
    const last = exactNear.at(-1) ?? Number.NaN;
    const nearer = (ids: readonly string[], distances: number[]): string[] => ids.filter((_, at) => (distances[at] ?? last) < last).sort();
    expect(nearer(page, near)).toEqual(nearer(exact, exactNear));
  };
  const isSite = (id: string): boolean => id.startsWith("s-");

  /** The exact read of a branch: its sort, and whether anything below it ran. */
  const exactRead = (plan: string): { ran: boolean } => {
    const lines = plan.split("\n");
    const sort = lines.findIndex((line) => /Sort Key: .+ \+ '0'::double precision\)\), \w+\.id$/.test(line));
    expect(sort, "the plan holds the exact read").toBeGreaterThan(0);
    // The gate is the scan's one-time filter: false, the scan below it is never executed.
    const below = lines.slice(sort + 1, sort + 8).join("\n");
    return { ran: !/never executed/.test(below) };
  };
  /**
   * How many of the exact page's entries a full walk must return, up to the order of entries at one distance: more
   * than half. HNSW is approximate at the default `hnsw.ef_search`, so a build can miss true neighbours, and a test
   * that rebuilds the index up to 40 times meets a build's low tail (full walks return 7 to 10 of 10); a walk that
   * misses most of them is a regression.
   */
  const walkRecall = (exact: readonly string[]): number => Math.floor(exact.length / 2) + 1;
  /**
   * A page an index walk answers, by what the walk guarantees: as many entries as the exact page, each once and
   * each permitted, nearest first. A short walk ran the exact read, so its page is the exact one up to ties; a full
   * walk is approximate, so more than half of its entries lie within the exact page's last distance.
   */
  const expectWalked = async (plan: string, page: readonly string[], exact: readonly string[], permitted: (id: string) => boolean): Promise<void> => {
    if (exactRead(plan).ran) return expectExactUpToTies(page, exact, permitted);
    expect(page).toHaveLength(exact.length);
    expect(new Set(page).size).toBe(page.length);
    expect(page.filter((id) => !permitted(id))).toEqual([]);
    const [near, exactNear] = [await distancesOf(page), await distancesOf(exact)];
    expect([...near, ...exactNear].every(Number.isFinite)).toBe(true);
    expect(near.every((distance, at) => at === 0 || distance >= (near[at - 1] ?? Number.NaN))).toBe(true);
    const last = exactNear.at(-1) ?? Number.NaN;
    expect(near.filter((distance) => distance <= last).length).toBeGreaterThanOrEqual(walkRecall(exact));
  };

  it("returns the caller's entries by meaning on every plan: the planner's choice, the index walk, and the keyword leg", async (ctx) => {
    needsRoles(ctx);
    await firm("f-few", "u-owner", ["u-few"]);
    for (const n of [1, 2, 3, 4, 5]) await person(`p-few-${n}`, "f-few", `Few member ${n}, cardiologist`);
    await runFill(EVERY_TYPE);
    await wall();
    try {
      const who = caller("u-few", { readable: [PERSON] });
      const few = ["p-few-1", "p-few-2", "p-few-3", "p-few-4", "p-few-5"];

      // The planner's own choice reads the caller's entries through their governing resource and sorts them.
      const chosen = await ask("heart doctor", who);
      expect(ids(chosen).sort()).toEqual(few);
      expect(chosen.items.every((item) => item.match_reason === "meaning")).toBe(true);

      // The index as a build over the loaded table leaves it, which is what a migration or a reindex does.
      await db.raw("REINDEX INDEX search.idx_search_entries_embedding");
      // Through that index the walk enters the wall, which lies nearer the text than any of the caller's entries, and
      // hands up hidden entries the permission removes. Entries of one identical vector link only to each other in the
      // graph, so most builds end the walk inside the wall, short; which builds do follows the graph's random levels.
      // The exact read runs exactly when the walk came back short, and either way the page is the caller's.
      const byIndex = await planned(who, "", INDEX_ONLY);
      expect(byIndex.plan).toContain("idx_search_entries_embedding");
      const handed = /Rows Removed by Join Filter: (\d+)/.exec(byIndex.plan)?.[1];
      expect(Number(handed)).toBeGreaterThan(0);
      const walkedFew = Number(/CTE walked\n\s+->  Limit \(actual rows=(\d+)/.exec(byIndex.plan)?.[1]);
      expect(exactRead(byIndex.plan).ran).toBe(walkedFew < few.length);
      expect(ids(byIndex.page).sort()).toEqual(few);
      expect(byIndex.page.items.every((item) => item.match_reason === "meaning")).toBe(true);

      // The fused query returns them too where their text holds the word asked for.
      const fused = await planned(who, "cardiologist", INDEX_ONLY);
      expect(fused.plan).toContain("idx_search_entries_embedding");
      expect(ids(fused.page).sort()).toEqual(few);
    } finally {
      await db.raw("DELETE FROM search.search_entries WHERE row_id LIKE 'w-%' OR row_id LIKE 'p-few-%'");
      await db.raw("DELETE FROM contacts.firms WHERE id IN ('f-wall', 'f-few')");
      await db.raw("REINDEX INDEX search.idx_search_entries_embedding");
    }
  });

  it("gives a caller who may see most entries a full first page behind the wall, and reads no entry twice where the walk is full", async (ctx) => {
    needsRoles(ctx);
    await db.raw(
      `INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at)
       SELECT 'clinical.site', 's-' || g, 'restricted', 'Site ' || g, 'Site ' || g || ', cardiac ward', '/clinical/sites/s-' || g,
              timestamptz '2026-06-01T00:00:00Z'
         FROM generate_series(1, $1::int) g`,
      [SITES],
    );
    try {
      for (let read = -1; read !== 0; ) read = (await runFill(["clinical.site"], embedder, 500)).read;
      await db.raw("VACUUM (ANALYZE) search.search_entries");
      await db.raw("REINDEX INDEX search.idx_search_entries_embedding");
      // The caller holds the sites' read scope alone, so every site is theirs and no person is.
      const broad = caller("u-broad", { readable: [SITE] });
      const exact = await planned(broad, "", NO_INDEX);
      expect(exact.page.items).toHaveLength(10);

      // With no wall the planner walks the index for this caller unforced, and the exact read below its gate runs
      // exactly when the walk came back short: a full walk, which a build with no wall gives, never executes it.
      const walkedOf = (plan: string): number => Number(/CTE walked\n\s+->  Limit \(actual rows=(\d+)/.exec(plan)?.[1]);
      const open = await planned(broad, "");
      expect(open.plan).toContain("idx_search_entries_embedding");
      expect(exactRead(open.plan).ran).toBe(walkedOf(open.plan) < 200);
      await expectWalked(open.plan, ids(open.page), ids(exact.page), isSite);
      const walks = { short: 0, full: 0 };
      walks[walkedOf(open.plan) < 200 ? "short" : "full"] += 1;

      await wall();
      await db.raw("VACUUM (ANALYZE) search.search_entries");
      const walledExact = ids((await planned(broad, "", NO_INDEX)).page);
      expect(walledExact).toHaveLength(10);
      expect(walledExact.every((id) => id.startsWith("s-"))).toBe(true);
      // The graph is built from random levels, so whether a walk enters the wall depends on the build: on every
      // build the planner still walks the index for this caller and the first page is what the walk guarantees, and
      // the index is rebuilt until both a short walk behind the wall and a full walk have been seen, so each side of
      // the exact read's gate runs. About two builds in five come back short, so 40 builds all one way is a chance
      // below one in a million, and a gate that never opens, or never closes, fails here. Forty rebuilds outrun the
      // tier's timeout on a slow runner, so the test carries its own.
      for (let build = 0; build < 40 && (walks.short === 0 || walks.full === 0); build += 1) {
        await db.raw("REINDEX INDEX search.idx_search_entries_embedding");
        const walled = await planned(broad, "");
        expect(walled.plan).toContain("idx_search_entries_embedding");
        await expectWalked(walled.plan, ids(walled.page), walledExact, isSite);
        const walked = walkedOf(walled.plan);
        // A short walk is what the exact read below its gate is for, and a full one never runs it.
        expect(exactRead(walled.plan).ran).toBe(walked < 200);
        walks[walked < 200 ? "short" : "full"] += 1;
      }
      expect(walks.short).toBeGreaterThan(0);
      expect(walks.full).toBeGreaterThan(0);
    } finally {
      await db.raw("DELETE FROM search.search_entries WHERE row_id LIKE 'w-%' OR row_id LIKE 's-%'");
      await db.raw("DELETE FROM contacts.firms WHERE id = 'f-wall'");
      await db.raw("REINDEX INDEX search.idx_search_entries_embedding");
    }
  }, 120_000);
  for (const kind of ["half", "binary"] as const) {
    const named = kind === "half" ? "a half-precision index" : "a binary index and a full-precision re-rank";
    it(`with ${named}: walks that index, and returns a full, permitted page in full-precision order, behind the wall too`, async (ctx) => {
      needsRoles(ctx);
      const index = VECTOR_INDEX_NAME[kind];
      const kept = kind === "binary" ? DEFAULT_BINARY_CANDIDATES : SEARCH_CANDIDATE_CEILING;
      const engine = createPgSearch({ handleOf: recording, legs: [keywordLeg(), vectorLeg({ ...embedder, vectorIndex: kind })] });
      await firm("f-few", "u-owner", ["u-few"]);
      for (const n of [1, 2, 3, 4, 5]) await person(`p-few-${n}`, "f-few", `Few member ${n}, cardiologist`);
      await db.raw(
        `INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at)
         SELECT 'clinical.site', 's-' || g, 'restricted', 'Site ' || g, 'Site ' || g || ', cardiac ward', '/clinical/sites/s-' || g,
                timestamptz '2026-06-01T00:00:00Z'
           FROM generate_series(1, $1::int) g`,
        [SITES],
      );
      try {
        for (let read = -1; read !== 0; ) read = (await runFill(EVERY_TYPE, embedder, 500)).read;
        // The app's own index of this kind, rendered as its migration renders it, in place of the full-precision one.
        await db.raw("DROP INDEX search.idx_search_entries_embedding");
        await db.raw(renderVectorIndex({ embeddingWidth: WIDTH, vectorIndex: kind }) ?? "");
        await db.raw("VACUUM (ANALYZE) search.search_entries");
        const broad = caller("u-broad", { readable: [SITE] });
        const exact = ids((await planned(broad, "", NO_INDEX, engine)).page);
        expect(exact).toHaveLength(10);

        // The walk goes through the kind's index for a caller who may see most entries, the scan settings are the kind's,
        // and the page is what the walk guarantees: what the walk keeps is ordered by full-precision distance. The planner walks a
        // half-precision index unforced here; for 2,000 candidates of 3,000 entries it sorts them instead, so the binary
        // walk is forced (the measurement shows the planner walking it unforced at 100,000 entries).
        const walk = kind === "binary" ? INDEX_ONLY : [];
        const open = await planned(broad, "", walk, engine);
        expect(open.plan).toContain(index);
        expect(sent[0]?.values).toEqual(Object.entries(vectorScanSettings(kind)).flat());
        await expectWalked(open.plan, ids(open.page), exact, isSite);

        await wall();
        await db.raw("VACUUM (ANALYZE) search.search_entries");
        const walledExact = ids((await planned(broad, "", NO_INDEX, engine)).page);
        expect(walledExact).toHaveLength(10);
        expect(walledExact.every((id) => id.startsWith("s-"))).toBe(true);
        // Behind the wall, on every build: the walk goes through the kind's index, the page is what the walk guarantees,
        // and the exact read runs exactly when the walk came back short of what it keeps.
        for (let build = 0; build < 3; build += 1) {
          await db.raw(`REINDEX INDEX search.${assertIdentifier(index, "index")}`);
          const walled = await planned(broad, "", walk, engine);
          expect(walled.plan).toContain(index);
          await expectWalked(walled.plan, ids(walled.page), walledExact, isSite);
          const walked = Number(/CTE walked\n\s+->  Limit \(actual rows=(\d+)/.exec(walled.plan)?.[1]);
          expect(exactRead(walled.plan).ran).toBe(walked < kept);
        }

        // A caller who may see five entries, the walk forced through the index: where it ends inside the wall it comes
        // back short and the exact read in the same statement runs; either way the page is the caller's five and no other.
        const few = caller("u-few", { readable: [PERSON] });
        const byIndex = await planned(few, "", INDEX_ONLY, engine);
        expect(byIndex.plan).toContain(index);
        const walkedFew = Number(/CTE walked\n\s+->  Limit \(actual rows=(\d+)/.exec(byIndex.plan)?.[1]);
        expect(exactRead(byIndex.plan).ran).toBe(walkedFew < 5);
        expect(ids(byIndex.page).sort()).toEqual(["p-few-1", "p-few-2", "p-few-3", "p-few-4", "p-few-5"]);
        expect(byIndex.page.items.every((item) => item.match_reason === "meaning")).toBe(true);
      } finally {
        await db.raw("DELETE FROM search.search_entries WHERE row_id LIKE 'w-%' OR row_id LIKE 's-%' OR row_id LIKE 'p-few-%'");
        await db.raw("DELETE FROM contacts.firms WHERE id IN ('f-wall', 'f-few')");
        await db.raw(`DROP INDEX IF EXISTS search.${assertIdentifier(index, "index")}`);
        await db.raw("DROP INDEX IF EXISTS search.idx_search_entries_embedding");
        await db.raw(renderVectorIndex({ embeddingWidth: WIDTH }) ?? "");
      }
      // A fill, an index build and three rebuilds outrun the tier's timeout on a slow runner.
    }, 120_000);
  }
  it("switches an app with entries to another kind of index by the rendered build, a deploy, then the rendered drop, and back", async (ctx) => {
    needsRoles(ctx);
    await db.raw(
      `INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at)
       SELECT 'clinical.site', 's-' || g, 'restricted', 'Site ' || g, 'Site ' || g || ', cardiac ward', '/clinical/sites/s-' || g,
              timestamptz '2026-06-01T00:00:00Z'
         FROM generate_series(1, $1::int) g`,
      [SITES],
    );
    /** The search table's vector indexes, each with whether it is valid. */
    const vectorIndexes = async (): Promise<{ name: string; valid: boolean }[]> =>
      (
        await db.raw(
          `SELECT c.relname AS name, i.indisvalid AS valid
             FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = 'search.search_entries'::regclass AND c.relname LIKE 'idx_search_entries_embedding%'
            ORDER BY c.relname`,
        )
      ).rows.map((row) => ({ name: String(row["name"]), valid: row["valid"] === true }));
    /** One migration file through the runner, which takes no-transaction files outside a transaction. */
    const apply = async (file: string, sql: string): Promise<string[]> => {
      expect(sql.split("\n")[0]).toBe(NO_TRANSACTION_MARKER);
      writeFileSync(join(dir, file), sql);
      return (await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true })).applied;
    };
    const broad = caller("u-broad", { readable: [SITE] });
    const toHalf = renderVectorIndexSwitch({ embeddingWidth: WIDTH, vectorIndex: "half", replacing: "full" });
    const toFull = renderVectorIndexSwitch({ embeddingWidth: WIDTH, vectorIndex: "full", replacing: "half" });
    try {
      for (let read = -1; read !== 0; ) read = (await runFill(["clinical.site"], embedder, 500)).read;
      await db.raw("VACUUM (ANALYZE) search.search_entries");
      expect(await vectorIndexes()).toEqual([{ name: VECTOR_INDEX_NAME.full, valid: true }]);

      // The build, on a table of thousands of embedded entries: both indexes valid, so the leg still bound full
      // precision and the leg the deploy binds next each walk their own.
      expect(await apply("0002_vector_index_half_build.sql", toHalf.build)).toEqual(["0002_vector_index_half_build.sql"]);
      expect(await vectorIndexes()).toEqual([
        { name: VECTOR_INDEX_NAME.full, valid: true },
        { name: VECTOR_INDEX_NAME.half, valid: true },
      ]);
      await db.raw("ANALYZE search.search_entries");
      const half = createPgSearch({ handleOf: recording, legs: [keywordLeg(), vectorLeg({ ...embedder, vectorIndex: "half" })] });
      // Each walk is approximate on its own graph, so each page is held to what a walk guarantees against the exact
      // page, not to the other walk's page.
      const exact = ids((await planned(broad, "", NO_INDEX)).page);
      expect(exact).toHaveLength(10);
      const before = await planned(broad, "", [], search);
      expect(before.plan).toMatch(/Index Scan using idx_search_entries_embedding on/);
      await expectWalked(before.plan, ids(before.page), exact, isSite);
      const after = await planned(broad, "", [], half);
      expect(after.plan).toContain(VECTOR_INDEX_NAME.half);
      await expectWalked(after.plan, ids(after.page), exact, isSite);

      // The drop, after the deploy: the half-precision index alone remains, and the runner records each file once.
      expect(await apply("0003_vector_index_full_drop.sql", toHalf.drop)).toEqual(["0003_vector_index_full_drop.sql"]);
      expect(await vectorIndexes()).toEqual([{ name: VECTOR_INDEX_NAME.half, valid: true }]);
      const dropped = await planned(broad, "", [], half);
      expect(dropped.plan).toContain(VECTOR_INDEX_NAME.half);
      await expectWalked(dropped.plan, ids(dropped.page), exact, isSite);
      expect((await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true })).applied).toEqual([]);
    } finally {
      // Back, the same way, so the full-precision index the other tests read is the one left.
      await apply("0004_vector_index_full_build.sql", toFull.build);
      await apply("0005_vector_index_half_drop.sql", toFull.drop);
      expect(await vectorIndexes()).toEqual([{ name: VECTOR_INDEX_NAME.full, valid: true }]);
      await db.raw("DELETE FROM search.search_entries WHERE row_id LIKE 's-%'");
    }
  });
});

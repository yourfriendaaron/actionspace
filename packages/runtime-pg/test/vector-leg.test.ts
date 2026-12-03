/**
 * The vector leg and the embedding fill, their pure side: the statement the
 * leg sends and when it sends none, what both refuse before a statement, and
 * that every value is bound.
 */
import { describe, expect, it } from "vitest";
import { Registry, defineSearch, searchResourceType } from "@yourfriendaaron/capability";
import type { Embedder, RankingLeg, SearchEmbedding, UnitOfWork } from "@yourfriendaaron/capability";
import {
  createPgEmbeddingFill,
  createPgSearch,
  DEFAULT_BINARY_CANDIDATES,
  DEFAULT_RANK_CONSTANT,
  DEFAULT_RECENCY_HALF_LIFE_DAYS,
  DEFAULT_VECTOR_LEG_WEIGHT,
  keywordLeg,
  MAX_BINARY_CANDIDATES,
  SEARCH_CANDIDATE_CEILING,
  SEARCH_TABLES,
  VECTOR_SCAN_SETTINGS,
  vectorLeg,
  vectorScanSettings,
} from "../src/index.js";
import type { SearchCaller, SearchReadableType, SearchRelationship } from "../src/index.js";

const MEMBERS: SearchRelationship = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
const PERSON: SearchReadableType = {
  resource_type: "contacts.person",
  visibility: { resource: "contacts.firm", relationships: [MEMBERS] },
};
const SITE: SearchReadableType = { resource_type: "clinical.site" };
const MODEL = { model_id: "model-a", width: 3 };
const EMBEDDING: SearchEmbedding = { model_id: "model-a", vector: [0.25, -1, 0] };

const sent: { text: string; values: readonly unknown[] }[] = [];
const handleOf = () => ({
  query: async (text: string, values?: readonly unknown[]) => {
    sent.push({ text, values: values ?? [] });
    return { rows: [] };
  },
});
const search = createPgSearch({ handleOf, legs: [keywordLeg(), vectorLeg(MODEL)] });
const unit = {} as UnitOfWork;
const caller = (over: Partial<SearchCaller> = {}): SearchCaller => ({ effective_sub: "u-1", bypass: false, readable: [PERSON, SITE], ...over });
const flat = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ");
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\$]/g, "\\$&");

describe("the vector leg", () => {
  it("names itself, its reason, the model it reads and the weight it fuses at", () => {
    const leg = vectorLeg(MODEL);
    expect(leg).toMatchObject({ name: "vector", reasons: ["meaning"], embedding: MODEL, weight: DEFAULT_VECTOR_LEG_WEIGHT });
    expect(DEFAULT_VECTOR_LEG_WEIGHT).toBe(0.05);
    expect(DEFAULT_RANK_CONSTANT).toBe(0);
    expect(DEFAULT_RECENCY_HALF_LIFE_DAYS).toBe(1825);
    expect(vectorLeg({ ...MODEL, weight: 2 }).weight).toBe(2);
    // An embedder is what it is bound to: its model id, width and distance are the leg's.
    const embedder: Embedder = { model_id: "model-b", width: 8, distance: "l2", embed: async () => [] };
    expect(vectorLeg(embedder).embedding).toEqual({ model_id: "model-b", width: 8 });
  });

  it("ranks nothing on a call that carries no embedding, so the statement is the keyword leg's alone and no setting is written", async () => {
    sent.length = 0;
    await search.search(unit, { text: "ada" }, caller());
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toMatch(/\.embedding|public\.vector|model_id|set_config/);
    // With no text and no embedding there is nothing to rank at all.
    sent.length = 0;
    expect(await search.search(unit, { text: "  " }, caller())).toEqual({ items: [], page: 1, page_size: 10, more: false });
    expect(sent).toEqual([]);
  });

  it("is not asked on a typing-ahead call, whatever embedding it carries: one statement, the keyword leg's, and no setting written", async () => {
    sent.length = 0;
    await search.search(unit, { text: "ada lov", embedding: EMBEDDING, typing_ahead: true }, caller());
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toMatch(/\.embedding|public\.vector|model_id|set_config|hnsw/);
    expect(sent[0]?.text).not.toContain("leg_1");
    expect(sent[0]?.values).toContain("'ada' & 'lov':*");
    // An embedding of another model raises on any other call, and is never read on this one.
    await search.search(unit, { text: "ada lov", embedding: { model_id: "model-b", vector: [1, 2, 3] }, typing_ahead: true }, caller());
    expect(sent).toHaveLength(2);
  });

  it("writes its three settings for the transaction, then orders each permitted branch by distance alone inside its limit", async () => {
    sent.length = 0;
    await search.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      text: "SELECT set_config($1::text, $2::text, true), set_config($3::text, $4::text, true), set_config($5::text, $6::text, true)",
      values: ["hnsw.iterative_scan", "relaxed_order", "hnsw.max_scan_tuples", "100000", "hnsw.scan_mem_multiplier", "8"],
    });
    expect(VECTOR_SCAN_SETTINGS).toEqual({ "hnsw.iterative_scan": "relaxed_order", "hnsw.max_scan_tuples": "100000", "hnsw.scan_mem_multiplier": "8" });

    const statement = flat(sent[1]?.text);
    const values = sent[1]?.values ?? [];
    // The vector is bound once, as text, and cast in the statement; the model id is bound beside it.
    expect(values).toEqual(expect.arrayContaining(["[0.25,-1,0]", "model-a", DEFAULT_VECTOR_LEG_WEIGHT, 1, DEFAULT_RANK_CONSTANT]));
    const placeholder = `$${values.indexOf("[0.25,-1,0]") + 1}`;
    const distance = `e.embedding OPERATOR(public.<=>) ${placeholder}::public.vector`;
    // Each branch returns the distance from its walk and its exact read, and orders its exact read by it; the
    // walk orders by the column that holds it.
    expect(statement.split(distance)).toHaveLength(7);
    // One nearest-first read per branch of the permission: the open type, and the type under visibility.
    const branches = statement.match(
      /\(WITH walked AS MATERIALIZED \( SELECT e\.id, e\.resource_type, e\.row_id, e\.source_updated_at, e\.chunk, e\.embedding OPERATOR\(public\.<=>\) \$\d+::public\.vector AS distance, 'meaning' AS reason FROM search\.search_entries_read e WHERE e\.deleted_at IS NULL AND \(e\.embedding IS NOT NULL AND e\.model_id = \$\d+::text\) AND .+? ORDER BY distance LIMIT 200 \) SELECT \* FROM walked UNION ALL/g,
    );
    expect(branches).toHaveLength(2);
    expect(branches?.[0]).toContain("AND e.resource_type = ANY(");
    expect(branches?.[1]).toContain("AND e.governing_resource_id IN (SELECT r.firm_id::text FROM contacts.firm_members r WHERE r.user_sub =");
    // Nothing else is in the order the limit cuts, and the outer order puts a relaxed scan's page in order.
    expect(statement).not.toMatch(/ORDER BY e\.embedding OPERATOR\(public\.<=>\) \$\d+::public\.vector,/);
    expect(statement).toContain(`) u ORDER BY u.distance, u.id LIMIT ${SEARCH_CANDIDATE_CEILING}`);
    expect(statement).toContain("SELECT DISTINCT ON (n.resource_type, n.row_id) n.*");
    expect(statement).toContain("rank() OVER (ORDER BY s.distance) AS position");
    expect(statement).not.toMatch(/enable_|SET LOCAL|search\.search_entries(?!_read)/);
    // The keyword leg is as it is with no vector leg beside it.
    expect(statement).toContain("rank() OVER (ORDER BY t.tier DESC, t.score DESC) AS position");
  });

  it("reads a branch exactly only when its walk came back short, so a call whose walk is full reads no entry twice", async () => {
    sent.length = 0;
    await search.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    const statement = flat(sent[1]?.text);
    const placeholder = `$${(sent[1]?.values ?? []).indexOf("[0.25,-1,0]") + 1}`;
    const distance = `e.embedding OPERATOR(public.<=>) ${placeholder}::public.vector`;
    // Per branch: the walk, then the exact read of the same permitted entries, gated on the walk alone.
    const reads = statement.split("(WITH walked AS MATERIALIZED (").slice(1);
    expect(reads).toHaveLength(2);
    for (const read of reads) {
      const [walk, exact] = read.split(" SELECT * FROM walked UNION ALL ");
      const permission = /WHERE (e\.deleted_at IS NULL AND .+?) ORDER BY/.exec(walk ?? "")?.[1];
      expect(permission).toBeDefined();
      expect(exact).toContain(`FROM search.search_entries_read e WHERE ${permission ?? ""}`);
      // The gate: fewer than the limit walked, and fewer than the branch admits, counted up to the limit. Each
      // count is a subquery of no outer column, run once; with the walk full the first is false and the exact
      // read below it is never executed.
      expect(exact).toContain(
        `AND (SELECT count(*) FROM walked) < ${SEARCH_CANDIDATE_CEILING} AND (SELECT count(*) FROM walked) < ` +
          `(SELECT count(*) FROM (SELECT FROM search.search_entries_read e WHERE ${permission ?? ""} LIMIT ${SEARCH_CANDIDATE_CEILING}) a)`,
      );
      // It reads nothing the walk holds, and orders by an expression no index serves.
      expect(exact).toContain(`AND e.id NOT IN (SELECT w.id FROM walked w) ORDER BY (${distance}) + 0, e.id LIMIT ${SEARCH_CANDIDATE_CEILING})`);
    }
  });

  it("sends the same statement for the same call, and drops what lies past the furthest distance after the limit", async () => {
    sent.length = 0;
    await search.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    await search.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    expect(sent[1]).toEqual(sent[3]);

    const bounded = createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, maxDistance: 0.4, distance: "l2", vectorSchema: "extensions" })] });
    sent.length = 0;
    await bounded.search(unit, { text: "ada", embedding: EMBEDDING }, caller({ readable: [SITE] }));
    const statement = flat(sent[1]?.text);
    const values = sent[1]?.values ?? [];
    expect(statement).toMatch(
      /AND \(e\.embedding OPERATOR\(extensions\.<->\) (\$\d+)::extensions\.vector\) <= \((\$\d+)::float8\) ORDER BY \(e\.embedding OPERATOR\(extensions\.<->\) \1::extensions\.vector\) \+ 0, e\.id LIMIT 200\)\)\) u WHERE u\.distance <= \(\2::float8\) ORDER BY u\.distance, u\.id LIMIT 200/,
    );
    expect(values).toContain(0.4);
    expect(createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, distance: "inner_product" })] }).legs[0]?.name).toBe("vector");
  });

  it("refuses an embedding of another model or width, and options it would have to interpolate blindly", async () => {
    sent.length = 0;
    await expect(search.search(unit, { text: "ada", embedding: { ...EMBEDDING, model_id: "model-b" } }, caller())).rejects.toThrow(
      /reads "model-a" and was handed an embedding of "model-b"/,
    );
    for (const vector of [[1, 2], [1, 2, 3, 4], [1, Number.NaN, 3], [1, "2; DROP TABLE t" as unknown as number, 3]]) {
      await expect(search.search(unit, { text: "ada", embedding: { model_id: "model-a", vector } }, caller())).rejects.toThrow(/takes 3 finite numbers/);
    }
    expect(sent).toEqual([]);
    expect(() => vectorLeg({ ...MODEL, model_id: "" })).toThrow(/model id/);
    expect(() => vectorLeg({ ...MODEL, width: 0 })).toThrow(/width/);
    expect(() => vectorLeg({ ...MODEL, width: 16001 })).toThrow(/width/);
    expect(() => vectorLeg({ ...MODEL, distance: "hamming" as never })).toThrow(/not cosine, l2 or inner_product/);
    expect(() => vectorLeg({ ...MODEL, vectorSchema: "public; DROP SCHEMA x" })).toThrow(/lowercase identifier/);
    expect(() => vectorLeg({ ...MODEL, maxDistance: Number.NaN })).toThrow(/furthest distance/);
    expect(() => createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, weight: 0 })] })).toThrow(/weight "0" of the ranking leg "vector"/);
    expect(() => createPgSearch({ handleOf, rankConstant: -1 })).toThrow(/rank constant/);
  });

  it("refuses a setting an ordered leg names that is no plain configuration name and value", async () => {
    const leg = (settings: Record<string, string>): RankingLeg => ({
      name: "odd",
      reasons: ["odd"],
      rank: () => ({ among: "true", distance: "e.id", reason: "'odd'", settings }),
    });
    for (const settings of [{ "hnsw.ef_search; DROP TABLE t": "1" }, { "hnsw.ef_search": "1'); DROP TABLE t; --" }, { search_path: "public" }]) {
      sent.length = 0;
      await expect(createPgSearch({ handleOf, legs: [leg(settings)] }).search(unit, { text: "ada" }, caller())).rejects.toThrow(/plain configuration name and value/);
      expect(sent).toEqual([]);
    }
  });

  it("with a half-precision index, walks by the index's own cast and returns, holds and orders by full-precision distance", async () => {
    const half = createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, vectorIndex: "half", maxDistance: 0.4 })] });
    sent.length = 0;
    await half.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    expect(sent[0]?.values).toEqual(Object.entries(VECTOR_SCAN_SETTINGS).flat());
    expect(vectorScanSettings("half")).toBe(VECTOR_SCAN_SETTINGS);
    const statement = flat(sent[1]?.text);
    const placeholder = `$${(sent[1]?.values ?? []).indexOf("[0.25,-1,0]") + 1}`;
    const distance = `e.embedding OPERATOR(public.<=>) ${placeholder}::public.vector`;
    const order = `(e.embedding::public.halfvec(3)) OPERATOR(public.<=>) (${placeholder}::public.vector)::public.halfvec(3)`;
    const reads = statement.split("(WITH walked AS MATERIALIZED (").slice(1);
    expect(reads).toHaveLength(2);
    for (const read of reads) {
      const [walk, exact] = read.split(" SELECT * FROM walked UNION ALL ");
      // The permission, the cast order and the limit in one SELECT; the distance it returns is full precision.
      expect(walk).toMatch(new RegExp(`^ SELECT .+, ${escape(distance)} AS distance, 'meaning' AS reason FROM search\\.search_entries_read e WHERE e\\.deleted_at IS NULL AND .+ ORDER BY \\(${escape(order)}\\) LIMIT ${SEARCH_CANDIDATE_CEILING} \\)$`));
      expect(exact).toContain(`AND (SELECT count(*) FROM walked) < ${SEARCH_CANDIDATE_CEILING} AND`);
      expect(exact).toContain(`AND (${distance}) <= (`);
      expect(exact).toContain(`ORDER BY (${distance}) + 0, e.id LIMIT ${SEARCH_CANDIDATE_CEILING})`);
    }
    expect(statement).toMatch(/\) u WHERE u\.distance <= \(\$\d+::float8\) ORDER BY u\.distance, u\.id LIMIT 200/);
  });

  it("with a binary index, walks by Hamming distance for its candidates inside the permission, then re-ranks them by full-precision distance", async () => {
    const binary = createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, vectorIndex: "binary", vectorSchema: "extensions" })] });
    sent.length = 0;
    await binary.search(unit, { text: "ada", embedding: EMBEDDING }, caller());
    expect(DEFAULT_BINARY_CANDIDATES).toBe(2000);
    // The search list starts as long as pgvector allows, and the iterative scan goes on from there.
    expect(vectorScanSettings("binary")).toEqual({ ...VECTOR_SCAN_SETTINGS, "hnsw.ef_search": "1000" });
    expect(sent[0]?.values).toEqual(Object.entries(vectorScanSettings("binary")).flat());
    const statement = flat(sent[1]?.text);
    const placeholder = `$${(sent[1]?.values ?? []).indexOf("[0.25,-1,0]") + 1}`;
    const distance = `e.embedding OPERATOR(extensions.<=>) ${placeholder}::extensions.vector`;
    const order = `extensions.binary_quantize(e.embedding)::bit(3) OPERATOR(extensions.<~>) extensions.binary_quantize(${placeholder}::extensions.vector)::bit(3)`;
    const reads = statement.split("(WITH walked AS MATERIALIZED (").slice(1);
    expect(reads).toHaveLength(2);
    for (const read of reads) {
      const [walk, exact] = read.split(" SELECT * FROM walked UNION ALL ");
      const permission = /WHERE (e\.deleted_at IS NULL AND .+?) ORDER BY/.exec(walk ?? "")?.[1];
      expect(walk).toContain(`, ${distance} AS distance, `);
      expect(walk).toContain(`ORDER BY (${order}) LIMIT ${DEFAULT_BINARY_CANDIDATES} )`);
      // The exact read is gated on the candidates the walk keeps, and is full precision.
      expect(exact).toContain(
        `AND (SELECT count(*) FROM walked) < ${DEFAULT_BINARY_CANDIDATES} AND (SELECT count(*) FROM walked) < ` +
          `(SELECT count(*) FROM (SELECT FROM search.search_entries_read e WHERE ${permission ?? ""} LIMIT ${DEFAULT_BINARY_CANDIDATES}) a)`,
      );
      expect(exact).toContain(`ORDER BY (${distance}) + 0, e.id LIMIT ${SEARCH_CANDIDATE_CEILING})`);
    }
    // The re-rank: the candidates of every branch ordered by full-precision distance, the leg's ceiling kept.
    expect(statement).toContain(`) u ORDER BY u.distance, u.id LIMIT ${SEARCH_CANDIDATE_CEILING}`);

    const fewer = createPgSearch({ handleOf, legs: [vectorLeg({ ...MODEL, vectorIndex: "binary", candidates: 500 })] });
    sent.length = 0;
    await fewer.search(unit, { text: "ada", embedding: EMBEDDING }, caller({ readable: [SITE] }));
    expect(sent[0]?.values).toEqual(Object.entries({ ...VECTOR_SCAN_SETTINGS, "hnsw.ef_search": "500" }).flat());
    expect(flat(sent[1]?.text)).toContain("::bit(3)) LIMIT 500 )");
  });

  it("refuses an index kind it does not know, and candidates that are no whole number in bounds or are not a binary index's", () => {
    expect(() => vectorLeg({ ...MODEL, vectorIndex: "quarter" as never })).toThrow(/vector index "quarter" is not full, half or binary/);
    expect(() => vectorLeg({ ...MODEL, candidates: 1000 })).toThrow(/candidates apply to a binary index alone/);
    expect(() => vectorLeg({ ...MODEL, vectorIndex: "half", candidates: 1000 })).toThrow(/candidates apply to a binary index alone/);
    for (const candidates of [SEARCH_CANDIDATE_CEILING - 1, MAX_BINARY_CANDIDATES + 1, 1500.5, "2000; DROP TABLE t" as unknown as number]) {
      expect(() => vectorLeg({ ...MODEL, vectorIndex: "binary", candidates })).toThrow(/candidates/);
    }
  });

  it("is the leg defineSearch takes beside an embedder of its model, and declares its reason", () => {
    const embedder: Embedder = { model_id: "model-a", width: 3, embed: async (texts) => texts.map(() => [0, 0, 1]) };
    const person = searchResourceType<{ id: string; name: string }>({
      resource_type: "contacts.person",
      read_scope: "desk:person.read",
      data_class: "internal",
      row_id: (record) => record.id,
      updated_at: () => new Date(0),
      card: (record) => ({ title: record.name, card_text: record.name }),
      deep_link: (record) => `/people/${record.id}`,
    });
    const capability = defineSearch({
      registry: new Registry(),
      search: createPgSearch({ handleOf, legs: [keywordLeg(), vectorLeg(embedder)] }),
      resource_types: [person],
      embedder,
      spend_cap: { currency: "USD", per_principal_per_day: 100 },
    });
    expect(capability.side_effects).toEqual(["read", "external"]);
    expect(capability.search?.ranking_legs).toEqual([
      { name: "keyword", reasons: ["keyword", "trigram"] },
      { name: "vector", reasons: ["meaning"] },
    ]);
  });
});

describe("the embedding fill port", () => {
  const fill = createPgEmbeddingFill({ handleOf });

  it("reads through the read view, by the three ranges of the model-id index, only the resource types it is handed", async () => {
    sent.length = 0;
    expect(await fill.pending(unit, { model_id: "model-a", resource_types: ["contacts.person", "investors.firm"], limit: 64 })).toEqual([]);
    expect(sent).toHaveLength(1);
    const statement = flat(sent[0]?.text);
    expect(sent[0]?.values).toEqual(["model-a", ["contacts.person", "investors.firm"], 64, "0"]);
    expect(statement.match(/FROM search\.search_entries_read e WHERE e\.deleted_at IS NULL AND/g)).toHaveLength(3);
    for (const owed of ["e.model_id IS NULL", "e.model_id < $1::text", "e.model_id > $1::text"]) {
      expect(statement).toContain(`${owed} AND e.resource_type = ANY($2::text[]) AND e.id > $4::bigint ORDER BY e.id LIMIT $3::integer`);
    }
    // Lowest id first, and past the id a run hands it from the batch before.
    expect(statement).toMatch(/\) p ORDER BY p\.id LIMIT \$3::integer$/);
    sent.length = 0;
    await fill.pending(unit, { model_id: "model-a", resource_types: ["contacts.person"], limit: 2, after: "41" });
    expect(sent[0]?.values).toEqual(["model-a", ["contacts.person"], 2, "41"]);
    expect(statement).not.toMatch(/search\.search_entries(?!_read)/);
    // No type handed over: nothing is asked.
    sent.length = 0;
    expect(await fill.pending(unit, { model_id: "model-a", resource_types: [], limit: 64 })).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("writes the two columns, to the entry that is live and still holds the card text read", async () => {
    sent.length = 0;
    const entries = [
      { id: "7", card_text: "Ada Wren, analyst", vector: [1, 0.5] },
      { id: "9", card_text: "x'; DROP TABLE search.search_entries; --", vector: [0, -2] },
    ];
    expect(await fill.store(unit, { model_id: "model-a", entries })).toBe(0);
    expect(sent).toHaveLength(1);
    const statement = flat(sent[0]?.text);
    expect(statement).toBe(
      "UPDATE search.search_entries AS e SET embedding = u.embedding::public.vector, model_id = $4::text " +
        "FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u (id, card_text, embedding) " +
        "WHERE e.id = u.id AND e.deleted_at IS NULL AND e.card_text = u.card_text RETURNING e.id",
    );
    expect(sent[0]?.values).toEqual([["7", "9"], ["Ada Wren, analyst", entries[1]?.card_text], ["[1,0.5]", "[0,-2]"], "model-a"]);
    sent.length = 0;
    expect(await fill.store(unit, { model_id: "model-a", entries: [] })).toBe(0);
    expect(sent).toEqual([]);
  });

  it("refuses what it cannot run before it sends a statement", async () => {
    sent.length = 0;
    const entry = { id: "7", card_text: "Ada Wren, analyst", vector: [1, 0.5] };
    await expect(fill.pending(unit, { model_id: "", resource_types: ["a.b"], limit: 1 })).rejects.toThrow(/model id/);
    for (const limit of [0, 1.5, 501, Number.NaN]) {
      await expect(fill.pending(unit, { model_id: "m", resource_types: ["a.b"], limit })).rejects.toThrow(/limit/);
    }
    await expect(fill.pending(unit, { model_id: "m", resource_types: [""], limit: 1 })).rejects.toThrow(/resource type/);
    await expect(fill.pending(unit, { model_id: "m", resource_types: ["a.b"], limit: 1, after: "7; DROP TABLE t" })).rejects.toThrow(/"after"/);
    await expect(fill.store(unit, { model_id: "", entries: [entry] })).rejects.toThrow(/model id/);
    await expect(fill.store(unit, { model_id: "m", entries: [{ ...entry, id: "7; DROP TABLE t" }] })).rejects.toThrow(/entry id/);
    await expect(fill.store(unit, { model_id: "m", entries: [{ ...entry, vector: [] }] })).rejects.toThrow(/finite numbers/);
    await expect(fill.store(unit, { model_id: "m", entries: [{ ...entry, vector: [1, Number.POSITIVE_INFINITY] }] })).rejects.toThrow(/finite numbers/);
    await expect(fill.store(unit, { model_id: "m", entries: [{ ...entry, card_text: "" }] })).rejects.toThrow(/entry text/);
    await expect(fill.store(unit, { model_id: "m", entries: [entry, entry] })).rejects.toThrow(/twice/);
    expect(sent).toEqual([]);
    expect(() => createPgEmbeddingFill({ handleOf, vectorSchema: "public.x" })).toThrow(/lowercase identifier/);
    expect(() => createPgEmbeddingFill({ handleOf, tables: { ...SEARCH_TABLES, search_entries: "search_entries; --" } })).toThrow(/schema-qualified/);
    expect(() => createPgEmbeddingFill({ handleOf, width: 0 })).toThrow(/width/);
    expect(() => createPgEmbeddingFill({ handleOf, width: 1.5 })).toThrow(/width/);
  });

  it("refuses a vector of another width than the declared one, before it sends a statement", async () => {
    const sized = createPgEmbeddingFill({ handleOf, width: 3 });
    sent.length = 0;
    const right = { id: "7", card_text: "Ada Wren, analyst", vector: [1, 0.5, -2] };
    expect(await sized.store(unit, { model_id: "model-a", entries: [right] })).toBe(0);
    expect(sent).toHaveLength(1);
    sent.length = 0;
    await expect(
      sized.store(unit, { model_id: "model-a", entries: [{ ...right, vector: [1, 0.5] }] }),
    ).rejects.toThrow("runtime-pg: the embedding fill takes 3 finite numbers.");
    expect(sent).toEqual([]);
    // Without a declared width nothing is refused that a width could have caught.
    await expect(fill.store(unit, { model_id: "model-a", entries: [{ ...right, vector: [1, 0.5] }] })).resolves.toBe(0);
  });
});

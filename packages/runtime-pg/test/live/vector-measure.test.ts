/**
 * A vector-ordered read of the search table under the live permission check,
 * on a real server, as the search domain's runtime role through the read
 * views: which shapes return a full first page of the caller's nearest
 * permitted entries, how close each page is to the exact answer, and how long
 * each takes. The keyword query is timed the same way beside them, and so is
 * the committed leg: the statement and the settings `createPgSearch` sends
 * with `vectorLeg` bound, alone and fused with the keyword leg, with one
 * entry in ten carrying another model's vector. The fused query is timed for
 * a word every entry carries and for a word about one entry in a hundred
 * carries, so the keyword leg's tolerance is held at both ends.
 *
 * The live tier runs the guard: a few thousand entries, the same statements,
 * and the assertions that do not depend on the machine. The measurement at
 * 100,000 entries runs when `LIVE_VECTOR_MEASURE` names its widths:
 *
 *   LIVE_VECTOR_MEASURE=1536,384 pnpm exec vitest run --project test-live packages/runtime-pg/test/live/vector-measure.test.ts
 *
 * Both print the table. Vectors come from a hash of the entry and the
 * dimension, so the same seed is built on every run with no provider and no
 * clock: 200 topic centres, each entry its topic's centre plus noise half as
 * wide. Distance is cosine. A call is timed as a caller's unit runs it: the
 * unit opened as the search role, the visibility settings, the scan settings
 * and the statement.
 */
// real time: the measurement times real queries against a real server.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgSearch,
  createPgVisibilitySession,
  keywordLeg,
  pgHandleOf,
  renderSearchMigration,
  renderVectorIndex,
  searchTableGrants,
  splitOnBreakpoints,
  VECTOR_INDEX_NAME,
  VECTOR_SCAN_SETTINGS,
  vectorLeg,
  vectorScanSettings,
} from "../../src/index.js";
import type { UnitHandle, UnitOfWork } from "@yourfriendaaron/capability";
import type { PgSearch, SearchCaller, SearchReadableType, SearchRelationship, VectorIndexKind } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { LIVE_VECTOR_MEASURE_ENV, liveVectorMeasureWidths } from "./env.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER } from "./support.js";

/** The spec's tolerance for the first page, in milliseconds. */
const TOLERANCE_MS = 300;
const PAGE = 10;
const TOPICS = 200;
const FIRMS = 1000;
/** The narrow caller's firms: 5 of 1,000, so one entry in 200. */
const NARROW_FIRMS = 5;
/** The middle caller's firms: one entry in 10. */
const MIDDLE_FIRMS = 100;
const HNSW_INDEX = "idx_search_entries_embedding";
/** The model the measured leg is bound to; one entry in ten carries `OTHER_MODEL`, as during a change of model. */
const MODEL = "test-embedder";
const OTHER_MODEL = "other-model";
/** A word in every entry's card. */
const COMMON_WORD = "wheal";
/** A word in the card of one entry in `RARE_EVERY`, about 1% of entries. */
const RARE_WORD = "tamarisk";
const RARE_EVERY = 97;

interface Size {
  readonly label: string;
  readonly total: number;
  readonly width: number;
  /** The most records a ranking leg keeps, as far as this size has permitted entries for it. */
  readonly deep: number;
  readonly queries: number;
  /** Timed passes over the queries, after one untimed pass. */
  readonly rounds: number;
  readonly timed: boolean;
}

const GUARD: Size = { label: "guard", total: 5000, width: 16, deep: 20, queries: 4, rounds: 2, timed: false };
const SIZES: readonly Size[] =
  liveVectorMeasureWidths.length === 0
    ? [GUARD]
    : liveVectorMeasureWidths.map((width) => ({
        label: `measurement at width ${width}`,
        total: 100_000,
        width,
        deep: 200,
        queries: 10,
        rounds: 6,
        timed: true,
      }));

const MEMBERS: SearchRelationship = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
const OWNER: SearchRelationship = { table: "contacts.firms", resource_column: "id", subject_column: "owner_sub" };
const PERSON: SearchReadableType = {
  resource_type: "contacts.person",
  visibility: { resource: "contacts.firm", relationships: [MEMBERS, OWNER] },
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
  // A value in [-1, 1) from an entry or topic number and a dimension.
  `CREATE FUNCTION public.measure_unit(k bigint, d integer) RETURNS real LANGUAGE sql IMMUTABLE PARALLEL SAFE
     RETURN (hashint8(k * 4096 + d)::float8 / 2147483648.0)::real`,
  "CREATE EXTENSION IF NOT EXISTS vector",
  // A vector of that many dimensions, each `scale` times the unit value for `k`.
  `CREATE FUNCTION public.measure_vector(k bigint, dimensions integer, scale real) RETURNS vector LANGUAGE sql IMMUTABLE PARALLEL SAFE
     RETURN (SELECT array_agg(scale * public.measure_unit(k, d) ORDER BY d) FROM generate_series(1, dimensions) d)::vector`,
];

interface Who {
  readonly name: string;
  readonly caller: SearchCaller;
}
const NARROW: Who = { name: "narrow, 0.5%", caller: { effective_sub: "u-narrow", bypass: false, readable: [PERSON] } };
const MIDDLE: Who = { name: "middle, 10%", caller: { effective_sub: "u-middle", bypass: false, readable: [PERSON] } };
const WIDE: Who = { name: "wide, 100%", caller: { effective_sub: "u-wide", bypass: true, readable: [PERSON] } };

/**
 * The read a vector leg would send: the permission as the keyword leg writes
 * it, inside the statement that orders by distance, so the limit counts
 * permitted entries only. The outer order puts a relaxed scan's page in order.
 */
function vectorRead(who: SearchCaller, query: string, limit: number): { text: string; values: readonly unknown[] } {
  const branch = who.bypass
    ? "e.resource_type = ANY($2::text[])"
    : `e.resource_type = $2::text AND e.governing_resource_type = 'contacts.firm'
       AND e.governing_resource_id IN (
         SELECT r.firm_id::text FROM contacts.firm_members r WHERE r.user_sub = $3::text
         UNION ALL
         SELECT r.id::text FROM contacts.firms r WHERE r.owner_sub = $3::text)`;
  const text = `SELECT s.id, s.distance
    FROM (
      SELECT e.id, e.embedding OPERATOR(public.<=>) $1::public.vector AS distance
        FROM search.search_entries_read e
       WHERE e.deleted_at IS NULL AND e.embedding IS NOT NULL AND ${branch}
       ORDER BY e.embedding OPERATOR(public.<=>) $1::public.vector
       LIMIT ${who.bypass ? "$3" : "$4"}::int
    ) s
   ORDER BY s.distance, s.id`;
  return { text, values: who.bypass ? [query, ["contacts.person"], limit] : [query, "contacts.person", who.effective_sub, limit] };
}

/** Scan settings, each written for the transaction with `set_config(name, value, true)` inside the unit. */
type Settings = Readonly<Record<string, string | number>>;

function settingsText(settings: Settings): string {
  const parts = Object.entries(settings).map(([name, value]) => `${name.replace(/^hnsw\./, "")}=${value}`);
  return parts.length === 0 ? "defaults" : parts.join(" ");
}

interface Row {
  caller: string;
  shape: string;
  settings: string;
  limit: number;
  calls: number;
  /** The fewest entries any call returned. */
  fewest: number;
  /** The share of the exact answer's entries the calls returned, over all queries. */
  recall: number;
  p50: number;
  p95: number;
  plan: string;
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? Number.NaN;
}

/** Which scans read the search table, how many entries each handed up, and whether a sort ordered them. */
function planSummary(plan: string): string {
  const parts: string[] = [];
  // PostgreSQL 18 prints actual row counts with two decimals (rows=10.00); earlier servers print whole numbers.
  for (const line of plan.split("\n")) {
    const scan = /(Seq Scan|Index Scan using (\S+)|Index Only Scan using (\S+)|Bitmap Heap Scan) on search_entries\b.*rows=(\d+(?:\.\d+)?) loops=(\d+)/.exec(line);
    if (scan !== null) {
      const by = scan[2] ?? scan[3] ?? (scan[1] === "Seq Scan" ? "seq scan" : "bitmap scan");
      parts.push(`${by} ${Number(scan[4]) * Number(scan[5])} rows`);
    }
  }
  // Every plan sorts the page it returns; a second sort is the distance order taken without the index.
  if ((plan.match(/Sort \(actual/g) ?? []).length > 1) parts.push("sorted by distance");
  return parts.join(", ");
}

function table(rows: readonly Row[]): string {
  const head = ["caller", "shape", "settings", "limit", "calls", "fewest rows", "recall", "p50 ms", "p95 ms", "plan"];
  const body = rows.map((row) => [
    row.caller,
    row.shape,
    row.settings,
    String(row.limit),
    String(row.calls),
    String(row.fewest),
    Number.isNaN(row.recall) ? "-" : row.recall.toFixed(3),
    row.p50.toFixed(1),
    row.p95.toFixed(1),
    row.plan,
  ]);
  const widths = head.map((title, column) => Math.max(title.length, ...body.map((cells) => cells[column]?.length ?? 0)));
  const line = (cells: readonly string[]): string => cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join(" | ");
  return [line(head), widths.map((width) => "-".repeat(width)).join("-|-"), ...body.map(line)].join("\n");
}

let open: { db: IsolatedDatabase; dir: string; roles: readonly string[] } | undefined;

afterEach(async () => {
  const held = open;
  open = undefined;
  if (held === undefined) return;
  rmSync(held.dir, { recursive: true, force: true });
  await held.db.close({ dropRoles: held.roles });
});

async function measure(ctx: TestContext, size: Size): Promise<void> {
  const suffix = randomBytes(4).toString("hex");
  const roles = { contacts: `measure_contacts_${suffix}`, search: `measure_search_${suffix}` };
  const db = await createPooledDb(2, DOMAIN_DDL);
  const dir = mkdtempSync(join(tmpdir(), "actionspace-vector-measure-"));
  open = { db, dir, roles: [] };
  if (!(await canManageRoles(db.raw))) ctx.skip(NEEDS_SUPERUSER);
  for (const name of Object.values(roles)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  open = { db, dir, roles: Object.values(roles) };

  writeFileSync(join(dir, "0001_search.sql"), renderSearchMigration({ embeddingWidth: size.width }));
  const grants = searchTableGrants({
    search: roles.search,
    domains: [{ role: roles.contacts, resource_types: ["contacts.person"] }],
    relationships: [MEMBERS, OWNER],
  });
  // As an app's role split leaves it: `public`, where both extensions are installed, closed to `PUBLIC`.
  const split = ["REVOKE ALL ON SCHEMA public FROM PUBLIC", ...grants];
  writeFileSync(join(dir, "role-split.sql"), split.map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
  // The rendered vector index is set aside until the exact shape has been read without it; the same statement
  // builds it again below, over the full table, where the build is timed.
  const vectorIndex = splitOnBreakpoints(renderSearchMigration({ embeddingWidth: size.width })).find((statement) => statement.includes(HNSW_INDEX));
  if (vectorIndex === undefined) throw new Error("The rendered search migration creates no vector index at this width.");
  await db.raw("DROP INDEX search.idx_search_entries_embedding");

  await db.raw(
    `CREATE TABLE public.measure_topics AS
       SELECT t, public.measure_vector(1000000 + t, $1::int, 1) AS centre FROM generate_series(0, $2::int - 1) t`,
    [size.width, TOPICS],
  );
  await db.raw(
    `INSERT INTO contacts.firms (id, name, owner_sub) SELECT 'bulk-' || g, 'bulk', 'u-bulk-owner' FROM generate_series(0, $1::int - 1) g`,
    [FIRMS],
  );
  await db.raw(
    `INSERT INTO contacts.firm_members (firm_id, user_sub) SELECT 'bulk-' || g, 'u-narrow' FROM generate_series(0, $1::int - 1) g`,
    [NARROW_FIRMS],
  );
  await db.raw(
    `INSERT INTO contacts.firm_members (firm_id, user_sub) SELECT 'bulk-' || g, 'u-middle' FROM generate_series($1::int, $2::int - 1) g`,
    [NARROW_FIRMS, NARROW_FIRMS + MIDDLE_FIRMS],
  );
  // An entry's firm follows its number and its topic its number over seven, so a caller's entries lie across the topics.
  await db.raw(
    `INSERT INTO search.search_entries
            (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text,
             deep_link, source_updated_at, embedding, model_id)
     SELECT 'contacts.person', 'bulk-' || g, 'contacts.firm', 'bulk-' || (g % $2::int), 'internal',
            CASE WHEN g % $2::int < $3::int THEN 'Ledger entry' ELSE 'Wheal ledger' END,
            'wheal ledger entry ' || g || CASE WHEN g % $8::int = 3 THEN ' ' || $9::text ELSE '' END, '/contacts/people/bulk-' || g,
            timestamptz '2025-01-01T00:00:00Z' + g * interval '1 minute',
            (SELECT c.centre + public.measure_vector(g, $4::int, 0.5) FROM public.measure_topics c WHERE c.t = (g / 7) % $5::int),
            CASE WHEN g % 10 = 0 THEN $7::text ELSE $6::text END
       FROM generate_series(1, $1::int) g`,
    [size.total, FIRMS, NARROW_FIRMS, size.width, TOPICS, MODEL, OTHER_MODEL, RARE_EVERY, RARE_WORD],
  );
  await db.raw("VACUUM (ANALYZE) search.search_entries");
  await db.raw("ANALYZE contacts.firm_members");
  await db.raw("ANALYZE contacts.firms");

  // What a caller asks: a point near a topic's centre that is no entry's own vector.
  const asked = await db.raw(
    `SELECT (c.centre + public.measure_vector(900000 + c.t, $3::int, 0.5))::text AS query
       FROM public.measure_topics c WHERE c.t % ($1::int / $2::int) = 3 ORDER BY c.t LIMIT $2::int`,
    [TOPICS, size.queries, size.width],
  );
  const queries = asked.rows.map((row) => String(row["query"]));
  expect(queries).toHaveLength(size.queries);

  /** The exact answer, read by the owner with no vector index in the database. */
  const exact = async (who: Who): Promise<string[][]> => {
    const answers: string[][] = [];
    for (const query of queries) {
      const found = await db.raw(
        `SELECT e.id FROM search.search_entries e
          WHERE e.deleted_at IS NULL AND e.embedding IS NOT NULL
            AND ($2::boolean OR EXISTS (
                  SELECT 1 FROM contacts.firm_members m WHERE m.firm_id = e.governing_resource_id AND m.user_sub = $3::text))
          ORDER BY e.embedding <=> $1::vector, e.id LIMIT $4::int`,
        [query, who.caller.bypass, who.caller.effective_sub, size.deep],
      );
      answers.push(found.rows.map((row) => String(row["id"])));
    }
    return answers;
  };
  const truth = new Map<Who, string[][]>();
  for (const who of [NARROW, MIDDLE, WIDE]) truth.set(who, await exact(who));
  /** The exact first page of the bound model's entries, as records, read by the owner with no vector index. */
  const exactOfModel = async (who: Who): Promise<string[][]> => {
    const answers: string[][] = [];
    for (const query of queries) {
      const found = await db.raw(
        `SELECT e.row_id FROM search.search_entries e
          WHERE e.deleted_at IS NULL AND e.embedding IS NOT NULL AND e.model_id = $5::text
            AND ($2::boolean OR EXISTS (
                  SELECT 1 FROM contacts.firm_members m WHERE m.firm_id = e.governing_resource_id AND m.user_sub = $3::text))
          ORDER BY e.embedding <=> $1::vector, e.id LIMIT $4::int`,
        [query, who.caller.bypass, who.caller.effective_sub, PAGE, MODEL],
      );
      answers.push(found.rows.map((row) => String(row["row_id"])));
    }
    return answers;
  };
  const modelTruth = new Map<Who, string[][]>();
  for (const who of [NARROW, MIDDLE, WIDE]) modelTruth.set(who, await exactOfModel(who));
  const permitted = new Set(
    (
      await db.raw(
        `SELECT e.id FROM search.search_entries e JOIN contacts.firm_members m ON m.firm_id = e.governing_resource_id WHERE m.user_sub = 'u-narrow'`,
      )
    ).rows.map((row) => String(row["id"])),
  );
  expect(permitted.size).toBeGreaterThanOrEqual(size.deep);
  expect(permitted.size / size.total).toBeLessThan(0.01);

  const handles = createPgDomainHandles({
    connect: () => db.connect(),
    roleFor: ({ domain }) => roles[domain as keyof typeof roles],
  });
  const session = createPgVisibilitySession({ handleOf: pgHandleOf });
  const search = createPgSearch({ handleOf: pgHandleOf });

  /** One caller's unit as the search role, timed from its opening to `work`'s answer; one snapshot, so `settings` reach `work` (`DATA-14`). */
  const call = async <T>(who: SearchCaller, settings: Settings, work: (unit: UnitOfWork) => Promise<T>): Promise<{ ms: number; value: T }> => {
    const started = performance.now();
    const unit = await handles.begin({ domain: "search", read_only: true, snapshot: true });
    try {
      await session.begin({ effectiveSub: who.effective_sub, bypass: who.bypass, unit });
      for (const [name, value] of Object.entries(settings)) {
        await pgHandleOf(unit).query("SELECT set_config($1::text, $2::text, true)", [name, String(value)]);
      }
      const value = await work(unit);
      return { ms: performance.now() - started, value };
    } finally {
      await unit.rollback();
    }
  };
  const stats = (times: readonly number[]): { p50: number; p95: number } => {
    const sorted = [...times].sort((a, b) => a - b);
    return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) };
  };

  const rows: Row[] = [];
  const vector = async (who: Who, shape: string, settings: Settings, limit: number): Promise<Row> => {
    const answers = truth.get(who) ?? [];
    const times: number[] = [];
    let fewest = Number.POSITIVE_INFINITY;
    let hits = 0;
    let wanted = 0;
    for (let round = 0; round <= size.rounds; round += 1) {
      for (const [index, query] of queries.entries()) {
        const statement = vectorRead(who.caller, query, limit);
        const { ms, value } = await call(who.caller, settings, (unit) => pgHandleOf(unit).query(statement.text, statement.values));
        // The first pass warms the caches and is not counted.
        if (round === 0) continue;
        times.push(ms);
        const ids = value.rows.map((row) => String(row["id"]));
        if (who === NARROW) for (const id of ids) expect(permitted.has(id), `entry ${id} is not the narrow caller's`).toBe(true);
        const nearest = new Set((answers[index] ?? []).slice(0, limit));
        fewest = Math.min(fewest, ids.length);
        hits += ids.filter((id) => nearest.has(id)).length;
        wanted += nearest.size;
      }
    }
    const first = vectorRead(who.caller, queries[0] ?? "", limit);
    const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${first.text}`;
    const explained = await call(who.caller, settings, (unit) => pgHandleOf(unit).query(explain, first.values));
    const row: Row = {
      caller: who.name,
      shape,
      settings: settingsText(Object.fromEntries(Object.entries(settings).filter(([name]) => name.startsWith("hnsw.")))),
      limit,
      calls: times.length,
      fewest,
      recall: hits / wanted,
      ...stats(times),
      plan: planSummary(explained.value.rows.map((line) => String(line["QUERY PLAN"])).join("\n")),
    };
    rows.push(row);
    return row;
  };

  // The committed leg: what `createPgSearch` sends with `vectorLeg` bound, its own settings written by the port.
  let lastSent: { text: string; values: readonly unknown[] } | undefined;
  const recording = (unit: UnitHandle) => {
    const handle = pgHandleOf(unit);
    return {
      query: (text: string, values?: readonly unknown[]) => {
        lastSent = { text, values: values ?? [] };
        return handle.query(text, values);
      },
    };
  };
  const boundLeg = vectorLeg({ model_id: MODEL, width: size.width });
  const vectorOnly = createPgSearch({ handleOf: recording, legs: [boundLeg] });
  const fused = createPgSearch({ handleOf: recording, legs: [keywordLeg(), boundLeg] });
  const leg = async (who: Who, shape: string, engine: PgSearch, text: string, legSettings: Settings = VECTOR_SCAN_SETTINGS): Promise<Row> => {
    const answers = modelTruth.get(who) ?? [];
    const times: number[] = [];
    let fewest = Number.POSITIVE_INFINITY;
    let hits = 0;
    let wanted = 0;
    for (let round = 0; round <= size.rounds; round += 1) {
      for (const [index, query] of queries.entries()) {
        const embedding = { model_id: MODEL, vector: JSON.parse(query) as number[] };
        const { ms, value } = await call(who.caller, {}, (unit) => engine.search(unit, { text, embedding, page_size: PAGE }, who.caller));
        if (round === 0) continue;
        times.push(ms);
        const found = value.items.map((item) => item.row_id);
        const nearest = new Set(answers[index] ?? []);
        fewest = Math.min(fewest, found.length);
        hits += found.filter((id) => nearest.has(id)).length;
        wanted += nearest.size;
      }
    }
    const statement = lastSent ?? { text: "SELECT 1", values: [] };
    // The statement the leg just sent, as it sent it.
    const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement.text}`;
    const explained = await call(who.caller, legSettings, (unit) => pgHandleOf(unit).query(explain, statement.values));
    const row: Row = {
      caller: who.name,
      shape,
      settings: settingsText(legSettings),
      limit: PAGE,
      calls: times.length,
      fewest,
      // The fused page is ordered by both legs, so it is not held against the nearest entries.
      recall: text === "" ? hits / wanted : Number.NaN,
      ...stats(times),
      plan: planSummary(explained.value.rows.map((line) => String(line["QUERY PLAN"])).join("\n")),
    };
    rows.push(row);
    return row;
  };

  // What the search role may set for its own transaction: it is no superuser, and the read runs inside the caller's unit.
  const SETTABLE: Settings = {
    "hnsw.iterative_scan": "relaxed_order",
    "hnsw.ef_search": 200,
    "hnsw.max_scan_tuples": 100000,
    "hnsw.scan_mem_multiplier": 8,
    "ivfflat.iterative_scan": "relaxed_order",
    "ivfflat.probes": 10,
    "ivfflat.max_probes": 100,
  };
  const set = await call(NARROW.caller, SETTABLE, async (unit) => {
    const handle = pgHandleOf(unit);
    // A first use of the type loads the extension, which is what checks the values set above.
    await handle.query("SELECT '[1,2]'::public.vector");
    const role = await handle.query("SELECT rolsuper AS super FROM pg_roles WHERE rolname = current_user");
    const read = await handle.query("SELECT name, setting, context FROM pg_settings WHERE name = ANY($1::text[]) ORDER BY name", [
      Object.keys(SETTABLE),
    ]);
    return { superuser: role.rows[0]?.["super"], read: read.rows };
  });
  expect(set.value.superuser).toBe(false);
  expect(Object.fromEntries(set.value.read.map((row) => [String(row["name"]), String(row["setting"])]))).toEqual(
    Object.fromEntries(Object.entries(SETTABLE).map(([name, value]) => [name, String(value)])),
  );
  expect(set.value.read.every((row) => row["context"] === "user")).toBe(true);

  // The keyword query for the same caller, every entry matching the text.
  const keywordTimes: number[] = [];
  for (let n = 0; n < size.queries * (size.rounds + 1); n += 1) {
    const { ms, value } = await call(NARROW.caller, {}, (unit) => search.search(unit, { text: COMMON_WORD }, NARROW.caller));
    expect(value.items).toHaveLength(PAGE);
    if (n >= size.queries) keywordTimes.push(ms);
  }
  const keyword = stats(keywordTimes);

  // Shape (b): no vector index exists, so the permission drives and the distance orders what it admits.
  const exactPage = await vector(NARROW, "exact, permitted set first", {}, PAGE);
  const exactDeep = await vector(NARROW, "exact, permitted set first", {}, size.deep);
  await vector(MIDDLE, "exact, permitted set first", {}, size.deep);
  await vector(WIDE, "exact, every entry", {}, size.deep);

  const owner = await db.connect();
  let build: { ms: number; size: string; memory: string; workers: string };
  try {
    const started = performance.now();
    await owner.query(vectorIndex);
    const ms = performance.now() - started;
    const measured = await owner.query(
      `SELECT pg_size_pretty(pg_relation_size('search.idx_search_entries_embedding')) AS index_size,
              current_setting('maintenance_work_mem') AS memory,
              current_setting('max_parallel_maintenance_workers') AS workers`,
    );
    const found = measured.rows[0] ?? {};
    build = { ms, size: String(found["index_size"]), memory: String(found["memory"]), workers: String(found["workers"]) };
  } finally {
    await owner.release();
  }

  // Shape (a): the planner is kept from the sort, so the index orders and the permission filters what it returns.
  const forced = (settings: Settings): Settings => ({ enable_sort: "off", ...settings });
  const relaxed = { "hnsw.iterative_scan": "relaxed_order" };
  const strict = { "hnsw.iterative_scan": "strict_order" };
  const far = { "hnsw.max_scan_tuples": 100000, "hnsw.scan_mem_multiplier": 8 };
  const index = "HNSW, permission as filter";
  const forcedRows: Row[] = [];
  const iterativePages: Row[] = [];
  forcedRows.push(await vector(NARROW, index, forced({}), PAGE));
  forcedRows.push(await vector(NARROW, index, forced({ "hnsw.ef_search": 1000 }), PAGE));
  for (const order of [relaxed, strict]) {
    for (const reach of [{}, { "hnsw.ef_search": 200 }, { "hnsw.ef_search": 200, ...far }]) {
      iterativePages.push(await vector(NARROW, index, forced({ ...order, ...reach }), PAGE));
    }
  }
  for (const order of [relaxed, strict]) {
    forcedRows.push(await vector(NARROW, index, forced(order), size.deep));
    forcedRows.push(await vector(NARROW, index, forced({ ...order, "hnsw.max_scan_tuples": 100000 }), size.deep));
    forcedRows.push(await vector(NARROW, index, forced({ ...order, ...far }), size.deep));
    forcedRows.push(await vector(NARROW, index, forced({ ...order, "hnsw.ef_search": 200, ...far }), size.deep));
  }

  // One statement and one set of settings for every caller: the planner picks the shape from the caller's rows.
  const chosen = "planner's choice, HNSW present";
  const chosenRows: Row[] = [];
  for (const who of [NARROW, MIDDLE, WIDE]) {
    for (const limit of [PAGE, size.deep]) {
      chosenRows.push(await vector(who, chosen, { ...relaxed, ...far }, limit));
    }
  }
  await vector(MIDDLE, chosen, { ...strict, ...far }, size.deep);
  await vector(WIDE, chosen, { ...strict, ...far }, size.deep);

  const legRows: Row[] = [];
  for (const who of [NARROW, MIDDLE, WIDE]) legRows.push(await leg(who, "committed vector leg, one model of two", vectorOnly, ""));
  const fusedRows: Row[] = [];
  for (const who of [NARROW, MIDDLE, WIDE]) fusedRows.push(await leg(who, "committed fused query, every entry matching", fused, COMMON_WORD));
  for (const who of [NARROW, MIDDLE, WIDE]) fusedRows.push(await leg(who, "committed fused query, 1% matching", fused, RARE_WORD));
  /**
   * The committed leg over each opt-in kind of index, built as `renderVectorIndex` renders it in place of the one
   * before: alone, for its recall at ten against the exact answer, and fused at both ends of the keyword leg.
   */
  const builds: string[] = [];
  const kindRows = new Map<VectorIndexKind, { legRows: Row[]; fusedRows: Row[] }>();
  let built: VectorIndexKind = "full";
  for (const kind of ["half", "binary"] as const) {
    const statement = renderVectorIndex({ embeddingWidth: size.width, vectorIndex: kind });
    if (statement === undefined) throw new Error(`The ${kind} index takes no vector of width ${size.width}.`);
    const owner = await db.connect();
    try {
      await owner.query(`DROP INDEX search.${assertIdentifier(VECTOR_INDEX_NAME[built], "index")}`);
      const started = performance.now();
      await owner.query(statement);
      const ms = performance.now() - started;
      const measured = await owner.query("SELECT pg_size_pretty(pg_relation_size($1::regclass)) AS index_size", [`search.${VECTOR_INDEX_NAME[kind]}`]);
      builds.push(`${kind} index build: ${(ms / 1000).toFixed(1)} s, ${String(measured.rows[0]?.["index_size"])}.`);
      built = kind;
    } finally {
      await owner.release();
    }
    const kindLeg = vectorLeg({ model_id: MODEL, width: size.width, vectorIndex: kind });
    const settings = vectorScanSettings(kind);
    const alone = createPgSearch({ handleOf: recording, legs: [kindLeg] });
    const withKeyword = createPgSearch({ handleOf: recording, legs: [keywordLeg(), kindLeg] });
    const rowsOfKind = { legRows: [] as Row[], fusedRows: [] as Row[] };
    for (const who of [NARROW, MIDDLE, WIDE]) rowsOfKind.legRows.push(await leg(who, `${kind} index, committed vector leg`, alone, "", settings));
    for (const who of [NARROW, MIDDLE, WIDE]) {
      rowsOfKind.fusedRows.push(await leg(who, `${kind} index, fused query, every entry matching`, withKeyword, COMMON_WORD, settings));
    }
    for (const who of [NARROW, MIDDLE, WIDE]) {
      rowsOfKind.fusedRows.push(await leg(who, `${kind} index, fused query, 1% matching`, withKeyword, RARE_WORD, settings));
    }
    kindRows.set(kind, rowsOfKind);
  }

  const rare = await db.raw(
    "SELECT count(*)::int AS n FROM search.search_entries e WHERE e.keyword_vector @@ websearch_to_tsquery('simple', $1::text)",
    [RARE_WORD],
  );
  const rareShare = Number(rare.rows[0]?.["n"]) / size.total;
  expect(rareShare).toBeGreaterThan(0.005);
  expect(rareShare).toBeLessThan(0.02);

  process.stdout.write(
    [
      "",
      `${size.label}: ${size.total} entries, vector(${size.width}), cosine distance; the narrow caller may see ${permitted.size} (${((100 * permitted.size) / size.total).toFixed(2)}%).`,
      `Each row: ${size.queries} query vectors, ${size.rounds} timed passes after one untimed. Recall is against the exact answer read with no vector index.`,
      `Keyword query through createPgSearch, narrow caller, ${keywordTimes.length} calls: p50 ${keyword.p50.toFixed(1)} ms, p95 ${keyword.p95.toFixed(1)} ms.`,
      `The fused query asks "${COMMON_WORD}", which every entry matches, and "${RARE_WORD}", which ${(100 * rareShare).toFixed(2)}% of entries match.`,
      `HNSW build (vector_cosine_ops, m and ef_construction at their defaults, maintenance_work_mem ${build.memory}, max_parallel_maintenance_workers ${build.workers}): ${(build.ms / 1000).toFixed(1)} s, ${build.size}.`,
      `The search role is no superuser and sets for its transaction: ${Object.keys(SETTABLE).join(", ")}.`,
      ...builds,
      "",
      table(rows),
      "",
    ].join("\n"),
  );

  // Shape (b) is the exact answer and starts from the caller's relationship rows.
  for (const row of [exactPage, exactDeep]) {
    expect(row).toMatchObject({ fewest: row.limit, recall: 1 });
    expect(row.plan).toMatch(/idx_search_entries_governing_resource/);
    expect(row.plan).not.toMatch(/seq scan/);
  }
  // Shape (a) reads through the vector index.
  for (const row of [...forcedRows, ...iterativePages]) expect(row.plan).toContain(HNSW_INDEX);
  // Held at the guard's size alone: at 100,000 entries the scan can stop on its tuple or memory bound with the
  // page short, which is what the table is read for.
  if (!size.timed) for (const row of iterativePages) expect(row.fewest).toBe(PAGE);
  // With the index present every caller gets a full page, and the narrow caller's is close to the exact one.
  // The graph is built from random levels, so the other callers' recall is printed and not held to a figure.
  for (const row of chosenRows) {
    expect(row.fewest).toBe(row.limit);
    if (row.caller === NARROW.name) expect(row.recall).toBeGreaterThanOrEqual(0.9);
    if (size.timed) expect(row.p95).toBeLessThan(TOLERANCE_MS);
  }
  if (size.timed) expect(keyword.p95).toBeLessThan(TOLERANCE_MS);
  // The committed leg, alone and fused: a full page of the bound model's entries for every caller, the narrow
  // caller's exact, and the tolerance held for the vector leg's narrow caller and for every caller of the fused query.
  for (const row of [...legRows, ...fusedRows]) {
    expect(row.fewest).toBe(PAGE);
    if (size.timed && row.caller === NARROW.name) expect(row.p95).toBeLessThan(TOLERANCE_MS);
  }
  if (size.timed) for (const row of fusedRows) expect(row.p95, `${row.caller}, ${row.shape}`).toBeLessThan(TOLERANCE_MS);
  expect(legRows[0]?.recall).toBeGreaterThanOrEqual(0.9);
  // Each opt-in kind: every caller's page is full and at least nine in ten of the exact first page, and every caller of
  // the fused query is inside the tolerance. At 100,000 entries the plan walks the kind's index for a caller who may
  // see every entry; at the guard's size the planner sorts that caller's entries for a binary index's 2,000 candidates.
  for (const [kind, { legRows: kindLegs, fusedRows: kindFused }] of kindRows) {
    if (size.timed) expect(kindLegs.find((row) => row.caller === WIDE.name)?.plan, `${kind} index, wide caller`).toContain(VECTOR_INDEX_NAME[kind]);
    for (const row of kindLegs) expect(row.recall, `${row.caller}, ${row.shape}`).toBeGreaterThanOrEqual(0.9);
    for (const row of [...kindLegs, ...kindFused]) {
      expect(row.fewest, `${row.caller}, ${row.shape}`).toBe(PAGE);
      if (size.timed) expect(row.p95, `${row.caller}, ${row.shape}`).toBeLessThan(TOLERANCE_MS);
    }
  }
}

describe("a vector-ordered read under the live permission check", () => {
  for (const size of SIZES) {
    it(
      `returns a full first page of the caller's nearest permitted entries (${size.label}; ${LIVE_VECTOR_MEASURE_ENV} names the measured widths)`,
      (ctx) => measure(ctx, size),
      size.timed ? 1_800_000 : 120_000,
    );
  }
});

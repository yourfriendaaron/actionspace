/**
 * The cross-domain-briefing example measured at scale on a real server: its
 * migrations and role split applied by the runner, with the search table at
 * width 384, then 1,000,000 search entries, 900,000 people, a large outbox and
 * idempotency backlog, and three callers: narrow (a member of 0.5% of the
 * books), middle (the owner of 10%) and wide (the bypass holder, who reads
 * every type). Each rung of `contracts/guides/scale.md` it measures prints one
 * markdown table, labelled with the machine:
 *
 * - K0, K1: the keyword leg, a word every entry carries and a word about 1%
 *   carry, per caller.
 * - V0, V1, V3 with T3: the vector leg's p95 and recall at ten against the exact
 *   answer, and the fused query at both ends of the keyword leg, on the
 *   full-precision index, then half precision, then binary quantization. Each
 *   index is built and the one before it dropped by the files
 *   `renderVectorIndexSwitch` renders, applied by the runner as no-transaction
 *   migrations, and each build and drop is timed.
 * - T1: the outbox and idempotency prunes over the backlog, in batches.
 * - T2: the people list, the policy alone against the relationship filter in
 *   the query beside it.
 *
 * Every measured statement runs under the role production runs it as, with the
 * visibility session's settings (`DATA-05a`, `DATA-21`); the seed alone is
 * written by the live user. The numbers are reported, not gated.
 *
 * The measurement runs when `LIVE_AT_SCALE` is set, once, on a quiet machine
 * (load under 10, 6 GB available), never in a tier:
 *
 *   LIVE_AT_SCALE=1 pnpm exec vitest run --project test-live packages/capability/test/live/cross-domain-briefing.at-scale.test.ts
 *
 * Its data directory takes about 7 GB, more than the shared server's tmpfs
 * holds, so it runs on a disk-backed disposable server with room for the
 * build's shared memory: compose.yaml's image run without its tmpfs and with
 * `--shm-size 4g` (the example's README names the command).
 * Unset, the file runs a guard of a few thousand entries through the same
 * steps with the assertions that do not depend on the machine, which is what
 * the live tier runs. Role names carry a suffix of their own, so the run never
 * meets the roles another live file creates.
 */
// real time: the measurement times a real seed and real reads against a real server.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { SearchCaller, SearchReadableType, UnitHandle, UnitOfWork, VisibilityPredicate } from "../../src/index.js";
import { BOOK, BOOK_RELATIONSHIPS } from "../../src/examples/cross-domain-briefing/authz/visibility.js";
import { personStore } from "../../src/examples/cross-domain-briefing/db/contacts/people.js";
import { ROLES } from "../../src/examples/cross-domain-briefing/db/roles.js";
import { PRUNE_IDEMPOTENCY } from "../../src/examples/cross-domain-briefing/jobs/prune-idempotency.js";
import { APP } from "../../src/examples/cross-domain-briefing/scopes.js";
import {
  applyMigrations,
  assertIdentifier,
  createPgAuditOutboxReader,
  createPgDomainHandles,
  createPgSearch,
  createPgVisibilitySession,
  keywordLeg,
  pgHandleOf,
  pruneIdempotencyKeys,
  renderVectorIndexSwitch,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
  VECTOR_INDEX_NAME,
  vectorLeg,
  vectorScanSettings,
} from "../../../runtime-pg/src/index.js";
import type { PgSearch, Queryable, VectorIndexKind } from "../../../runtime-pg/src/index.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { canManageRoles, NEEDS_SUPERUSER, queryAs } from "../../../runtime-pg/test/live/support.js";
import { AT_SCALE_ENTRIES, LIVE_AT_SCALE_ENV, liveAtScaleEntries } from "./env.js";

const example = fileURLToPath(new URL("../../src/examples/cross-domain-briefing/", import.meta.url));
const PAGE = 10;
const WIDTH = 384;
/** The width the committed search migration gives the embedding column. */
const COMMITTED_COLUMN = "embedding vector(1536)";
const TOPICS = 200;
const MODEL = "test-embedder";
/** A word in every entry's card. */
const COMMON_WORD = "wheal";
/** A word in the card of one entry in `RARE_EVERY`, about 1% of entries. */
const RARE_WORD = "tamarisk";
const RARE_EVERY = 97;
/** What the outbox prune keeps: delivered within this many seconds. */
const OUTBOX_RETAIN_SECONDS = 7 * 24 * 60 * 60;

interface Size {
  readonly label: string;
  readonly people: number;
  readonly firms: number;
  readonly sites: number;
  readonly books: number;
  /** Books the narrow caller is a member of. */
  readonly narrowBooks: number;
  /** Books the middle caller owns. */
  readonly middleBooks: number;
  readonly queries: number;
  /** Timed passes over the queries, after one untimed. */
  readonly rounds: number;
  /** Timed calls of each list shape, after one untimed. */
  readonly listCalls: number;
  /** Outbox rows and idempotency keys past retention. */
  readonly backlog: number;
  /** Rows of each table the prunes keep. */
  readonly kept: number;
  /** Statements running at once while seeding. */
  readonly seedLanes: number;
  /** The session's index-build settings while the runner applies a build; the server's own where absent. */
  readonly build?: { readonly maintenance_work_mem: string; readonly max_parallel_maintenance_workers: number };
  readonly timed: boolean;
}

function atScale(entries: number): Size {
  const people = Math.round(entries * 0.9);
  const firms = Math.round(entries * 0.05);
  return {
    label: entries === AT_SCALE_ENTRIES ? "at scale" : `trial at ${entries} entries`,
    people,
    firms,
    sites: entries - people - firms,
    books: 2000,
    narrowBooks: 10,
    middleBooks: 200,
    queries: 10,
    rounds: 5,
    listCalls: 20,
    backlog: Math.round(entries / 2),
    kept: Math.round(entries / 20),
    seedLanes: 8,
    build: { maintenance_work_mem: "3GB", max_parallel_maintenance_workers: 4 },
    timed: true,
  };
}

const GUARD: Size = {
  label: "guard",
  people: 2700,
  firms: 150,
  sites: 150,
  books: 200,
  narrowBooks: 1,
  middleBooks: 20,
  queries: 3,
  rounds: 1,
  listCalls: 2,
  backlog: 3000,
  kept: 300,
  seedLanes: 2,
  timed: false,
};

const SIZE: Size = liveAtScaleEntries === undefined ? GUARD : atScale(liveAtScaleEntries);

/** The example's role names with a suffix of this run's, so no other live file's roles are met or dropped. */
function suffixedRoles(suffix: string): { [K in keyof typeof ROLES]: string } {
  return Object.fromEntries(Object.entries(ROLES).map(([key, name]) => [key, `${name}_${suffix}`])) as {
    [K in keyof typeof ROLES]: string;
  };
}

/**
 * The example's migrations directory as an adopter lays it out, the search
 * table rendered at `WIDTH` and every role renamed to its suffixed name.
 */
function layout(roles: Readonly<Record<string, string>>): string {
  const made = mkdtempSync(join(tmpdir(), "actionspace-briefing-at-scale-"));
  const renames = Object.entries(ROLES)
    .map(([key, name]) => [name, roles[key] ?? name] as const)
    .sort(([a], [b]) => b.length - a.length);
  const rename = (text: string): string =>
    renames.reduce((out, [from, to]) => out.replace(new RegExp(`(?<![A-Za-z0-9_])${from}(?![A-Za-z0-9_])`, "g"), to), text);
  for (const name of readdirSync(join(example, "migrations"))) {
    let text = readFileSync(join(example, "migrations", name), "utf8");
    if (name === "0001_search.sql") {
      expect(text.split(COMMITTED_COLUMN)).toHaveLength(2);
      text = text.replace(COMMITTED_COLUMN, `embedding vector(${WIDTH})`);
    }
    writeFileSync(join(made, name), rename(text));
  }
  writeFileSync(join(made, "role-split.sql"), rename(readFileSync(join(example, "role-split.sql"), "utf8")));
  return made;
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? Number.NaN;
}

function stats(times: readonly number[]): { p50: number; p95: number } {
  const sorted = [...times].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) };
}

function markdown(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

const ms = (value: number): string => value.toFixed(1);
const seconds = (value: number): string => (value / 1000).toFixed(1);
const count = (value: number): string => value.toLocaleString("en-US");

/** Which index or scan read the search table, from an `EXPLAIN ANALYZE` plan. */
function planSummary(plan: string): string {
  const parts: string[] = [];
  for (const line of plan.split("\n")) {
    const scan = /(Seq Scan|Index Scan using (\S+)|Index Only Scan using (\S+)|Bitmap Heap Scan) on search_entries\b.*rows=(\d+(?:\.\d+)?) loops=(\d+)/.exec(line);
    if (scan !== null) {
      const by = scan[2] ?? scan[3] ?? (scan[1] === "Seq Scan" ? "seq scan" : "bitmap scan");
      parts.push(`${by} ${Number(scan[4]) * Number(scan[5])} rows`);
    }
  }
  return parts.join(", ");
}

interface Who {
  readonly name: string;
  readonly caller: SearchCaller;
}

const PERSON: SearchReadableType = { resource_type: "contacts.person", visibility: { resource: BOOK, relationships: BOOK_RELATIONSHIPS } };
const FIRM: SearchReadableType = { resource_type: "investors.firm" };
const SITE: SearchReadableType = { resource_type: "clinical.site" };
const NARROW: Who = { name: "narrow", caller: { effective_sub: "u-narrow", bypass: false, readable: [PERSON] } };
const MIDDLE: Who = { name: "middle", caller: { effective_sub: "u-middle", bypass: false, readable: [PERSON] } };
const WIDE: Who = { name: "wide", caller: { effective_sub: "u-wide", bypass: true, readable: [PERSON, FIRM, SITE] } };
const CALLERS = [NARROW, MIDDLE, WIDE] as const;

/** The seed, one range of entry numbers per statement; every value is bound. */
const SEED_ENTRIES = `
  INSERT INTO search.search_entries
         (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text,
          deep_link, source_updated_at, embedding, model_id)
  SELECT k.resource_type, k.prefix || g,
         CASE WHEN k.governed THEN 'contacts.book' END, CASE WHEN k.governed THEN 'book_' || (g % $4::int) END,
         CASE WHEN k.embedded THEN 'internal' ELSE 'restricted' END,
         k.title || ' ' || g,
         $5::text || ' ledger entry ' || g || CASE WHEN g % $6::int = 3 THEN ' ' || $7::text ELSE '' END,
         k.link || g,
         timestamptz '2024-01-01T00:00:00Z' + g * interval '30 seconds',
         CASE WHEN k.embedded THEN
           (SELECT c.centre FROM public.at_scale_topics c WHERE c.t = (g / 7) % $8::int) OPERATOR(public.+) public.at_scale_vector(g, $9::int, 0.5)
         END,
         CASE WHEN k.embedded THEN $10::text END
    FROM generate_series($1::int, $2::int) g
   CROSS JOIN LATERAL (
     SELECT CASE WHEN g <= $3::int THEN 'contacts.person' WHEN g <= $3::int + $11::int THEN 'investors.firm' ELSE 'clinical.site' END AS resource_type,
            CASE WHEN g <= $3::int THEN 'per_' WHEN g <= $3::int + $11::int THEN 'frm_' ELSE 'sit_' END AS prefix,
            CASE WHEN g <= $3::int THEN 'Person' WHEN g <= $3::int + $11::int THEN 'Firm' ELSE 'Site' END AS title,
            CASE WHEN g <= $3::int THEN '/contacts/people/per_' WHEN g <= $3::int + $11::int THEN '/investors/firms/frm_' ELSE '/clinical/sites/sit_' END AS link,
            g <= $3::int AS governed,
            g <= $3::int + $11::int AS embedded
   ) k`;

const SEED_PEOPLE = `
  INSERT INTO contacts.people (id, book_id, full_name, email, role_title, firm_name, country, city, city_name)
  SELECT 'per_' || g, 'book_' || (g % $3::int), 'Person ' || lpad(((g::bigint * 7919) % 1000003)::text, 7, '0'),
         'p' || g || '@firm' || (g % 400) || '.example', 'Associate', 'Firm ' || (g % 400),
         CASE WHEN g % 2 = 0 THEN 'AE' ELSE 'PT' END, CASE WHEN g % 2 = 0 THEN 'AEAUH' ELSE 'PTLIS' END, 'Somewhere'
    FROM generate_series($1::int, $2::int) g`;

/** Delivered outbox rows past retention, then the kept: delivered within the hour, and not yet delivered. */
const SEED_OUTBOX = `
  INSERT INTO runtime.audit_outbox (id, envelope, staged_at, delivered_at)
  SELECT 'aud_' || g,
         jsonb_build_object('id', 'aud_' || g, 'capability', 'contacts.record_person', 'result', 'success',
                            'principal', 'usr_' || (g % 500), 'correlation_id', md5(g::text), 'resource', 'per_' || g),
         CASE WHEN g <= $3::int THEN now() - interval '30 days' + (g % 864000) * interval '1 second' ELSE now() - interval '1 hour' END,
         CASE WHEN g <= $3::int THEN now() - interval '30 days' + (g % 864000) * interval '1 second' + interval '5 seconds'
              WHEN g % 2 = 0 THEN now() - interval '1 hour' END
    FROM generate_series($1::int, $2::int) g`;

/** Keys past retention, completed and dead claims, then the kept: completed within the hour and live claims. */
const SEED_KEYS = `
  INSERT INTO runtime.idempotency_key
         (capability, principal_sub, key, intent_hash, claim_token, status, output, claimed_at, lease_expires_at, completed_at)
  SELECT 'contacts.record_person', 'usr_' || (g % 500), 'key_' || g, md5(g::text), md5('claim' || g),
         CASE WHEN g % 10 = 0 THEN 'in_flight' ELSE 'completed' END,
         CASE WHEN g % 10 = 0 THEN NULL ELSE jsonb_build_object('id', 'per_' || g, 'full_name', 'Person ' || g, 'email', 'p' || g || '@firm.example') END,
         CASE WHEN g <= $3::int THEN now() - interval '3 days' ELSE now() - interval '1 hour' END,
         CASE WHEN g % 10 <> 0 THEN NULL WHEN g <= $3::int THEN now() - interval '3 days' ELSE now() + interval '1 hour' END,
         CASE WHEN g % 10 = 0 THEN NULL WHEN g <= $3::int THEN now() - interval '3 days' + (g % 3600) * interval '1 second' ELSE now() - interval '1 hour' END
    FROM generate_series($1::int, $2::int) g`;

/** `[from, to]` ranges covering 1..total in `lanes` parts. */
function ranges(total: number, lanes: number): [number, number][] {
  const step = Math.ceil(total / lanes);
  const out: [number, number][] = [];
  for (let from = 1; from <= total; from += step) out.push([from, Math.min(total, from + step - 1)]);
  return out;
}

async function measure(ctx: TestContext, size: Size): Promise<void> {
  const db: IsolatedDatabase = await createIsolatedDatabase(liveDbConfig, { maxConnections: size.seedLanes + 4 });
  const suffix = randomBytes(4).toString("hex");
  const roles = suffixedRoles(suffix);
  let dir: string | undefined;
  let rolesMade = false;
  try {
    if (!(await canManageRoles(db.raw))) ctx.skip(NEEDS_SUPERUSER);
    dir = layout(roles);
    const migrationsDir = dir;
    rolesMade = true;
    const runner = await db.connect();
    try {
      await applyMigrations(runner, { app: "briefing-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
      const first = await applyMigrations(runner, { app: APP, dir: migrationsDir, owner: roles.owner });
      expect(first.applied).toEqual(["0000_initial.sql", "0001_search.sql", "0002_filters_and_links.sql", "0003_playbooks.sql", "0004_briefings.sql", "0005_sender_email_normalised.sql"]);
    } finally {
      await runner.release();
    }
    /** Writes each `[name, text]` file and has the runner apply them, as a deploy would; returns the run's milliseconds. */
    const migrate = async (files: readonly string[]): Promise<number> => {
      const connection = await db.connect();
      try {
        if (size.build !== undefined) {
          await connection.query("SELECT set_config('maintenance_work_mem', $1, false)", [size.build.maintenance_work_mem]);
          await connection.query("SELECT set_config('max_parallel_maintenance_workers', $1, false)", [String(size.build.max_parallel_maintenance_workers)]);
        }
        const started = performance.now();
        const report = await applyMigrations(connection, { app: APP, dir: migrationsDir, owner: roles.owner, lockTimeoutMs: 60_000 });
        const took = performance.now() - started;
        expect(report.applied).toEqual(files);
        return took;
      } finally {
        await connection.release();
      }
    };

    // The seed. The vector index the first migration built on the empty table is dropped first, so the load does
    // not insert into it row by row; the runner builds it again below, over the full table, and that build is timed.
    const total = size.people + size.firms + size.sites;
    const seedStarted = performance.now();
    await db.raw(`DROP INDEX search.${assertIdentifier(VECTOR_INDEX_NAME.full, "index")}`);
    await db.raw(
      `CREATE FUNCTION public.at_scale_unit(k bigint, d integer) RETURNS real LANGUAGE sql IMMUTABLE PARALLEL SAFE
         RETURN (hashint8(k * 4096 + d)::float8 / 2147483648.0)::real`,
    );
    await db.raw(
      `CREATE FUNCTION public.at_scale_vector(k bigint, dimensions integer, scale real) RETURNS public.vector LANGUAGE sql IMMUTABLE PARALLEL SAFE
         RETURN (SELECT array_agg(scale * public.at_scale_unit(k, d) ORDER BY d) FROM generate_series(1, dimensions) d)::public.vector`,
    );
    await db.raw(
      `CREATE TABLE public.at_scale_topics AS
         SELECT t, public.at_scale_vector(4000000 + t, $1::int, 1) AS centre FROM generate_series(0, $2::int - 1) t`,
      [WIDTH, TOPICS],
    );
    await db.raw("ALTER TABLE public.at_scale_topics ADD PRIMARY KEY (t)");
    await db.raw(
      `INSERT INTO contacts.books (id, name, owner_sub)
       SELECT 'book_' || i, 'Book ' || i,
              CASE WHEN i >= $2::int AND i < $2::int + $3::int THEN 'u-middle' ELSE 'u-owner-' || i END
         FROM generate_series(0, $1::int - 1) i`,
      [size.books, size.narrowBooks, size.middleBooks],
    );
    await db.raw(
      `INSERT INTO contacts.book_members (book_id, user_sub)
       SELECT 'book_' || i, 'u-member-' || i || '-' || k FROM generate_series(0, $1::int - 1) i, generate_series(1, 3) k
       UNION ALL
       SELECT 'book_' || i, 'u-narrow' FROM generate_series(0, $2::int - 1) i`,
      [size.books, size.narrowBooks],
    );
    const lanes = async (statement: string, rows: number, values: readonly unknown[]): Promise<void> => {
      await Promise.all(
        ranges(rows, size.seedLanes).map(async ([from, to]) => {
          await db.raw(statement, [from, to, ...values]);
        }),
      );
    };
    await lanes(SEED_ENTRIES, total, [size.people, size.books, COMMON_WORD, RARE_EVERY, RARE_WORD, TOPICS, WIDTH, MODEL, size.firms]);
    await lanes(SEED_PEOPLE, size.people, [size.books]);
    await lanes(SEED_OUTBOX, size.backlog + size.kept, [size.backlog]);
    await lanes(SEED_KEYS, size.backlog + size.kept, [size.backlog]);
    for (const table of ["search.search_entries", "contacts.people", "contacts.books", "contacts.book_members", "runtime.audit_outbox", "runtime.idempotency_key"]) {
      const vacuum = `VACUUM (ANALYZE) ${table}`;
      await db.raw(vacuum);
    }
    const seedMs = performance.now() - seedStarted;

    // What a caller asks: a point near a topic's centre that is no entry's own vector.
    const asked = await db.raw(
      `SELECT (c.centre OPERATOR(public.+) public.at_scale_vector(5000000 + c.t, $3::int, 0.5))::text AS query
         FROM public.at_scale_topics c WHERE c.t % ($1::int / $2::int) = 3 ORDER BY c.t LIMIT $2::int`,
      [TOPICS, size.queries, WIDTH],
    );
    const queries = asked.rows.map((row) => String(row["query"]));
    expect(queries).toHaveLength(size.queries);

    /** What each caller may see, read by the live user from the same relationship rows the permission joins. */
    const permittedWhere = `e.resource_type = ANY($1::text[]) AND e.deleted_at IS NULL
        AND ($2::boolean OR (e.governing_resource_type = 'contacts.book' AND e.governing_resource_id IN (
              SELECT m.book_id FROM contacts.book_members m WHERE m.user_sub = $3::text
              UNION SELECT b.id FROM contacts.books b WHERE b.owner_sub = $3::text)))`;
    const callerValues = (who: Who): unknown[] => [who.caller.readable.map((type) => type.resource_type), who.caller.bypass, who.caller.effective_sub];
    const visible = new Map<Who, { entries: number; common: number; rare: number }>();
    for (const who of CALLERS) {
      const counted = `SELECT count(*)::int AS entries,
                count(*) FILTER (WHERE e.keyword_vector @@ to_tsquery('simple', $4::text))::int AS common,
                count(*) FILTER (WHERE e.keyword_vector @@ to_tsquery('simple', $5::text))::int AS rare
           FROM search.search_entries e WHERE ${permittedWhere}`;
      const found = await db.raw(counted, [...callerValues(who), COMMON_WORD, RARE_WORD]);
      const row = found.rows[0] ?? {};
      visible.set(who, { entries: Number(row["entries"]), common: Number(row["common"]), rare: Number(row["rare"]) });
    }
    /** The exact first page of each query for each caller, read with no vector index in the database. */
    const truth = new Map<Who, string[][]>();
    for (const who of CALLERS) {
      const answers: string[][] = [];
      const exact = `SELECT e.row_id FROM search.search_entries e
          WHERE ${permittedWhere} AND e.model_id = $5::text
          ORDER BY e.embedding OPERATOR(public.<=>) $4::public.vector, e.id LIMIT $6::int`;
      for (const query of queries) {
        const found = await db.raw(exact, [...callerValues(who), query, MODEL, PAGE]);
        answers.push(found.rows.map((row) => String(row["row_id"])));
      }
      truth.set(who, answers);
    }
    await db.raw("DROP TABLE public.at_scale_topics");

    const roleFor = ({ domain, read_only }: { domain: string; read_only: boolean }): string => {
      const byDomain: Readonly<Record<string, readonly [string, string]>> = {
        contacts: [roles.contacts, roles.contactsReader],
        search: [roles.search, roles.search],
      };
      const pair = byDomain[domain];
      if (pair === undefined) throw new Error(`The at-scale run opens no unit in the domain "${domain}".`);
      return read_only ? pair[1] : pair[0];
    };
    const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor });
    const session = createPgVisibilitySession({ handleOf: pgHandleOf });

    /** One unit as production opens it, timed from its opening to `work`'s answer, then rolled back. */
    const call = async <T>(
      domain: string,
      principal: { effective_sub: string; bypass: boolean },
      settings: Readonly<Record<string, string>>,
      work: (unit: UnitOfWork) => Promise<T>,
    ): Promise<{ ms: number; value: T }> => {
      const started = performance.now();
      const unit = await handles.begin({ domain, read_only: true });
      try {
        await session.begin({ effectiveSub: principal.effective_sub, bypass: principal.bypass, unit });
        for (const [name, value] of Object.entries(settings)) {
          await pgHandleOf(unit).query("SELECT set_config($1::text, $2::text, true)", [name, value]);
        }
        const value = await work(unit);
        return { ms: performance.now() - started, value };
      } finally {
        await unit.rollback();
      }
    };

    // The search role is no superuser and reads through the views; each unit below runs as it.
    const searchRole = await call("search", NARROW.caller, {}, (unit) =>
      pgHandleOf(unit).query("SELECT current_user AS who, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super"),
    );
    expect(searchRole.value.rows[0]).toEqual({ who: roles.search, super: false });

    // K0, K1: the keyword leg alone, as the app ships with no embedder bound.
    const keywordOnly = createPgSearch({ handleOf: pgHandleOf });
    const keywordRows: string[][] = [];
    const calls = size.queries * size.rounds;
    for (const who of CALLERS) {
      for (const [label, text, share] of [
        ["every entry", COMMON_WORD, "common"],
        ["about 1%", RARE_WORD, "rare"],
      ] as const) {
        const times: number[] = [];
        let fewest = Number.POSITIVE_INFINITY;
        for (let n = 0; n < calls + size.queries; n += 1) {
          const { ms: took, value } = await call("search", who.caller, {}, (unit) => keywordOnly.search(unit, { text, page_size: PAGE }, who.caller));
          if (n < size.queries) continue;
          times.push(took);
          fewest = Math.min(fewest, value.items.length);
        }
        const matches = visible.get(who)?.[share] ?? 0;
        expect(fewest).toBe(Math.min(PAGE, matches));
        const { p50, p95 } = stats(times);
        keywordRows.push([who.name, label, count(matches), String(times.length), ms(p50), ms(p95)]);
      }
    }

    // V0, V1, V3: the vector leg and the fused query on each kind of index, each built by the runner.
    let lastSent: { text: string; values: readonly unknown[] } | undefined;
    const recording = (unit: UnitHandle): Queryable => {
      const handle = pgHandleOf(unit);
      return {
        query: (text, values) => {
          lastSent = { text, values: values ?? [] };
          return handle.query(text, values);
        },
      };
    };
    const vectorRows: string[][] = [];
    const buildRows: string[][] = [];
    const pageFull: { what: string; fewest: number; wanted: number }[] = [];
    const legRun = async (kind: VectorIndexKind, who: Who, engine: PgSearch, text: string): Promise<{ p95: number; recall: number; plan: string }> => {
      const answers = truth.get(who) ?? [];
      const times: number[] = [];
      let fewest = Number.POSITIVE_INFINITY;
      let hits = 0;
      let wanted = 0;
      for (let round = 0; round <= size.rounds; round += 1) {
        for (const [index, query] of queries.entries()) {
          const embedding = { model_id: MODEL, vector: JSON.parse(query) as number[] };
          const { ms: took, value } = await call("search", who.caller, {}, (unit) => engine.search(unit, { text, embedding, page_size: PAGE }, who.caller));
          if (round === 0) continue;
          times.push(took);
          const found = value.items.map((item) => item.row_id);
          const nearest = new Set(answers[index] ?? []);
          fewest = Math.min(fewest, found.length);
          hits += found.filter((id) => nearest.has(id)).length;
          wanted += nearest.size;
        }
      }
      pageFull.push({ what: `${kind} index, ${who.name} caller, text "${text}"`, fewest, wanted: PAGE });
      const statement = lastSent ?? { text: "SELECT 1", values: [] };
      const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement.text}`;
      const explained = await call("search", who.caller, vectorScanSettings(kind), (unit) => pgHandleOf(unit).query(explain, statement.values));
      return {
        p95: stats(times).p95,
        recall: hits / wanted,
        plan: planSummary(explained.value.rows.map((line) => String(line["QUERY PLAN"])).join("\n")),
      };
    };
    const indexSize = async (kind: VectorIndexKind): Promise<string> => {
      const found = await db.raw("SELECT pg_size_pretty(pg_relation_size($1::regclass)) AS size", [`search.${VECTOR_INDEX_NAME[kind]}`]);
      return String(found.rows[0]?.["size"]);
    };
    const baselineMs = await migrate([]);
    let fileNumber = 5;
    const fileName = (what: string): string => `${String(fileNumber++).padStart(4, "0")}_${what}.sql`;
    const steps: readonly { kind: VectorIndexKind; replacing: VectorIndexKind; dropBefore: boolean }[] = [
      // The full-precision index is built on the populated table the same way, as the kind replacing a binary one
      // that is not there, so its drop file is not taken.
      { kind: "full", replacing: "binary", dropBefore: false },
      { kind: "half", replacing: "full", dropBefore: true },
      { kind: "binary", replacing: "half", dropBefore: true },
    ];
    for (const step of steps) {
      const { build, drop } = renderVectorIndexSwitch({ embeddingWidth: WIDTH, vectorIndex: step.kind, replacing: step.replacing });
      const buildFile = fileName(`vector_index_${step.kind}`);
      writeFileSync(join(migrationsDir, buildFile), build);
      const buildMs = await migrate([buildFile]);
      let dropMs = Number.NaN;
      if (step.dropBefore) {
        // The deploy that binds the leg with the new kind, then the drop of the old one.
        const dropFile = fileName(`drop_vector_index_${step.replacing}`);
        writeFileSync(join(migrationsDir, dropFile), drop);
        dropMs = await migrate([dropFile]);
      }
      const present = await db.raw("SELECT indexname FROM pg_indexes WHERE schemaname = 'search' AND indexname = ANY($1::text[]) ORDER BY indexname", [
        Object.values(VECTOR_INDEX_NAME),
      ]);
      expect(present.rows.map((row) => row["indexname"])).toEqual([VECTOR_INDEX_NAME[step.kind]]);
      buildRows.push([step.kind, seconds(buildMs), Number.isNaN(dropMs) ? "-" : seconds(dropMs), await indexSize(step.kind)]);

      const leg = vectorLeg({ model_id: MODEL, width: WIDTH, vectorIndex: step.kind });
      const alone = createPgSearch({ handleOf: recording, legs: [leg] });
      const fused = createPgSearch({ handleOf: recording, legs: [keywordLeg(), leg] });
      for (const who of CALLERS) {
        const vector = await legRun(step.kind, who, alone, "");
        const common = await legRun(step.kind, who, fused, COMMON_WORD);
        const rare = await legRun(step.kind, who, fused, RARE_WORD);
        vectorRows.push([step.kind, who.name, ms(vector.p95), vector.recall.toFixed(3), ms(common.p95), ms(rare.p95), vector.plan]);
      }
    }

    // T1: the prunes over the backlog, each under its own role, counting the batches each sent.
    const counting = (role: string): { client: Queryable; sent: () => number } => {
      let sent = 0;
      const inner = queryAs(() => db.connect(), role);
      return {
        client: {
          query: (text, values) => {
            sent += 1;
            return inner.query(text, values);
          },
        },
        sent: () => sent,
      };
    };
    const tableRows = async (table: string): Promise<number> => {
      const counted = `SELECT count(*)::int AS n FROM ${table}`;
      return Number((await db.raw(counted)).rows[0]?.["n"]);
    };
    const pruneRows: string[][] = [];
    const pruned: { name: string; removed: number; left: number }[] = [];
    const prune = async (name: string, table: string, run: (client: Queryable) => Promise<number>, role: string): Promise<void> => {
      const before = await tableRows(table);
      const { client, sent } = counting(role);
      const started = performance.now();
      const removed = await run(client);
      const took = performance.now() - started;
      const left = await tableRows(table);
      pruned.push({ name, removed, left });
      pruneRows.push([name, count(before), count(removed), count(left), String(sent()), seconds(took), count(Math.round(removed / (took / 1000)))]);
    };
    await prune(
      "outbox, delivered past 7 days",
      RUNTIME_PG_TABLES.audit_outbox,
      (client) => createPgAuditOutboxReader({ client: async () => client, table: RUNTIME_PG_TABLES.audit_outbox }).pruneDelivered(OUTBOX_RETAIN_SECONDS),
      roles.drain,
    );
    await prune(
      "idempotency keys past 24 hours",
      RUNTIME_PG_TABLES.idempotency_key,
      (client) =>
        pruneIdempotencyKeys({ client: async () => client, handleOf: pgHandleOf, tables: RUNTIME_PG_TABLES, retention_seconds: PRUNE_IDEMPOTENCY.retention_seconds }),
      roles.prune,
    );

    // T2: the people list as the contacts domain's read-only role, the policy alone against the filter beside it.
    const COLUMNS = "p.id, p.book_id, p.full_name, p.email, p.role_title, p.firm_name, p.country, p.city, p.city_name, p.created_at, p.updated_at";
    const POLICY_COUNT = "SELECT count(*) AS total FROM contacts.people p";
    const POLICY_PAGE = `SELECT ${COLUMNS} FROM contacts.people p ORDER BY p.id LIMIT $1 OFFSET $2`;
    const listRows: string[][] = [];
    const listsAgree: { who: string; policy: unknown; filtered: unknown }[] = [];
    for (const who of CALLERS) {
      const principal = { effective_sub: who.caller.effective_sub, bypass: who.caller.bypass };
      const predicate: VisibilityPredicate = { resource: BOOK, relations: ["owner", "member"], subject: principal.effective_sub, bypass: principal.bypass };
      const shapes = {
        "policy alone": async (unit: UnitOfWork) => {
          const handle = pgHandleOf(unit);
          const counted = await handle.query(POLICY_COUNT);
          const page = await handle.query(POLICY_PAGE, [PAGE, 0]);
          return { total: Number(counted.rows[0]?.["total"]), ids: page.rows.map((row) => String(row["id"])) };
        },
        "relationship filter beside the policy": async (unit: UnitOfWork) => {
          const listed = await personStore(pgHandleOf(unit)).list({ order: "asc" }, predicate, { limit: PAGE, offset: 0 });
          return { total: listed.total, ids: listed.rows.map((row) => row.id) };
        },
      };
      const answers: Record<string, unknown> = {};
      for (const [shape, work] of Object.entries(shapes)) {
        const times: number[] = [];
        let answer: unknown;
        for (let n = 0; n <= size.listCalls; n += 1) {
          const { ms: took, value } = await call("contacts", principal, {}, work);
          answer = value;
          if (n > 0) times.push(took);
        }
        answers[shape] = answer;
        const { p50, p95 } = stats(times);
        listRows.push([who.name, count((answer as { total: number }).total), shape, String(times.length), ms(p50), ms(p95)]);
      }
      listsAgree.push({ who: who.name, policy: answers["policy alone"], filtered: answers["relationship filter beside the policy"] });
    }

    // The machine and the server, for the label every table carries.
    const server = await db.raw(
      `SELECT current_setting('server_version') AS pg, (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector,
              current_setting('shared_buffers') AS shared_buffers, current_setting('maintenance_work_mem') AS mwm,
              current_setting('max_parallel_maintenance_workers') AS workers,
              pg_size_pretty(pg_database_size(current_database())) AS database,
              pg_size_pretty(pg_total_relation_size('search.search_entries')) AS entries,
              pg_size_pretty(pg_total_relation_size('contacts.people')) AS people`,
    );
    const facts = server.rows[0] ?? {};
    const build = size.build ?? { maintenance_work_mem: String(facts["mwm"]), max_parallel_maintenance_workers: Number(facts["workers"]) };
    const machine =
      `${cpus().length} threads, ${(totalmem() / 2 ** 30).toFixed(0)} GB RAM, ` +
      `PostgreSQL ${String(facts["pg"])}, pgvector ${String(facts["vector"])}, shared_buffers ${String(facts["shared_buffers"])}`;
    const v = (who: Who) => visible.get(who) ?? { entries: 0, common: 0, rare: 0 };
    const callerLine = CALLERS.map((who) => `${who.name} ${count(v(who).entries)} (${((100 * v(who).entries) / total).toFixed(2)}%)`).join(", ");
    process.stdout.write(
      [
        "",
        `## ${size.label}: ${count(total)} search entries, vector(${WIDTH}), cosine distance`,
        "",
        `Machine: ${machine}.`,
        `Seed: ${count(size.people)} people in ${count(size.books)} books, ${count(size.firms)} firms and ${count(size.sites)} sites, one entry each; ` +
          `sites carry no embedding. Loaded in ${seconds(seedMs)} s. Database ${String(facts["database"])} after the run: search entries ${String(facts["entries"])}, people ${String(facts["people"])}.`,
        `Entries each caller may see: ${callerLine}. "${COMMON_WORD}" is in every entry's card, "${RARE_WORD}" in one in ${RARE_EVERY}.`,
        `Each p95 is over ${calls} timed calls after ${size.queries} untimed, each call a unit opened as the search role with the visibility settings; ` +
          `recall at ten is against the exact first page read with no vector index.`,
        "",
        "### K0, K1: the keyword leg",
        "",
        markdown(["caller", "query", "permitted matches", "calls", "p50 ms", "p95 ms"], keywordRows),
        "",
        "### T3: the vector index builds, through the runner",
        "",
        `Each build and drop is a no-transaction migration \`renderVectorIndexSwitch\` renders, applied by \`applyMigrations\` with the role split re-applied ` +
          `(a run with no new file takes ${ms(baselineMs)} ms). Session: maintenance_work_mem ${build.maintenance_work_mem}, ` +
          `max_parallel_maintenance_workers ${String(build.max_parallel_maintenance_workers)}.`,
        "",
        markdown(["index", "concurrent build s", "concurrent drop of the one before s", "index size"], buildRows),
        "",
        "### V0, V1, V3: the vector leg and the fused query, by index kind",
        "",
        markdown(["index", "caller", "vector leg p95 ms", "recall at ten", "fused, every entry, p95 ms", "fused, about 1%, p95 ms", "vector leg plan"], vectorRows),
        "",
        "### T1: the batched prunes",
        "",
        "Batch size 1,000, each batch its own statement and commit; the outbox prune runs as the drain role, the key prune as the prune role.",
        "",
        markdown(["prune", "rows before", "removed", "left", "batches", "seconds", "rows per second"], pruneRows),
        "",
        "### T2: the people list",
        "",
        "A first page of ten with its count, as the contacts domain's read-only role under the people policy.",
        "",
        markdown(["caller", "people visible", "statement", "calls", "p50 ms", "p95 ms"], listRows),
        "",
      ].join("\n"),
    );

    // What holds on any machine: every caller's page is full, each prune removed its backlog and kept the rest, and
    // the relationship-filtered list returns exactly what the policy alone admits. Times and recall are reported.
    for (const row of pageFull) expect(row.fewest, row.what).toBe(row.wanted);
    for (const { removed, left } of pruned) {
      expect(removed).toBe(size.backlog);
      expect(left).toBe(size.kept);
    }
    for (const { who, policy, filtered } of listsAgree) expect(filtered, who).toEqual(policy);
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    await db.close(rolesMade ? { dropRoles: Object.values(roles) } : {});
  }
}

describe("the cross-domain briefing at scale", () => {
  it(
    `measures each scaling rung at ${SIZE.people + SIZE.firms + SIZE.sites} search entries (${SIZE.label}; ${LIVE_AT_SCALE_ENV}=1 runs the 1,000,000-entry measurement)`,
    (ctx) => measure(ctx, SIZE),
    SIZE.timed ? 4 * 60 * 60 * 1000 : 180_000,
  );
});

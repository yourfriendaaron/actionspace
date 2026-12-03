/**
 * The write side of an app's search table (`DATA-01`, `DATA-14`, `DATA-20`).
 *
 * `renderSearchMigration` renders the search domain's schema for the app's
 * migrations directory, where it is committed as a numbered file and applied
 * by the runner (`DATA-03`); this package's own migrations never create it, so
 * an app with no searchable resource type carries no search schema.
 *
 * The vector index follows the embedding width, the distance and the index
 * kind the app chose (`VectorIndexKind`): an HNSW index up to the kind's
 * widest (`MAX_INDEXED_WIDTH`), and none past it, where the vector leg sorts
 * the entries the caller may see. Every kind indexes an expression of the
 * one `embedding vector(n)` column, so a change of kind is an index built and
 * an index dropped, never a column retyped.
 *
 * `project` writes one record's search entries and shared keys on the unit's
 * handle, so they commit or roll back with the record's own write. It never
 * holds a connection (`ARCH-21`). `markDeleted` is the soft delete and
 * `remove` the hard delete, which takes the entries, their embeddings and the
 * record's keys. Each reports itself on the unit once its statements have
 * run (`recordSearchWrite`), which is what the pipeline reads before it
 * commits a write on a searchable resource type (`CAP-20`).
 *
 * Every statement runs as the domain's runtime role under
 * `searchTableGrants`: it locates entries by resource type, row id and chunk
 * and reads no card, so no statement here reads `card_text` or `embedding`.
 * The table's own trigger empties an embedding whose card text changed.
 * Row-level security holds that role to the resource types
 * `searchTableGrants` names for it: projecting any other is refused.
 */

import { fileURLToPath } from "node:url";
import { isDataClass, recordSearchWrite } from "@yourfriendaaron/capability";
import type {
  EmbeddingDistance,
  SearchProjection,
  SearchProjectionPort,
  SearchRecord,
  SharedKey,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { NO_TRANSACTION_MARKER } from "./migrate.js";
import { clockOf, SEARCH_TABLES } from "./types.js";
import type { Queryable, SearchTables } from "./types.js";

export const SEARCH_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/search.sql", import.meta.url),
);

/** pgvector's ceiling for a `vector` column. */
export const MAX_EMBEDDING_WIDTH = 16000;

/** The widest `vector` column pgvector's HNSW index takes. */
export const MAX_INDEXED_EMBEDDING_WIDTH = 2000;

/**
 * What the vector index holds of each embedding. `full`: the vector itself.
 * `half`: the vector cast to half precision, half the index's size, the row
 * keeping full precision. `binary`: one sign bit per dimension, compared by
 * Hamming distance, a thirty-second of the size, the leg re-ranking what the
 * index proposes by full-precision distance. The vector leg is bound with the
 * kind its app's index was built with, so it orders by the same expression.
 */
export type VectorIndexKind = "full" | "half" | "binary";

/** The widest embedding each index kind takes: pgvector's HNSW limits for `vector`, `halfvec` and `bit`, past the column's own. */
export const MAX_INDEXED_WIDTH: Readonly<Record<VectorIndexKind, number>> = Object.freeze({
  full: MAX_INDEXED_EMBEDDING_WIDTH,
  half: 4000,
  binary: MAX_EMBEDDING_WIDTH,
});

/** The vector index's name for each kind, so a migration can build one kind before it drops another. */
export const VECTOR_INDEX_NAME: Readonly<Record<VectorIndexKind, string>> = Object.freeze({
  full: "idx_search_entries_embedding",
  half: "idx_search_entries_embedding_half",
  binary: "idx_search_entries_embedding_binary",
});

/** Checks an index kind; `undefined` is `full`. */
export function vectorIndexKind(value: unknown): VectorIndexKind {
  const kind = value ?? "full";
  if (kind !== "full" && kind !== "half" && kind !== "binary") {
    throw new Error(`runtime-pg: the vector index "${String(kind)}" is not full, half or binary.`);
  }
  return kind;
}

/** pgvector's HNSW operator class for each distance. */
const DISTANCE_OPERATOR_CLASS: Readonly<Record<EmbeddingDistance, string>> = {
  cosine: "vector_cosine_ops",
  l2: "vector_l2_ops",
  inner_product: "vector_ip_ops",
};

/** pgvector's HNSW operator class for each distance over `halfvec`. */
const HALF_OPERATOR_CLASS: Readonly<Record<EmbeddingDistance, string>> = {
  cosine: "halfvec_cosine_ops",
  l2: "halfvec_l2_ops",
  inner_product: "halfvec_ip_ops",
};

export interface SearchMigrationOptions {
  /** The embedder's vector width, fixed when the column is created. */
  embeddingWidth: number;
  /**
   * The embedder's distance, which the vector index is built for and
   * `vectorLeg` orders by. Default `"cosine"`.
   */
  distance?: EmbeddingDistance;
  /** The search domain's schema. Default `"search"`; a lowercase identifier. */
  schema?: string;
  /** The text search configuration the keyword vector is built with. Default `"simple"`, which stems no language. */
  textSearchConfig?: string;
  /**
   * What the vector index holds: `"full"` (default), `"half"` or `"binary"`.
   * The app's `vectorLeg` is bound with the same kind.
   */
  vectorIndex?: VectorIndexKind;
}

export interface VectorIndexOptions {
  /** The embedding column's width. */
  embeddingWidth: number;
  /** Default `"cosine"`. */
  distance?: EmbeddingDistance;
  /** Default `"search"`. */
  schema?: string;
  /** Default `"full"`. */
  vectorIndex?: VectorIndexKind;
}

function widthOf(width: unknown): number {
  if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > MAX_EMBEDDING_WIDTH) {
    throw new Error(
      `runtime-pg: embedding width "${String(width)}" is not an integer from 1 to ${MAX_EMBEDDING_WIDTH}.`,
    );
  }
  return width;
}

function distanceOf(value: unknown): EmbeddingDistance {
  const distance = value ?? "cosine";
  if (typeof distance !== "string" || !Object.hasOwn(DISTANCE_OPERATOR_CLASS, distance)) {
    throw new Error(`runtime-pg: the embedding distance "${String(distance)}" is not cosine, l2 or inner_product.`);
  }
  return distance as EmbeddingDistance;
}

const KIND_TEXT: Readonly<Record<VectorIndexKind, string>> = { full: "full precision", half: "half precision", binary: "binary quantized" };

/**
 * The build of the index of `options`' kind, from its name to the end of the
 * statement; throws past the kind's widest. With `vector`, pgvector's
 * operator classes, types and functions are named in that schema; without
 * it, unqualified, as the first install has always named them.
 */
function indexBuild(options: VectorIndexOptions, head: string, vector?: string): string {
  const width = widthOf(options.embeddingWidth);
  const distance = distanceOf(options.distance);
  const kind = vectorIndexKind(options.vectorIndex);
  const schema = assertIdentifier(options.schema ?? "search", "search schema");
  if (width > MAX_INDEXED_WIDTH[kind]) {
    throw new Error(
      `runtime-pg: a ${KIND_TEXT[kind]} vector index takes at most ${MAX_INDEXED_WIDTH[kind]} dimensions, and the embedding has ${width}.`,
    );
  }
  const named = (name: string): string => (vector === undefined ? name : `${vector}.${name}`);
  // `bit` is PostgreSQL's own type; the rest are pgvector's.
  const expression = {
    full: `embedding ${named(DISTANCE_OPERATOR_CLASS[distance])}`,
    half: `(embedding::${named("halfvec")}(${width})) ${named(HALF_OPERATOR_CLASS[distance])}`,
    binary: `(${named("binary_quantize")}(embedding)::bit(${width})) ${named("bit_hamming_ops")}`,
  }[kind];
  return [`${head} ${VECTOR_INDEX_NAME[kind]}`, `  ON ${schema}.search_entries USING hnsw (${expression});`].join("\n");
}

/**
 * The statement that builds the vector index of `vectorIndex`'s kind, or
 * `undefined` where the width passes that kind's widest. The search migration
 * renders it into the first install, where the table is empty.
 */
export function renderVectorIndex(options: VectorIndexOptions): string | undefined {
  const width = widthOf(options.embeddingWidth);
  if (width > MAX_INDEXED_WIDTH[vectorIndexKind(options.vectorIndex)]) return undefined;
  return indexBuild(options, "CREATE INDEX");
}

export interface VectorIndexSwitchOptions extends VectorIndexOptions {
  /** The kind of index the app has now. */
  replacing: VectorIndexKind;
  /** The schema `vector` is installed in, as `vectorLeg` is given it. Default `"public"`; a lowercase identifier. */
  vectorSchema?: string;
}

/** The two migration files that move an app with entries from one kind of vector index to another. */
export interface VectorIndexSwitch {
  /** Builds the new kind's index; taken before the deploy that binds `vectorLeg` with the new kind. */
  build: string;
  /** Drops the old kind's index; taken in a later migration, after that deploy. */
  drop: string;
}

/**
 * The forward migrations (`DATA-04`) an app already running takes to change
 * the kind of its vector index, each a file whose first line is
 * `NO_TRANSACTION_MARKER`, so no write waits on either. `build` is
 * `CREATE INDEX CONCURRENTLY IF NOT EXISTS` of the new kind; the app takes it,
 * then deploys `vectorLeg` bound with the new kind, then takes `drop`,
 * `DROP INDEX CONCURRENTLY IF EXISTS` of the old (`VECTOR_INDEX_NAME`). Both
 * indexes exist from the build to the drop, so the leg the app runs always
 * has its index. The runner drops an invalid index a failed build left before
 * building again, so each file is safe to run again. `build` names pgvector's
 * operator class, types and functions in `vectorSchema`, so it resolves under
 * any `search_path`; the migration owner needs `USAGE` there, which
 * `searchTableGrants` renders when given the owner. Throws where the width
 * passes the new kind's widest, or where the kind would replace itself.
 */
export function renderVectorIndexSwitch(options: VectorIndexSwitchOptions): VectorIndexSwitch {
  const kind = vectorIndexKind(options.vectorIndex);
  const replacing = vectorIndexKind(options.replacing);
  if (replacing === kind) throw new Error(`runtime-pg: the vector index is already "${kind}"; there is nothing to replace.`);
  const schema = assertIdentifier(options.schema ?? "search", "search schema");
  const vector = assertIdentifier(options.vectorSchema ?? "public", "vector schema");
  const build = [
    NO_TRANSACTION_MARKER,
    `-- The search table gains a ${KIND_TEXT[kind]} vector index, built without blocking`,
    `-- writes beside the ${KIND_TEXT[replacing]} one. Take it before the deploy that binds`,
    `-- vectorLeg with vectorIndex "${kind}"; the ${KIND_TEXT[replacing]} index is dropped by a later migration.`,
    indexBuild({ ...options, schema }, ["CREATE INDEX CONCURRENTLY", "IF NOT EXISTS"].join(" "), vector),
    "",
  ].join("\n");
  const drop = [
    NO_TRANSACTION_MARKER,
    `-- The ${KIND_TEXT[replacing]} vector index goes, without blocking writes, now that`,
    `-- vectorLeg is bound with vectorIndex "${kind}" and reads the ${KIND_TEXT[kind]} one.`,
    ["DROP INDEX CONCURRENTLY", "IF EXISTS", `${schema}.${VECTOR_INDEX_NAME[replacing]};`].join(" "),
    "",
  ].join("\n");
  return { build, drop };
}

/** The table names the migration rendered for `schema` creates. */
export function searchTables(schema = "search"): SearchTables {
  const name = assertIdentifier(schema, "search schema");
  return {
    search_entries: `${name}.search_entries`,
    shared_keys: `${name}.shared_keys`,
    resource_types: `${name}.resource_types`,
    search_entries_read: `${name}.search_entries_read`,
    shared_keys_read: `${name}.shared_keys_read`,
  };
}

/** What the search migration says above each kind of vector index. */
const VECTOR_INDEX_COMMENT: Readonly<Record<VectorIndexKind, readonly string[]>> = {
  full: [
    "-- The vector leg's index, built for the embedder's distance with pgvector's",
    "-- defaults. The leg orders by distance under the caller's permission in one",
    "-- statement, so the planner reads a narrow caller's entries and sorts them,",
    "-- and walks this index for a caller who may see much of the table.",
  ],
  half: [
    "-- The vector leg's index, of each embedding cast to half precision, built for",
    "-- the embedder's distance with pgvector's defaults; the row keeps full",
    "-- precision. The leg orders by the same cast under the caller's permission in",
    "-- one statement, so the planner reads a narrow caller's entries and sorts",
    "-- them, and walks this index for a caller who may see much of the table.",
  ],
  binary: [
    "-- The vector leg's index, of each embedding's sign bits compared by Hamming",
    "-- distance, with pgvector's defaults; the row keeps full precision. The leg",
    "-- walks it for candidates under the caller's permission and orders them by",
    "-- full-precision distance in the same statement.",
  ],
};

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderSearchMigration(options: SearchMigrationOptions): string {
  const width = widthOf(options.embeddingWidth);
  const kind = vectorIndexKind(options.vectorIndex);
  const schema = assertIdentifier(options.schema ?? "search", "search schema");
  const index = renderVectorIndex({ ...options, schema });
  return renderTemplate(
    SEARCH_MIGRATION_TEMPLATE,
    {
      SCHEMA: schema,
      TEXT_SEARCH_CONFIG: assertIdentifier(options.textSearchConfig ?? "simple", "text search configuration"),
      EMBEDDING_WIDTH: String(width),
      VECTOR_INDEX:
        index === undefined
          ? [
              `-- No vector index: pgvector's HNSW index takes a ${kind === "half" ? "half-precision vector" : "vector"} of at most ${MAX_INDEXED_WIDTH[kind]}`,
              `-- dimensions and this column has ${width}. The vector leg reads the entries the`,
              "-- caller may see and sorts them by distance, which is the exact answer and",
              "-- costs a caller who may see much of a large table a sort of all of it.",
            ].join("\n")
          : [...VECTOR_INDEX_COMMENT[kind], index].join("\n"),
    },
    "search",
  );
}

export type { SearchProjection, SearchRecord, SharedKey } from "@yourfriendaaron/capability";

export interface PgSearchProjectionConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `SEARCH_TABLES`; `searchTables(schema)` for another schema. */
  tables?: SearchTables;
  /** Stamps a soft delete. */
  now?: () => Date;
}

/** The search-projection port over PostgreSQL: every call runs on the unit's handle. */
export type PgSearchProjection = SearchProjectionPort;

const KEY_KIND = /^[a-z][a-z0-9_]*$/;

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`runtime-pg: a search entry's ${what} must be a non-empty string.`);
  }
  return value;
}

function recordOf(record: SearchRecord): [string, string] {
  return [text(record.resource_type, "resource_type"), text(record.row_id, "row_id")];
}

/** Distinct pairs, in the order given. */
export function keysOf(keys: readonly SharedKey[]): { kinds: string[]; values: string[] } {
  const seen = new Set<string>();
  const kinds: string[] = [];
  const values: string[] = [];
  for (const key of keys) {
    if (typeof key.key_kind !== "string" || !KEY_KIND.test(key.key_kind)) {
      throw new Error(`runtime-pg: key kind "${String(key.key_kind)}" is not a lowercase snake_case name.`);
    }
    const value = text(key.normalised_value, `shared key "${key.key_kind}" value`);
    const pair = JSON.stringify([key.key_kind, value]);
    if (seen.has(pair)) continue;
    seen.add(pair);
    kinds.push(key.key_kind);
    values.push(value);
  }
  return { kinds, values };
}

export function createPgSearchProjection(config: PgSearchProjectionConfig): PgSearchProjection {
  const tables = config.tables ?? SEARCH_TABLES;
  const entries = assertTableName(tables.search_entries, "tables.search_entries");
  const keys = assertTableName(tables.shared_keys, "tables.shared_keys");
  const clock = clockOf(config);

  return {
    async project(tx: UnitHandle, entry: SearchProjection): Promise<void> {
      const [resourceType, rowId] = recordOf(entry);
      if (!isDataClass(entry.data_class)) {
        throw new Error(`runtime-pg: a search entry's data_class "${String(entry.data_class)}" is not a data class.`);
      }
      const card = text(entry.card_text, "card_text");
      const chunks = (entry.chunks ?? []).map((chunk, index) => text(chunk, `chunk ${index}`));
      const texts = chunks.length === 0 ? [card] : chunks.map((chunk) => `${card}\n\n${chunk}`);
      const shared = keysOf(entry.shared_keys ?? []);
      const governing = entry.governing_resource;
      const content = [
        governing === undefined ? null : text(governing.type, "governing resource type"),
        governing === undefined ? null : text(governing.id, "governing resource id"),
        entry.data_class,
        text(entry.title, "title"),
        JSON.stringify(entry.render_data ?? {}),
        text(entry.deep_link, "deep_link"),
        entry.source_updated_at,
      ];
      const db = config.handleOf(tx);

      const updated = await db.query(
        `UPDATE ${entries} AS e
            SET governing_resource_type = $3, governing_resource_id = $4, data_class = $5, title = $6,
                render_data = $7::jsonb, deep_link = $8, source_updated_at = $9::timestamptz,
                card_text = c.card_text, deleted_at = NULL
           FROM unnest($10::text[]) WITH ORDINALITY AS c (card_text, position)
          WHERE e.resource_type = $1 AND e.row_id = $2 AND e.chunk = c.position - 1
      RETURNING e.id, e.chunk`,
        [resourceType, rowId, ...content, texts],
      );
      const ids = new Map<number, unknown>(updated.rows.map((row) => [Number(row["chunk"]), row["id"]]));
      const missing = texts.map((_, index) => index).filter((index) => !ids.has(index));
      if (missing.length > 0) {
        const inserted = await db.query(
          `INSERT INTO ${entries}
                  (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title,
                   render_data, deep_link, source_updated_at, card_text)
           SELECT $1, $2, c.chunk, $3, $4, $5, $6, $7::jsonb, $8, $9::timestamptz, c.card_text
             FROM unnest($10::integer[], $11::text[]) AS c (chunk, card_text)
        RETURNING id, chunk`,
          [resourceType, rowId, ...content, missing, missing.map((index) => texts[index])],
        );
        for (const row of inserted.rows) ids.set(Number(row["chunk"]), row["id"]);
      }
      await db.query(`DELETE FROM ${entries} WHERE resource_type = $1 AND row_id = $2 AND chunk >= $3`, [
        resourceType,
        rowId,
        texts.length,
      ]);

      const first = ids.get(0);
      await db.query(`DELETE FROM ${keys} WHERE search_entry_id = $1`, [first]);
      if (shared.kinds.length > 0) {
        await db.query(
          `INSERT INTO ${keys} (search_entry_id, key_kind, normalised_value)
           SELECT $1, k.key_kind, k.normalised_value
             FROM unnest($2::text[], $3::text[]) AS k (key_kind, normalised_value)`,
          [first, shared.kinds, shared.values],
        );
      }
      recordSearchWrite(tx);
    },

    async markDeleted(tx: UnitHandle, record: SearchRecord): Promise<number> {
      const marked = await config.handleOf(tx).query(
        `UPDATE ${entries} SET deleted_at = $3::timestamptz WHERE resource_type = $1 AND row_id = $2 RETURNING id`,
        [...recordOf(record), clock()],
      );
      recordSearchWrite(tx);
      return marked.rows.length;
    },

    async remove(tx: UnitHandle, record: SearchRecord): Promise<number> {
      const db = config.handleOf(tx);
      const found = recordOf(record);
      await db.query(
        `DELETE FROM ${keys}
          WHERE search_entry_id IN (SELECT id FROM ${entries} WHERE resource_type = $1 AND row_id = $2)`,
        found,
      );
      const removed = await db.query(
        `DELETE FROM ${entries} WHERE resource_type = $1 AND row_id = $2 RETURNING id`,
        found,
      );
      recordSearchWrite(tx);
      return removed.rows.length;
    },
  };
}

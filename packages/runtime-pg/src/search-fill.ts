// SECURITY: the embedding fill's read and write of the search table, `contracts/security.md` "Security-sensitive paths".
/**
 * The embedding fill's side of an app's search table (`DATA-01`): which
 * entries carry no embedding of the bound model, and the write of each vector
 * beside its model id.
 *
 * Both statements run on the unit's handle as the search domain's runtime
 * role, under what `searchTableGrants` gives it where the app binds an
 * embedder: it reads through the read view and updates `embedding` and
 * `model_id` alone. The row-level security admits that update from the one
 * role holding the column grant.
 *
 * `pending` reads live entries of the resource types it is handed and of no
 * other, lowest id first and past the id it is handed, so a type held out of
 * the fill is never read here and one run walks on past an entry it could
 * not embed; a soft-deleted entry is neither read nor written. `store` writes a vector only where the
 * entry still holds the card text the vector was computed from: an entry
 * whose card changed between the read and the write keeps no embedding, and
 * the next run reads it again. The table's own trigger empties an embedding
 * whose card text changes afterwards, and a hard delete takes the embedding
 * with its row.
 *
 * Every table and schema name is checked as an identifier before it is
 * interpolated, and every value is bound (`SEC-06`).
 */

import { EMBEDDING_FILL_BATCH_MAX } from "@yourfriendaaron/capability";
import type { EmbeddedEntry, EmbeddingFillPort, UnembeddedEntry, UnitHandle } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { MAX_EMBEDDING_WIDTH } from "./search.js";
import { SEARCH_TABLES } from "./types.js";
import type { Queryable, SearchTables } from "./types.js";

export type { EmbeddedEntry, EmbeddingFillPort, UnembeddedEntry } from "@yourfriendaaron/capability";

export interface PgEmbeddingFillConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `SEARCH_TABLES`; `searchTables(schema)` for another schema. */
  tables?: SearchTables;
  /** The schema `vector` is installed in. Default `"public"`. */
  vectorSchema?: string;
  /**
   * The bound embedder's width, as the search migration was rendered with.
   * Where given, `store` refuses a vector of any other width with a named
   * error before it sends a statement, rather than the server's raw cast
   * failure.
   */
  width?: number;
}

/** The embedding fill port over PostgreSQL: both calls run on the unit's handle. */
export type PgEmbeddingFill = EmbeddingFillPort;

/** A search entry's id as text: the digits of a `bigint`. */
const ENTRY_ID = /^[0-9]{1,18}$/;

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`runtime-pg: the embedding fill's ${what} must be a non-empty string.`);
  }
  return value;
}

export function createPgEmbeddingFill(config: PgEmbeddingFillConfig): PgEmbeddingFill {
  const tables = config.tables ?? SEARCH_TABLES;
  const entries = assertTableName(tables.search_entries, "tables.search_entries");
  const entriesRead = assertTableName(tables.search_entries_read, "tables.search_entries_read");
  const schema = assertIdentifier(config.vectorSchema ?? "public", "vector schema");
  const width = config.width;
  if (width !== undefined && (!Number.isInteger(width) || width < 1 || width > MAX_EMBEDDING_WIDTH)) {
    throw new Error(`runtime-pg: the embedding fill's width "${String(width)}" is not a whole number from 1 to ${MAX_EMBEDDING_WIDTH}.`);
  }

  return {
    async pending(tx: UnitHandle, query): Promise<UnembeddedEntry[]> {
      const model = text(query.model_id, "model id");
      const limit = query.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > EMBEDDING_FILL_BATCH_MAX) {
        throw new Error(`runtime-pg: the embedding fill's limit "${String(limit)}" is not an integer from 1 to ${EMBEDDING_FILL_BATCH_MAX}.`);
      }
      const types = query.resource_types.map((type) => text(type, "resource type"));
      const after = query.after ?? "0";
      if (typeof after !== "string" || !ENTRY_ID.test(after)) {
        throw new Error(`runtime-pg: the embedding fill's "after" "${String(after)}" is not a search entry's id.`);
      }
      if (types.length === 0) return [];
      // No embedding, or another model's: three ranges of the model-id index, so a run with nothing owed reads no entry.
      const owed = ["e.model_id IS NULL", "e.model_id < $1::text", "e.model_id > $1::text"]
        .map(
          (other) => `(SELECT e.id, e.card_text FROM ${entriesRead} e
               WHERE e.deleted_at IS NULL AND ${other} AND e.resource_type = ANY($2::text[]) AND e.id > $4::bigint
               ORDER BY e.id
               LIMIT $3::integer)`,
        )
        .join(" UNION ALL ");
      // Assembled from the three reads above: the view's name was checked as an identifier and every value is bound.
      const statement = `SELECT p.id, p.card_text FROM (${owed}) p ORDER BY p.id LIMIT $3::integer`;
      const found = await config.handleOf(tx).query(statement, [model, types, limit, after]);
      return found.rows.map((row) => ({ id: String(row["id"]), card_text: String(row["card_text"]) }));
    },

    async store(tx: UnitHandle, batch): Promise<number> {
      const model = text(batch.model_id, "model id");
      const given = batch.entries.map((entry: EmbeddedEntry) => {
        const id = text(entry.id, "entry id");
        if (!ENTRY_ID.test(id)) throw new Error(`runtime-pg: the embedding fill's entry id "${id}" is not a search entry's id.`);
        const vector = entry.vector;
        if (!Array.isArray(vector) || vector.length === 0 || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
          throw new Error("runtime-pg: an embedding is a non-empty list of finite numbers.");
        }
        if (width !== undefined && vector.length !== width) {
          throw new Error(`runtime-pg: the embedding fill takes ${width} finite numbers.`);
        }
        return { id, card_text: text(entry.card_text, "entry text"), vector: `[${vector.join(",")}]` };
      });
      if (given.length === 0) return 0;
      if (new Set(given.map((entry) => entry.id)).size !== given.length) {
        throw new Error("runtime-pg: the embedding fill names an entry twice in one batch.");
      }
      // The text is compared as read, on the row as it stands when the write reaches it.
      const statement = `UPDATE ${entries} AS e
            SET embedding = u.embedding::${schema}.vector, model_id = $4::text
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u (id, card_text, embedding)
          WHERE e.id = u.id AND e.deleted_at IS NULL AND e.card_text = u.card_text
      RETURNING e.id`;
      const written = await config.handleOf(tx).query(statement, [
          given.map((entry) => entry.id),
          given.map((entry) => entry.card_text),
          given.map((entry) => entry.vector),
          model,
      ]);
      return written.rows.length;
    },
  };
}

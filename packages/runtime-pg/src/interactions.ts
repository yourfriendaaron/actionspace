/**
 * The interactions table over PostgreSQL (`MCP-34`, `MCP-35`): the
 * `InteractionStore` port the interaction tools and the action path take.
 * `renderInteractionsMigration` renders the table into the schema of the
 * domain whose agent asks; an app that offers no interaction tool renders
 * nothing and so runs no SQL for it.
 *
 * Every state move is one conditional `UPDATE`, so two answers racing on one
 * interaction leave one winner: `answer` moves a row only while it is the
 * subject's, `issued` and unexpired, under the row lock the update takes.
 */

import { fileURLToPath } from "node:url";
import { InteractionRecord } from "@yourfriendaaron/capability";
import type { InteractionStore, UnitHandle } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { storedJson } from "./stored-json.js";
import type { Queryable } from "./types.js";

export const INTERACTIONS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/interactions.sql", import.meta.url),
);

export interface InteractionsMigrationOptions {
  /** The schema of the domain whose agent asks; a lowercase identifier. */
  schema: string;
}

/** The interactions table of the domain whose schema is `schema`. */
export function interactionsTable(schema: string): string {
  return `${assertIdentifier(schema, "interactions schema")}.interactions`;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderInteractionsMigration(options: InteractionsMigrationOptions): string {
  const schema = assertIdentifier(options.schema, "interactions schema");
  return renderTemplate(INTERACTIONS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "interactions");
}

export interface PgInteractionsConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** `interactionsTable(schema)`. */
  table: string;
}

const COLUMNS = "id, subject, context_id, tool, spec, state, issued_at, expires_at, answered_at, answer";

function dateOf(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

/** A row read back through the record's own schema: a row the schema refuses is a defect, never served. */
function recordOf(row: Record<string, unknown>): InteractionRecord {
  return InteractionRecord.parse({
    id: row["id"],
    subject: row["subject"],
    context_id: row["context_id"],
    tool: row["tool"],
    spec: row["spec"],
    status: row["state"],
    issued_at: dateOf(row["issued_at"]),
    expires_at: dateOf(row["expires_at"]),
    answered_at: dateOf(row["answered_at"]),
    answer: row["answer"] ?? null,
  });
}

export function createPgInteractions(config: PgInteractionsConfig): InteractionStore {
  const table = assertTableName(config.table, "interactions table");
  const q = (unit: UnitHandle) => config.handleOf(unit);
  const insertSql = `INSERT INTO ${table} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::jsonb)`;
  const byIdSql = `SELECT ${COLUMNS} FROM ${table} WHERE id = $1`;
  const issuedSql = `SELECT ${COLUMNS} FROM ${table} WHERE subject = $1 AND context_id = $2 AND state = 'issued' AND expires_at > $3 ORDER BY issued_at, id`;
  return {
    async insert(unit, record) {
      await q(unit).query(
        insertSql,
        [
          record.id,
          record.subject,
          record.context_id,
          record.tool,
          storedJson(record.spec),
          record.status,
          record.issued_at,
          record.expires_at,
          record.answered_at,
          record.answer === null ? null : storedJson(record.answer),
        ],
      );
    },

    async get(unit, id) {
      const { rows } = await q(unit).query(byIdSql, [id]);
      return rows[0] === undefined ? undefined : recordOf(rows[0]);
    },

    async issued(unit, { subject, context_id, now }) {
      const { rows } = await q(unit).query(
        issuedSql,
        [subject, context_id, now],
      );
      return rows.map(recordOf);
    },

    async answer(unit, { id, subject, now, answer }) {
      const { rows } = await q(unit).query(
        `UPDATE ${table} SET state = 'answered', answered_at = $3, answer = $4::jsonb
          WHERE id = $1 AND subject = $2 AND state = 'issued' AND expires_at > $3
          RETURNING id`,
        [id, subject, now, storedJson(answer)],
      );
      return rows.length === 1;
    },

    async supersede(unit, { subject, context_id, except }) {
      const { rows } = await q(unit).query(
        `UPDATE ${table} SET state = 'superseded'
          WHERE subject = $1 AND context_id = $2 AND state = 'issued' AND ($3::text IS NULL OR id <> $3)
          RETURNING id`,
        [subject, context_id, except ?? null],
      );
      return rows.length;
    },

    async prune(unit, { before, limit }) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("runtime-pg: an interactions prune takes a positive limit.");
      const { rows } = await q(unit).query(
        `WITH doomed AS (
           SELECT id FROM ${table}
            WHERE expires_at <= $1
            LIMIT $2
            FOR UPDATE SKIP LOCKED
         )
         DELETE FROM ${table} AS t USING doomed
          WHERE t.id = doomed.id
         RETURNING t.id`,
        [before, limit],
      );
      return rows.length;
    },
  };
}

/**
 * The upload tickets table over PostgreSQL (`SEC-29`, `MCP-33`): the
 * `UploadTicketStore` port `createFileIntake` takes. `renderUploadTicketsMigration`
 * renders the table into the schema of the domain that takes files in; an app
 * that declares no file intake renders nothing and so runs no SQL for it.
 *
 * Every state move is one conditional `UPDATE`, so two uploads racing on one
 * ticket leave one winner: `consume` moves a row only while it is `issued`
 * and unexpired, under the row lock the update takes. The table holds the
 * ticket's SHA-256 alone, never the ticket.
 */

import { fileURLToPath } from "node:url";
import { FILE_REF_UNATTACHED_SECONDS } from "@yourfriendaaron/capability";
import type { UnitHandle, UploadTicketRecord, UploadTicketState, UploadTicketStore } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";

export const UPLOAD_TICKETS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/upload-tickets.sql", import.meta.url),
);

export interface UploadTicketsMigrationOptions {
  /** The schema of the domain that takes files in; a lowercase identifier. */
  schema: string;
}

/** The upload tickets table of the domain whose schema is `schema`. */
export function uploadTicketsTable(schema: string): string {
  return `${assertIdentifier(schema, "upload tickets schema")}.upload_tickets`;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderUploadTicketsMigration(options: UploadTicketsMigrationOptions): string {
  const schema = assertIdentifier(options.schema, "upload tickets schema");
  return renderTemplate(UPLOAD_TICKETS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "upload-tickets");
}

export interface PgUploadTicketsConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** `uploadTicketsTable(schema)`. */
  table: string;
}

const COLUMNS =
  "id, ticket_hash, principal, owner, kind, file_name, media_type, size_bytes, sha256, state, expires_at, stored_id, content_type, uploaded_at, attached_at";

function dateOf(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

function recordOf(row: Record<string, unknown>): UploadTicketRecord {
  const expires = dateOf(row["expires_at"]);
  if (expires === null) throw new Error("runtime-pg: an upload ticket row has no expires_at.");
  return {
    id: String(row["id"]),
    ticket_hash: row["ticket_hash"] === null ? null : String(row["ticket_hash"]),
    principal: String(row["principal"]),
    owner: String(row["owner"]),
    kind: String(row["kind"]),
    file_name: String(row["file_name"]),
    media_type: String(row["media_type"]),
    size_bytes: Number(row["size_bytes"]),
    sha256: String(row["sha256"]),
    state: String(row["state"]) as UploadTicketState,
    expires_at: expires,
    stored_id: row["stored_id"] === null ? null : String(row["stored_id"]),
    content_type: row["content_type"] === null ? null : String(row["content_type"]),
    uploaded_at: dateOf(row["uploaded_at"]),
    attached_at: dateOf(row["attached_at"]),
  };
}

export function createPgUploadTickets(config: PgUploadTicketsConfig): UploadTicketStore {
  const table = assertTableName(config.table, "upload tickets table");
  const q = (unit: UnitHandle) => config.handleOf(unit);
  const insertSql = `INSERT INTO ${table} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`;
  const byHashSql = `SELECT ${COLUMNS} FROM ${table} WHERE ticket_hash = $1`;
  const byIdSql = `SELECT ${COLUMNS} FROM ${table} WHERE id = $1`;
  return {
    async insert(unit, row) {
      await q(unit).query(
        insertSql,
        [
          row.id,
          row.ticket_hash,
          row.principal,
          row.owner,
          row.kind,
          row.file_name,
          row.media_type,
          row.size_bytes,
          row.sha256,
          row.state,
          row.expires_at,
          row.stored_id,
          row.content_type,
          row.uploaded_at,
          row.attached_at,
        ],
      );
    },

    async findByTicketHash(unit, ticket_hash) {
      const { rows } = await q(unit).query(byHashSql, [ticket_hash]);
      return rows[0] === undefined ? undefined : recordOf(rows[0]);
    },

    async get(unit, id) {
      const { rows } = await q(unit).query(byIdSql, [id]);
      return rows[0] === undefined ? undefined : recordOf(rows[0]);
    },

    async consume(unit, { id, now, content_type }) {
      const { rows } = await q(unit).query(
        `UPDATE ${table} SET state = 'ready', uploaded_at = $2, content_type = $3
          WHERE id = $1 AND state = 'issued' AND expires_at > $2
          RETURNING id`,
        [id, now, content_type],
      );
      return rows.length === 1;
    },

    async stored(unit, { id, stored_id }) {
      await q(unit).query(`UPDATE ${table} SET stored_id = $2 WHERE id = $1 AND state = 'ready'`, [id, stored_id]);
    },

    async refuse(unit, { id }) {
      const { rows } = await q(unit).query(
        `UPDATE ${table} SET state = 'refused' WHERE id = $1 AND state = 'issued' RETURNING id`,
        [id],
      );
      return rows.length === 1;
    },

    async attach(unit, { id, now }) {
      await q(unit).query(`UPDATE ${table} SET state = 'attached', attached_at = $2 WHERE id = $1 AND state = 'ready'`, [id, now]);
    },

    async prune(unit, { now, limit }) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("runtime-pg: an upload tickets prune takes a positive limit.");
      const lapsed = new Date(now.getTime() - FILE_REF_UNATTACHED_SECONDS * 1000);
      const { rows } = await q(unit).query(
        `WITH doomed AS (
           SELECT id FROM ${table}
            WHERE (state = 'refused' AND expires_at <= $1)
               OR (state = 'issued' AND expires_at <= $2)
               OR (state = 'ready' AND uploaded_at <= $2)
               OR (state = 'attached' AND attached_at <= $2)
            LIMIT $3
            FOR UPDATE SKIP LOCKED
         )
         DELETE FROM ${table} AS t USING doomed
          WHERE t.id = doomed.id
         RETURNING t.id, t.ticket_hash, t.size_bytes, t.state, t.stored_id`,
        [now, lapsed, limit],
      );
      const unattached = rows
        .filter((row) => row["state"] === "ready" && row["stored_id"] !== null)
        .map((row) => String(row["stored_id"]));
      const ticketed = rows
        .filter((row) => row["ticket_hash"] !== null)
        .map((row) => ({ id: String(row["id"]), size_bytes: Number(row["size_bytes"]), stored_id: row["stored_id"] === null ? null : String(row["stored_id"]) }));
      return { deleted: rows.length, unattached, ticketed };
    },
  };
}

/**
 * The SQL store for the audit log. The same statements run in production and
 * against the live test tier; nothing branches per environment.
 *
 * `insertChained` runs in one transaction: head lock (`FOR UPDATE`), dedup
 * read, sequence draw, insert, head advance. The head lock is what prevents
 * a forked chain, and it also serializes the dedup read: the audit log's
 * primary key is `(id, ts)`, so only the lock keeps two concurrent posts of
 * one envelope id from both inserting.
 *
 * SECURITY: every statement is parameterized (`SEC-06`).
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import type { AuditRow } from "./chain.js";
import { chainHash } from "./chain.js";
import type { AuditStore, InsertOutcome } from "./write.js";

export type { SqlClient } from "../../db-client.js";
import type { SqlClient } from "../../db-client.js";

/** A `kernel.audit_log` row as the driver returns it: `seq` arrives as a string. */
export interface RawRow {
  id: string;
  seq: string | number;
  prev_hash: string;
  hash: string;
  envelope: unknown;
}

/** The selected row as the chain type has it. */
export function toRow(raw: RawRow): AuditRow {
  return {
    id: raw.id,
    seq: typeof raw.seq === "string" ? Number(raw.seq) : raw.seq,
    prev_hash: raw.prev_hash,
    hash: raw.hash,
    envelope: raw.envelope as AuditEnvelope,
  };
}

export function createAuditStore(client: SqlClient): AuditStore {
  return {
    async insertChained(envelope: AuditEnvelope): Promise<InsertOutcome> {
      // Lock the head before reading it and hold to commit: this lock
      // serializes predecessor selection (`AUD-13`) and the dedup read
      // below — the log's primary key is `(id, ts)`, so without the lock
      // two concurrent posts of one envelope id could both insert.
      const head = await client.query(
        "SELECT head_seq, head_hash FROM kernel.audit_chain_head WHERE id = 1 FOR UPDATE",
      );
      const headRow = head.rows[0] as
        | { head_seq: string | number; head_hash: string }
        | undefined;
      // The baseline seeds this row; an absent head would silently restart
      // the chain from genesis.
      if (!headRow) {
        throw new Error("kernel.audit_chain_head is missing its single seeded row");
      }
      const prevHash = headRow.head_hash;

      // A stored id reports success (`AUD-01`); an error would make the
      // app's drain retry forever.
      const dup = await client.query(
        `SELECT id FROM kernel.audit_log WHERE id = $1`,
        [envelope.id],
      );
      if (dup.rows.length > 0) {
        return { kind: "duplicate", id: envelope.id };
      }

      const next = await client.query("SELECT nextval('kernel.audit_seq') AS seq");
      const seq = Number((next.rows[0] as { seq: string | number }).seq);

      const hash = await chainHash(envelope, prevHash);

      await client.query(
        `INSERT INTO kernel.audit_log (id, ts, app, action, envelope, seq, prev_hash, hash)
         VALUES ($1, $2::timestamptz, $3, $4, $5::jsonb, $6, $7, $8)`,
        [
          envelope.id,
          envelope.ts,
          envelope.app,
          envelope.action,
          JSON.stringify(envelope),
          seq,
          prevHash,
          hash,
        ],
      );

      const advanced = await client.query(
        `UPDATE kernel.audit_chain_head SET head_seq = $1, head_hash = $2 WHERE id = 1 RETURNING head_seq`,
        [seq, hash],
      );
      if (advanced.rows.length === 0) {
        throw new Error("kernel.audit_chain_head is missing its single seeded row");
      }

      return { kind: "inserted", row: { id: envelope.id, seq, prev_hash: prevHash, hash, envelope } };
    },

    async list(opts = {}): Promise<AuditRow[]> {
      // One literal SQL string: absent filters are NULL parameters, so no SQL
      // text is ever assembled (`SEC-06`).
      const text = `SELECT id, seq, prev_hash, hash, envelope FROM kernel.audit_log
        WHERE ($1::text IS NULL OR envelope -> 'request' ->> 'correlation_id' = $1)
        AND ($2::text IS NULL OR envelope -> 'principal' ->> 'sub' = $2)
        AND ($3::text IS NULL OR app = $3)
        AND ($4::text IS NULL OR action = $4)
        AND ($5::timestamptz IS NULL OR ts >= $5)
        AND ($6::timestamptz IS NULL OR ts < $6)
        AND ($7::bigint IS NULL OR seq > $7)
        ORDER BY seq ASC LIMIT $8`;
      const result = await client.query(text, [
        opts.correlation_id ?? null,
        opts.principal_sub ?? null,
        opts.app ?? null,
        opts.action ?? null,
        opts.from_ts ?? null,
        opts.to_ts ?? null,
        opts.cursor !== undefined ? Number(opts.cursor) : null,
        opts.limit ?? 100,
      ]);
      return result.rows.map((raw) => toRow(raw as unknown as RawRow));
    },
  };
}

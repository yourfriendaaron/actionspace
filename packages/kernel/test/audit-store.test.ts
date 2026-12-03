/**
 * The SQL audit store over an in-memory Postgres: the head lock is taken
 * before the duplicate read (the log's primary key is `(id, ts)`, so the
 * lock is what keeps one envelope id from inserting twice), a redelivered
 * id answers `duplicate`, and an absent chain head refuses rather than
 * silently restarting the chain (`AUD-13`).
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import type { SqlClient } from "../src/db-client.js";
import { GENESIS_PREV_HASH } from "../src/db/audit/chain.js";
import { createAuditStore } from "../src/db/audit/store.js";

const TS = "2026-09-15T10:00:00.000Z";

function envelope(overrides: Partial<AuditEnvelope> = {}): AuditEnvelope {
  return {
    id: "aud_01K5AAAAAAAAAAAAAAAAAAAAAA",
    ts: TS,
    app: "kernel",
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    action: "kernel.grant_role",
    result: "success",
    surface: "rest",
    principal: { sub: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", type: "user", jti: "tok_01K5AAAAAAAAAAAAAAAAAAAAAA" },
    acting_for: { sub: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", type: "user" },
    resource: { type: "kernel.grant", id: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA:kernel:admin" },
    request: { id: "req_1", correlation_id: "cor_1" },
    ...overrides,
  };
}

type StoredRow = {
  id: string;
  ts: string;
  seq: number;
  prev_hash: string;
  hash: string;
};

/** A Postgres-shaped fake: the log keyed by `(id, ts)`, one seeded head row. */
function fakeDb(opts: { headRow?: boolean; headUpdateLands?: boolean } = {}) {
  const rows: StoredRow[] = [];
  const statements: string[] = [];
  let head = { head_seq: "0", head_hash: GENESIS_PREV_HASH };
  let nextSeq = 0;
  const client: SqlClient = {
    async query(text: string, values?: readonly unknown[]) {
      statements.push(text);
      if (text.includes("FOR UPDATE")) {
        return { rows: opts.headRow === false ? [] : [head] };
      }
      if (text.includes("SELECT id FROM kernel.audit_log WHERE id = $1")) {
        return { rows: rows.filter((row) => row.id === values![0]) };
      }
      if (text.includes("nextval")) {
        nextSeq += 1;
        return { rows: [{ seq: String(nextSeq) }] };
      }
      if (text.startsWith("INSERT INTO kernel.audit_log")) {
        const [id, ts, , , , seq, prevHash, hash] = values as [string, string, string, string, string, number, string, string];
        rows.push({ id, ts, seq: Number(seq), prev_hash: prevHash, hash });
        return { rows: [] };
      }
      if (text.startsWith("UPDATE kernel.audit_chain_head")) {
        head = { head_seq: String(values![0]), head_hash: String(values![1]) };
        return { rows: opts.headUpdateLands === false ? [] : [{ head_seq: head.head_seq }] };
      }
      throw new Error(`unhandled statement: ${text}`);
    },
  };
  return { client, rows, statements };
}

describe("the SQL audit store", () => {
  it("locks the head before the duplicate read, and one id stores once", async () => {
    const db = fakeDb();
    const store = createAuditStore(db.client);
    const first = await store.insertChained(envelope());
    expect(first.kind).toBe("inserted");
    // A concurrent second post of the same id waits on the head lock, then
    // sees the first post's row whatever `ts` it carries.
    const second = await store.insertChained(envelope({ ts: "2026-09-15T11:00:00.000Z" }));
    expect(second).toEqual({ kind: "duplicate", id: envelope().id });
    expect(db.rows).toHaveLength(1);
    const lockAt = db.statements.findIndex((s) => s.includes("FOR UPDATE"));
    const dupAt = db.statements.findIndex((s) => s.includes("SELECT id FROM kernel.audit_log"));
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(dupAt).toBeGreaterThan(lockAt);
  });

  it("refuses when the seeded chain head row is absent", async () => {
    const db = fakeDb({ headRow: false });
    await expect(createAuditStore(db.client).insertChained(envelope())).rejects.toThrow(
      /audit_chain_head is missing/,
    );
    expect(db.rows).toHaveLength(0);
  });

  it("refuses when the head advance lands on no row", async () => {
    const db = fakeDb({ headUpdateLands: false });
    await expect(createAuditStore(db.client).insertChained(envelope())).rejects.toThrow(
      /audit_chain_head is missing/,
    );
  });
});

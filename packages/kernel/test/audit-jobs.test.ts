/**
 * The audit jobs over a scripted client: the retention job's injected build
 * stamp (`AUD-06` 6c), read only when a period drops, inside that period's
 * transaction, rolling the drop back when it cannot be read; and the chain
 * reads, which walk an unanchored range a page at a time (`AUD-14`).
 */

import { describe, expect, it } from "vitest";
import type { SqlClient } from "../src/db-client.js";
import type { AuditRow } from "../src/db/audit/chain.js";
import { chainHash, GENESIS_PREV_HASH } from "../src/db/audit/chain.js";
import {
  anchorPeriod,
  defaultPruneReason,
  PRUNE_AUDIT_PERIOD_ACTION,
  pruneAuditPeriodEnvelope,
  runRetention,
  VERIFY_PAGE_ROWS,
  verifyFromLastAnchor,
} from "../src/db/audit/jobs.js";
import { validateEnvelope } from "../src/db/audit/write.js";

const STAMP = "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a";
const NOW = "2026-09-15T00:00:00Z";

/** A database holding one exported anchor for 2024-01 whose partition still exists. */
function scripted(anchors: boolean): { client: SqlClient; statements: string[]; inserted: unknown[] } {
  const statements: string[] = [];
  const inserted: unknown[] = [];
  const client: SqlClient = {
    query: async (text, values = []) => {
      statements.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
      if (text.includes("FROM kernel.audit_anchors") && text.includes("period < $1")) {
        return {
          rows: anchors
            ? [{ period: "2024-01", exported_at: "2024-02-02T00:00:00Z", head_seq: 10, head_hash: "h", rows: 4 }]
            : [],
        };
      }
      if (text.includes("max(head_seq)")) return { rows: [{ seq: 10 }] };
      if (text.includes("to_regclass")) return { rows: [{ t: "kernel.audit_log_2024_01" }] };
      if (text.includes("nextval")) return { rows: [{ seq: 11 }] };
      if (text.includes("FROM kernel.audit_chain_head")) return { rows: [{ head_seq: 10, head_hash: "h" }] };
      if (text.startsWith("UPDATE kernel.audit_chain_head")) return { rows: [{ head_seq: 11 }] };
      if (text.startsWith("INSERT INTO kernel.audit_log")) inserted.push(JSON.parse(String(values[4])));
      return { rows: [] };
    },
  };
  return { client, statements, inserted };
}

describe("the prune row's build stamp", () => {
  it("carries the stamp it is given and passes the write path's validation", () => {
    const envelope = pruneAuditPeriodEnvelope({
      period: "2024-01",
      anchor: { head_seq: 10, head_hash: "h", rows: 4 },
      now: NOW,
      build_stamp: STAMP,
    });
    expect(envelope.build_stamp).toBe(STAMP);
    expect(envelope.action).toBe(PRUNE_AUDIT_PERIOD_ACTION);
    expect(() => validateEnvelope(envelope)).not.toThrow();
  });

  it("carries the neutral reason unless the adopter passes its own wording", () => {
    const row = { period: "2024-01", anchor: { head_seq: 10, head_hash: "h", rows: 4 }, now: NOW, build_stamp: STAMP };
    expect(pruneAuditPeriodEnvelope(row).reason).toBe(defaultPruneReason("2024-01"));
    expect(pruneAuditPeriodEnvelope({ ...row, reason: "kept wording 2024-01" }).reason).toBe("kept wording 2024-01");
  });

  it("is not read when no period drops", async () => {
    const { client } = scripted(false);
    let reads = 0;
    const report = await runRetention(client, {
      now: NOW,
      retention_months: 24,
      build_stamp: () => {
        reads += 1;
        return STAMP;
      },
    });
    expect(report).toEqual({ dropped: [], held: false, pending_export: [] });
    expect(reads).toBe(0);
  });

  it("stamps the row a dropped period leaves, in the drop's transaction", async () => {
    const { client, statements, inserted } = scripted(true);
    const report = await runRetention(client, { now: NOW, retention_months: 24, build_stamp: () => STAMP });
    expect(report.dropped).toEqual(["2024-01"]);
    expect(inserted).toMatchObject([{ build_stamp: STAMP, action: PRUNE_AUDIT_PERIOD_ACTION }]);
    const begin = statements.indexOf("BEGIN");
    expect(statements.slice(begin).at(-2)).toBe("DROP TABLE kernel.audit_log_2024_01");
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("keeps a period when a hold is set after the run began (AUD-15a)", async () => {
    const { client, statements } = scripted(true);
    let held = false;
    const flagged: SqlClient = {
      query: async (sql, values) => {
        const answer = await client.query(sql, values);
        return sql.includes("FROM kernel.audit_retention_flags") && held ? { rows: [{ flag: "legal_hold" }] } : answer;
      },
    };
    const report = await runRetention(flagged, {
      now: NOW,
      retention_months: 24,
      build_stamp: () => {
        // Another session's hold commits while the period's transaction is open.
        held = true;
        return STAMP;
      },
    });
    expect(report.dropped).toEqual([]);
    expect(statements).not.toContain("DROP TABLE kernel.audit_log_2024_01");
  });

  it("rolls the drop back when the stamp cannot be read", async () => {
    const { client, statements } = scripted(true);
    await expect(
      runRetention(client, {
        now: NOW,
        retention_months: 24,
        build_stamp: () => {
          throw new Error("BUILD_STAMP is not set");
        },
      }),
    ).rejects.toThrow(/BUILD_STAMP/);
    expect(statements).not.toContain("DROP TABLE kernel.audit_log_2024_01");
    expect(statements.at(-1)).toBe("ROLLBACK");
  });
});

/** A stored chain of `count` rows, hashed the way the store hashes one. */
async function chainOf(count: number): Promise<AuditRow[]> {
  const rows: AuditRow[] = [];
  let prev = GENESIS_PREV_HASH;
  for (let seq = 1; seq <= count; seq += 1) {
    const envelope = pruneAuditPeriodEnvelope({
      period: "2024-01",
      anchor: { head_seq: seq, head_hash: prev, rows: 0 },
      now: NOW,
      build_stamp: STAMP,
    });
    const hash = await chainHash(envelope, prev);
    rows.push({ id: envelope.id, seq, prev_hash: prev, hash, envelope });
    prev = hash;
  }
  return rows;
}

interface PageRead {
  after: number;
  through: number | null;
  limit: number;
}

/** The log served a page per `LIMIT`, plus the verifier's flag write. */
function logDb(rows: AuditRow[], anchor: { head_seq: number; head_hash: string } | null) {
  const reads: PageRead[] = [];
  const flags: unknown[][] = [];
  const page = (values: readonly unknown[]) => {
    const [after, through, limit] = values as [number, number | null, number];
    reads.push({ after, through, limit });
    return rows
      .filter((row) => row.seq > after && (through === null || row.seq <= through))
      .slice(0, limit) as unknown as Record<string, unknown>[];
  };
  const client: SqlClient = {
    query: async (text, values = []) => {
      if (text.includes("FROM kernel.audit_anchors")) {
        return { rows: (anchor === null ? [] : [anchor]) as unknown as Record<string, unknown>[] };
      }
      if (text.includes("FROM kernel.audit_log")) return { rows: page(values) };
      if (text.includes("INSERT INTO kernel.audit_retention_flags")) {
        flags.push([...values]);
        return { rows: [] };
      }
      throw new Error(`unhandled statement: ${text}`);
    },
  };
  return { client, reads, flags };
}

/** The anchor job's reads: the period's row count, its head, and the chain below it. */
function anchorDb(rows: AuditRow[]) {
  const reads: PageRead[] = [];
  const inserted: unknown[][] = [];
  const client: SqlClient = {
    query: async (text, values = []) => {
      if (text.includes("count(*) AS rows")) return { rows: [{ rows: rows.length }] };
      if (text.includes("max(seq)")) return { rows: [{ seq: rows.at(-1)?.seq ?? null }] };
      if (text.includes("FROM kernel.audit_log")) {
        const [after, through, limit] = values as [number, number | null, number];
        reads.push({ after, through, limit });
        return {
          rows: rows
            .filter((row) => row.seq > after && (through === null || row.seq <= through))
            .slice(0, limit) as unknown as Record<string, unknown>[],
        };
      }
      if (text.includes("FROM kernel.audit_anchors")) return { rows: [] };
      if (text.startsWith("INSERT INTO kernel.audit_anchors")) {
        inserted.push([...values]);
        return { rows: [] };
      }
      throw new Error(`unhandled statement: ${text}`);
    },
  };
  return { client, reads, inserted };
}

describe("the chain reads (AUD-14)", () => {
  it("walks the log after the anchor a page at a time, holding only the running head", async () => {
    const rows = await chainOf(VERIFY_PAGE_ROWS + 2);
    const { client, reads } = logDb(rows, { head_seq: 0, head_hash: GENESIS_PREV_HASH });
    const report = await verifyFromLastAnchor(client);
    expect(report).toEqual({ ok: true, head: { seq: rows.length, hash: rows.at(-1)!.hash } });
    expect(reads).toEqual([
      { after: 0, through: null, limit: VERIFY_PAGE_ROWS },
      { after: VERIFY_PAGE_ROWS, through: null, limit: VERIFY_PAGE_ROWS },
    ]);
  });

  it("checks a page's first link against the head the last page ended on", async () => {
    const rows = await chainOf(VERIFY_PAGE_ROWS + 2);
    const boundary = rows[VERIFY_PAGE_ROWS]!;
    boundary.prev_hash = "0".repeat(64);
    const { client, flags } = logDb(rows, { head_seq: 0, head_hash: GENESIS_PREV_HASH });
    expect(await verifyFromLastAnchor(client)).toMatchObject({
      ok: false,
      broken_at: { seq: boundary.seq, id: boundary.id },
    });
    expect(flags).toEqual([["verification_failed", "verifier"]]);
  });

  it("marks an anchor mismatch when the first row after the anchor does not link to its head", async () => {
    const rows = await chainOf(3);
    rows[0]!.prev_hash = "0".repeat(64);
    const { client } = logDb(rows, { head_seq: 0, head_hash: GENESIS_PREV_HASH });
    expect(await verifyFromLastAnchor(client)).toMatchObject({
      ok: false,
      broken_at: { seq: rows[0]!.seq, id: rows[0]!.id },
      anchor_mismatch: true,
    });
  });

  it("answers ok for a log with nothing past the anchor, on the anchor's word", async () => {
    const rows = await chainOf(3);
    const anchor = { head_seq: 3, head_hash: rows.at(-1)!.hash };
    const { client, reads } = logDb(rows, anchor);
    expect(await verifyFromLastAnchor(client)).toEqual({
      ok: true,
      head: { seq: 3, hash: anchor.head_hash },
    });
    expect(reads).toEqual([{ after: 3, through: null, limit: VERIFY_PAGE_ROWS }]);
  });

  it("verifies a period through its head a page at a time before anchoring", async () => {
    const rows = await chainOf(VERIFY_PAGE_ROWS + 2);
    const { client, reads, inserted } = anchorDb(rows);
    const report = await anchorPeriod(client, "2024-01");
    expect({ seq: report.head_seq, hash: report.head_hash }).toEqual({
      seq: rows.length,
      hash: rows.at(-1)!.hash,
    });
    expect(reads).toEqual([
      { after: 0, through: rows.length, limit: VERIFY_PAGE_ROWS },
      { after: VERIFY_PAGE_ROWS, through: rows.length, limit: VERIFY_PAGE_ROWS },
    ]);
    expect(inserted).toHaveLength(1);
  });

  it("refuses to anchor a chain that fails verification in a later page", async () => {
    const rows = await chainOf(VERIFY_PAGE_ROWS + 2);
    rows[VERIFY_PAGE_ROWS]!.hash = "0".repeat(64);
    const { client, inserted } = anchorDb(rows);
    await expect(anchorPeriod(client, "2024-01")).rejects.toThrow(/fails verification/);
    expect(inserted).toEqual([]);
  });
});

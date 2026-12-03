/**
 * The change marks (`DATA-14`, `ARCH-21a`): the rendered migration, the
 * least-privilege grants, the mark insert and the cursor read's SQL, and the
 * prune's cutoff and batch loop. The real server behaviour is
 * `test/live/change-marks.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  CHANGE_MARK_RETENTION_HOURS,
  CHANGE_MARK_TABLES,
  CHANGE_MARKS_SCHEMA,
  changeMarksTableGrants,
  changeMarksTables,
  createPgChangeMarks,
  pruneChangeMarks,
  renderChangeMarksMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

const TABLE = CHANGE_MARK_TABLES;

function recorder(result: { rows: Record<string, unknown>[] } = { rows: [] }) {
  const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
  const db: Queryable = {
    query: async (text, values) => {
      calls.push({ text, values });
      return result;
    },
  };
  return { db, calls };
}

const handle = { handle: {} };

describe("the change-marks migration", () => {
  it("creates the marks and the one-row watermark, with the cursor and prune indexes", () => {
    const sql = renderChangeMarksMigration();
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS ${CHANGE_MARKS_SCHEMA}`);
    expect(sql).toContain(`CREATE TABLE ${CHANGE_MARKS_SCHEMA}.change_marks`);
    expect(sql).toContain("xid xid8 DEFAULT pg_current_xact_id() NOT NULL");
    expect(sql).toContain("at timestamptz DEFAULT now() NOT NULL");
    expect(sql).toContain(`CREATE INDEX idx_change_marks_xid ON ${CHANGE_MARKS_SCHEMA}.change_marks (xid)`);
    expect(sql).toContain(`CREATE INDEX idx_change_marks_at ON ${CHANGE_MARKS_SCHEMA}.change_marks (at)`);
    expect(sql).toContain(`CREATE TABLE ${CHANGE_MARKS_SCHEMA}.change_mark_watermark`);
    expect(sql).toContain("INSERT INTO " + CHANGE_MARKS_SCHEMA + ".change_mark_watermark (pruned_below) VALUES (pg_current_xact_id())");
  });

  it("renders another schema, and refuses one that is no identifier", () => {
    expect(renderChangeMarksMigration({ schema: "ops_changes" })).toContain("ops_changes.change_marks");
    expect(() => changeMarksTables('x"; DROP TABLE t; --')).toThrow(/lowercase identifier/);
  });
});

describe("changeMarksTableGrants", () => {
  const roles = { writers: ["crm_runtime", "billing_runtime"], reader: "changes_runtime", prune: "changes_prune" };

  it("gives each writer the insert and the id sequence, the reader the cursor columns, the prune its delete", () => {
    const grants = changeMarksTableGrants(roles);
    expect(grants).toEqual(
      expect.arrayContaining([
        "GRANT USAGE ON SCHEMA changes TO changes_runtime",
        "GRANT USAGE ON SCHEMA changes TO changes_prune",
        "GRANT USAGE ON SCHEMA changes TO crm_runtime",
        "GRANT USAGE ON SCHEMA changes TO billing_runtime",
        "GRANT USAGE ON SEQUENCE changes.change_marks_id_seq TO crm_runtime",
        "GRANT INSERT (resource_type) ON TABLE changes.change_marks TO crm_runtime",
        "GRANT SELECT (resource_type, xid) ON TABLE changes.change_marks TO changes_runtime",
        "GRANT SELECT (pruned_below) ON TABLE changes.change_mark_watermark TO changes_runtime",
        "GRANT SELECT (ctid, at, xid) ON TABLE changes.change_marks TO changes_prune",
        "GRANT DELETE ON TABLE changes.change_marks TO changes_prune",
        "GRANT SELECT (pruned_below), UPDATE (pruned_below) ON TABLE changes.change_mark_watermark TO changes_prune",
      ]),
    );
    expect(grants.every((statement) => statement.startsWith("GRANT"))).toBe(true);
  });

  it("refuses a role that would hold another's grants, and an injected name", () => {
    expect(() => changeMarksTableGrants({ ...roles, prune: "changes_runtime" })).toThrow(/distinct/);
    expect(() => changeMarksTableGrants({ ...roles, reader: 'x"; DROP TABLE t; --' })).toThrow(/lowercase identifier/);
  });

  it("takes another schema's tables", () => {
    const grants = changeMarksTableGrants(roles, changeMarksTables("ops_changes"));
    expect(grants).toContain("GRANT SELECT (resource_type, xid) ON TABLE ops_changes.change_marks TO changes_runtime");
    expect(grants).toContain("GRANT DELETE ON TABLE ops_changes.change_marks TO changes_prune");
    expect(grants).toContain("GRANT USAGE ON SEQUENCE ops_changes.change_marks_id_seq TO crm_runtime");
  });
});

describe("createPgChangeMarks", () => {
  it("inserts the resource type alone, so id, xid and at take the table's defaults", async () => {
    const { db, calls } = recorder({ rows: [{ n: 1 }] });
    const store = createPgChangeMarks({ handleOf: () => db });
    await store.mark({ resource_type: "crm.firm", unit: handle as never });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe(`INSERT INTO ${TABLE.change_marks} (resource_type) VALUES ($1)`);
    expect(calls[0]?.values).toEqual(["crm.firm"]);
  });

  it("refuses a resource type that is not <domain>.<resource>, before it reaches SQL", async () => {
    const { db, calls } = recorder();
    const store = createPgChangeMarks({ handleOf: () => db });
    await expect(
      store.mark({ resource_type: "firm; DROP TABLE t", unit: handle as never }),
    ).rejects.toThrow(/lowercase <domain>\.<resource>/);
    expect(calls).toHaveLength(0);
  });

  it("reads the horizon and the marks between the cursor and it, binding both", async () => {
    const { db, calls } = recorder({ rows: [{ cursor: "18", changed: ["crm.firm"] }] });
    const store = createPgChangeMarks({ handleOf: () => db });
    const answer = await store.read(handle, { cursor: "12", types: ["crm.firm", "crm.contact"] });
    expect(answer).toEqual({ cursor: "18", changed: ["crm.firm"] });
    const [call] = calls;
    expect(call?.text).toContain("pg_snapshot_xmin(pg_current_snapshot())");
    expect(call?.text).toContain("xid >= $1::xid8");
    expect(call?.text).toContain("xid < horizon.xid");
    expect(call?.text).toContain("pruned_below");
    // At the watermark answers everything: the mark could have been pruned.
    expect(call?.text).toContain("$1::xid8 <= (SELECT pruned_below");
    expect(call?.values).toEqual(["12", ["crm.firm", "crm.contact"]]);
  });

  it("answers no type and the horizon when the cursor is absent", async () => {
    const { db, calls } = recorder({ rows: [{ cursor: "18", changed: [] }] });
    const store = createPgChangeMarks({ handleOf: () => db });
    expect(await store.read(handle, { types: ["crm.firm"] })).toEqual({ cursor: "18", changed: [] });
    expect(calls[0]?.values).toEqual([null, ["crm.firm"]]);
  });

  it("refuses a malformed cursor or type before the query", async () => {
    const { db, calls } = recorder();
    const store = createPgChangeMarks({ handleOf: () => db });
    await expect(store.read(handle, { cursor: "01", types: ["crm.firm"] })).rejects.toThrow(/decimal xid8 cursor/);
    await expect(store.read(handle, { cursor: "18446744073709551616", types: ["crm.firm"] })).rejects.toThrow(
      /decimal xid8 cursor/,
    );
    await expect(store.read(handle, { types: ["firm"] })).rejects.toThrow(/lowercase <domain>\.<resource>/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a read whose watermark row is missing", async () => {
    const { db, calls } = recorder({
      rows: [{ cursor: "18", watermark_missing: true, changed: [] }],
    });
    const store = createPgChangeMarks({ handleOf: () => db });
    await expect(store.read(handle, { types: ["crm.firm"] })).rejects.toThrow(/watermark row/);
    // The read always answers the horizon row; the flag is what names a missing watermark.
    expect(calls[0]?.text).toContain("NOT EXISTS (SELECT pruned_below FROM watermark) AS watermark_missing");
  });
});

describe("pruneChangeMarks", () => {
  const NOW = new Date("2026-09-26T12:00:00.000Z");

  it("deletes a day of marks in bounded batches and advances the watermark in each", async () => {
    const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
    let call = 0;
    const counting: Queryable = {
      query: async (text, values) => {
        calls.push({ text, values });
        call += 1;
        return { rows: [{ n: call === 1 ? 2 : 0 }] };
      },
    };
    const removed = await pruneChangeMarks(
      { client: async () => counting, now: () => NOW },
      { batch_size: 2 },
    );
    expect(removed).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.values).toEqual([new Date(NOW.getTime() - CHANGE_MARK_RETENTION_HOURS * 3_600_000), 2]);
    expect(calls[0]?.text).toContain("UPDATE changes.change_mark_watermark");
    expect(calls[0]?.text).toContain("pruned_below = GREATEST(pruned_below");
    // Only the largest id actually deleted raises the watermark, never the prune's horizon.
    expect(calls[0]?.text).toContain("(SELECT max(xid) FROM gone)");
    expect(calls[0]?.text).toContain("RETURNING xid");
    expect(calls[0]?.text).toContain("at <= $1::timestamptz");
    expect(calls[0]?.text).toContain("xid < (SELECT xid FROM horizon)");
    expect(calls[0]?.text).toContain("AND changes.change_marks.xid < (SELECT xid FROM horizon)");
    expect(calls[0]?.text).toContain("AS watermark_missing");
  });

  it("refuses a batch that deleted marks with no watermark row to raise", async () => {
    const { db, calls } = recorder({ rows: [{ n: 1, watermark_missing: true }] });
    await expect(
      pruneChangeMarks({ client: async () => db, now: () => NOW }, { batch_size: 2 }),
    ).rejects.toThrow(/watermark row/);
    expect(calls).toHaveLength(1);
  });

  it("takes retain_hours and refuses a nonsensical one", async () => {
    const { db, calls } = recorder({ rows: [{ n: 0 }] });
    expect(await pruneChangeMarks({ client: async () => db, now: () => NOW }, { retain_hours: 0 })).toBe(0);
    expect(calls[0]?.values?.[0]).toEqual(NOW);
    await expect(pruneChangeMarks({ client: async () => db, now: () => NOW }, { retain_hours: -1 })).rejects.toThrow(
      /retain_hours/,
    );
  });
});

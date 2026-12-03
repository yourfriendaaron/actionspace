/** The batch loop the outbox and idempotency prunes share, against a stand-in table. */
import { describe, expect, it } from "vitest";
import { pruneBatchSql, pruneInBatches, pruneLimits } from "../src/prune.js";
import type { Queryable } from "../src/types.js";

/** Each statement's rows past the cutoff; a batch takes up to its limit. */
function table(rows: Record<string, number>) {
  const limits: [string, number][] = [];
  const client: Queryable = {
    query: async (text, values) => {
      const limit = Number(values?.[1]);
      limits.push([text, limit]);
      const removed = Math.min(rows[text] ?? 0, limit);
      rows[text] = (rows[text] ?? 0) - removed;
      return { rows: [{ n: removed }] };
    },
  };
  return { client, limits };
}

const CUTOFF = new Date("2026-05-07T18:54:00.000Z");

describe("pruneInBatches", () => {
  it("runs each statement until a short batch and returns the total", async () => {
    const { client, limits } = table({ a: 25, b: 7 });
    expect(await pruneInBatches(client, ["a", "b"], CUTOFF, { batch_size: 10 })).toBe(32);
    expect(limits).toEqual([
      ["a", 10],
      ["a", 10],
      ["a", 10],
      ["b", 10],
    ]);
  });

  it("shares max_rows across statements and shrinks the last batch to fit", async () => {
    const { client, limits } = table({ a: 6, b: 20 });
    expect(await pruneInBatches(client, ["a", "b"], CUTOFF, { batch_size: 5, max_rows: 12 })).toBe(12);
    expect(limits).toEqual([
      ["a", 5],
      ["a", 5],
      ["b", 5],
      ["b", 1],
    ]);
  });

  it("refuses a batch size or cap below one row or not whole", () => {
    expect(() => pruneLimits({ batch_size: 0 })).toThrow(/batch_size/);
    expect(() => pruneLimits({ max_rows: 2.5 })).toThrow(/max_rows/);
    expect(pruneLimits()).toEqual({ batchSize: 1000, maxRows: 1_000_000 });
  });
});

describe("pruneBatchSql", () => {
  it("reads the batch by the predicate in index order and repeats the predicate on the delete", () => {
    const sql = pruneBatchSql("runtime.t", "done_at <= $1::timestamptz", "done_at");
    expect(sql).toContain(
      "WHERE ctid = ANY(ARRAY(SELECT ctid FROM runtime.t WHERE done_at <= $1::timestamptz ORDER BY done_at LIMIT $2::int))",
    );
    expect(sql).toContain("AND done_at <= $1::timestamptz");
  });
});

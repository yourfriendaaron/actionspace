/**
 * `runInOneUnit` on a real server, through runtime-pg's connection, whose
 * result carries no command tag: work that swallows a failed statement leaves
 * the transaction aborted, and the run throws rather than report done with
 * nothing written.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { createPooledDb } from "../../../runtime-pg/test/live/support.js";
import { OperatorUnitRolledBack, runInOneUnit } from "../../src/operator.js";

let db: IsolatedDatabase;

beforeAll(async () => {
  db = await createPooledDb(2, ["CREATE TABLE operator_unit_probe (id int PRIMARY KEY)"]);
});

afterAll(async () => {
  await db.close();
});

const rowCount = async (): Promise<number> =>
  Number((await db.raw("SELECT count(*)::int AS n FROM operator_unit_probe")).rows[0]?.n);

describe("runInOneUnit on PostgreSQL", () => {
  it("commits the work's writes", async () => {
    const session = await db.connect();
    try {
      await expect(
        runInOneUnit(session, "test:operator-unit", async (tx) => {
          await tx.query("INSERT INTO operator_unit_probe VALUES (1)");
          return "done";
        }),
      ).resolves.toBe("done");
    } finally {
      await session.release();
    }
    expect(await rowCount()).toBe(1);
  });

  it("throws when the work swallowed a failed statement, and writes nothing", async () => {
    const session = await db.connect();
    try {
      const run = runInOneUnit(session, "test:operator-unit", async (tx) => {
        await tx.query("INSERT INTO operator_unit_probe VALUES (2)");
        // A duplicate key aborts the transaction; the work carries on as if it had not.
        await tx.query("INSERT INTO operator_unit_probe VALUES (1)").catch(() => undefined);
        return "done";
      });
      await expect(run).rejects.toBeInstanceOf(OperatorUnitRolledBack);
      // The session is usable again: the unit ended its transaction.
      await expect(session.query("SELECT 1")).resolves.toBeDefined();
    } finally {
      await session.release();
    }
    expect(await rowCount()).toBe(1);
  });
});

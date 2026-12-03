/**
 * `enclosedIn`'s translation, over a recording client: each lent connection's
 * `BEGIN`/`COMMIT`/`ROLLBACK` becomes a savepoint on the one enclosing
 * connection, units nest and never interleave, a connection released inside
 * its savepoint rolls back to it, and every other transaction-control
 * statement is refused.
 */

import { describe, expect, it } from "vitest";
import { beginTransaction, enclosedIn, inTransaction } from "../src/db-client.js";
import type { SqlClient } from "../src/db-client.js";

function recorder(): { client: SqlClient; statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    client: {
      query: async (text) => {
        // `enclosedIn`'s own reads and restores of the role and settings are not the unit's statements.
        if (!/^SELECT (name, current_setting|set_config)/.test(text)) statements.push(text);
        return { rows: [] };
      },
    },
  };
}

describe("enclosedIn", () => {
  it("turns a committed unit into a released savepoint on the enclosing connection", async () => {
    const { client, statements } = recorder();
    await inTransaction(enclosedIn(client), (tx) => tx.query("INSERT 1"));
    expect(statements).toEqual([
      "SAVEPOINT enclosed_unit",
      "INSERT 1",
      "RELEASE SAVEPOINT enclosed_unit",
    ]);
  });

  it("turns a failed unit into a rollback to its savepoint", async () => {
    const { client, statements } = recorder();
    await expect(
      inTransaction(enclosedIn(client), async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(statements).toEqual([
      "SAVEPOINT enclosed_unit",
      "ROLLBACK TO SAVEPOINT enclosed_unit",
      "RELEASE SAVEPOINT enclosed_unit",
    ]);
  });

  it("nests units and refuses one that ends out of order", async () => {
    const { client, statements } = recorder();
    const db = enclosedIn(client);
    const first = await beginTransaction(db);
    const second = await beginTransaction(db);
    await expect(first.commit()).rejects.toThrow(/out of order/);
    await second.commit();
    expect(statements).toEqual([
      "SAVEPOINT enclosed_unit",
      "SAVEPOINT enclosed_unit",
      "RELEASE SAVEPOINT enclosed_unit",
    ]);
  });

  it("rolls a connection released inside its savepoint back to it", async () => {
    const { client, statements } = recorder();
    const connection = await enclosedIn(client).connect();
    await connection.client.query("BEGIN");
    await connection.release();
    expect(statements).toEqual([
      "SAVEPOINT enclosed_unit",
      "ROLLBACK TO SAVEPOINT enclosed_unit",
      "RELEASE SAVEPOINT enclosed_unit",
    ]);
  });

  it("refuses transaction control it does not translate, on the pool and on a connection", async () => {
    const { client, statements } = recorder();
    const db = enclosedIn(client);
    for (const text of ["COMMIT", "ROLLBACK", "BEGIN", "SAVEPOINT x", "END"]) {
      await expect(db.query(text)).rejects.toThrow(/enclosing transaction owner/);
    }
    const connection = await db.connect();
    for (const text of ["COMMIT", "BEGIN READ ONLY", "START TRANSACTION", "release savepoint x"]) {
      await expect(connection.client.query(text)).rejects.toThrow(/refuses/);
    }
    await connection.client.query("BEGIN");
    await expect(connection.client.query("BEGIN")).rejects.toThrow(/refuses/);
    expect(statements).toEqual(["SAVEPOINT enclosed_unit"]);
  });

  it("passes every other statement through to the enclosing connection", async () => {
    const { client, statements } = recorder();
    const db = enclosedIn(client);
    await db.query("SELECT 1");
    const connection = await db.connect();
    await connection.client.query("SELECT 2");
    await connection.release();
    expect(statements).toEqual(["SELECT 1", "SELECT 2"]);
  });
});

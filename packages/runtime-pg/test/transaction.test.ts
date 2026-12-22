/**
 * `enclosedIn`'s translation, over a recording client: each lent connection's
 * `BEGIN`/`COMMIT`/`ROLLBACK` becomes a savepoint on the one enclosing
 * connection, units nest and never interleave, a connection released inside
 * its savepoint rolls back to it, and every other transaction-control
 * statement is refused. The live proof that the units commit together is
 * `live/transaction.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { beginTransaction, enclosedIn, inTransaction } from "../src/index.js";
import type { Queryable as SqlClient } from "../src/index.js";

/** The statements `enclosedIn` reads and puts back the role and settings with, kept apart from the rest. */
const STATE = /^SELECT (name, current_setting|set_config)/;

function recorder(): {
  client: SqlClient;
  statements: string[];
  state: { text: string; values: readonly unknown[] }[];
} {
  const statements: string[] = [];
  const state: { text: string; values: readonly unknown[] }[] = [];
  return {
    statements,
    state,
    client: {
      query: async (text, values) => {
        if (!STATE.test(text)) {
          statements.push(text);
          return { rows: [] };
        }
        state.push({ text, values: values ?? [] });
        const saved: Record<string, string> = { role: "crm_rw", "app.effective_sub": "usr_1", "app.tenant": "usr_1" };
        const names = (values?.[0] ?? []) as string[];
        return { rows: names.filter((name) => name in saved).map((name) => ({ name, value: saved[name] })) };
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

  it("passes a unit's own savepoint through inside the unit, and refuses it outside one", async () => {
    const { client, statements } = recorder();
    const db = enclosedIn(client);
    const connection = await db.connect();
    await expect(connection.client.query("SAVEPOINT unit_part")).rejects.toThrow(/refuses/);
    await connection.client.query("BEGIN");
    await connection.client.query("SAVEPOINT unit_part");
    await connection.client.query("ROLLBACK TO SAVEPOINT unit_part");
    await connection.client.query("RELEASE SAVEPOINT unit_part");
    await expect(connection.client.query("SAVEPOINT another")).rejects.toThrow(/refuses/);
    await connection.client.query("COMMIT");
    await connection.release();
    expect(statements).toEqual([
      "SAVEPOINT enclosed_unit",
      "SAVEPOINT unit_part",
      "ROLLBACK TO SAVEPOINT unit_part",
      "RELEASE SAVEPOINT unit_part",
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

  it("puts back the role and the visibility settings a released unit began with, and leaves a rollback to the savepoint", async () => {
    const { client, state } = recorder();
    await inTransaction(enclosedIn(client), (tx) => tx.query("SET LOCAL ROLE billing_rw"));
    expect(state).toHaveLength(2);
    expect(state[0]!.values).toEqual([["role", "app.effective_sub", "app.visibility_bypass"]]);
    expect(state[1]!.values).toEqual([
      ["role", "app.effective_sub", "app.visibility_bypass"],
      ["crm_rw", "usr_1", ""],
    ]);

    const failed = recorder();
    await expect(
      inTransaction(enclosedIn(failed.client), async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(failed.state).toHaveLength(1);
  });

  it("puts back the settings it is told to", async () => {
    const { client, state } = recorder();
    await inTransaction(enclosedIn(client, { restore: ["app.tenant"] }), (tx) => tx.query("SELECT 1"));
    expect(state[1]!.values).toEqual([
      ["role", "app.tenant"],
      ["crm_rw", "usr_1"],
    ]);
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

describe("beginTransaction", () => {
  it("releases the connection once whichever exit ends it, and when BEGIN fails", async () => {
    const { client, statements } = recorder();
    let released = 0;
    const db = { query: client.query, connect: async () => ({ client, release: async () => void (released += 1) }) };
    const tx = await beginTransaction(db);
    await tx.commit();
    await tx.rollback();
    expect(statements).toEqual(["BEGIN", "COMMIT"]);
    expect(released).toBe(1);

    const failing = {
      query: client.query,
      connect: async () => ({
        client: { query: async () => Promise.reject(new Error("no BEGIN")) },
        release: async () => void (released += 1),
      }),
    };
    await expect(beginTransaction(failing)).rejects.toThrow("no BEGIN");
    expect(released).toBe(2);
  });

  it("rolls a connection whose COMMIT failed back before releasing it", async () => {
    const sent: string[] = [];
    let released = 0;
    const db = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        client: {
          query: async (text: string) => {
            sent.push(text);
            if (text === "COMMIT") throw new Error("the commit failed");
            return { rows: [] };
          },
        },
        release: async () => void (released += 1),
      }),
    };
    const tx = await beginTransaction(db);
    await expect(tx.commit()).rejects.toThrow("the commit failed");
    expect(sent).toEqual(["BEGIN", "COMMIT", "ROLLBACK"]);
    expect(released).toBe(1);
  });
});

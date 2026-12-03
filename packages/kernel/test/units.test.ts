/**
 * `createKernelHandles` over a recording database: a unit takes its own
 * connection and sends `BEGIN` at `begin`, reports `read_only: false` even
 * for a read, and its commit and rollback end it and return the connection.
 */

import { pgHandleOf } from "@yourfriendaaron/runtime-pg";
import { describe, expect, it } from "vitest";
import type { KernelDatabase } from "../src/db-client.js";
import { createKernelHandles } from "../src/db/runtime/units.js";

function recordingDb(): { db: KernelDatabase; statements: string[]; released: () => number } {
  const statements: string[] = [];
  let released = 0;
  const db: KernelDatabase = {
    query: async (text) => {
      statements.push(`pool: ${text}`);
      return { rows: [] };
    },
    connect: async () => ({
      client: {
        query: async (text) => {
          statements.push(text);
          return { rows: [] };
        },
      },
      release: async () => {
        released += 1;
      },
    }),
  };
  return { db, statements, released: () => released };
}

describe("the kernel's units of work", () => {
  it("opens a read-write unit at begin, even when a read is asked for", async () => {
    const { db, statements } = recordingDb();
    const unit = await createKernelHandles(db).begin({ domain: "audit", read_only: true });
    expect(statements).toEqual(["BEGIN"]);
    expect(unit.read_only).toBe(false);
    expect(unit.domain).toBe("audit");
    await unit.rollback();
  });

  it("runs the unit's statements on its connection and commits once, releasing it", async () => {
    const { db, statements, released } = recordingDb();
    const unit = await createKernelHandles(db).begin({ domain: "audit", read_only: false });
    await pgHandleOf(unit).query("INSERT 1");
    await unit.commit();
    await unit.commit();
    expect(statements).toEqual(["BEGIN", "INSERT 1", "COMMIT"]);
    expect(released()).toBe(1);
  });

  it("rolls a unit back and refuses a statement after its end", async () => {
    const { db, statements, released } = recordingDb();
    const unit = await createKernelHandles(db).begin({ domain: "audit", read_only: false });
    await unit.rollback();
    await expect(pgHandleOf(unit).query("INSERT 1")).rejects.toThrow(/has ended/);
    expect(statements).toEqual(["BEGIN", "ROLLBACK"]);
    expect(released()).toBe(1);
  });
});

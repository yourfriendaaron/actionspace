/**
 * Units of work opened at begin with reads not enforced, as an app with one
 * runtime role runs them, on a real server: each unit is its own transaction
 * on its own connection, and on an enclosing transaction (`enclosedIn`) the
 * units are savepoints that commit together or not at all when its owner
 * ends it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginTransaction, connectionsOf, createPgDomainHandles, enclosedIn, inTransaction, pgHandleOf } from "../../src/index.js";
import type { PgDatabase } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { createPooledDb } from "./support.js";
import { LIVE_ROLES } from "./template.js";

let pool: IsolatedDatabase;
let db: PgDatabase;

beforeAll(async () => {
  pool = await createPooledDb(4, ["CREATE SCHEMA probe", "CREATE TABLE probe.unit_probe (id text PRIMARY KEY)"]);
  db = {
    query: (text, values) => pool.client.query(text, values),
    connect: async () => {
      const connection = await pool.connect();
      return { client: { query: (text, values) => connection.query(text, values) }, release: () => connection.release() };
    },
  };
});

afterAll(() => pool.close());

async function ids(): Promise<string[]> {
  return (await pool.raw("SELECT id FROM probe.unit_probe ORDER BY id")).rows.map((row) => String(row["id"]));
}

describe("a unit opened at begin on its own connection", () => {
  it("commits alone and leaves the outer unit open, on one transaction timestamp, to roll back whole", async () => {
    await pool.raw("TRUNCATE probe.unit_probe");
    const handles = createPgDomainHandles({ connect: connectionsOf(db), openAt: "begin", readOnly: "ignored" });

    const outer = await handles.begin({ domain: "kernel", read_only: false });
    const outerClient = pgHandleOf(outer);
    await outerClient.query("INSERT INTO probe.unit_probe (id) VALUES ('outer-before')");
    const before = await outerClient.query("SELECT now() AS at");

    const nested = await handles.begin({ domain: "kernel", read_only: true });
    expect(nested.read_only).toBe(false);
    await pgHandleOf(nested).query("INSERT INTO probe.unit_probe (id) VALUES ('nested')");
    await nested.commit();

    await outerClient.query("INSERT INTO probe.unit_probe (id) VALUES ('outer-after')");
    const after = await outerClient.query("SELECT now() AS at");
    expect(after.rows[0]!["at"]).toEqual(before.rows[0]!["at"]);
    expect(await ids()).toEqual(["nested"]);

    await outer.rollback();
    expect(await ids()).toEqual(["nested"]);
  });
});

describe("units enclosed in one transaction", () => {
  async function run(end: "commit" | "rollback"): Promise<string[]> {
    await pool.raw("TRUNCATE probe.unit_probe");
    const outer = await beginTransaction(db);
    const handles = createPgDomainHandles({
      connect: connectionsOf(enclosedIn(outer.client)),
      openAt: "begin",
      readOnly: "ignored",
    });
    const kept = await handles.begin({ domain: "kernel", read_only: false });
    await pgHandleOf(kept).query("INSERT INTO probe.unit_probe (id) VALUES ('kept')");
    await kept.commit();
    const undone = await handles.begin({ domain: "kernel", read_only: false });
    await pgHandleOf(undone).query("INSERT INTO probe.unit_probe (id) VALUES ('undone')");
    await undone.rollback();
    // Nothing is visible outside before the owner ends the enclosing transaction.
    expect(await ids()).toEqual([]);
    await outer[end]();
    return ids();
  }

  it("keeps each committed unit and drops each rolled-back one when the owner commits", async () => {
    expect(await run("commit")).toEqual(["kept"]);
  });

  it("drops every unit when the owner rolls back", async () => {
    expect(await run("rollback")).toEqual([]);
  });
});

describe("a commit that PostgreSQL turns into a rollback", () => {
  it("rejects instead of answering that the writes were kept", async () => {
    await pool.raw("TRUNCATE probe.unit_probe");
    const outcome = await inTransaction(db, async (client) => {
      await client.query("INSERT INTO probe.unit_probe (id) VALUES ('lost')");
      await client.query("SELECT 1 / 0").catch(() => undefined);
      return "kept";
    }).catch(() => "refused");
    expect({ outcome, ids: await ids() }).toEqual({ outcome: "refused", ids: [] });
  });

  it("rejects from a unit of work's commit too", async () => {
    await pool.raw("TRUNCATE probe.unit_probe");
    const handles = createPgDomainHandles({ connect: connectionsOf(db), openAt: "begin", readOnly: "ignored" });
    const unit = await handles.begin({ domain: "kernel", read_only: false });
    await pgHandleOf(unit).query("INSERT INTO probe.unit_probe (id) VALUES ('lost')");
    await pgHandleOf(unit).query("SELECT 1 / 0").catch(() => undefined);
    const outcome = await unit.commit().then(() => "kept", () => "refused");
    expect({ outcome, ids: await ids() }).toEqual({ outcome: "refused", ids: [] });
  });
});

describe("an enclosed unit that assumed a domain role", () => {
  it("leaves neither its role nor its subject behind once released", async () => {
    const outer = await beginTransaction(db);
    try {
      const before = await outer.client.query("SELECT current_user AS who");
      const handles = createPgDomainHandles({
        connect: connectionsOf(enclosedIn(outer.client)),
        openAt: "begin",
        readOnly: "ignored",
        roleFor: () => LIVE_ROLES.invocation,
      });
      const unit = await handles.begin({ domain: "kernel", read_only: false });
      const inside = await pgHandleOf(unit).query(
        "SELECT current_user AS who, set_config('app.effective_sub', 'usr_enclosed', true) AS sub",
      );
      expect(inside.rows[0]!["who"]).toBe(LIVE_ROLES.invocation);
      await unit.commit();

      const after = await outer.client.query(
        "SELECT current_user AS who, coalesce(current_setting('app.effective_sub', true), '') AS sub",
      );
      expect(after.rows[0]!["who"]).toBe(before.rows[0]!["who"]);
      expect(after.rows[0]!["sub"]).toBe("");
    } finally {
      await outer.rollback();
    }
  });
});

/**
 * The fixture app's migrations apply on a real PostgreSQL after runtime-pg's
 * own, and leave the cloud agents' tables (as-fsy.7's agent tasks and
 * triggers, as-fsy.11's held effects, `CAP-32`'s agent leases) beside the app's schema.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_LEASES_TABLES, AGENT_TASKS_TABLES, applyMigrations, HELD_EFFECTS_TABLES, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import { createIsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { writeAppMigrations } from "../../src/app/migrations.js";
import { liveDbConfig } from "./env.js";

let db: IsolatedDatabase;
let dir: string;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_fixture_app" });
  dir = mkdtempSync(join(tmpdir(), "kernel-fixture-app-"));
  writeAppMigrations(dir);
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await db?.close();
});

describe("the fixture app's migrations", () => {
  it("apply after runtime-pg's and create the agent tasks, triggers, held effects and agent leases tables", async () => {
    const connection = await db.connect();
    try {
      await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
      await applyMigrations(connection, { app: "invoices", dir, roleSplit: false });
    } finally {
      await connection.release();
    }
    const wanted = [...Object.values(AGENT_TASKS_TABLES), ...Object.values(HELD_EFFECTS_TABLES), ...Object.values(AGENT_LEASES_TABLES)];
    const { rows } = await db.raw(
      "SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_schema || '.' || table_name = ANY($1) ORDER BY 1",
      [wanted],
    );
    expect(rows.map((row) => row["name"])).toEqual([...wanted].sort());
  });
});

describe("the funding app's payee grants (0005_payee_grant.sql)", () => {
  it("records one funding grant for a payee, and leaves a payee that records none valid", async () => {
    const connection = await db.connect();
    try {
      await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
      await applyMigrations(connection, { app: "invoices", dir, roleSplit: false });
    } finally {
      await connection.release();
    }
    await db.raw(`INSERT INTO funding.payee_grant (payee_id, funding_grant_id) VALUES ('pye_x', 'grant_x'), ('pye_old', NULL)`);
    await expect(db.raw(`INSERT INTO funding.payee_grant (payee_id, funding_grant_id) VALUES ('pye_x', 'grant_y')`)).rejects.toMatchObject({ code: "23505" });
    const { rows } = await db.raw("SELECT payee_id, funding_grant_id FROM funding.payee_grant ORDER BY 1");
    expect(rows).toEqual([
      { payee_id: "pye_old", funding_grant_id: null },
      { payee_id: "pye_x", funding_grant_id: "grant_x" },
    ]);
  });
});

describe("the lab app's migration (0004_lab.sql)", () => {
  it("is written with the app's files and lays out the lab schema's tables", async () => {
    const connection = await db.connect();
    try {
      await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
      await applyMigrations(connection, { app: "invoices", dir, roleSplit: false });
    } finally {
      await connection.release();
    }
    const { rows } = await db.raw("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'lab' ORDER BY 1");
    expect(rows.map((row) => row["name"])).toEqual(["deposit_request", "gpu_allocation", "paper", "relation", "repository", "run_note", "staged_act"]);

    // `DATA-21`: every visibility-bearing table is under row-level security, with a policy that is not the constant true.
    const secured = await db.raw(
      `SELECT c.relname AS name, c.relrowsecurity AS on, (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'lab' AND c.relname = ANY($1) ORDER BY 1`,
      [["deposit_request", "gpu_allocation", "paper", "run_note", "staged_act"]],
    );
    expect(secured.rows).toEqual(["deposit_request", "gpu_allocation", "paper", "run_note", "staged_act"].map((name) => ({ name, on: true, policies: 1 })));

    // A paper's relationship rows, and its allocation's, go with it.
    await db.raw(`INSERT INTO lab.repository (id, name) VALUES ('rep_x', 'Archive')`);
    await db.raw(
      `INSERT INTO lab.paper (id, reference, title, doi, licence, assigned_agent_id, repository_id, bundles, dataset, allocation_id)
       VALUES ('pap_x', 'PAPER-X', 't', 'd', 'l', 'agt_x', 'rep_x', '[]', '[]', 'alc_x')`,
    );
    await db.raw(`INSERT INTO lab.gpu_allocation (id, paper_id, rate_micro_per_day) VALUES ('alc_x', 'pap_x', 1)`);
    await db.raw(
      `INSERT INTO lab.relation (resource, id, relation, subject_sub) VALUES ('lab.paper', 'pap_x', 'investigator', 'usr_x'), ('lab.gpu_allocation', 'alc_x', 'investigator', 'usr_x'), ('lab.paper', 'pap_y', 'investigator', 'usr_x')`,
    );
    await db.raw(`DELETE FROM lab.paper WHERE id = 'pap_x'`);
    const left = await db.raw("SELECT resource, id FROM lab.relation ORDER BY 1, 2");
    expect(left.rows).toEqual([{ resource: "lab.paper", id: "pap_y" }]);
  });
});

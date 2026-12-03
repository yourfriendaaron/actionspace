/**
 * The two-client database on a real server (`DATA-05b`): code under test logs
 * in as the runtime role the template's role split created, so a grant that
 * role lacks fails here as it would in production, while the seed side keeps
 * the configured role for setup and inspection.
 */

import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { assertIdentifier, assertTableName, controlTableGrants, createPgBudgetLedger, effectIntentGrants, jobSubjectLeaseGrants, RUNTIME_PG_TABLES } from "../../src/index.js";
import { createRuntimeRoleDatabase, LiveDbConfigError } from "../../src/test-support/index.js";
import { driverConfig } from "../../src/test-support/isolated-database.js";
import type { RuntimeRoleDatabase } from "../../src/test-support/index.js";
import { liveDbConfig, liveDbPassword } from "./env.js";
import { createRoleDb, liveTemplate, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";

const DENIED = /permission denied/;

const SPEND_TABLE = assertTableName(RUNTIME_PG_TABLES.budget_spend_micro ?? "");
const INVOCATION = assertIdentifier(LIVE_ROLES.invocation);

const opened: RuntimeRoleDatabase[] = [];

async function open(role: string = LIVE_ROLES.invocation): Promise<RuntimeRoleDatabase> {
  const db = await createRoleDb(role);
  opened.push(db);
  return db;
}

afterAll(async () => {
  for (const db of opened) await db.close();
});

function ledgerOn(db: RuntimeRoleDatabase) {
  return createPgBudgetLedger({
    client: async () => db.runtime.client,
    handleOf: () => db.runtime.client,
    tables: RUNTIME_PG_TABLES,
    now: testClock("2026-05-08T18:54:00.000Z").now,
  });
}

const SPEND = { capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: 3 } };

describe("DATA-05b, code under test runs as the runtime role", () => {
  it("logs in as the role, under the defaults its ALTER ROLE set", async () => {
    const db = await open();
    const who = await db.runtime.raw("SELECT current_user AS role, session_user AS login, current_setting('statement_timeout') AS timeout");
    expect(who.rows[0]).toEqual({ role: LIVE_ROLES.invocation, login: LIVE_ROLES.invocation, timeout: "20s" });
    const seed = await db.seed.raw("SELECT current_user AS role");
    expect(seed.rows[0]?.["role"]).toBe(liveDbConfig.user);
  });

  it("code under test fails when UPDATE is revoked on a table it writes", async () => {
    const db = await open();
    await ledgerOn(db).record(SPEND);
    await db.seed.raw(`REVOKE UPDATE (amount) ON TABLE ${SPEND_TABLE} FROM ${INVOCATION}`);
    await expect(ledgerOn(db).record(SPEND)).rejects.toThrow(DENIED);
    const total = await db.seed.raw(`SELECT amount::text AS amount FROM ${SPEND_TABLE}`);
    expect(total.rows).toHaveLength(1);
  });

  it("cannot change the schema: the application connection drops no table", async () => {
    const db = await open();
    await expect(db.runtime.raw(`DROP TABLE ${SPEND_TABLE}`)).rejects.toThrow(/must be owner/);
  });

  it("opens a job's own login beside it, holding that role's grants alone", async () => {
    const db = await open();
    const prune = db.as(LIVE_ROLES.prune);
    expect((await prune.raw("SELECT current_user AS role")).rows[0]?.["role"]).toBe(LIVE_ROLES.prune);
    await expect(prune.raw(`INSERT INTO ${SPEND_TABLE} (capability, principal_sub, bucket, window_day, currency, amount) VALUES ('c', 'p', 'p', now()::date, 'USD', 1)`)).rejects.toThrow(DENIED);
  });

  it("refuses the configured role and a predefined role as the runtime role", async () => {
    const template = await liveTemplate();
    await expect(createRuntimeRoleDatabase(liveDbConfig, { template, role: liveDbConfig.user })).rejects.toThrow(LiveDbConfigError);
    await expect(createRuntimeRoleDatabase(liveDbConfig, { template, role: "pg_write_all_data" })).rejects.toThrow(LiveDbConfigError);
  });
});

/** A session on the configured database, for creating and reading a role outside any test database. */
async function admin<T>(work: (session: Client) => Promise<T>): Promise<T> {
  const session = new Client(driverConfig(liveDbConfig, liveDbConfig.database, "actionspace-runtime-pg-live-role-test"));
  await session.connect();
  try {
    return await work(session);
  } finally {
    await session.end();
  }
}

describe("the live tier gives LOGIN only to a role it created", () => {
  it("refuses a role that stood on the server before, by name, leaving its login and password as they were", async () => {
    const role = assertIdentifier(`runtime_pg_live_standing_${process.pid}`);
    const authOf = (session: Client) =>
      session.query("SELECT rolcanlogin, rolpassword FROM pg_authid WHERE rolname = $1", [role]).then((found) => found.rows[0] as unknown);
    const before = await admin(async (session) => {
      await session.query(`CREATE ROLE ${role} NOLOGIN PASSWORD 'standing-role-password'`);
      return authOf(session);
    });
    let leaked: RuntimeRoleDatabase | undefined;
    try {
      const template = await liveTemplate();
      const refused = createRuntimeRoleDatabase(liveDbConfig, { template, role }).then((db) => {
        leaked = db;
        return db;
      });
      await expect(refused).rejects.toThrow(LiveDbConfigError);
      await expect(refused).rejects.toThrow(role);
      expect(await admin(authOf)).toEqual(before);
    } finally {
      await leaked?.close();
      await admin((session) => session.query(`DROP ROLE IF EXISTS ${role}`));
    }
  });

  it("sends the password as a SCRAM verifier: no statement it issues carries the plaintext", async () => {
    expect(liveDbPassword).not.toBe("");
    const issued: string[] = [];
    const real = Client.prototype.query;
    const spied = vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
      const [text, values] = args;
      const sql = typeof text === "string" ? text : String((text as { text?: unknown } | null)?.text ?? "");
      const bound = Array.isArray(values) ? values : ((text as { values?: unknown } | null)?.values ?? []);
      issued.push(`${sql} ${JSON.stringify(bound)}`);
      return (real as (...a: unknown[]) => unknown).apply(this, args) as never;
    });
    try {
      const db = await open();
      expect((await db.runtime.raw("SELECT current_user AS role")).rows[0]?.["role"]).toBe(LIVE_ROLES.invocation);
    } finally {
      spied.mockRestore();
    }
    const alters = issued.filter((statement) => statement.startsWith("ALTER ROLE"));
    expect(alters.some((statement) => statement.includes("PASSWORD 'SCRAM-SHA-256$"))).toBe(true);
    expect(issued.filter((statement) => statement.includes(liveDbPassword))).toEqual([]);
  });
});

describe("DATA-05a, the live split grants the control tables exactly as controlTableGrants, jobSubjectLeaseGrants and effectIntentGrants render", () => {
  it("holds every statement they give for the live roles, the job leases and then the effect intents last", () => {
    const split = readFileSync(new URL("./runtime-roles/role-split.sql", import.meta.url), "utf8");
    const granted = split.split("\n").filter((line) => line.startsWith("GRANT ")).map((line) => line.replace(/;$/, ""));
    expect(granted).toEqual(
      controlTableGrants({
        invocation: LIVE_ROLES.invocation,
        domains: [LIVE_ROLES.domain],
        drain: LIVE_ROLES.drain,
        prune: LIVE_ROLES.prune,
      }).concat(jobSubjectLeaseGrants({ job: LIVE_ROLES.invocation }), effectIntentGrants({ invocation: LIVE_ROLES.invocation, domains: [LIVE_ROLES.domain], prune: LIVE_ROLES.prune, erasure: [LIVE_ROLES.domain] })),
    );
  });
});

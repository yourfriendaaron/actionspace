/**
 * The activity feed's query against a migrated database, as the runtime role
 * (`DATA-05b`): the live feed reads every few seconds, so its own successful
 * reads never show in any view, while a refused read shows as every refusal does.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAuditStore } from "../../src/db/audit/store.js";
import { createFeedStore } from "../../src/db/audit/feed.js";
import { appendAuditEntry, fitOwnRow } from "../../src/domain/audit.js";
import { readBackgroundCounts, readFeed } from "../../src/domain/audit-feed.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_feed_live_owner",
  runtime: "kernel_feed_live_runtime",
  operator: "kernel_feed_live_operator",
  readOnly: "kernel_feed_live_readonly",
}).roles;

const ADMIN = "usr_01FEEDLIVEADMIN";

let db: IsolatedDatabase;
let runtime: RuntimePgConnection;
let handle: SqlClient;
let serial = 0;

function envelope(action: string, result: "success" | "denied"): AuditEnvelope {
  serial += 1;
  const n = String(serial).padStart(2, "0");
  return {
    id: `aud_01FEEDLIVETESTTESTTEST${n}`,
    ts: `2026-11-17T10:00:${n}Z`,
    app: "kernel",
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    action,
    result,
    surface: "rest",
    principal: { sub: ADMIN, type: "user", jti: `jti_feed_live_${n}` },
    acting_for: { sub: ADMIN, type: "user" },
    resource: { type: "kernel.audit_log" },
    request: { id: `req_01FEEDLIVETESTTESTTEST${n}`, correlation_id: `cor_01FEEDLIVETESTTESTTEST${n}` },
    ...(result === "denied" ? { denied_reason: "missing_scope" } : {}),
  };
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_feed", maxConnections: 3 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ($1, 'idp-feed-admin', 'admin@fixture.test')`, [ADMIN]);
  runtime = await db.connect();
  await runtime.query(`SET ROLE ${ROLES.runtime}`);
  handle = { query: (text, values) => runtime.query(text, values) };
  const audit = createAuditStore(handle);
  for (const row of [
    envelope("kernel.read_audit_feed", "success"),
    envelope("kernel.grant_role", "success"),
    envelope("kernel.read_audit_feed", "success"),
    envelope("kernel.read_audit_feed", "denied"),
  ]) {
    await appendAuditEntry(audit, await fitOwnRow(row));
  }
});

afterAll(async () => {
  await runtime?.query("RESET ROLE").catch(() => undefined);
  await runtime?.release();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the activity feed on PostgreSQL", () => {
  // Each live poll on admin Home added a "read the activity feed" row to the everything view, every few seconds.
  it("leaves the feed's own successful reads out of every view, a person's activity included", async () => {
    const store = createFeedStore(handle);
    for (const query of [{ view: "everything" as const }, { view: "people" as const }, { view: "everything" as const, who: ADMIN }]) {
      const rows = await readFeed(store, query);
      expect(rows.rows.map((row) => [row.action, row.result])).toEqual([
        ["kernel.read_audit_feed", "denied"],
        ["kernel.grant_role", "success"],
      ]);
    }
  });

  it("counts a cloud agent's work beside a service's, and lists neither with the people's", async () => {
    const audit = createAuditStore(handle);
    for (const [type, sub] of [["service", "svc_01FEEDLIVEWORKER"], ["agent", "agt_01FEEDLIVEHELPER"]] as const) {
      const row = { ...envelope("notes.create_note", "success"), app: "notes", ts: "2026-11-18T10:00:00Z" };
      row.principal = { sub, type, jti: `jti_feed_live_${type}` };
      await appendAuditEntry(audit, await fitOwnRow(row));
    }
    const store = createFeedStore(handle);
    expect((await readBackgroundCounts(store, "2026-11-18")).jobs).toEqual([{ app: "notes", action: "notes.create_note", total: 2, failed: 0 }]);
    expect((await readFeed(store, { view: "people" })).rows.map((row) => row.action)).not.toContain("notes.create_note");
  });

  it("keeps every read in the chain", async () => {
    const { rows } = await db.raw(`SELECT count(*)::int AS n FROM kernel.audit_log WHERE action = 'kernel.read_audit_feed'`);
    expect(rows[0]?.["n"]).toBe(3);
  });
});

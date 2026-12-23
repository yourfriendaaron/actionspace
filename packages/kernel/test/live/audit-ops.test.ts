/**
 * The audit-maintenance run against a migrated database, as the operator role
 * (`AUD-14`, `AUD-15a`): it anchors and verifies the chain and, once a period
 * is exported, drops its partition with one audit row, under the grants
 * `role-split.sql` gives and no others.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { SqlClient } from "../../src/db-client.js";
import { provisionPartitions, pruneAuditPeriodEnvelope, runAuditOps, runRetention, setFlag, clearFlag } from "../../src/db/audit/jobs.js";
import { createAuditStore } from "../../src/db/audit/store.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_auditops_live_owner",
  runtime: "kernel_auditops_live_runtime",
  operator: "kernel_auditops_live_operator",
  readOnly: "kernel_auditops_live_readonly",
}).roles;
const STAMP = "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a";

let db: IsolatedDatabase;
let connection: RuntimePgConnection;
let operator: SqlClient;
/** The newest provisioned month, and the instant 25 months past it. */
let period: string;
let later: string;

function monthsAfter(from: string, months: number): string {
  return new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1 + months, 15)).toISOString();
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_auditops", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  const names = await db.raw(
    `SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'kernel.audit_log'::regclass ORDER BY 1`,
  );
  const newest = names.rows.map((row) => /^audit_log_(\d{4})_(\d{2})$/.exec(String(row["name"]))).filter((match) => match !== null).at(-1);
  period = newest === undefined ? "2026-01" : `${newest[1]!}-${newest[2]!}`;
  later = monthsAfter(period, 25);
  await provisionPartitions(db.client, { now: later, ahead_months: 1, owner: ROLES.operator });
  connection = await db.connect();
  await connection.query(`SET ROLE ${ROLES.operator}`);
  operator = { query: (text, values) => connection.query(text, values) };
}, 60_000);

afterAll(async () => {
  await connection?.query("RESET ROLE").catch(() => undefined);
  await connection?.release();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

const partitionStands = async (month = period) =>
  (await db.raw(`SELECT to_regclass($1) AS t`, [`kernel.audit_log_${month.replace("-", "_")}`])).rows[0]?.["t"] !== null;

describe("the audit-maintenance run as the operator role (AUD-14, AUD-15a)", () => {
  it("anchors and verifies, keeps an unexported or held period, then drops it exported with one audit row", async () => {
    const run = () => runAuditOps(operator, { now: later, retention_months: 24, build_stamp: () => STAMP });
    await operator.query("BEGIN");
    await createAuditStore(operator).insertChained(
      pruneAuditPeriodEnvelope({ period: "2000-01", anchor: { head_seq: 0, head_hash: "0".repeat(64), rows: 0 }, now: `${period}-10T00:00:00.000Z`, build_stamp: STAMP }),
    );
    await operator.query("COMMIT");

    const first = await run();
    expect(first.verification.ok).toBe(true);
    expect(first.retention).toMatchObject({ dropped: [], held: false });
    expect(first.retention.pending_export).toContain(period);

    await db.raw(`UPDATE kernel.audit_anchors SET exported_at = now()`);
    await setFlag(operator, "legal_hold", "test");
    expect((await run()).retention).toEqual({ dropped: [], held: true, pending_export: [] });
    expect(await partitionStands()).toBe(true);
    await clearFlag(operator, "legal_hold");

    const third = await run();
    expect(third.retention.dropped).toEqual([period]);
    expect(await partitionStands()).toBe(false);
    const audited = await db.raw(`SELECT envelope->'resource'->>'id' AS id FROM kernel.audit_log WHERE action = 'kernel.prune_audit_period'`);
    expect(audited.rows).toEqual([{ id: period }]);
    // The chain still verifies from its last anchor.
    expect((await run()).verification.ok).toBe(true);
  });

  it("stops at a hold another session commits between two drops, and a hold set during a drop waits for it", async () => {
    const [second, third] = [monthsAfter(period, 1).slice(0, 7), monthsAfter(period, 2).slice(0, 7)] as [string, string];
    const now = monthsAfter(period, 27);
    await provisionPartitions(db.client, { now: monthsAfter(period, 1), ahead_months: 1, owner: ROLES.operator });
    await provisionPartitions(db.client, { now, ahead_months: 1, owner: ROLES.operator });
    await db.raw(`UPDATE kernel.audit_anchors SET exported_at = now()`);
    const other = await db.connect();
    try {
      await other.query(`SET ROLE ${ROLES.operator}`);
      const holder: SqlClient = { query: (text, values) => other.query(text, values) };
      const options = { now, retention_months: 24, build_stamp: () => STAMP };

      // The hold commits once the first period dropped, before the second one's transaction opens.
      let begun = 0;
      const between: SqlClient = {
        query: async (text, values) => {
          if (text === "BEGIN" && (begun += 1) === 2) await setFlag(holder, "legal_hold", "test");
          return connection.query(text, values);
        },
      };
      expect(await runRetention(between, options)).toEqual({ dropped: [second], held: true, pending_export: [] });
      expect(await partitionStands(second)).toBe(false);
      expect(await partitionStands(third)).toBe(true);
      await clearFlag(holder, "legal_hold");

      // The hold arrives while the second period's drop is running.
      let hold: Promise<void> | undefined;
      let settled = false;
      const during: SqlClient = {
        query: async (text, values) => {
          if (text.startsWith("DROP TABLE")) {
            hold = setFlag(holder, "legal_hold", "test").finally(() => {
              settled = true;
            });
            await expect
              .poll(
                async () =>
                  settled ||
                  (await db.raw(`SELECT 1 FROM pg_locks WHERE relation = 'kernel.audit_retention_flags'::regclass AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rows.length > 0,
              )
              .toBe(true);
            expect(settled).toBe(false);
          }
          return connection.query(text, values);
        },
      };
      expect(await runRetention(during, options)).toEqual({ dropped: [third], held: false, pending_export: [] });
      await hold;
      expect((await runRetention(operator, options)).held).toBe(true);
    } finally {
      await other.query("RESET ROLE");
      await other.release();
    }
  });
});

/**
 * The kernel's spend record against a real kernel database, as the runtime
 * role (`CAP-18d`): the reports runtime-pg's audit drain sends for one
 * person's chat and background spend read back as two dimensioned rows,
 * under the owner and beneath it the acting principal, and a resend of the
 * same cumulative total leaves the record unchanged.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { createSpendReportStore } from "../../src/db/runtime/budget-spend-report.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_spend_live_owner",
  runtime: "kernel_spend_live_runtime",
  operator: "kernel_spend_live_operator",
  readOnly: "kernel_spend_live_readonly",
}).roles;

const ALICE = "usr_01JA1ACE000000000000000000";

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_spend", maxConnections: 2 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  kernelDb = runtimeDatabase(db, ROLES.runtime);
});

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

// The bug: an app's spend never reached the kernel, so its spend page could
// not show one person's chat and background spend apart.
describe("the kernel's spend record reads the drain's reports by owner and workload (CAP-18d)", () => {
  it("shows one person's chat and background spend as two dimensioned rows, and a resent total changes nothing", async () => {
    const store = createSpendReportStore(kernelDb);
    // The bodies runtime-pg's drain sends for this spend (packages/runtime-pg/test/live/budget-ledger.test.ts), recorded under the writer's bound app.
    const chat = { app: "notes", capability: "draft_reply", principal_sub: ALICE, window_day: "2026-05-08", currency: "USD", amount: "1.500001", budget_subject: ALICE, bucket: "chat" };
    const background = { ...chat, amount: "0.25", bucket: "background" };
    await store.record(chat);
    await store.record(background);
    await store.record(chat);

    const totals = await store.query({});

    expect(totals.by_owner_bucket).toEqual([
      { app: "notes", budget_subject: ALICE, bucket: "background", allocated: true, currency: "USD", amount: "0.25" },
      { app: "notes", budget_subject: ALICE, bucket: "chat", allocated: true, currency: "USD", amount: "1.500001" },
    ]);
    expect(totals.by_actor).toEqual([
      { app: "notes", budget_subject: ALICE, bucket: "background", allocated: true, principal_sub: ALICE, currency: "USD", amount: "0.25" },
      { app: "notes", budget_subject: ALICE, bucket: "chat", allocated: true, principal_sub: ALICE, currency: "USD", amount: "1.500001" },
    ]);
    expect(totals.by_app).toEqual([{ app: "notes", currency: "USD", amount: "1.750001" }]);
  });

  // The bug: two overlapping drain runs landed an older total after a newer one, and the kernel kept the smaller.
  it("keeps the larger total when a stale, smaller total of the same day arrives after it", async () => {
    const store = createSpendReportStore(kernelDb);
    const newer = { app: "ledger_race", capability: "draft_reply", principal_sub: ALICE, window_day: "2026-05-09", currency: "USD", amount: "150", budget_subject: ALICE, bucket: "chat" };
    await store.record(newer);
    await store.record({ ...newer, amount: "100" });

    const totals = await store.query({ app: "ledger_race" });

    expect(totals.by_app).toEqual([{ app: "ledger_race", currency: "USD", amount: "150" }]);
  });
});

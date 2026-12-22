/**
 * The whole freeze read against Postgres, as the runtime role (`AUTHZ-08`):
 * one query answers many names, and the per-name read agrees with it.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { createFreezeStates, createFreezeStore } from "../../src/db/runtime/freeze.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_freeze_live_owner",
  runtime: "kernel_freeze_live_runtime",
  operator: "kernel_freeze_live_operator",
  readOnly: "kernel_freeze_live_readonly",
}).roles;

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_freeze", maxConnections: 2 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  await db.raw(`INSERT INTO kernel.frozen_capability (name, frozen_at) VALUES ('delete_note', now()), ('post_ledger_entry', now())`);
  kernelDb = runtimeDatabase(db, ROLES.runtime);
}, 120_000);

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("createFreezeStates, as the runtime role", () => {
  // The bug it catches: an array parameter Postgres cannot bind, or a grant the runtime role lacks, failing every whole read.
  it("answers the frozen names among those asked, and no name it was not asked", async () => {
    const frozen = await createFreezeStates(kernelDb).frozenAmong(["write_note", "delete_note", "share_note"]);
    expect([...frozen]).toEqual(["delete_note"]);
  });

  it("answers nothing for no names", async () => {
    expect((await createFreezeStates(kernelDb).frozenAmong([])).size).toBe(0);
  });

  it("agrees with the per-name read", async () => {
    const store = createFreezeStore(kernelDb);
    await expect(store.isFrozen("delete_note")).resolves.toBe(true);
    await expect(store.isFrozen("write_note")).resolves.toBe(false);
  });
});

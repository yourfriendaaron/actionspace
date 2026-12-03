/**
 * The SQL agent store against a migrated database, as the runtime role, held
 * to the suite the memory store passes (`agent-store-contract.ts`). What only
 * the database holds (the principal function, the refused direct writes, the
 * row locks) is pinned in `cloud-agents.test.ts`.
 */

import { afterAll, beforeAll } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAgentStore } from "../../src/db/agents/store.js";
import { describeAgentStore } from "../agent-store-contract.js";
import { configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";

const ROLES: KernelDatabaseRoles = {
  owner: "kernel_agent_store_live_owner",
  runtime: "kernel_agent_store_live_runtime",
  operator: "kernel_agent_store_live_operator",
  readOnly: "kernel_agent_store_live_readonly",
};

let db: IsolatedDatabase;
let runtime: SqlClient;

beforeAll(async () => {
  configureFixtureIdentity();
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_agent_store", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  runtime = {
    query: async (text, values) => {
      const connection = await db.connect();
      try {
        await connection.query(`SET ROLE ${ROLES.runtime}`);
        return await connection.query(text, values);
      } finally {
        await connection.query("RESET ROLE").catch(() => undefined);
        await connection.release();
      }
    },
  };
});

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describeAgentStore("in PostgreSQL", () => createAgentStore(runtime));

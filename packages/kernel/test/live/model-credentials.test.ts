/**
 * The model credential area against a real kernel database, as the runtime
 * role: a rotation writes the in-memory secret store and records only the
 * name, instant, person and version; an app's report lands under its binding;
 * the listing reads both back. No table in the kernel's schema, and no staged
 * audit row, holds the value afterwards (`SEC-05`).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { Registry, createInvoker, createMemorySecretStore } from "@yourfriendaaron/capability";
import type { AuthzContext, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime } from "@yourfriendaaron/capability/testing";
import { declareModelCredentialCapabilities } from "../../src/capabilities/model-credentials/model-credentials.js";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import { KERNEL_SCOPES } from "../../src/identity/scopes.js";
import { ISSUER, configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_mcred_live_owner",
  runtime: "kernel_mcred_live_runtime",
  operator: "kernel_mcred_live_operator",
  readOnly: "kernel_mcred_live_readonly",
}).roles;

const ADMIN = "usr_01KMCREDLIVEADM1N0000000A";
const SERVICE = "svc_mcred_notes";
const NAME = "model-provider";
/** Never a real key: the string every table and staged row is searched for. */
const SENTINEL = "mk-sentinel-live-9d2b6f0e4a81";
const UI: InvocationMeta = { correlation_id: "cor_mcred_live", request_id: "req_mcred_live", surface: "ui" };
const REST: InvocationMeta = { ...UI, surface: "rest" };

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;
let memory: MemoryRuntime;
let invoke: ReturnType<typeof createInvoker>;
const now = new Date("2026-11-20T09:30:00.000Z");
const registry = new Registry();
const store = createMemorySecretStore([{ name: NAME, label: "Model provider key" }], { [NAME]: "mk-previous-live-0a1b" });

function token(sub: string, type: "user" | "service", scopes: string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub, type },
    acting_for: { sub, type },
    roles: type === "user" ? ["kernel.admin"] : [],
    scopes,
    claims: "fresh",
    token: { jti: `tok_${sub}`, iss: ISSUER, aud: ISSUER, exp: Math.floor(now.getTime() / 1000) + 300 },
  }) as unknown as AuthzContext;
}

const admin = token(ADMIN, "user", [KERNEL_SCOPES.MODEL_CREDENTIAL_READ, KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE]);
const app = token(SERVICE, "service", [KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT]);

function call(name: string, input: unknown, ctx: AuthzContext, meta: InvocationMeta): Promise<unknown> {
  const capability = registry.get(name);
  if (capability === undefined) throw new Error(`${name} was not declared`);
  return invoke(capability, input, ctx, meta);
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_mcred", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0032_model_credentials.sql");
  kernelDb = runtimeDatabase(db, ROLES.runtime);
  configureFixtureIdentity();
  await db.raw(`INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by) VALUES ($1, 'notes', now(), 'test')`, [SERVICE]);
  declareModelCredentialCapabilities({ secretStore: store, now: () => now }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => now });
  memory = runtime.memory;
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  invoke = createInvoker({ ...runtime.ports, handles: createKernelHandles(kernelDb) }, { registry });
}, 120_000);

afterAll(async () => {
  resetKernelIdentity();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the model credential area, as the runtime role", () => {
  it("rotates, records an app's read and lists both, and leaves the value in no kernel table or staged row", async () => {
    await call("record_model_credential_read", { name: NAME, version: "1" }, app, REST);
    await expect(call("rotate_model_credential", { name: NAME, value: SENTINEL }, admin, UI)).resolves.toEqual({
      name: NAME,
      rotated_at: now.toISOString(),
    });
    expect(await store.read(NAME)).toEqual({ value: SENTINEL, version: "2" });
    expect(await call("list_model_credentials", {}, admin, UI)).toEqual({
      credentials: [
        {
          name: NAME,
          label: "Model provider key",
          console_url: null,
          rotated_at: now.toISOString(),
          reads: [{ app: "notes", read_at: now.toISOString(), status: "stale" }],
        },
      ],
      store_configured: true,
    });
    const { rows: rotation } = await db.raw(`SELECT name, rotated_by, version FROM kernel.model_credential`);
    expect(rotation).toEqual([{ name: NAME, rotated_by: ADMIN, version: "2" }]);

    const { rows: tables } = await db.raw(`SELECT tablename FROM pg_tables WHERE schemaname = 'kernel' ORDER BY tablename`);
    expect(tables.length).toBeGreaterThan(20);
    for (const { tablename } of tables as { tablename: string }[]) {
      const { rows } = await db.raw(`SELECT count(*)::int AS n FROM kernel.${tablename} t WHERE t::text LIKE '%' || $1 || '%'`, [SENTINEL]);
      expect({ table: tablename, rows: rows[0] }).toEqual({ table: tablename, rows: { n: 0 } });
    }
    expect(JSON.stringify({ rows: memory.rows, logs: memory.logs })).not.toContain(SENTINEL);
    expect(memory.rows.filter((row) => row.action === "kernel.rotate_model_credential")).toHaveLength(1);
  });
});

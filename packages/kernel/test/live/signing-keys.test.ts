/**
 * The signing-key rotation against a real kernel database, as the runtime
 * role (`JWT-06`): `rotate_signing_key` names the key id its reader saw sign
 * and answers 409 on a stale one with nothing changed; a compromised rotation
 * revokes every previous key, which leaves the JWKS at once, and is audited
 * once with its counts; the operator command reads the active key itself and
 * rotates it under `operator:cold-start`, its audit row committed with it.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { createHash } from "node:crypto";
import { Registry, canonicalize, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime } from "@yourfriendaaron/capability/testing";
import { createStaticCredential } from "../../src/adapters/static-credential/credential.js";
import { declareSigningKeyCapabilities } from "../../src/capabilities/signing-keys/signing-keys.js";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { reconcileAsMigrationOwner } from "../../src/commands/reconcile.js";
import { runRotateSigningKey } from "../../src/commands/rotate-signing-key.js";
import { declareKernelCapabilities } from "../../src/capabilities/declare.js";
import { configureKernelComposition, resetKernelComposition } from "../../src/composition.js";
import { inTransaction } from "../../src/db-client.js";
import type { KernelDatabase, SqlClient } from "../../src/db-client.js";
import { SIGNING_KEY_ROTATION_LOCK } from "../../src/db/identity/keys.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import { createSigningKeyService, createSigningKeyStore } from "../../src/domain/signing-keys.js";
import type { SigningKeysView } from "../../src/domain/signing-keys.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import { KERNEL_SCOPES } from "../../src/identity/scopes.js";
import { hashClientSecret } from "../../src/protocol/oauth.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../../src/surfaces/config.js";
import { fixtureSurfacesConfig } from "../client-metadata-fixture.js";
import { APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_keys_live_owner",
  runtime: "kernel_keys_live_runtime",
  operator: "kernel_keys_live_operator",
  readOnly: "kernel_keys_live_readonly",
}).roles;

const KEY = Buffer.alloc(32, 7);
const ADMIN = "usr_01KKEYSLIVEADM1N00000000A";
const META: InvocationMeta = { correlation_id: "cor_keys_live", request_id: "req_keys_live", surface: "ui" };

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;
let now = new Date("2026-11-08T09:00:00.000Z");
let invoke: ReturnType<typeof createInvoker>;
let registry: Registry;
let memory: MemoryRuntime;
const kernelRegistry = new Registry();

function admin(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: ["kernel.admin"],
    scopes: [KERNEL_SCOPES.SIGNING_KEY_READ, KERNEL_SCOPES.SIGNING_KEY_ROTATE],
    claims: "fresh",
    token: { jti: "tok_keys_live", iss: ISSUER, aud: ISSUER, exp: Math.floor(now.getTime() / 1000) + 300 },
  }) as unknown as AuthzContext;
}

async function call(name: string, input: unknown): Promise<unknown> {
  const capability = registry.get(name);
  if (capability === undefined) throw new Error(`${name} was not declared`);
  return invoke(capability, input, admin(), META);
}

const service = () => createSigningKeyService(createSigningKeyStore(kernelDb), KEY);
const jwksKids = async (): Promise<string[]> => (await service().jwks(now)).keys.map((key) => String(key.kid)).sort();
const statuses = async (): Promise<Record<string, string>> =>
  Object.fromEntries((await service().keys()).map((row) => [row.keyId, row.status]));
const rotations = () => memory.rows.filter((row) => row.action === "kernel.rotate_signing_key");

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_keys", maxConnections: 4 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0026_signing_key_revoked.sql");
  kernelDb = runtimeDatabase(db, ROLES.runtime);

  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  configureKernelComposition({
    // The operator command boots the kernel's own registry, so the stamp names its digest (`AUD-06` 6c).
    capabilities: { registry: kernelRegistry, declare: (stores, into) => declareKernelCapabilities(stores, into) },
    buildStamp: () =>
      `a1b2c3d4.0f1e2d3c4b5a.${createHash("sha256").update(canonicalize(kernelRegistry.serialize())).digest("hex").slice(0, 12)}`,
    signingKeyEncryptionKey: () => KEY,
    protocolStateSecret: () => KEY,
    clientSecretMacKeys: () => ({ current: KEY, previous: undefined }),
    trustedProxyHops: 0,
    databaseRoles: ROLES,
    // Never connected: the operator command is handed the live pool.
    database: () => ({ url: "postgresql://fixture:fixture@127.0.0.1:9/kernel", credential: createStaticCredential() }),
  });

  registry = new Registry();
  declareSigningKeyCapabilities(
    { signingKeys: (unit) => createSigningKeyService(createSigningKeyStore(unit), KEY), now: () => now },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => now });
  memory = runtime.memory;
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  invoke = createInvoker({ ...runtime.ports, handles: createKernelHandles(kernelDb) }, { registry });
}, 120_000);

afterAll(async () => {
  resetKernelComposition();
  resetKernelSurfaces();
  resetKernelIdentity();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("rotate_signing_key, as the runtime role", () => {
  it("refuses the operator command while the kernel holds no active key", async () => {
    await expect(runRotateSigningKey({ db: kernelDb, compromised: false, now: () => now })).rejects.toThrow(/no active signing key/);
    expect(await service().keys()).toEqual([]);
  });

  it("answers 409 on a stale expected kid with nothing changed, and a plain rotation keeps the overlap", async () => {
    const first = await service().generateAndActivate(now);
    const read = (await call("list_signing_keys", {})) as SigningKeysView;
    expect(read.active).toMatchObject({ key_id: first.keyId, activated_at: now.toISOString() });

    now = new Date(now.getTime() + 60_000);
    const plain = (await call("rotate_signing_key", { expected_kid: first.keyId, compromised: false })) as {
      key_id: string;
      retired_key_ids: string[];
      revoked_key_ids: string[];
    };
    expect(plain).toMatchObject({ retired_key_ids: [first.keyId], revoked_key_ids: [] });
    expect(await jwksKids()).toEqual([first.keyId, plain.key_id].sort());

    // A second reader still holding the first page: refused, and nothing rotates.
    const before = await statuses();
    const audited = rotations().length;
    await expect(call("rotate_signing_key", { expected_kid: first.keyId, compromised: true })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await statuses()).toEqual(before);
    expect(rotations().filter((row) => row.result === "success")).toHaveLength(1);
    expect(rotations().slice(audited).map((row) => row.result)).not.toContain("success");
  });

  it("revokes every previous key on a compromised rotation, drops it from the JWKS at once and audits once", async () => {
    const active = ((await call("list_signing_keys", {})) as SigningKeysView).active!;
    const successes = rotations().filter((row) => row.result === "success").length;
    now = new Date(now.getTime() + 60_000);
    const rotated = (await call("rotate_signing_key", { expected_kid: active.key_id, compromised: true })) as {
      key_id: string;
      revoked_key_ids: string[];
    };
    expect(rotated.revoked_key_ids).toContain(active.key_id);
    expect(await jwksKids()).toEqual([rotated.key_id]);
    for (const kid of rotated.revoked_key_ids) expect((await statuses())[kid]).toBe("revoked");

    const audited = rotations().filter((row) => row.result === "success");
    expect(audited).toHaveLength(successes + 1);
    expect(audited.at(-1)).toMatchObject({
      extra: {
        "kernel.compromised": true,
        "kernel.new_key_id": rotated.key_id,
        "kernel.revoked_keys": rotated.revoked_key_ids.length,
        "kernel.retired_keys": 0,
      },
    });
  });

  it("rotates from the operator command under operator:cold-start, its audit row committed with the rotation", async () => {
    const active = (await service().activeKey(now)).keyId;
    now = new Date(now.getTime() + 60_000);
    const result = await runRotateSigningKey({ db: kernelDb, compromised: true, now: () => now });
    expect(result).toMatchObject({ previous_key_id: active, compromised: true });
    expect(result.revoked_key_ids).toContain(active);
    expect(await jwksKids()).toEqual([result.key_id]);

    const rows = await db.raw(`SELECT id, envelope FROM kernel.audit_log WHERE action = 'kernel.rotate_signing_key'`);
    expect(rows.rows).toHaveLength(1);
    const row = rows.rows[0] as { id: string; envelope: Record<string, unknown> };
    expect(row.id).toBe(result.audit.envelope_id);
    expect(row.envelope).toMatchObject({ result: "success", principal: { sub: "operator:cold-start" } });
  });

  it("rotates plainly from the operator command: the previous key retires with the overlap", async () => {
    const active = (await service().activeKey(now)).keyId;
    now = new Date(now.getTime() + 60_000);
    const result = await runRotateSigningKey({ db: kernelDb, compromised: false, now: () => now });
    expect(result).toMatchObject({ previous_key_id: active, compromised: false, retired_key_ids: [active], revoked_key_ids: [] });
    expect(await jwksKids()).toEqual([active, result.key_id].sort());
    expect((await statuses())[active]).toBe("retired");
    const rows = await db.raw(`SELECT id FROM kernel.audit_log WHERE action = 'kernel.rotate_signing_key' ORDER BY id`);
    expect(rows.rows.map((row) => (row as { id: string }).id)).toContain(result.audit.envelope_id);
    expect(rows.rows).toHaveLength(2);
  });
});

describe("the daily rotation beside an administrator's", () => {
  it("waits on the rotation lock an administrator's rotation holds, then reads the keys it left", async () => {
    const holder = await db.connect();
    await holder.query("BEGIN");
    await holder.query(SIGNING_KEY_ROTATION_LOCK);
    let settled = false;
    // Past the active key's thirty days, so the daily rotation is due. The
    // registry's rotation stamps the system clock, so the active key may be
    // newer than the pinned `now`: count from the later of the two.
    // real time: the registry's rotation stamps the system clock, so the due instant counts from it.
    const due = new Date(Math.max(now.getTime(), Date.now()) + 31 * 24 * 60 * 60_000);
    const daily = inTransaction(kernelDb, (tx) => createSigningKeyService(createSigningKeyStore(tx), KEY).rotateIfDue(due)).finally(() => {
      settled = true;
    });
    try {
      await expect
        .poll(async () =>
          (
            await db.raw(
              `SELECT count(*)::int AS n FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted
                  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            )
          ).rows[0],
        )
        .toEqual({ n: 1 });
      expect(settled).toBe(false);
    } finally {
      await holder.query("COMMIT");
      await holder.release();
    }
    expect(await daily).toMatchObject({ rotated: true });
  });

  it("never moves a revoked key: a retire written over one changes nothing", async () => {
    const active = (await service().activeKey(now)).keyId;
    now = new Date(now.getTime() + 60_000);
    const rotated = await service().rotateNow(now, { compromised: true });
    expect(rotated.revokedKeyIds).toContain(active);
    const row = (await service().keys()).find((key) => key.keyId === active)!;
    await createSigningKeyStore(kernelDb).setStatus(row.id, "retired", new Date(now.getTime() + 60_000));
    expect((await statuses())[active]).toBe("revoked");
  });
});

describe("the reconcile, as the migration owner", () => {
  it("keeps the redirect list a client registration commits while it runs", async () => {
    const run = await db.connect();
    const operator = await db.connect();
    try {
      await reconcileAsMigrationOwner(run);
      let registration: Promise<unknown> | undefined;
      let registered = false;
      const racing: SqlClient = {
        query: async (text, values) => {
          // The run has read the notes row and is about to write it.
          if (registration === undefined && text.includes("UPDATE kernel.app") && values?.includes(APP_AUDIENCE) === true) {
            registration = operator
              .query(`SELECT * FROM kernel.register_web_client('notes', ARRAY['https://app.fixture.test/new'], $1, NULL)`, [
                hashClientSecret("a-registered-client-secret"),
              ])
              .then(() => void (registered = true));
            await vi.waitFor(
              async () =>
                expect(
                  registered ||
                    (await db.raw(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`))
                      .rows.length > 0,
                ).toBe(true),
              { timeout: 10_000, interval: 50 },
            );
          }
          return run.query(text, values);
        },
      };
      await reconcileAsMigrationOwner(racing);
      await registration;
      expect(registered).toBe(true);
      expect((await db.raw(`SELECT redirect_uris FROM kernel.app WHERE name = 'notes'`)).rows).toEqual([
        { redirect_uris: ["https://app.fixture.test/new"] },
      ]);
    } finally {
      await operator.release();
      await run.release();
    }
  });
});

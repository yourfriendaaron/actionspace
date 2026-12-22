/**
 * `read_user_addresses` against a real kernel database, as the runtime role
 * (`IDN-12`, `NTF-01a`, `guides/kernel-runsheet.md` "Stage 7: Address
 * lookup"): a person signed in through either identity-provider adapter
 * resolves to the address that sign-in asserted, for an app they hold a role
 * on; a subject with no role on the calling app and an unknown subject are
 * left out; 100 subjects are answered and 101 refused 422; a person, an agent client, a
 * service without the scope and an unbound service are refused; and the audit
 * row counts the subjects and names no subject or address. `read_app_roles`
 * against the same people (`IDN-12` 12c): each person's role names on the
 * calling app alone, under its own scope, with the same refusals and counts.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext, InvocationMeta, Principal } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime } from "@yourfriendaaron/capability/testing";
import { createEntraVerifier, entraIssuerFor } from "../../src/adapters/entra/verify.js";
import { createGoogleVerifier, GOOGLE_ISSUERS } from "../../src/adapters/google/verify.js";
import { declareAppRoleCapabilities } from "../../src/capabilities/authorization/app-roles.js";
import { declareUserAddressCapabilities } from "../../src/capabilities/authorization/user-addresses.js";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { createIdentityAssertionStore } from "../../src/db/identity/identity-assertions.js";
import { createKernelUserStore } from "../../src/db/identity/users.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import { signInWithProviderToken } from "../../src/identity/sign-in.js";
import type { ProviderTokenVerifier } from "../../src/identity/provider.js";
import { KERNEL_SCOPES } from "../../src/identity/scopes.js";
import { ISSUER } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_addr_live_owner",
  runtime: "kernel_addr_live_runtime",
  operator: "kernel_addr_live_operator",
  readOnly: "kernel_addr_live_readonly",
}).roles;

const DOMAIN = "fixture.test";
const JWKS_URI = "https://keys.fixture.test/certs";
const TENANT = "33333333-3333-4333-8333-333333333333";
const GOOGLE_AUDIENCE = "kernel-fixture.apps.test";
const ENTRA_AUDIENCE = "api://kernel-fixture";

const NOTES_APP = "app_01ADDRLIVENOTES0000000000";
const LEDGER_APP = "app_01ADDRLIVELEDGER000000000";
const DRAIN = "svc_addr_notes_drain";
const NO_SCOPE = "svc_addr_notes_other";
const UNBOUND = "svc_addr_unbound";
const ROLE_SYNC = "svc_addr_notes_roles";
const AGENT_CLIENT = "svc_addr_agent_client";
const UNKNOWN = "usr_01ADDRLIVEUNKNOWN000000000";

const CHLOE = `chloe@${DOMAIN}`;
const DEV = `dev@${DOMAIN}`;
const OUTSIDER = `outsider@${DOMAIN}`;

const META: InvocationMeta = { correlation_id: "cor_addr_live", request_id: "req_addr_live", surface: "rest" };
const NOW = new Date("2026-11-09T09:00:00.000Z");

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;
let invoke: ReturnType<typeof createInvoker>;
let registry: Registry;
let memory: MemoryRuntime;
let chloe: string;
let dev: string;
let outsider: string;

interface FixtureKey {
  privateKey: CryptoKey;
  jwk: JWK;
}

async function fixtureKey(kid: string): Promise<FixtureKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

/** The provider's key set, served by a fetch the test holds. */
function jwksFetch(key: FixtureKey) {
  return async (): Promise<Response> =>
    new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200, headers: { "content-type": "application/json" } });
}

async function idToken(key: FixtureKey, issuer: string, audience: string, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: String(key.jwk.kid) })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key.privateKey);
}

async function signIn(verify: ProviderTokenVerifier, token: string): Promise<string> {
  const result = await signInWithProviderToken({ verify, users: createKernelUserStore(kernelDb), now: () => NOW }, token);
  return result.subject;
}

function context(principal: Principal, actingFor: Principal, scopes: readonly string[]): AuthzContext {
  return buildAuthzContext({
    principal,
    acting_for: actingFor,
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: `tok_${principal.sub}`, iss: ISSUER, aud: ISSUER, exp: Math.floor(NOW.getTime() / 1000) + 300 },
  });
}

const service = (sub: string, scopes: readonly string[] = [KERNEL_SCOPES.USER_ADDRESS_READ]): AuthzContext =>
  context({ sub, type: "service" }, { sub, type: "service" }, scopes);

async function lookup(subjects: readonly string[], ctx: AuthzContext = service(DRAIN)): Promise<Record<string, string>> {
  const capability = registry.get("read_user_addresses");
  if (capability === undefined) throw new Error("read_user_addresses was not declared");
  const answer = (await invoke(capability, { subjects }, ctx, META)) as { addresses: Record<string, string> };
  return answer.addresses;
}

const lookups = () => memory.rows.filter((row) => row.action === "kernel.read_user_addresses");

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_addr", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });
  kernelDb = runtimeDatabase(db, ROLES.runtime);

  const googleKey = await fixtureKey("kid-google");
  const entraKey = await fixtureKey("kid-entra");
  const google = createGoogleVerifier({ audience: GOOGLE_AUDIENCE, hostedDomain: DOMAIN, jwksUri: JWKS_URI, fetch: jwksFetch(googleKey) });
  const entra = createEntraVerifier({
    tenants: [{ id: TENANT }],
    audience: ENTRA_AUDIENCE,
    allowedEmailDomain: DOMAIN,
    jwksUri: JWKS_URI,
    fetch: jwksFetch(entraKey),
  });
  const googleIssuer = GOOGLE_ISSUERS[0];
  chloe = await signIn(
    google,
    await idToken(googleKey, googleIssuer, GOOGLE_AUDIENCE, { sub: "110000000000000000001", hd: DOMAIN, email: CHLOE, email_verified: true, name: "Chloe" }),
  );
  outsider = await signIn(
    google,
    await idToken(googleKey, googleIssuer, GOOGLE_AUDIENCE, { sub: "110000000000000000002", hd: DOMAIN, email: OUTSIDER, email_verified: true }),
  );
  dev = await signIn(
    entra,
    await idToken(entraKey, entraIssuerFor(TENANT), ENTRA_AUDIENCE, { oid: "oid-dev", tid: TENANT, preferred_username: DEV, name: "Dev" }),
  );

  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'notes', 'https://notes.fixture.test'), ($2, 'ledger', 'https://ledger.fixture.test')`, [
    NOTES_APP,
    LEDGER_APP,
  ]);
  await db.raw(
    `INSERT INTO kernel.role (id, app_id, name, default_scopes)
     VALUES ('rol_addr_notes', $1, 'notes.user', '{notes:read}'), ('rol_addr_ledger', $2, 'ledger.user', '{ledger:read}'),
            ('rol_addr_notes_editor', $1, 'notes.editor', '{notes:write}')`,
    [NOTES_APP, LEDGER_APP],
  );
  await db.raw(
    `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by)
     VALUES ($1, $4, 'rol_addr_notes', 'test'), ($2, $4, 'rol_addr_notes', 'test'), ($3, $5, 'rol_addr_ledger', 'test'),
            ($1, $4, 'rol_addr_notes_editor', 'test'), ($1, $5, 'rol_addr_ledger', 'test')`,
    [chloe, dev, outsider, NOTES_APP, LEDGER_APP],
  );
  await db.raw(`INSERT INTO kernel.service_principal (id, name) VALUES ($1, 'notes-drain'), ($2, 'notes-other'), ($3, 'unbound'), ($4, 'notes-roles')`, [
    DRAIN,
    NO_SCOPE,
    UNBOUND,
    ROLE_SYNC,
  ]);
  await db.raw(
    `INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by)
     VALUES ($1, 'notes', now(), 'test'), ($2, 'notes', now(), 'test'), ($3, 'notes', now(), 'test')`,
    [DRAIN, NO_SCOPE, ROLE_SYNC],
  );

  registry = new Registry();
  declareUserAddressCapabilities(registry);
  declareAppRoleCapabilities(registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  memory = runtime.memory;
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  invoke = createInvoker({ ...runtime.ports, handles: createKernelHandles(kernelDb) }, { registry });
}, 120_000);

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the people a verified address names, as the runtime role", () => {
  it("reads two of the three who hold it, whatever its case or edges, so more than one is seen and no list is read", async () => {
    await db.raw(
      `INSERT INTO kernel.kernel_user (subject, idp_sub, email)
       VALUES ('usr_shared_c', 'idp-shared-c', 'desk@fixture.test'), ('usr_shared_a', 'idp-shared-a', 'Desk@Fixture.test'),
              ('usr_shared_b', 'idp-shared-b', ' desk@fixture.test ')`,
    );
    const people = await createIdentityAssertionStore(kernelDb).findUsersByEmail("DESK@fixture.test");
    expect(people.map((person) => person.subject)).toEqual(["usr_shared_a", "usr_shared_b"]);
    expect(await createIdentityAssertionStore(kernelDb).findUsersByEmail("desk+1@fixture.test")).toEqual([]);
  });
});

describe("read_user_addresses, as the runtime role", () => {
  it("resolves a person signed in through each identity-provider adapter, for the app they hold a role on", async () => {
    expect(await lookup([chloe, dev])).toEqual({ [chloe]: CHLOE, [dev]: DEV });
  });

  it("leaves out a subject with no role on the calling app and an unknown subject", async () => {
    expect(await lookup([chloe, outsider, UNKNOWN])).toEqual({ [chloe]: CHLOE });
  });

  it("answers exactly 100 subjects and audits the 100 asked", async () => {
    const before = lookups().length;
    expect(await lookup(Array.from({ length: 100 }, () => chloe))).toEqual({ [chloe]: CHLOE });
    expect(lookups().slice(before)).toMatchObject([{ result: "success", extra: { "kernel.subjects_asked": 100 } }]);
  });

  it("refuses 101 subjects 422 before any is read", async () => {
    const subjects = Array.from({ length: 101 }, (_, index) => `usr_${String(index).padStart(26, "0")}`);
    await expect(lookup(subjects)).rejects.toMatchObject({ status: 422, code: "invalid_input" });
  });

  it("answers a person and an agent client 404, even carrying the scope", async () => {
    const person = { sub: chloe, type: "user" } as const;
    await expect(lookup([chloe], context(person, person, [KERNEL_SCOPES.USER_ADDRESS_READ]))).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    await expect(
      lookup([chloe], context({ sub: AGENT_CLIENT, type: "service" }, person, [KERNEL_SCOPES.USER_ADDRESS_READ])),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("refuses a bound service without the scope 403 missing_scope, and an unbound service 403 business_rule", async () => {
    await expect(lookup([chloe], service(NO_SCOPE, [KERNEL_SCOPES.AUDIT_WRITE]))).rejects.toMatchObject({
      status: 403,
      reason: "missing_scope",
    });
    await expect(lookup([chloe], service(UNBOUND))).rejects.toMatchObject({ status: 403, reason: "business_rule" });
  });

  it("audits each call with its counts and no subject or address", async () => {
    const before = lookups().length;
    await lookup([chloe, dev, outsider, UNKNOWN]);
    const rows = lookups().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      result: "success",
      extra: { "kernel.subjects_asked": 4, "kernel.subjects_answered": 2 },
    });
    const written = JSON.stringify(rows[0]);
    for (const value of [chloe, dev, outsider, UNKNOWN, CHLOE, DEV, OUTSIDER]) expect(written).not.toContain(value);
  });
});

describe("read_app_roles, as the runtime role", () => {
  const roleReader = (sub: string = ROLE_SYNC, scopes: readonly string[] = [KERNEL_SCOPES.APP_ROLE_READ]) => service(sub, scopes);

  async function readRoles(subjects: readonly string[], ctx: AuthzContext = roleReader()): Promise<Record<string, string[]>> {
    const capability = registry.get("read_app_roles");
    if (capability === undefined) throw new Error("read_app_roles was not declared");
    const answer = (await invoke(capability, { subjects }, ctx, META)) as Record<string, unknown>;
    // Nothing beside the roles map: no address, name, invite or sign-in.
    expect(Object.keys(answer)).toEqual(["roles"]);
    return answer["roles"] as Record<string, string[]>;
  }

  const reads = () => memory.rows.filter((row) => row.action === "kernel.read_app_roles");

  it("answers each subject's role names on the calling app alone, sorted, and leaves out the rest", async () => {
    // Chloe also holds ledger.user: a read that crossed apps would name it.
    expect(await readRoles([chloe, dev, outsider, UNKNOWN])).toEqual({ [chloe]: ["notes.editor", "notes.user"], [dev]: ["notes.user"] });
  });

  it("answers exactly 100 subjects and refuses 101 422 before any is read", async () => {
    expect(await readRoles(Array.from({ length: 100 }, () => dev))).toEqual({ [dev]: ["notes.user"] });
    const subjects = Array.from({ length: 101 }, (_, index) => `usr_${String(index).padStart(26, "0")}`);
    await expect(readRoles(subjects)).rejects.toMatchObject({ status: 422, code: "invalid_input" });
  });

  it("answers a person and an agent client 404, even carrying the scope", async () => {
    const person = { sub: chloe, type: "user" } as const;
    await expect(readRoles([chloe], context(person, person, [KERNEL_SCOPES.APP_ROLE_READ]))).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(readRoles([chloe], context({ sub: AGENT_CLIENT, type: "service" }, person, [KERNEL_SCOPES.APP_ROLE_READ]))).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });

  it("refuses the address scope alone 403 missing_scope, and an unbound service 403 business_rule", async () => {
    // The drain reads addresses; reading roles takes its own scope, and the reverse holds too.
    await expect(readRoles([chloe], roleReader(DRAIN, [KERNEL_SCOPES.USER_ADDRESS_READ]))).rejects.toMatchObject({ status: 403, reason: "missing_scope" });
    await expect(lookup([chloe], service(ROLE_SYNC, [KERNEL_SCOPES.APP_ROLE_READ]))).rejects.toMatchObject({ status: 403, reason: "missing_scope" });
    await expect(readRoles([chloe], roleReader(UNBOUND))).rejects.toMatchObject({ status: 403, reason: "business_rule" });
  });

  it("audits each call with its counts and no subject or role", async () => {
    const before = reads().length;
    await readRoles([chloe, dev, outsider, UNKNOWN]);
    const rows = reads().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: "success", extra: { "kernel.subjects_asked": 4, "kernel.subjects_answered": 2 } });
    const written = JSON.stringify(rows[0]);
    for (const value of [chloe, dev, outsider, UNKNOWN, "notes.user", "notes.editor", "ledger.user"]) expect(written).not.toContain(value);
  });
});

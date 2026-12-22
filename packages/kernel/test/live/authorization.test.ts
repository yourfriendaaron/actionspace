/**
 * Authorization against a migrated database, as the runtime role
 * (`DATA-05b`): an admin invites an address to an app role, the person signs
 * in through the kernel's sign-in with the default redemption sink and holds
 * the role, with its `kernel.redeem_invite` row; an invite to someone who
 * signed in before grants at once; a sign-in to an app (an authorization code
 * for its audience) with no role there waits; `set_app_role` changes and
 * removes a role, each audited, and a removal lists them as removed; a
 * dismissed request stays hidden until the person signs in to the app again;
 * the last kernel administrator cannot be removed; a person's page holds their
 * roles and sign-ins; an invite whose role the kernel no longer holds
 * never refuses a sign-in; and an app's service reads each role change in
 * its next `read_app_roles` answer, with no sign-in between (`IDN-12` 12c).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime } from "@yourfriendaaron/capability/testing";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { declareAppRoleCapabilities } from "../../src/capabilities/authorization/app-roles.js";
import { declareAuthorizationCapabilities } from "../../src/capabilities/authorization/authorization.js";
import { declareGrantCapabilities } from "../../src/capabilities/grants/grants.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { createAccessStore } from "../../src/db/identity/access.js";
import { createAuthorizationCodeStore, createRefreshTokenStore, createServicePrincipalStore } from "../../src/db/identity/protocol.js";
import { createKernelUserStore, fillMissingDisplayName } from "../../src/db/identity/users.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import { SESSIONS_ENDED_REASON, endPersonSessions } from "../../src/domain/authorization.js";
import type { AuthorizationListing, PersonAuthorization } from "../../src/domain/authorization.js";
import { resumeServicePrincipal, suspendServicePrincipal } from "../../src/domain/principals.js";
import { sessionEndedFor } from "../../src/identity/session-cutoff.js";
import { prefixedId } from "../../src/id/ulid.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import { signInWithProviderToken } from "../../src/identity/sign-in.js";
import { KERNEL_SCOPES } from "../../src/identity/scopes.js";
import { KERNEL_LOG_EVENTS } from "../../src/log-events.js";
import { createAssertionFirstSignIn, createInviteRedemptionSink, signedInSink } from "../../src/runtime.js";
import { APP_AUDIENCE, ISSUER, NOTES_APP, configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_access_live_owner",
  runtime: "kernel_access_live_runtime",
  operator: "kernel_access_live_operator",
  readOnly: "kernel_access_live_readonly",
}).roles;

const ADMIN = "usr_01KACCESSLIVEADM1N000000A";
const APP_ID = "app_01ACCESSLIVENOTES";
const ROLE_ID = "rol_01ACCESSLIVEUSER";
const DOMAIN = "fixture.test";
const META: InvocationMeta = { correlation_id: "cor_access_live", request_id: "req_access_live", surface: "ui" };

let db: IsolatedDatabase;

/** How many lock requests in this database wait on another transaction. */
const waitingLocks = async (): Promise<number> =>
  Number(
    (
      await db.raw(
        `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND a.datname = current_database()`,
      )
    ).rows[0]?.["n"],
  );
let kernelDb: KernelDatabase;
let now = new Date("2026-11-08T09:00:00.000Z");
let invoke: ReturnType<typeof createInvoker>;
let registry: Registry;
let memory: MemoryRuntime;

function admin(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: ["kernel.admin"],
    scopes: ["kernel:grant.read", "kernel:grant.write"],
    claims: "fresh",
    token: { jti: "tok_access_live", iss: ISSUER, aud: ISSUER, exp: Math.floor(now.getTime() / 1000) + 300 },
  }) as unknown as AuthzContext;
}

async function call(name: string, input: unknown): Promise<unknown> {
  const capability = registry.get(name);
  if (capability === undefined) throw new Error(`${name} was not declared`);
  return invoke(capability, input, admin(), META);
}

const listing = async (): Promise<AuthorizationListing> => (await call("list_authorization", {})) as AuthorizationListing;

const KERNEL_APP_ID = "app_01ACCESSLIVEKERNEL";
const KERNEL_ADMIN_ROLE_ID = "rol_01ACCESSLIVEADMIN";

/** A sign-in to the notes app: the authorization code the kernel issued for its audience. */
async function signInToNotes(subject: string): Promise<void> {
  await db.raw(
    `INSERT INTO kernel.authorization_code (code_hash, client_id, subject, redirect_uri, code_challenge, resource, issued_at, expires_at)
     VALUES ($1, $2, $3, 'https://app.fixture.test/callback', 'challenge', $4, $5, $5::timestamptz + interval '1 minute')`,
    [`hash-${subject}-${now.getTime()}`, APP_ID, subject, APP_AUDIENCE, now.toISOString()],
  );
}

const waitingOn = async (app: string): Promise<string[]> =>
  (await listing()).waiting.filter((row) => row.app === app).map((row) => row.subject);

const rolesOf = async (subject: string): Promise<string[]> =>
  ((await listing()).people.find((row) => row.subject === subject)?.roles ?? []).map((row) => row.role);

/**
 * Signs a person in through the kernel's sign-in, with the default redemption
 * sink. The verifier declares it proves a fresh login (`IDN-10a`) unless
 * `freshLogin` is false.
 */
async function signIn(idpSub: string, email: string, displayName?: string, authTime?: number, freshLogin = true): Promise<string> {
  const verify = async () => ({ idpSub, email, displayName, authTime });
  const result = await signInWithProviderToken(
    {
      verify: freshLogin ? Object.assign(verify, { freshLogin: true as const }) : verify,
      users: createKernelUserStore(kernelDb),
      now: () => now,
      onSignedIn: createInviteRedemptionSink({
        db: kernelDb,
        app: "kernel",
        build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
        now: () => now,
        logger: captureLogger({ events: KERNEL_LOG_EVENTS }),
      }),
    },
    "provider-token",
    "cor_access_sign_in",
  );
  return result.subject;
}

const APPS = [
  {
    ...NOTES_APP,
    roles: [
      { name: "notes.user", label: "notes access" },
      { name: "notes.editor", label: "notes editor", scopes: ["notes:read", "notes:write"], description: "Reads and writes every note." },
    ],
  },
];

const later = (seconds: number): void => {
  now = new Date(now.getTime() + seconds * 1000);
};

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_access", maxConnections: 4 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0024_access_invites.sql");

  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'notes', 'https://app.fixture.test')`, [APP_ID]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'notes.user', $3::text[])`, [
    ROLE_ID,
    APP_ID,
    ["notes:read"],
  ]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'notes.editor', $3::text[])`, [
    "rol_01ACCESSLIVEEDITOR",
    APP_ID,
    ["notes:read", "notes:write"],
  ]);
  await db.raw(
    `INSERT INTO kernel.kernel_user (subject, idp_sub, email, display_name) VALUES ($1, 'idp-access-admin', 'admin@fixture.test', 'Ada Admin')`,
    [ADMIN],
  );
  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'kernel', $2)`, [KERNEL_APP_ID, ISSUER]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'kernel.admin', $3::text[])`, [
    KERNEL_ADMIN_ROLE_ID,
    KERNEL_APP_ID,
    ["kernel:grant.read", "kernel:grant.write"],
  ]);
  await db.raw(
    `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by) VALUES ($1, $2, $3, 'operator:grant-first-admin')`,
    [ADMIN, KERNEL_APP_ID, KERNEL_ADMIN_ROLE_ID],
  );
  kernelDb = runtimeDatabase(db, ROLES.runtime);

  configureFixtureIdentity({ apps: APPS });
  registry = new Registry();
  declareGrantCapabilities({}, registry);
  declareAuthorizationCapabilities({ inviteEmailDomain: () => DOMAIN, now: () => now }, registry);
  declareAppRoleCapabilities(registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => now });
  const { ports } = runtime;
  memory = runtime.memory;
  ports.limiter = { take: async () => ({ allowed: true }) };
  invoke = createInvoker({ ...ports, handles: createKernelHandles(kernelDb) }, { registry });
}, 120_000);

afterAll(async () => {
  resetKernelIdentity();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

const NOTES_USER = (subject: string) => `${subject}:${APP_ID}:${ROLE_ID}`;

describe("Authorization, as the runtime role", () => {
  it("refuses an address outside the tenant's domain, or no address at all, with the issue the page shows", async () => {
    await expect(call("invite_user", { email: "someone@elsewhere.test", app: "notes", role: "notes.user" })).rejects.toMatchObject({
      code: "invalid_input",
      issues: [{ path: "email", code: "email_domain" }],
    });
    await expect(call("invite_user", { email: "not an address", app: "notes", role: "notes.user" })).rejects.toMatchObject({
      code: "invalid_input",
      issues: [{ path: "email", code: "invalid_email" }],
    });
    await expect(call("invite_user", { email: "a@fixture.test", app: "kernel", role: "kernel.admin" })).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await listing()).invited).toEqual([]);
  });

  it("invites, renews, redeems at sign-in and audits the redemption", async () => {
    const first = (await call("invite_user", { email: "  New.Person@Fixture.test ", app: "notes", role: "notes.user" })) as {
      outcome: string;
      invite_id: string;
    };
    expect(first.outcome).toBe("invited");
    expect(first.invite_id).toMatch(/^inv_/);
    later(60);
    const renewed = await call("invite_user", { email: "new.person@fixture.test", app: "notes", role: "notes.user" });
    expect(renewed).toEqual({ outcome: "renewed", invite_id: first.invite_id });
    expect((await listing()).invited).toEqual([
      {
        invite_id: first.invite_id,
        email: "new.person@fixture.test",
        app: "notes",
        role: "notes.user",
        invited_by: ADMIN,
        invited_by_label: "Ada Admin",
        invited_at: now.toISOString(),
      },
    ]);

    later(60);
    const subject = await signIn("idp-new-person", "New.Person@fixture.test", "Nia Newcomer");
    const after = await listing();
    expect(after.invited).toEqual([]);
    expect(after.people.find((row) => row.subject === subject)).toMatchObject({
      email: "New.Person@fixture.test",
      display_name: "Nia Newcomer",
      kernel_admin: false,
      roles: [expect.objectContaining({ app: "notes", role: "notes.user", grant_id: NOTES_USER(subject), granted_by: ADMIN, granted_by_label: "Ada Admin" })],
    });
    expect(after.people.find((row) => row.subject === ADMIN)?.kernel_admin).toBe(true);
    const { rows } = await db.raw(`SELECT envelope FROM kernel.audit_log WHERE action = 'kernel.redeem_invite' ORDER BY seq`);
    expect(rows).toHaveLength(1);
    const envelope = (rows[0] as { envelope: Record<string, unknown> }).envelope;
    expect(envelope).toMatchObject({ principal: { sub: subject }, resource: { type: "kernel.grant", id: NOTES_USER(subject) } });
    // No address in the row (`AUD-09`).
    expect(JSON.stringify(envelope)).not.toContain("@");

    // Already holding the role: a second invite is a conflict, and the next sign-in redeems nothing.
    await expect(call("invite_user", { email: "new.person@fixture.test", app: "notes", role: "notes.user" })).rejects.toMatchObject({
      code: "conflict",
    });
    later(60);
    await signIn("idp-new-person", "New.Person@fixture.test", "Nia Newcomer");
    expect((await db.raw(`SELECT 1 FROM kernel.audit_log WHERE action = 'kernel.redeem_invite'`)).rows).toHaveLength(1);
  });

  it("grants at once an invite to someone who signed in before", async () => {
    const subject = await signIn("idp-known", "known@fixture.test");
    later(60);
    const invited = (await call("invite_user", { email: "known@fixture.test", app: "notes", role: "notes.editor" })) as {
      outcome: string;
      invite_id: string;
      grant_id?: string;
    };
    expect(invited).toMatchObject({ outcome: "granted", invite_id: expect.stringMatching(/^inv_/), grant_id: `${subject}:${APP_ID}:rol_01ACCESSLIVEEDITOR` });
    expect(await rolesOf(subject)).toEqual(["notes.editor"]);
    expect((await listing()).invited).toEqual([]);

    // One role per app: an invite to another of the app's roles replaces the held one.
    later(60);
    await expect(call("invite_user", { email: "known@fixture.test", app: "notes", role: "notes.user" })).resolves.toMatchObject({
      outcome: "granted",
    });
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
  });

  it("lists a sign-in to an app with no role there as waiting, and set_app_role grants, changes and removes, audited", async () => {
    const subject = await signIn("idp-waiter", "waiter@fixture.test");
    // A kernel sign-in alone is no request to any app.
    expect(await waitingOn("notes")).not.toContain(subject);
    later(60);
    await signInToNotes(subject);
    expect(await waitingOn("notes")).toContain(subject);

    later(60);
    expect(await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" })).toEqual({
      outcome: "granted",
      grant_id: NOTES_USER(subject),
      revoked_grant_ids: [],
    });
    expect(await waitingOn("notes")).not.toContain(subject);

    later(60);
    expect(await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.editor" })).toEqual({
      outcome: "changed",
      grant_id: `${subject}:${APP_ID}:rol_01ACCESSLIVEEDITOR`,
      revoked_grant_ids: [NOTES_USER(subject)],
    });
    expect(await rolesOf(subject)).toEqual(["notes.editor"]);
    await expect(call("set_app_role", { user_subject: subject, app: "notes", role: "notes.editor" })).resolves.toMatchObject({
      outcome: "unchanged",
    });

    later(60);
    expect(await call("set_app_role", { user_subject: subject, app: "notes", role: null })).toEqual({
      outcome: "removed",
      revoked_grant_ids: [`${subject}:${APP_ID}:rol_01ACCESSLIVEEDITOR`],
    });
    const removed = await listing();
    expect(removed.removed).toEqual([
      expect.objectContaining({ subject, app: "notes", removed_by: ADMIN, removed_by_label: "Ada Admin", removed_at: now.toISOString() }),
    ]);
    // Removed, not waiting, though their last notes sign-in had no role behind it.
    expect(removed.waiting.map((row) => row.subject)).not.toContain(subject);

    const audited = memory.rows.filter((row) => row.action === "kernel.set_app_role" && row.resource?.id === subject);
    expect(audited).toEqual([
      expect.objectContaining({ result: "success", resource: { type: "kernel.user", id: subject } }),
      expect.objectContaining({ result: "success" }),
      expect.objectContaining({ result: "success" }),
      expect.objectContaining({ result: "success" }),
    ]);

    // Granted again from Removed: the mark clears.
    later(60);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    expect((await listing()).removed.map((row) => row.subject)).not.toContain(subject);
    await expect(call("set_app_role", { user_subject: subject, app: "kernel", role: "kernel.admin" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(call("set_app_role", { user_subject: prefixedId("usr"), app: "notes", role: "notes.user" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("hides a dismissed request until the person signs in to the app again", async () => {
    const subject = await signIn("idp-waiting", "waiting@fixture.test");
    await signInToNotes(subject);
    expect(await waitingOn("notes")).toContain(subject);
    later(60);
    await call("dismiss_access_request", { subject, app: "notes" });
    expect(await waitingOn("notes")).not.toContain(subject);
    later(60);
    await signInToNotes(subject);
    expect(await waitingOn("notes")).toContain(subject);
    await expect(call("dismiss_access_request", { subject: prefixedId("usr"), app: "notes" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps the name a directory pick gave, through a renewal without one, and audits no name", async () => {
    const made = (await call("invite_user", {
      email: "Nick@Fixture.test",
      app: "notes",
      role: "notes.user",
      display_name: "  Nick​   Example\u0007 ",
    })) as { invite_id: string };
    const invite = {
      invite_id: made.invite_id,
      email: "nick@fixture.test",
      display_name: "Nick Example",
      app: "notes",
      role: "notes.user",
    };
    expect((await listing()).invited).toEqual([expect.objectContaining(invite)]);
    // The listing's search finds an invite by its name.
    expect(((await call("list_authorization", { q: "example" })) as AuthorizationListing).invited).toEqual([expect.objectContaining(invite)]);

    later(60);
    await call("invite_user", { email: "nick@fixture.test", app: "notes", role: "notes.user" });
    expect((await listing()).invited).toEqual([expect.objectContaining(invite)]);
    later(60);
    await call("invite_user", { email: "nick@fixture.test", app: "notes", role: "notes.user", display_name: "Nicholas Example" });
    expect((await listing()).invited).toEqual([expect.objectContaining({ ...invite, display_name: "Nicholas Example" })]);

    // A typed address with no name, or a name that is only blanks, holds none.
    await call("invite_user", { email: "typed@fixture.test", app: "notes", role: "notes.user", display_name: " ​ " });
    const typed = (await listing()).invited.find((row) => row.email === "typed@fixture.test");
    expect(typed).toBeDefined();
    expect(typed).not.toHaveProperty("display_name");

    // No audit row carries the name (`AUD-09`).
    const audited = memory.rows.filter((row) => row.action === "kernel.invite_user");
    expect(audited.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audited)).not.toMatch(/Nick|Nicholas/);
    await call("cancel_invite", { email: "nick@fixture.test", app: "notes" });
    await call("cancel_invite", { email: "typed@fixture.test", app: "notes" });
  });

  it("cancels an invite, idempotently", async () => {
    const made = (await call("invite_user", { email: "maybe@fixture.test", app: "notes", role: "notes.user" })) as { invite_id: string };
    await expect(call("cancel_invite", { email: "Maybe@fixture.test", app: "notes" })).resolves.toEqual({
      outcome: "cancelled",
      invite_id: made.invite_id,
    });
    await expect(call("cancel_invite", { email: "maybe@fixture.test", app: "notes" })).resolves.toEqual({ outcome: "not_invited" });
    expect((await listing()).invited).toEqual([]);
  });

  it("keeps the last kernel administrator", async () => {
    const grantId = `${ADMIN}:${KERNEL_APP_ID}:${KERNEL_ADMIN_ROLE_ID}`;
    await expect(call("revoke_role", { grant_id: grantId })).rejects.toMatchObject({ code: "conflict" });
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1 AND app_id = $2`, [ADMIN, KERNEL_APP_ID])).rows).toHaveLength(1);

    // With a second administrator, the first may go.
    const second = await signIn("idp-second-admin", "second@fixture.test");
    await call("grant_role", { user_subject: second, app: "kernel", role: "kernel.admin" });
    await expect(call("revoke_role", { grant_id: grantId })).resolves.toMatchObject({ outcome: "revoked" });
    await expect(call("revoke_role", { grant_id: `${second}:${KERNEL_APP_ID}:${KERNEL_ADMIN_ROLE_ID}` })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("lists an invite held for a person the kernel holds, and set_app_role consumes it with one audit row", async () => {
    const subject = await signIn("idp-pending-invite", "pending.invite@fixture.test");
    // A first sign-in by identity assertion could leave its invite pending.
    await db.raw(
      `INSERT INTO kernel.access_invite (id, app_name, email, role_name, invited_by, invited_at) VALUES ($1, 'notes', 'pending.invite@fixture.test', 'notes.user', $2, $3)`,
      [prefixedId("inv"), ADMIN, now],
    );
    const held = async () => (await listing()).invited.filter((row) => row.email === "pending.invite@fixture.test");
    expect((await held()).map((row) => [row.app, row.role])).toEqual([["notes", "notes.user"]]);
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    expect(page.invited.map((row) => [row.app, row.role])).toEqual([["notes", "notes.user"]]);

    later(60);
    const before = memory.rows.length;
    await expect(call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" })).resolves.toMatchObject({ outcome: "granted" });
    expect(memory.rows.slice(before).map((row) => [row.action, row.result, row.resource?.id])).toEqual([["kernel.set_app_role", "success", subject]]);
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
    expect(await held()).toEqual([]);
    expect(((await call("read_person_authorization", { subject })) as PersonAuthorization).invited).toEqual([]);
  });

  it("reads a person's page: their roles, invites, sign-ins, and a 404 for nobody", async () => {
    const subject = await signIn("idp-page", "page@fixture.test", "Pat Page");
    later(60);
    await signInToNotes(subject);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    expect(page.person).toMatchObject({ subject, display_name: "Pat Page", roles: [expect.objectContaining({ role: "notes.user" })] });
    expect(page.apps.map((app) => [app.name, app.roles.map((role) => role.description ?? null)])).toEqual([
      ["notes", [null, "Reads and writes every note."]],
    ]);
    expect(page.sign_ins).toEqual([{ app: "notes", at: now.toISOString() }]);
    await expect(call("read_person_authorization", { subject: prefixedId("usr") })).rejects.toMatchObject({ code: "not_found" });
  });

  it("names who can grant access: each holder of a kernel role carrying grant write, and no one else", async () => {
    const subject = await signIn("idp-granters", "granters@fixture.test", "Gil Granters");
    await signInToNotes(subject);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    const administrator = await signIn("idp-granter-admin", "granter-admin@fixture.test", "Gail Granter");
    await call("grant_role", { user_subject: administrator, app: "kernel", role: "kernel.admin" });
    const granters = await createAccessStore(kernelDb).granters();
    expect(granters).toContainEqual({ subject: administrator, email: "granter-admin@fixture.test", displayName: "Gail Granter" });
    expect(granters.map((granter) => granter.subject)).not.toContain(subject);
  });

  it("names each granter once, by display name then email with no name last, and only for grant write on the kernel", async () => {
    const person = async (key: string, email: string, displayName: string | null): Promise<string> => {
      const subject = prefixedId("usr");
      await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email, display_name) VALUES ($1, $2, $3, $4)`, [
        subject,
        `idp-order-${key}`,
        email,
        displayName,
      ]);
      return subject;
    };
    const role = async (id: string, appId: string, name: string, scopes: string[]): Promise<string> => {
      await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, $3, $4::text[])`, [id, appId, name, scopes]);
      return id;
    };
    const hold = async (subject: string, appId: string, roleId: string): Promise<void> => {
      await db.raw(`INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by) VALUES ($1, $2, $3, $4)`, [
        subject,
        appId,
        roleId,
        ADMIN,
      ]);
    };
    const steward = await role("rol_01ACCESSLIVESTEWARD", KERNEL_APP_ID, "kernel.steward", ["kernel:grant.write"]);
    const reader = await role("rol_01ACCESSLIVEREADER", KERNEL_APP_ID, "kernel.reader", ["kernel:grant.read"]);
    const notesGranter = await role("rol_01ACCESSLIVENOTESGRANT", APP_ID, "notes.granter", ["kernel:grant.write"]);

    const twice = await person("twice", "order-b@fixture.test", "Bea Order");
    const sameName = await person("same-name", "order-c@fixture.test", "Bea Order");
    const unnamed = await person("unnamed", "order-a@fixture.test", null);
    const first = await person("first", "order-z@fixture.test", "Abe Order");
    const readerOnly = await person("reader", "order-reader@fixture.test", "Rae Reader");
    const notesOnly = await person("notes", "order-notes@fixture.test", "Nat Notes");
    await hold(twice, KERNEL_APP_ID, KERNEL_ADMIN_ROLE_ID);
    await hold(twice, KERNEL_APP_ID, steward);
    await hold(sameName, KERNEL_APP_ID, steward);
    await hold(unnamed, KERNEL_APP_ID, steward);
    await hold(first, KERNEL_APP_ID, KERNEL_ADMIN_ROLE_ID);
    await hold(readerOnly, KERNEL_APP_ID, reader);
    await hold(notesOnly, APP_ID, notesGranter);

    const granters = await createAccessStore(kernelDb).granters();
    const placed = new Set([twice, sameName, unnamed, first, readerOnly, notesOnly]);
    expect(granters.filter((granter) => placed.has(granter.subject))).toEqual([
      { subject: first, email: "order-z@fixture.test", displayName: "Abe Order" },
      { subject: twice, email: "order-b@fixture.test", displayName: "Bea Order" },
      { subject: sameName, email: "order-c@fixture.test", displayName: "Bea Order" },
      { subject: unnamed, email: "order-a@fixture.test", displayName: undefined },
    ]);
  });

  it("never refuses a sign-in over an invite whose role the kernel no longer holds", async () => {
    await db.raw(
      `INSERT INTO kernel.access_invite (id, app_name, email, role_name, invited_by) VALUES ('inv_01KACCESSLIVESTALE0000000', 'notes', 'stale@fixture.test', 'notes.gone', $1)`,
      [ADMIN],
    );
    const subject = await signIn("idp-stale", "stale@fixture.test");
    expect(await rolesOf(subject)).toEqual([]);
    expect((await db.raw(`SELECT 1 FROM kernel.access_invite WHERE email = 'stale@fixture.test'`)).rows).toHaveLength(1);
  });
});

/** A live refresh token of its own family, issued to the person by the notes app's client. */
async function refreshTokenFor(subject: string, family: string): Promise<void> {
  await db.raw(
    `INSERT INTO kernel.refresh_token (id, family_id, token_hash, subject, client_id, resource, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7::timestamptz + interval '30 days')`,
    [prefixedId("tok"), family, `hash-${family}`, subject, APP_ID, APP_AUDIENCE, now.toISOString()],
  );
}

describe("end_person_sessions against a code redemption in flight", () => {
  it("holds a family founded during the administrator's unit until it commits, so the redemption's second read sees the cut-off and ends the family", async () => {
    const subject = await signIn("idp-in-flight", "in-flight@fixture.test", "Ivy Flight");
    // The redemption approved before the cut-off, so its cut-off check passed.
    const approvedAt = new Date(now.getTime() - 60_000);
    const unit = await kernelDb.connect();
    const redemption = await kernelDb.connect();
    let founding: Promise<boolean> | undefined;
    try {
      const pid = Number((await redemption.client.query("SELECT pg_backend_pid() AS pid")).rows[0]?.["pid"]);
      // The administrator's unit, through the domain and the real stores, not yet committed.
      await unit.client.query("BEGIN");
      const outcome = await endPersonSessions(
        { access: createAccessStore(unit.client), users: createKernelUserStore(unit.client), refreshTokens: createRefreshTokenStore(unit.client) },
        { subject, now },
      );
      expect(outcome.familiesEnded).toBe(0);
      // The redemption founds its family now: the insert's key check waits on the person's row lock.
      founding = createRefreshTokenStore(redemption.client).insert({
        id: prefixedId("tok"),
        familyId: "fam_in_flight",
        tokenHash: "hash-fam_in_flight",
        subject,
        clientId: APP_ID,
        grantedScopes: [],
        resource: APP_AUDIENCE,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      });
      const blocked = async () =>
        Number((await db.raw(`SELECT cardinality(pg_blocking_pids($1)) AS n`, [pid])).rows[0]?.["n"]) > 0;
      await vi.waitFor(async () => expect(await blocked()).toBe(true), { timeout: 10_000, interval: 50 });
      await unit.client.query("COMMIT");
      expect(await founding).toBe(true);
      // The redemption's second read, on its own connection, sees the committed cut-off and ends the family.
      const after = await createKernelUserStore(redemption.client).findBySubject(subject);
      expect(after !== undefined && sessionEndedFor(after, approvedAt)).toBe(true);
      expect(await createRefreshTokenStore(redemption.client).revokeFamily("fam_in_flight", SESSIONS_ENDED_REASON, now)).toBe(true);
    } catch (error) {
      await unit.client.query("ROLLBACK").catch(() => undefined);
      await founding?.catch(() => undefined);
      throw error;
    } finally {
      await unit.release();
      await redemption.release();
    }
    const family = (await db.raw(`SELECT revoked_at, revoked_reason FROM kernel.refresh_token WHERE family_id = 'fam_in_flight'`)).rows;
    expect(family).toEqual([{ revoked_at: expect.any(Date), revoked_reason: SESSIONS_ENDED_REASON }]);
  });
});

describe("the suspension of an agent client, as the runtime role", () => {
  it("spends the client's unredeemed codes, at the suspend and again at the resume, and no other client's", async () => {
    const client = prefixedId("svc");
    await db.raw(`INSERT INTO kernel.app (id, name, audience, is_agent_client) VALUES ($1, 'helper', 'https://helper.fixture.test', true)`, [client]);
    await db.raw(`INSERT INTO kernel.service_principal (id, name) VALUES ($1, 'helper')`, [client]);
    const codes = createAuthorizationCodeStore(kernelDb);
    const approve = (codeHash: string, clientId: string) =>
      codes.insert({
        codeHash,
        clientId,
        subject: ADMIN,
        redirectUri: "https://helper.fixture.test/callback",
        codeChallenge: "challenge",
        codeChallengeMethod: "S256",
        resource: APP_AUDIENCE,
        grantedScopes: [],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      });
    const held = { principals: createServicePrincipalStore(kernelDb), refreshTokens: createRefreshTokenStore(kernelDb) };

    await approve("hash-helper-before", client);
    await approve("hash-notes-before", APP_ID);
    await suspendServicePrincipal(held, { id: client, now });
    // An approval that passed its live check before the suspend committed lands after it.
    await approve("hash-helper-raced", client);
    await resumeServicePrincipal(held, { id: client, now });

    expect(await codes.consume("hash-helper-before", now)).toBe(false);
    expect(await codes.consume("hash-helper-raced", now)).toBe(false);
    expect(await codes.consume("hash-notes-before", now)).toBe(true);
  });
});

describe("end_person_sessions, as the runtime role", () => {
  const state = async (subject: string) => ({
    grants: (await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [subject])).rows.length,
    liveTokens: (await db.raw(`SELECT 1 FROM kernel.refresh_token WHERE subject = $1 AND revoked_at IS NULL`, [subject])).rows.length,
    endedAt: (await db.raw(`SELECT sessions_ended_at FROM kernel.kernel_user WHERE subject = $1`, [subject])).rows[0]?.["sessions_ended_at"],
  });

  it("ends every refresh family and sets the cut-off, keeping every role, audited once", async () => {
    const subject = await signIn("idp-signed-out", "signed-out@fixture.test", "Sam Out");
    later(60);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    await refreshTokenFor(subject, "fam_signed_out_web");
    await refreshTokenFor(subject, "fam_signed_out_phone");
    expect(await state(subject)).toEqual({ grants: 1, liveTokens: 2, endedAt: null });
    const before = memory.rows.filter((row) => row.action === "kernel.end_person_sessions" && row.result === "success").length;

    later(60);
    const ended = await call("end_person_sessions", { user_subject: subject });
    expect(ended).toEqual({ sessions_ended_at: now.toISOString(), families_ended: 2 });
    expect(await state(subject)).toEqual({ grants: 1, liveTokens: 0, endedAt: now });
    const audited = memory.rows.filter((row) => row.action === "kernel.end_person_sessions" && row.result === "success");
    expect(audited).toHaveLength(before + 1);
    expect(audited.at(-1)).toMatchObject({ resource: { type: "kernel.user", id: subject }, extra: { "kernel.families_ended": 2 } });

    // Again later: the cut-off moves forward and nothing else changes.
    later(60);
    expect(await call("end_person_sessions", { user_subject: subject })).toEqual({ sessions_ended_at: now.toISOString(), families_ended: 0 });
    expect(await state(subject)).toEqual({ grants: 1, liveTokens: 0, endedAt: now });
  });

  it("signs out a kernel administrator too, and refuses a person the kernel does not hold", async () => {
    const admins = (await db.raw(
      `SELECT u.user_subject FROM kernel.user_app_role u WHERE u.app_id = $1 AND u.role_id = $2`,
      [KERNEL_APP_ID, KERNEL_ADMIN_ROLE_ID],
    )).rows.map((row) => String(row["user_subject"]));
    const target = admins[0]!;
    later(60);
    await expect(call("end_person_sessions", { user_subject: target })).resolves.toMatchObject({ sessions_ended_at: now.toISOString() });
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [target])).rows.length).toBeGreaterThan(0);
    await expect(call("end_person_sessions", { user_subject: prefixedId("usr") })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("the first sign-in after the cut-off, as the runtime role", () => {
  const seconds = (at: Date): number => Math.floor(at.getTime() / 1000);
  const lastSeen = async (subject: string): Promise<unknown> =>
    (await db.raw(`SELECT last_seen_at FROM kernel.kernel_user WHERE subject = $1`, [subject])).rows[0]?.["last_seen_at"];
  const stale = { name: "SignInSessionFailed", reason: "fresh_login_auth_time_stale" };
  const missing = { name: "SignInSessionFailed", reason: "fresh_login_auth_time_missing" };

  it("refuses the identity provider's standing sign-in after end_person_sessions, takes a fresh login, then signs in as usual", async () => {
    const providerLogin = seconds(now);
    const subject = await signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device", providerLogin);
    later(120);
    await call("end_person_sessions", { user_subject: subject });
    const seenBefore = await lastSeen(subject);
    later(60);

    // The lost device: the provider's sign-in from before the cut-off, and a provider reporting no login time.
    await expect(signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device", providerLogin)).rejects.toMatchObject(stale);
    await expect(signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device")).rejects.toMatchObject(missing);
    // A login time ahead of the kernel's clock past the skew proves nothing either.
    await expect(signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device", seconds(now) + 600)).rejects.toMatchObject(stale);
    expect(await lastSeen(subject)).toEqual(seenBefore);

    // The person logs in afresh at the provider: signed in, the same subject.
    const freshLogin = seconds(now);
    expect(await signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device", freshLogin)).toBe(subject);
    // Later sign-ins ride that login, as any sign-in rides the provider's session.
    later(3600);
    expect(await signIn("idp-lost-device", "lost-device@fixture.test", "Lou Device", freshLogin)).toBe(subject);
  });

  it("asks the same after remove_all_access, and nothing of a person never signed out", async () => {
    const subject = await signIn("idp-removed", "removed@fixture.test", "Rae Moved", seconds(now));
    later(60);
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    await call("remove_all_access", { user_subject: subject, expected_version: page.person.access_version });
    later(60);
    await expect(signIn("idp-removed", "removed@fixture.test", "Rae Moved", seconds(now) - 3600)).rejects.toMatchObject(stale);
    expect(await signIn("idp-removed", "removed@fixture.test", "Rae Moved", seconds(now))).toBe(subject);

    // No cut-off: a token with no login time signs in as it always has.
    const kept = await signIn("idp-never-out", "never-out@fixture.test", "Nev Out");
    later(60);
    expect(await signIn("idp-never-out", "never-out@fixture.test", "Nev Out")).toBe(kept);
  });

  it("leaves sign-in as it was where the provider's verifier does not declare it proves a fresh login", async () => {
    const subject = await signIn("idp-undeclared", "undeclared@fixture.test", "Una Clared", seconds(now), false);
    later(60);
    await call("end_person_sessions", { user_subject: subject });
    later(60);
    expect(await signIn("idp-undeclared", "undeclared@fixture.test", "Una Clared", undefined, false)).toBe(subject);
  });
});

describe("remove_all_access, as the runtime role", () => {
  /** A person with a notes role, a pending invite to a second app role, and two refresh families. */
  async function leaver(name: string): Promise<{ subject: string; version: () => Promise<string> }> {
    const subject = await signIn(`idp-${name}`, `${name}@fixture.test`, `Lee ${name}`);
    later(60);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    await db.raw(
      `INSERT INTO kernel.access_invite (id, app_name, email, role_name, invited_by, invited_at) VALUES ($1, 'notes', $2, 'notes.editor', $3, $4)`,
      [prefixedId("inv"), `${name}@fixture.test`, ADMIN, now.toISOString()],
    );
    await refreshTokenFor(subject, `fam_${name}_web`);
    await refreshTokenFor(subject, `fam_${name}_phone`);
    const version = async () =>
      ((await call("read_person_authorization", { subject })) as PersonAuthorization).person.access_version;
    return { subject, version };
  }

  const held = async (subject: string, email: string) => ({
    grants: (await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [subject])).rows.length,
    invites: (await db.raw(`SELECT 1 FROM kernel.access_invite WHERE email = $1`, [email])).rows.length,
    liveTokens: (await db.raw(`SELECT 1 FROM kernel.refresh_token WHERE subject = $1 AND revoked_at IS NULL`, [subject])).rows.length,
    revokedFamilies: (
      await db.raw(
        `SELECT 1 FROM kernel.refresh_family_revocation r WHERE EXISTS (SELECT 1 FROM kernel.refresh_token t WHERE t.family_id = r.family_id AND t.subject = $1)`,
        [subject],
      )
    ).rows.length,
  });

  it("cancels the pending invite of a person whose stored address carries surrounding spaces", async () => {
    // An address stored before sign-in trimmed it compares trimmed: else the invite survives the
    // removal and the next sign-in redeems the access the administrator removed.
    const { subject, version } = await leaver("padded-leaver");
    await db.raw(`UPDATE kernel.kernel_user SET email = '  Padded-Leaver@fixture.test ' WHERE subject = $1`, [subject]);
    await call("remove_all_access", { user_subject: subject, expected_version: await version() });
    expect((await held(subject, "padded-leaver@fixture.test")).invites).toBe(0);
  });

  it("removes every app role, cancels the pending invites and revokes the refresh families in one unit, audited once naming the apps", async () => {
    const { subject, version } = await leaver("leaver");
    expect(await held(subject, "leaver@fixture.test")).toEqual({ grants: 1, invites: 1, liveTokens: 2, revokedFamilies: 0 });

    // A failure at the last write rolls the whole removal back: nothing is half removed.
    await db.raw(`CREATE FUNCTION pg_temp_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db.raw(`CREATE TRIGGER refuse_family BEFORE INSERT ON kernel.refresh_family_revocation FOR EACH ROW EXECUTE FUNCTION pg_temp_refuse()`);
    try {
      await expect(call("remove_all_access", { user_subject: subject, expected_version: await version() })).rejects.toBeDefined();
    } finally {
      await db.raw(`DROP TRIGGER refuse_family ON kernel.refresh_family_revocation`);
      await db.raw(`DROP FUNCTION pg_temp_refuse()`);
    }
    expect(await held(subject, "leaver@fixture.test")).toEqual({ grants: 1, invites: 1, liveTokens: 2, revokedFamilies: 0 });
    const before = memory.rows.filter((row) => row.action === "kernel.remove_all_access" && row.result === "success").length;

    later(60);
    const removed = (await call("remove_all_access", { user_subject: subject, expected_version: await version() })) as {
      apps: string[];
      revoked_grant_ids: string[];
      cancelled_invite_ids: string[];
      families_ended: number;
    };
    expect(removed).toMatchObject({ apps: ["notes"], revoked_grant_ids: [NOTES_USER(subject)], families_ended: 2 });
    expect(removed.cancelled_invite_ids).toHaveLength(1);
    expect(await held(subject, "leaver@fixture.test")).toEqual({ grants: 0, invites: 0, liveTokens: 0, revokedFamilies: 2 });
    // Their kernel session ends with the rest.
    expect((await db.raw(`SELECT sessions_ended_at FROM kernel.kernel_user WHERE subject = $1`, [subject])).rows[0]?.["sessions_ended_at"]).toEqual(now);

    // Listed under Removed, by whom and when.
    expect((await listing()).removed).toContainEqual(
      expect.objectContaining({ subject, app: "notes", removed_by: ADMIN, removed_by_label: "Ada Admin", removed_at: now.toISOString() }),
    );
    const audited = memory.rows.filter((row) => row.action === "kernel.remove_all_access" && row.result === "success");
    expect(audited).toHaveLength(before + 1);
    expect(audited.at(-1)).toMatchObject({
      resource: { type: "kernel.user", id: subject },
      extra: { "kernel.apps": "notes", "kernel.app_count": 1, "kernel.revoked_grants": 1, "kernel.cancelled_invites": 1, "kernel.families_ended": 2 },
    });
  });

  it("answers 409 on a stale expected_version and changes nothing", async () => {
    const { subject, version } = await leaver("stale-reader");
    const read = await version();
    // Another admin changes the role after the page was read.
    later(60);
    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.editor" });
    await expect(call("remove_all_access", { user_subject: subject, expected_version: read })).rejects.toMatchObject({
      code: "conflict",
      detail: expect.stringContaining("access_changed"),
    });
    expect(await held(subject, "stale-reader@fixture.test")).toMatchObject({ grants: 1, liveTokens: 2, revokedFamilies: 0 });
    await expect(call("remove_all_access", { user_subject: subject, expected_version: await version() })).resolves.toMatchObject({
      apps: ["notes"],
    });
  });

  it("refuses a kernel administrator, and a person the kernel does not hold", async () => {
    const admins = (await db.raw(
      `SELECT u.user_subject FROM kernel.user_app_role u WHERE u.app_id = $1 AND u.role_id = $2`,
      [KERNEL_APP_ID, KERNEL_ADMIN_ROLE_ID],
    )).rows.map((row) => String(row["user_subject"]));
    const target = admins[0]!;
    const page = (await call("read_person_authorization", { subject: target })) as PersonAuthorization;
    expect(page.person.kernel_admin).toBe(true);
    await expect(call("remove_all_access", { user_subject: target, expected_version: page.person.access_version })).rejects.toMatchObject({
      code: "conflict",
      detail: expect.stringContaining("kernel_administrator"),
    });
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [target])).rows.length).toBeGreaterThan(0);
    await expect(call("remove_all_access", { user_subject: prefixedId("usr"), expected_version: "0000000000000000" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("holds an invite to the person's address behind a removal's lock until it commits", async () => {
    const subject = await signIn("idp-held-invite", "held-invite@fixture.test", "Hal Held");
    const removal = await db.connect();
    let settled = false;
    let invite: Promise<unknown> | undefined;
    try {
      await removal.query("BEGIN");
      await removal.query(`SELECT 1 FROM kernel.kernel_user WHERE subject = $1 FOR UPDATE`, [subject]);
      invite = call("invite_user", { email: "Held-Invite@fixture.test", app: "notes", role: "notes.user" }).finally(() => {
        settled = true;
      });
      await vi.waitFor(async () => expect(await waitingLocks()).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
      expect(settled).toBe(false);
      await removal.query("COMMIT");
    } catch (error) {
      await removal.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await removal.release();
    }
    // After the removal's unit commits, the invite reads the person and sets their role.
    await expect(invite).resolves.toMatchObject({ outcome: expect.any(String) });
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
  });

  it("answers two invites at once to a person the kernel holds, one after the other, leaving one role", async () => {
    const subject = await signIn("idp-two-invites", "two-invites@fixture.test", "Tia Twice");
    const holder = await db.connect();
    let invites: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      // Lets a shared lock through and holds an exclusive one, so both invites stand at the person at once.
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM kernel.kernel_user WHERE subject = $1 FOR KEY SHARE`, [subject]);
      invites = Promise.allSettled(
        ["notes.user", "notes.editor"].map((role) => call("invite_user", { email: "two-invites@fixture.test", app: "notes", role })),
      );
      await vi.waitFor(async () => expect(await waitingLocks()).toBe(2), { timeout: 10_000, interval: 50 });
      await holder.query("COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await holder.release();
    }
    expect((await invites).map((result) => (result.status === "fulfilled" ? "ok" : String(result.reason)))).toEqual(["ok", "ok"]);
    expect(await rolesOf(subject)).toHaveLength(1);
  });

  it("redeems nothing a removal cancelled while the redemption waited on it", async () => {
    const subject = await signIn("idp-late-redeem", "late-redeem@fixture.test", "Lou Late");
    await db.raw(
      `INSERT INTO kernel.access_invite (id, app_name, email, role_name, invited_by, invited_at) VALUES ($1, 'notes', 'late-redeem@fixture.test', 'notes.user', $2, $3)`,
      [prefixedId("inv"), ADMIN, now.toISOString()],
    );
    const sink = createInviteRedemptionSink({
      db: kernelDb,
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
      now: () => now,
      logger: captureLogger({ events: KERNEL_LOG_EVENTS }),
    });
    const removal = await db.connect();
    let redemption: Promise<void> | undefined;
    try {
      // The removal's unit: the person locked, their invite cancelled, not yet committed.
      await removal.query("BEGIN");
      await removal.query(`SELECT 1 FROM kernel.kernel_user WHERE subject = $1 FOR UPDATE`, [subject]);
      await removal.query(`DELETE FROM kernel.access_invite WHERE email = 'late-redeem@fixture.test'`);
      redemption = sink(
        { subject, email: "Late-Redeem@fixture.test" } as Parameters<typeof sink>[0],
        "cor_access_late_redeem",
      );
      await vi.waitFor(async () => expect(await waitingLocks()).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
      await removal.query("COMMIT");
    } catch (error) {
      await removal.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await removal.release();
    }
    await redemption;
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [subject])).rows).toHaveLength(0);
    expect((await db.raw(`SELECT 1 FROM kernel.access_invite WHERE email = 'late-redeem@fixture.test'`)).rows).toHaveLength(0);
  });

  it("holds an administrator's role change behind a sign-in's address lock", async () => {
    // Without the person lock, set_app_role reads no role while a sign-in's grant is uncommitted,
    // and the person ends with two roles on one app.
    const subject = await signIn("idp-role-race", "role-race@fixture.test", "Rae Race");
    const signingIn = await db.connect();
    let change: Promise<unknown> | undefined;
    let settled = false;
    try {
      await signingIn.query("BEGIN");
      await signingIn.query(`SELECT 1 FROM kernel.kernel_user WHERE lower(btrim(email)) = 'role-race@fixture.test' FOR UPDATE`);
      change = call("set_app_role", { user_subject: subject, app: "notes", role: "notes.editor" }).finally(() => {
        settled = true;
      });
      await vi.waitFor(async () => expect(await waitingLocks()).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
      expect(settled).toBe(false);
      await signingIn.query("COMMIT");
    } catch (error) {
      await signingIn.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      await signingIn.release();
    }
    await expect(change).resolves.toMatchObject({ outcome: "granted" });
  });

  it("answers 409 when a kernel role is granted after the read", async () => {
    const { subject, version } = await leaver("kernel-role-late");
    const read = await version();
    await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'kernel.agent_sponsor', $3::text[]) ON CONFLICT DO NOTHING`, [
      "rol_01ACCESSLIVESPONSOR",
      KERNEL_APP_ID,
      [],
    ]);
    await db.raw(
      `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by)
       SELECT $1, $2, id, $3 FROM kernel.role WHERE app_id = $2 AND name = 'kernel.agent_sponsor'`,
      [subject, KERNEL_APP_ID, ADMIN],
    );
    await expect(call("remove_all_access", { user_subject: subject, expected_version: read })).rejects.toMatchObject({
      code: "conflict",
      detail: expect.stringContaining("access_changed"),
    });
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    expect(page.person.kernel_roles).toEqual(["kernel.agent_sponsor"]);
    const removed = (await call("remove_all_access", { user_subject: subject, expected_version: page.person.access_version })) as {
      apps: string[];
    };
    expect(removed.apps).toEqual(["kernel", "notes"]);
    expect(await held(subject, "kernel-role-late@fixture.test")).toMatchObject({ grants: 0, liveTokens: 0 });
  });

  it("revokes every refresh family of a person who holds no role or invite, audited once", async () => {
    const subject = await signIn("idp-sessions-only", "sessions-only@fixture.test", "Sol Sessions");
    await refreshTokenFor(subject, "fam_sessions_only_web");
    await refreshTokenFor(subject, "fam_sessions_only_phone");
    const before = memory.rows.filter((row) => row.action === "kernel.remove_all_access" && row.result === "success").length;
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    const removed = await call("remove_all_access", { user_subject: subject, expected_version: page.person.access_version });
    expect(removed).toMatchObject({ apps: [], revoked_grant_ids: [], cancelled_invite_ids: [], families_ended: 2 });
    expect(await held(subject, "sessions-only@fixture.test")).toEqual({ grants: 0, invites: 0, liveTokens: 0, revokedFamilies: 2 });
    const audited = memory.rows.filter((row) => row.action === "kernel.remove_all_access" && row.result === "success");
    expect(audited).toHaveLength(before + 1);
    expect(audited.at(-1)).toMatchObject({ resource: { type: "kernel.user", id: subject }, extra: { "kernel.families_ended": 2 } });
  });
});

describe("Automatic grants at sign-in (AUTHZ-14), as the runtime role", () => {
  const DECLARATION = {
    app: "notes",
    role: "notes.user",
    on: "first_sign_in",
    email_domains: ["auto.test"],
    decided_in: "docs/adr/0042-notes-for-auto.md",
    reason: "Everyone at Auto reads the notes.",
  };
  const declare = (grants: readonly unknown[]): void => configureFixtureIdentity({ apps: APPS, automaticGrants: grants });
  const spentRows = async (subject: string): Promise<unknown[]> =>
    (await db.raw(`SELECT app_name, role_name FROM kernel.automatic_grant_spent WHERE subject = $1`, [subject])).rows;
  const automaticRows = async (subject: string): Promise<Record<string, unknown>[]> =>
    (
      await db.raw(`SELECT envelope FROM kernel.audit_log WHERE action = 'kernel.automatic_grant' AND envelope->'principal'->>'sub' = $1 ORDER BY seq`, [
        subject,
      ])
    ).rows.map((row) => (row as { envelope: Record<string, unknown> }).envelope);
  const removeAll = async (subject: string): Promise<void> => {
    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    await call("remove_all_access", { user_subject: subject, expected_version: page.person.access_version });
  };

  beforeAll(() => declare([DECLARATION]));
  afterAll(() => configureFixtureIdentity({ apps: APPS }));

  it("grants a declared domain's address the role once, audited naming the declaration and no administrator", async () => {
    const subject = await signIn("idp-auto-first", "  First@Auto.Test ", "Fay First");
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
    // Stored trimmed, so every comparison with an invite's address reads it as is.
    expect((await db.raw(`SELECT email FROM kernel.kernel_user WHERE subject = $1`, [subject])).rows[0]).toEqual({ email: "First@Auto.Test" });
    const person = (await listing()).people.find((row) => row.subject === subject);
    expect(person?.roles).toEqual([expect.objectContaining({ grant_id: NOTES_USER(subject), granted_by: "automatic:notes.user" })]);
    expect(await spentRows(subject)).toEqual([{ app_name: "notes", role_name: "notes.user" }]);
    const rows = await automaticRows(subject);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "kernel.automatic_grant",
      result: "success",
      surface: "ui",
      principal: { sub: subject, type: "user", jti: null },
      acting_for: { sub: subject, type: "user" },
      resource: { type: "kernel.grant", id: NOTES_USER(subject) },
      request: { correlation_id: "cor_access_sign_in" },
      reason: "notes.user granted automatically at sign-in, decided in docs/adr/0042-notes-for-auto.md: Everyone at Auto reads the notes.",
    });
    // No address, and no administrator, in the row (`AUD-09`).
    expect(JSON.stringify(rows[0])).not.toContain("@");
    expect(JSON.stringify(rows[0])).not.toContain(ADMIN);

    later(60);
    await signIn("idp-auto-first", "first@auto.test", "Fay First");
    expect(await automaticRows(subject)).toHaveLength(1);
  });

  it("grants nothing to another domain, to a subdomain not named, or with no declaration", async () => {
    const other = await signIn("idp-auto-other", "other@fixture.test");
    const sub = await signIn("idp-auto-sub", "sub@eu.auto.test");
    expect(await rolesOf(other)).toEqual([]);
    expect(await rolesOf(sub)).toEqual([]);
    expect(await spentRows(other)).toEqual([]);
    declare([]);
    try {
      const none = await signIn("idp-auto-none", "none@auto.test");
      expect(await rolesOf(none)).toEqual([]);
      expect(await spentRows(none)).toEqual([]);
    } finally {
      declare([DECLARATION]);
    }
  });

  // Catches: an identity assertion's first sign-in that skips the person's
  // automatic grant, or audits it as the web sign-in's; a second call, or a
  // provider sign-in, that mints a second person or grants twice; and a call
  // that moves last_seen_at, which `IDN-10a`'s guard reads as a provider sign-in.
  it("signs a person in for the first time by identity assertion: one person, granted once, audited on its surface", async () => {
    const firstSignIn = createAssertionFirstSignIn({
      db: kernelDb,
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
      now: () => now,
      logger: captureLogger({ events: KERNEL_LOG_EVENTS }),
    });
    const first = await firstSignIn({ idpSub: "idp-auto-assert", email: "Assert@Auto.Test", now, correlationId: "cor_assertion" });
    expect(first).toMatchObject({ idpSub: "idp-auto-assert", email: "Assert@Auto.Test", lastSeenAt: now });
    expect(await rolesOf(first.subject)).toEqual(["notes.user"]);
    const rows = await automaticRows(first.subject);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ surface: "rest", principal: { sub: first.subject, type: "user", jti: null }, request: { correlation_id: "cor_assertion" } });
    const createdAt = now;
    later(60);
    const again = await firstSignIn({ idpSub: "idp-auto-assert", email: "assert@auto.test", now, correlationId: "cor_assertion_again" });
    expect(again).toMatchObject({ subject: first.subject, email: "Assert@Auto.Test", lastSeenAt: createdAt });
    expect(await signIn("idp-auto-assert", "Assert@Auto.Test")).toBe(first.subject);
    expect(await automaticRows(first.subject)).toHaveLength(1);
  });

  // Catches: an identity assertion's first sign-in that leaves an invite held
  // for the person's address unredeemed until a provider sign-in, or redeems
  // it for a composition that owns invites through its own `onSignedIn`; and
  // a name lookup that overwrites a provider's name or moves last_seen_at.
  it("redeems the invites held for an identity assertion's first sign-in, then names the person only while they have no name", async () => {
    const deps = {
      db: kernelDb,
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
      now: () => now,
      logger: captureLogger({ events: KERNEL_LOG_EVENTS }),
    };
    await call("invite_user", { email: "ivy.invited@fixture.test", app: "notes", role: "notes.editor" });
    await call("invite_user", { email: "owen.owned@fixture.test", app: "notes", role: "notes.editor" });

    const ivy = await createAssertionFirstSignIn(deps)({ idpSub: "idp-assert-invited", email: "Ivy.Invited@fixture.test", now, correlationId: "cor_assert_invite" });
    expect(await rolesOf(ivy.subject)).toEqual(["notes.editor"]);
    const { rows } = await db.raw(
      `SELECT envelope FROM kernel.audit_log WHERE action = 'kernel.redeem_invite' AND envelope->'principal'->>'sub' = $1`,
      [ivy.subject],
    );
    expect(rows).toHaveLength(1);
    expect((rows[0] as { envelope: unknown }).envelope).toMatchObject({ surface: "rest", request: { correlation_id: "cor_assert_invite" } });

    const owen = await createAssertionFirstSignIn(deps, { redeemInvites: false })({ idpSub: "idp-assert-owned", email: "owen.owned@fixture.test", now });
    expect(await rolesOf(owen.subject)).toEqual([]);
    expect((await listing()).invited.map((invite) => invite.email)).toContain("owen.owned@fixture.test");

    expect(ivy.displayName).toBeUndefined();
    later(60);
    await fillMissingDisplayName(kernelDb, ivy.subject, "Ivy Invited");
    await fillMissingDisplayName(kernelDb, ivy.subject, "Someone Else");
    const named = await createKernelUserStore(kernelDb).findBySubject(ivy.subject);
    expect(named).toMatchObject({ displayName: "Ivy Invited", lastSeenAt: ivy.lastSeenAt });
  });

  it("grants a person who signed in before the declaration existed at their next sign-in", async () => {
    declare([]);
    let subject: string;
    try {
      subject = await signIn("idp-auto-before", "before@auto.test");
      expect(await rolesOf(subject)).toEqual([]);
    } finally {
      declare([DECLARATION]);
    }
    later(60);
    await signIn("idp-auto-before", "before@auto.test");
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
  });

  it("keeps an administrator's removal: a revoke, then a sign-in, grants nothing", async () => {
    const subject = await signIn("idp-auto-revoked", "revoked@auto.test");
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
    await call("set_app_role", { user_subject: subject, app: "notes", role: null });
    later(60);
    await signIn("idp-auto-revoked", "revoked@auto.test");
    expect(await rolesOf(subject)).toEqual([]);
    expect(await spentRows(subject)).toHaveLength(1);
    expect(await automaticRows(subject)).toHaveLength(1);
    // The spent mark alone holds it: with the page's removal mark gone, a sign-in still grants nothing.
    await db.raw(`DELETE FROM kernel.access_mark WHERE subject = $1`, [subject]);
    later(60);
    await signIn("idp-auto-revoked", "revoked@auto.test");
    expect(await rolesOf(subject)).toEqual([]);
  });

  it("marks removed a person whose last two roles are revoked at once, so an automatic grant declared later gives nothing back", async () => {
    declare([]);
    try {
      const subject = await signIn("idp-auto-two-revokes", "two-revokes@auto.test");
      const grantIds: string[] = [];
      for (const role of ["notes.user", "notes.editor"]) {
        const granted = (await call("grant_role", { user_subject: subject, app: "notes", role })) as { grant_id: string };
        grantIds.push(granted.grant_id);
      }
      // Each revoke holds its transaction open until the other has settled too, or waits on it.
      let settled = 0;
      const overlapping = new Registry();
      declareGrantCapabilities(
        {
          onGrantChange: async () => {
            settled += 1;
            await vi.waitFor(async () => expect(settled === 2 || (await waitingLocks()) > 0).toBe(true), { timeout: 10_000, interval: 50 });
          },
        },
        overlapping,
      );
      const revoke = overlapping.get("revoke_role")!;
      await Promise.all(grantIds.map((grant_id) => invoke(revoke, { grant_id }, admin(), META)));
      expect(await rolesOf(subject)).toEqual([]);

      declare([DECLARATION]);
      later(60);
      await signIn("idp-auto-two-revokes", "two-revokes@auto.test");
      expect(await rolesOf(subject)).toEqual([]);
      expect((await listing()).removed.map((row) => row.subject)).toContain(subject);
    } finally {
      declare([DECLARATION]);
    }
  });

  it("keeps Remove all access: a sign-in after it grants nothing", async () => {
    const subject = await signIn("idp-auto-removed", "removed@auto.test");
    expect(await rolesOf(subject)).toEqual(["notes.user"]);
    await removeAll(subject);
    later(60);
    await signIn("idp-auto-removed", "removed@auto.test", undefined, Math.floor(now.getTime() / 1000));
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [subject])).rows).toHaveLength(0);
    expect(await spentRows(subject)).toHaveLength(1);
  });

  it("marks spent, without a second grant, a person already holding a role on the app", async () => {
    declare([]);
    let subject: string;
    try {
      subject = await signIn("idp-auto-held", "held@auto.test");
      await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.editor" });
    } finally {
      declare([DECLARATION]);
    }
    later(60);
    await signIn("idp-auto-held", "held@auto.test");
    expect(await rolesOf(subject)).toEqual(["notes.editor"]);
    expect(await spentRows(subject)).toEqual([{ app_name: "notes", role_name: "notes.user" }]);
    expect(await automaticRows(subject)).toEqual([]);
    // Removed later by hand, the declaration stays spent.
    await call("set_app_role", { user_subject: subject, app: "notes", role: null });
    later(60);
    await signIn("idp-auto-held", "held@auto.test");
    expect(await rolesOf(subject)).toEqual([]);
  });

  it("applies the declarations after a composition's own sign-in hook too", async () => {
    const hooked: string[] = [];
    const deps = {
      db: kernelDb,
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
      now: () => now,
      logger: captureLogger({ events: KERNEL_LOG_EVENTS }),
    };
    const result = await signInWithProviderToken(
      {
        verify: Object.assign(async () => ({ idpSub: "idp-auto-hooked", email: "hooked@auto.test" }), { freshLogin: true as const }),
        users: createKernelUserStore(kernelDb),
        now: () => now,
        onSignedIn: signedInSink(() => async (user) => void hooked.push(user.subject), deps),
      },
      "provider-token",
      "cor_access_hooked",
    );
    expect(hooked).toEqual([result.subject]);
    expect(await rolesOf(result.subject)).toEqual(["notes.user"]);
  });

  it("gives the runtime role no way to delete or change a spent mark", async () => {
    const connection = await db.connect();
    try {
      await connection.query(`SET ROLE ${ROLES.runtime}`);
      await expect(connection.query(`DELETE FROM kernel.automatic_grant_spent`)).rejects.toThrow(/permission denied/);
      await expect(connection.query(`UPDATE kernel.automatic_grant_spent SET role_name = 'x'`)).rejects.toThrow(/permission denied/);
    } finally {
      await connection.query("RESET ROLE").catch(() => undefined);
      await connection.release();
    }
  });
});

describe("read_app_roles after each role change, as the runtime role", () => {
  const SYNC = "svc_access_notes_sync";

  beforeAll(async () => {
    await db.raw(`INSERT INTO kernel.service_principal (id, name) VALUES ($1, 'notes-sync')`, [SYNC]);
    await db.raw(`INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by) VALUES ($1, 'notes', now(), 'test')`, [SYNC]);
  });

  /** What the notes app's own service reads for `subject` now. */
  async function rolesRead(subject: string): Promise<Record<string, string[]>> {
    const capability = registry.get("read_app_roles");
    if (capability === undefined) throw new Error("read_app_roles was not declared");
    const service = { sub: SYNC, type: "service" } as const;
    const ctx = buildAuthzContext({
      principal: service,
      acting_for: service,
      roles: [],
      scopes: [KERNEL_SCOPES.APP_ROLE_READ],
      claims: "fresh",
      token: { jti: "tok_access_sync", iss: ISSUER, aud: ISSUER, exp: Math.floor(now.getTime() / 1000) + 300 },
    }) as unknown as AuthzContext;
    return ((await invoke(capability, { subjects: [subject] }, ctx, { ...META, surface: "rest" })) as { roles: Record<string, string[]> }).roles;
  }

  it("answers a grant, a second grant, a revoke, a demotion and Remove all access each in the next read", async () => {
    // A snapshot that refreshed only at sign-in would still hold notes.editor after the demotion.
    const subject = await signIn("idp-roles-read", "roles-read@fixture.test", "Rae Roles");
    expect(await rolesRead(subject)).toEqual({});

    await call("grant_role", { user_subject: subject, app: "notes", role: "notes.user" });
    expect(await rolesRead(subject)).toEqual({ [subject]: ["notes.user"] });

    await call("grant_role", { user_subject: subject, app: "notes", role: "notes.editor" });
    expect(await rolesRead(subject)).toEqual({ [subject]: ["notes.editor", "notes.user"] });

    await call("revoke_role", { grant_id: NOTES_USER(subject) });
    expect(await rolesRead(subject)).toEqual({ [subject]: ["notes.editor"] });

    await call("set_app_role", { user_subject: subject, app: "notes", role: "notes.user" });
    expect(await rolesRead(subject)).toEqual({ [subject]: ["notes.user"] });

    const page = (await call("read_person_authorization", { subject })) as PersonAuthorization;
    await call("remove_all_access", { user_subject: subject, expected_version: page.person.access_version });
    expect(await rolesRead(subject)).toEqual({});
  });
});

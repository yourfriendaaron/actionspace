/**
 * The access notifications against a migrated database, as the runtime role
 * (`DATA-05b`, `NTF-03`): each switch off, no invite or role change stages
 * anything; the welcome on, an invite stages one welcome to the invite and a
 * first role on an app one to the person, a second role there none; the
 * alert on, each of the four acts stages one alert to every kernel
 * administrator, or one to the ops recipient when the adopter set an ops
 * address; a change whose unit rolls back stages nothing; the kernel drain
 * delivers both kinds through a fake message provider to the addresses the
 * kernel resolves at send time, and leaves a welcome whose invite was
 * redeemed first undeliverable; an invite that grants at once stages the
 * welcome and the alerts; a stored name over the label cap, or with a control
 * character, is cut to fit and never blocks a revoke or a removal; and no
 * address reaches a row or an audit row.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { createPgNotificationDrainStore, notificationsTables, pruneNotifications } from "@yourfriendaaron/runtime-pg";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuditEnvelope, AuthzContext, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, createCaptureMessageProvider, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime } from "@yourfriendaaron/capability/testing";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { declareAuthorizationCapabilities } from "../../src/capabilities/authorization/authorization.js";
import { declareGrantCapabilities } from "../../src/capabilities/grants/grants.js";
import type { KernelDatabase, SqlClient } from "../../src/db-client.js";
import { createAuditStore } from "../../src/db/audit/store.js";
import { createKernelAddressLookup } from "../../src/db/identity/addresses.js";
import { createKernelUserStore } from "../../src/db/identity/users.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import { KERNEL_OPS_RECIPIENT, kernelAccessNotifier } from "../../src/domain/access-notifications.js";
import type { AccessNotificationSettings } from "../../src/domain/access-notifications.js";
import { appendAuditEntry, fitOwnRow } from "../../src/domain/audit.js";
import type { PersonAuthorization } from "../../src/domain/authorization.js";
import { drainKernelNotifications } from "../../src/domain/kernel-notifications.js";
import { kernelIdentity, resetKernelIdentity } from "../../src/identity/policy.js";
import { signInWithProviderToken } from "../../src/identity/sign-in.js";
import { KERNEL_LOG_EVENTS, createKernelLogger } from "../../src/log-events.js";
import { createInviteRedemptionSink } from "../../src/runtime.js";
import { ISSUER, NOTES_APP, configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_notify_live_owner",
  runtime: "kernel_notify_live_runtime",
  operator: "kernel_notify_live_operator",
  readOnly: "kernel_notify_live_readonly",
}).roles;

const ADMIN = "usr_01KNOTIFYLIVEADM1N000000A";
const SECOND_ADMIN = "usr_01KNOTIFYLIVEADM1N000000B";
const APP_ID = "app_01NOTIFYLIVENOTES";
const KERNEL_APP_ID = "app_01NOTIFYLIVEKERNEL";
const ORIGIN = "https://kernel.fixture.test";
const OPS_ADDRESS = "ops-desk@fixture.test";
const META: InvocationMeta = { correlation_id: "cor_notify_live", request_id: "req_notify_live", surface: "ui" };

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;
let runtimeClient: SqlClient;
let now = new Date("2026-11-08T09:00:00.000Z");
let invoke: ReturnType<typeof createInvoker>;
let registry: Registry;
let memory: MemoryRuntime;
let settings: AccessNotificationSettings = {};
let refuseAudit = false;
let people = 0;

function admin(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: ["kernel.admin"],
    scopes: ["kernel:grant.read", "kernel:grant.write"],
    claims: "fresh",
    token: { jti: "tok_notify_live", iss: ISSUER, aud: ISSUER, exp: Math.floor(now.getTime() / 1000) + 300 },
  }) as unknown as AuthzContext;
}

async function call(name: string, input: unknown): Promise<unknown> {
  const capability = registry.get(name);
  if (capability === undefined) throw new Error(`${name} was not declared`);
  return invoke(capability, input, admin(), META);
}

const later = (seconds: number): void => {
  now = new Date(now.getTime() + seconds * 1000);
};

/** A person who signed in and holds no role; each call a new one, named. */
async function person(name: string): Promise<{ subject: string; email: string }> {
  people += 1;
  const email = `${name}.${String(people)}@fixture.test`;
  const result = await signInWithProviderToken(
    {
      verify: async () => ({ idpSub: `idp-${name}-${String(people)}`, email, displayName: `${name} Person` }),
      users: createKernelUserStore(kernelDb),
      now: () => now,
    },
    "provider-token",
    "cor_notify_sign_in",
  );
  return { subject: result.subject, email };
}

interface StagedRow {
  recipient_sub: string;
  kind: string;
  record_id: string;
  parameters: Record<string, unknown>;
  staging_capability: string;
}

const staged = async (): Promise<StagedRow[]> =>
  (
    await db.raw(
      `SELECT recipient_sub, kind, record_id, parameters, staging_capability FROM kernel.notifications ORDER BY id`,
    )
  ).rows as unknown as StagedRow[];

const version = async (subject: string): Promise<string> =>
  ((await call("read_person_authorization", { subject })) as PersonAuthorization).person.access_version;

/** Every act the two kinds cover, on fresh people: an invite, both role-setting acts, a revoke and a removal of all access. */
async function everyAct(): Promise<{ invited: string; granted: string; set: string; removedAll: string; emails: string[] }> {
  const invite = (await call("invite_user", { email: `invitee.${String(++people)}@fixture.test`, app: "notes", role: "notes.user" })) as {
    invite_id: string;
  };
  const granted = await person("grantee");
  const grant = (await call("grant_role", { user_subject: granted.subject, app: "notes", role: "notes.user" })) as { grant_id: string };
  await call("revoke_role", { grant_id: grant.grant_id });
  const set = await person("setee");
  await call("set_app_role", { user_subject: set.subject, app: "notes", role: "notes.user" });
  await call("set_app_role", { user_subject: set.subject, app: "notes", role: "notes.editor" });
  await call("set_app_role", { user_subject: set.subject, app: "notes", role: null });
  const leaver = await person("leaver");
  await call("grant_role", { user_subject: leaver.subject, app: "notes", role: "notes.user" });
  await call("remove_all_access", { user_subject: leaver.subject, expected_version: await version(leaver.subject) });
  return { invited: invite.invite_id, granted: granted.subject, set: set.subject, removedAll: leaver.subject, emails: [granted.email, set.email, leaver.email] };
}

/** No address in any audit row of the acts (`NTF-01a`). */
function expectNoAddressAudited(): void {
  const audited = memory.rows.filter((row) =>
    ["kernel.invite_user", "kernel.grant_role", "kernel.revoke_role", "kernel.set_app_role", "kernel.remove_all_access"].includes(row.action),
  );
  expect(audited.length).toBeGreaterThan(0);
  expect(JSON.stringify(audited)).not.toMatch(/@fixture\.test/);
}

/** One run of the kernel drain over the owed rows, a minute on, through a fake message provider. */
async function drainNow(opsAddress: string | undefined = OPS_ADDRESS) {
  const provider = createCaptureMessageProvider();
  const tables = notificationsTables("kernel");
  const sendAt = new Date(now.getTime() + 60_000);
  const report = await drainKernelNotifications(
    {
      store: createPgNotificationDrainStore({ client: async () => runtimeClient, tables }),
      provider,
      addresses: createKernelAddressLookup(runtimeClient, { opsAddress: () => opsAddress }),
      origin: ORIGIN,
      logger: createKernelLogger({ write: () => undefined }),
      now: () => sendAt,
      prune: () => pruneNotifications({ client: async () => runtimeClient, tables, now: () => sendAt }),
      audit: async (envelope: AuditEnvelope) => void (await appendAuditEntry(createAuditStore(runtimeClient), await fitOwnRow(envelope))),
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    },
    { correlation_id: `cor_notify_drain_${String(now.getTime())}` },
  );
  return { report, provider };
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_notify", maxConnections: 4 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });

  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'notes', 'https://app.fixture.test')`, [APP_ID]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'notes.user', $3::text[])`, [
    "rol_01NOTIFYLIVEUSER",
    APP_ID,
    ["notes:read"],
  ]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'notes.editor', $3::text[])`, [
    "rol_01NOTIFYLIVEEDITOR",
    APP_ID,
    ["notes:read", "notes:write"],
  ]);
  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ($1, 'kernel', $2)`, [KERNEL_APP_ID, ISSUER]);
  await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ($1, $2, 'kernel.admin', $3::text[])`, [
    "rol_01NOTIFYLIVEADMIN",
    KERNEL_APP_ID,
    ["kernel:grant.read", "kernel:grant.write"],
  ]);
  for (const [subject, name] of [
    [ADMIN, "Ada Admin"],
    [SECOND_ADMIN, "Bo Admin"],
  ] as const) {
    await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email, display_name) VALUES ($1, $2, $3, $4)`, [
      subject,
      `idp-${subject}`,
      `${name.split(" ")[0]!.toLowerCase()}@fixture.test`,
      name,
    ]);
    await db.raw(
      `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by) VALUES ($1, $2, 'rol_01NOTIFYLIVEADMIN', 'operator:grant-first-admin')`,
      [subject, KERNEL_APP_ID],
    );
  }
  kernelDb = runtimeDatabase(db, ROLES.runtime);
  runtimeClient = { query: (text, values) => kernelDb.query(text, values) };

  configureFixtureIdentity({
    apps: [
      {
        ...NOTES_APP,
        roles: [
          { name: "notes.user", label: "notes access" },
          { name: "notes.editor", label: "notes editor", scopes: ["notes:read", "notes:write"], description: "Reads and writes every note." },
        ],
      },
    ],
  });
  const notifier = kernelAccessNotifier({ settings: () => settings, apps: () => kernelIdentity().apps, now: () => now });
  registry = new Registry();
  declareGrantCapabilities({ notifier }, registry);
  declareAuthorizationCapabilities({ inviteEmailDomain: () => DOMAIN, now: () => now, notifier }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => now });
  const { ports } = runtime;
  memory = runtime.memory;
  ports.limiter = { take: async () => ({ allowed: true }) };
  // A refused audit write fails the act inside its unit, which rolls back.
  const outbox = ports.outbox!;
  ports.outbox = {
    stage: async (args) => {
      if (refuseAudit) throw new Error("audit refused");
      await outbox.stage(args);
    },
  };
  invoke = createInvoker({ ...ports, handles: createKernelHandles(kernelDb) }, { registry });
}, 120_000);

const DOMAIN = "fixture.test";

beforeEach(async () => {
  settings = {};
  refuseAudit = false;
  await db.raw(`DELETE FROM kernel.notifications`);
  later(60);
});

afterAll(async () => {
  resetKernelIdentity();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("Access notifications, as the runtime role", () => {
  it("stages nothing for any act while both switches are off", async () => {
    await everyAct();
    expect(await staged()).toEqual([]);
    expectNoAddressAudited();
  });

  it("stages one welcome to an invite, and again on its renewal, naming the app and role and linking to the app's open page", async () => {
    settings = { welcome: true };
    const email = `welcome.${String(++people)}@fixture.test`;
    const invite = (await call("invite_user", { email, app: "notes", role: "notes.user" })) as { outcome: string; invite_id: string };
    expect(invite.outcome).toBe("invited");
    const welcome = {
      recipient_sub: invite.invite_id,
      kind: "kernel.access_granted",
      record_id: "notes",
      parameters: { app_label: "Notes", role_label: "notes access" },
      staging_capability: "invite_user",
    };
    expect(await staged()).toEqual([welcome]);
    later(60);
    expect(await call("invite_user", { email, app: "notes", role: "notes.user" })).toMatchObject({ outcome: "renewed" });
    expect(await staged()).toEqual([welcome, welcome]);
    expect(JSON.stringify(await staged())).not.toContain(email);
    expectNoAddressAudited();
  });

  it("stages one welcome for a first role on an app, through either act, and none for a second role there", async () => {
    settings = { welcome: true };
    const granted = await person("first");
    await call("grant_role", { user_subject: granted.subject, app: "notes", role: "notes.user" });
    later(60);
    await call("grant_role", { user_subject: granted.subject, app: "notes", role: "notes.editor" });
    const set = await person("setfirst");
    await call("set_app_role", { user_subject: set.subject, app: "notes", role: "notes.editor" });
    later(60);
    await call("set_app_role", { user_subject: set.subject, app: "notes", role: "notes.user" });
    expect(await staged()).toEqual([
      {
        recipient_sub: granted.subject,
        kind: "kernel.access_granted",
        record_id: "notes",
        parameters: { app_label: "Notes", role_label: "notes access" },
        staging_capability: "grant_role",
      },
      {
        recipient_sub: set.subject,
        kind: "kernel.access_granted",
        record_id: "notes",
        parameters: { app_label: "Notes", role_label: "notes editor" },
        staging_capability: "set_app_role",
      },
    ]);
    expectNoAddressAudited();
  });

  it("stages one alert per administrator for each of the four acts, naming who changed whose role on which app", async () => {
    settings = { alerts: "administrators" };
    const acts = await everyAct();
    const rows = await staged();
    expect(rows.every((row) => row.kind === "kernel.role_changed")).toBe(true);
    const byAct = (capability: string, subject: string) =>
      rows.filter((row) => row.staging_capability === capability && row.record_id === subject).map((row) => row.recipient_sub);
    expect(byAct("invite_user", acts.invited)).toEqual([]);
    expect(byAct("grant_role", acts.granted)).toEqual([ADMIN, SECOND_ADMIN]);
    expect(byAct("revoke_role", acts.granted)).toEqual([ADMIN, SECOND_ADMIN]);
    expect(byAct("set_app_role", acts.set)).toEqual([ADMIN, SECOND_ADMIN, ADMIN, SECOND_ADMIN, ADMIN, SECOND_ADMIN]);
    expect(byAct("remove_all_access", acts.removedAll)).toEqual([ADMIN, SECOND_ADMIN]);
    const of = (capability: string, subject: string) =>
      rows.filter((row) => row.staging_capability === capability && row.record_id === subject).map((row) => row.parameters);
    expect(of("grant_role", acts.granted)[0]).toEqual({
      actor_label: "Ada Admin",
      person_label: "grantee Person",
      change: "granted",
      role_label: "notes access",
      app_labels: ["Notes"],
      more_apps: 0,
    });
    expect(of("revoke_role", acts.granted)[0]).toMatchObject({ actor_label: "Ada Admin", change: "removed", app_labels: ["Notes"] });
    expect(of("set_app_role", acts.set).map((p) => p["change"])).toEqual(["granted", "granted", "changed", "changed", "removed_app", "removed_app"]);
    expect(of("remove_all_access", acts.removedAll)[0]).toMatchObject({
      actor_label: "Ada Admin",
      person_label: "leaver Person",
      change: "removed_all",
      app_labels: ["Notes"],
    });
    expect(JSON.stringify(rows)).not.toMatch(/@fixture\.test/);
    expectNoAddressAudited();
  });

  it("stages one alert per act to the ops recipient when the adopter set an ops address, the address on no row", async () => {
    settings = { alerts: { address: OPS_ADDRESS } };
    const acts = await everyAct();
    const rows = await staged();
    expect(rows.map((row) => [row.staging_capability, row.record_id])).toEqual([
      ["grant_role", acts.granted],
      ["revoke_role", acts.granted],
      ["set_app_role", acts.set],
      ["set_app_role", acts.set],
      ["set_app_role", acts.set],
      ["grant_role", acts.removedAll],
      ["remove_all_access", acts.removedAll],
    ]);
    expect(rows.every((row) => row.recipient_sub === KERNEL_OPS_RECIPIENT)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(OPS_ADDRESS);
    expectNoAddressAudited();
  });

  it("stages nothing when the change's unit rolls back", async () => {
    settings = { welcome: true, alerts: "administrators" };
    const someone = await person("rollback");
    refuseAudit = true;
    await expect(call("grant_role", { user_subject: someone.subject, app: "notes", role: "notes.user" })).rejects.toBeDefined();
    await expect(call("set_app_role", { user_subject: someone.subject, app: "notes", role: "notes.user" })).rejects.toBeDefined();
    await expect(call("invite_user", { email: `rollback.${String(++people)}@fixture.test`, app: "notes", role: "notes.user" })).rejects.toBeDefined();
    refuseAudit = false;
    expect(await staged()).toEqual([]);
    expect((await db.raw(`SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1`, [someone.subject])).rows).toEqual([]);
    await call("grant_role", { user_subject: someone.subject, app: "notes", role: "notes.user" });
    const read = await version(someone.subject);
    refuseAudit = true;
    await expect(call("remove_all_access", { user_subject: someone.subject, expected_version: read })).rejects.toBeDefined();
    refuseAudit = false;
    expect((await staged()).filter((row) => row.staging_capability === "remove_all_access")).toEqual([]);
  });

  it("delivers the welcome and both alerts through the message provider, to the addresses resolved at send time", async () => {
    settings = { welcome: true, alerts: "administrators" };
    const email = `delivered.${String(++people)}@fixture.test`;
    const invite = (await call("invite_user", { email, app: "notes", role: "notes.user" })) as { invite_id: string };
    const granted = await person("delivered");
    await call("grant_role", { user_subject: granted.subject, app: "notes", role: "notes.user" });
    settings = { alerts: { address: OPS_ADDRESS } };
    await call("set_app_role", { user_subject: granted.subject, app: "notes", role: null });

    const provider = createCaptureMessageProvider();
    const tables = notificationsTables("kernel");
    const sendAt = new Date(now.getTime() + 60_000);
    const deps = {
      store: createPgNotificationDrainStore({ client: async () => runtimeClient, tables }),
      provider,
      addresses: createKernelAddressLookup(runtimeClient, { opsAddress: () => OPS_ADDRESS }),
      origin: ORIGIN,
      logger: createKernelLogger({ write: () => undefined }),
      now: () => sendAt,
      prune: () => pruneNotifications({ client: async () => runtimeClient, tables, now: () => sendAt }),
      audit: async (envelope: AuditEnvelope) => void (await appendAuditEntry(createAuditStore(runtimeClient), await fitOwnRow(envelope))),
      app: "kernel",
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    };
    expect(await drainKernelNotifications(deps, { correlation_id: "cor_notify_drain" })).toMatchObject({ skipped: false, sent: 5, undeliverable: 0 });
    const sent = provider.delivered.map((entry) => ({ to: entry.message.to, subject: entry.message.subject, text: entry.message.text }));
    const to = (address: string) => sent.filter((entry) => entry.to === address);
    expect(to(email)).toHaveLength(1);
    expect(to(email)[0]).toMatchObject({ subject: "You can now use Notes" });
    expect(to(email)[0]?.text).toContain("notes access role in Notes");
    expect(to(email)[0]?.text).toContain(`${ORIGIN}/apps/notes`);
    expect(to(granted.email)[0]?.text).toContain(`${ORIGIN}/apps/notes`);
    for (const address of ["ada@fixture.test", "bo@fixture.test"]) {
      expect(to(address)).toHaveLength(1);
      expect(to(address)[0]?.text).toContain("Ada Admin gave delivered Person the notes access role in Notes.");
      expect(to(address)[0]?.text).toContain(`${ORIGIN}/admin/authorization/people/${granted.subject}`);
    }
    expect(to(OPS_ADDRESS)).toHaveLength(1);
    expect(to(OPS_ADDRESS)[0]?.text).toContain("Ada Admin removed every role delivered Person held in Notes.");
    expect(invite.invite_id).toMatch(/^inv_/);
    const audited = await db.raw(`SELECT envelope FROM kernel.audit_log WHERE action = 'kernel.drain_kernel_notifications'`);
    expect(JSON.stringify(audited.rows)).not.toMatch(/@fixture\.test/);
  });

  it("revokes and removes a person whose stored name is over the label cap and holds a control character, the alert's label cut to fit and sent", async () => {
    settings = {};
    const long = await person("longname");
    const stored = `Long\u0007${"n".repeat(145)}`;
    expect(stored).toHaveLength(150);
    await db.raw(`UPDATE kernel.kernel_user SET display_name = $2 WHERE subject = $1`, [long.subject, stored]);
    const grant = (await call("grant_role", { user_subject: long.subject, app: "notes", role: "notes.user" })) as { grant_id: string };
    settings = { alerts: "administrators" };
    expect(await call("revoke_role", { grant_id: grant.grant_id })).toMatchObject({ outcome: "revoked" });
    settings = {};
    await call("grant_role", { user_subject: long.subject, app: "notes", role: "notes.user" });
    settings = { alerts: "administrators" };
    const read = await version(long.subject);
    expect(await call("remove_all_access", { user_subject: long.subject, expected_version: read })).toMatchObject({ apps: ["notes"] });
    const rows = await staged();
    expect(rows.map((row) => row.staging_capability)).toEqual(["revoke_role", "revoke_role", "remove_all_access", "remove_all_access"]);
    for (const row of rows) {
      const label = row.parameters["person_label"] as string;
      expect(label.length).toBeLessThanOrEqual(120);
      expect(label).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(label.startsWith("Long")).toBe(true);
    }
    const { report } = await drainNow();
    expect(report).toMatchObject({ sent: 4, quarantined: 0 });
  });

  it("leaves a welcome undeliverable, with no address, when its invite was redeemed at sign-in before the drain sent it", async () => {
    settings = { welcome: true };
    const email = `redeemed.${String(++people)}@fixture.test`;
    const invite = (await call("invite_user", { email, app: "notes", role: "notes.user" })) as { invite_id: string };
    later(60);
    await signInWithProviderToken(
      {
        verify: async () => ({ idpSub: `idp-redeemed-${String(people)}`, email, displayName: "Redeemed Person" }),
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
      "cor_notify_redeem",
    );
    expect((await db.raw(`SELECT 1 FROM kernel.access_invite WHERE id = $1`, [invite.invite_id])).rows).toEqual([]);
    const { report, provider } = await drainNow();
    expect(report).toMatchObject({ sent: 0, undeliverable: 1 });
    expect(provider.calls).toEqual([]);
    const row = await db.raw(`SELECT recipient_sub, status, parameters FROM kernel.notifications`);
    expect(row.rows).toEqual([{ recipient_sub: invite.invite_id, status: "undeliverable", parameters: { app_label: "Notes", role_label: "notes access" } }]);
    expect(JSON.stringify(row.rows)).not.toContain(email);
  });

  it("stages the welcome and the alerts when an invite to an address the kernel holds grants at once", async () => {
    settings = { welcome: true, alerts: "administrators" };
    const known = await person("known");
    const result = (await call("invite_user", { email: known.email, app: "notes", role: "notes.editor" })) as { outcome: string };
    expect(result.outcome).toBe("granted");
    expect(await staged()).toEqual([
      {
        recipient_sub: known.subject,
        kind: "kernel.access_granted",
        record_id: "notes",
        parameters: { app_label: "Notes", role_label: "notes editor" },
        staging_capability: "invite_user",
      },
      ...[ADMIN, SECOND_ADMIN].map((recipient) => ({
        recipient_sub: recipient,
        kind: "kernel.role_changed",
        record_id: known.subject,
        parameters: {
          actor_label: "Ada Admin",
          person_label: "known Person",
          change: "granted",
          role_label: "notes editor",
          app_labels: ["Notes"],
          more_apps: 0,
        },
        staging_capability: "invite_user",
      })),
    ]);
    expectNoAddressAudited();
  });

  it("leaves the ops recipient undeliverable while no ops address is set", async () => {
    const lookup = createKernelAddressLookup(runtimeClient, { opsAddress: () => undefined });
    expect([...(await lookup.lookup([KERNEL_OPS_RECIPIENT, ADMIN]))]).toEqual([[ADMIN, "ada@fixture.test"]]);
  });
});

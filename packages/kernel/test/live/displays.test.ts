/**
 * Displays against a migrated database, as the runtime role (`DATA-05b`): the
 * forward-only migration creates their four tables, the device and token
 * routes run over the real stores, the device-code grant never throttles a
 * compliant poll while its per-code window bounds one, the display's access
 * token is `principal_type: service` with read scopes only, refresh rotates and
 * ends on a replay, resume binds a fresh code to the same display, the tick's
 * retention prunes the display tables, and every operator capability writes
 * its audited row through the real pipeline.
 */

import { Hono } from "hono";
import { jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import { createPgRateLimiter, inTransaction, readMigrations } from "@yourfriendaaron/runtime-pg";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { AuthzContext, InvocationMeta } from "@yourfriendaaron/capability";
import { migrateKernel } from "../../src/commands/migrate.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { declareKernelCapabilities } from "../../src/capabilities/declare.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAuthorizationCodeStore, createClientStore, createConsentStore, createRefreshTokenStore, createServicePrincipalStore } from "../../src/db/identity/protocol.js";
import { createDisplayStore } from "../../src/db/identity/displays.js";
import { enrollDisplay, resumeDisplay, revokeDisplay, suspendDisplay } from "../../src/domain/displays.js";
import { userCodeDigest } from "../../src/protocol/device.js";
import { createGrantStore } from "../../src/db/identity/grants.js";
import { createTokenRetention } from "../../src/db/identity/token-retention.js";
import { createKernelUserStore } from "../../src/db/identity/users.js";
import { createClientSecretMac } from "../../src/protocol/client-secret-mac.js";
import { hashClientSecret } from "../../src/protocol/oauth.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import type { KernelAppDefinition } from "../../src/identity/app-definition.js";
import { KERNEL_LOG_EVENTS } from "../../src/log-events.js";
import { mountDeviceSurface } from "../../src/surfaces/protocol-device.js";
import { mountTokenSurface } from "../../src/surfaces/protocol-token.js";
import type { ProtocolSurfaceDeps } from "../../src/surfaces/protocol-surface.js";
import { APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "../identity-fixture.js";
import { fixtureSigningKey } from "../client-metadata-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { runtimeDatabase } from "./runtime-database.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_display_live_owner",
  runtime: "kernel_display_live_runtime",
  operator: "kernel_display_live_operator",
  readOnly: "kernel_display_live_readonly",
}).roles;

const PERSON = "usr_01DISPLAYLIVEADMIN";
const CLIENT_ID = "app_01DISPLAYLIVENOTES";
const ROLE_ID = "rol_01DISPLAYLIVEVIEWER";
const SECRET = "fixture-secret";
const APP: KernelAppDefinition = {
  name: "notes",
  label: "Notes",
  scopes: ["notes:read", "notes:write", "notes:owner", "notes:shared"],
  humanOnlyScopes: ["notes:owner"],
  ordinaryCeiling: ["notes:read", "notes:write"],
  roles: [{ name: "notes.user", label: "notes access" }],
  capabilities: [
    { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] },
    { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write", sideEffects: ["write"] },
    { name: "read_shared_note", title: "Read a shared note", action: "notes.read_shared_note", requiredScope: "notes:shared", sideEffects: ["read"] },
    { name: "write_shared_note", title: "Write a shared note", action: "notes.write_shared_note", requiredScope: "notes:shared", sideEffects: ["write"] },
  ],
};

/** The notes app's committed registry snapshot (`CAP-14`), as `serialize()` emits it. */
const APP_SNAPSHOT = [
  { name: "list_notes", required_scope: "notes:read", side_effects: ["read"] },
  { name: "write_note", required_scope: "notes:write", side_effects: ["write"] },
  { name: "read_shared_note", required_scope: "notes:shared", side_effects: ["read"] },
  { name: "write_shared_note", required_scope: "notes:shared", side_effects: ["write"] },
];

const META: InvocationMeta = { correlation_id: "cor_display_live", request_id: "req_display_live", surface: "rest" };

let db: IsolatedDatabase;
let runtime: RuntimePgConnection;
let handle: SqlClient;
let displayStore: ReturnType<typeof createDisplayStore>;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;
let now: Date;
let app: Hono;
let limitedApp: Hono;
let log: ReturnType<typeof captureLogger>;

const DAY_MS = 24 * 60 * 60 * 1000;

function context(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: PERSON, type: "user" },
    acting_for: { sub: PERSON, type: "user" },
    roles: ["kernel.admin"],
    scopes: ["kernel:display.read", "kernel:display.write", "kernel:display.grant"],
    claims: "fresh",
    token: {
      jti: "tok_display_live",
      iss: ISSUER,
      aud: ISSUER,
      exp: Math.floor(now.getTime() / 1000) + 300,
    },
  }) as unknown as AuthzContext;
}

async function formOn(
  target: Hono,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return target.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
  });
}

async function form(path: string, fields: Record<string, string>): Promise<Response> {
  return formOn(app, path, fields);
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_display", maxConnections: 5 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0007_displays.sql");

  await db.raw(
    // A display enrolls through its app's confidential backend (IDN-09).
    `INSERT INTO kernel.app (id, name, audience, client_secret_hash) VALUES ($1, 'notes', $2, $3)`,
    [CLIENT_ID, APP_AUDIENCE, hashClientSecret(SECRET)],
  );
  await db.raw(
    `INSERT INTO kernel.role (id, app_id, name, default_scopes)
     VALUES ($1, $2, 'notes.viewer', $3::text[])`,
    [ROLE_ID, CLIENT_ID, ["notes:read", "notes:write", "notes:shared", "notes:owner"]],
  );
  await db.raw(
    `INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ($1, 'idp-display-live', 'admin@fixture.test')`,
    [PERSON],
  );

  runtime = await db.connect();
  await runtime.query(`SET ROLE ${ROLES.runtime}`);
  handle = { query: (text, values) => runtime.query(text, values) };

  configureFixtureIdentity({
    apps: [APP],
    displayAccessTokenLifetimeSeconds: 120,
    capabilitySnapshots: { notes: APP_SNAPSHOT },
  });
  signing = await fixtureSigningKey();
  now = new Date();
  log = captureLogger({ events: KERNEL_LOG_EVENTS });
  const stores = {
    clients: createClientStore(handle),
    servicePrincipals: createServicePrincipalStore(handle),
    consents: createConsentStore(handle),
    codes: createAuthorizationCodeStore(handle),
    refreshTokens: createRefreshTokenStore(handle),
    grants: createGrantStore(handle),
  };
  displayStore = createDisplayStore(handle);
  const deps: ProtocolSurfaceDeps = {
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { ...stores },
    token: {
      ...stores,
      displays: displayStore,
      users: createKernelUserStore(handle),
      activeSigningKey: async () => signing.material,
      clientSecrets: { check: async () => true },
      issuer: ISSUER,
      now: () => now,
    },
    stateSecret: Buffer.alloc(32, 7),
    authorizeLimit: { limiter: { take: async () => ({ allowed: true }) }, trustedProxyHops: 0 },
    logger: log,
    now: () => now,
  };
  app = new Hono();
  mountDeviceSurface(app, deps);
  mountTokenSurface(app, deps);

  // The same surfaces over the real admit log, for the rate-limit proof.
  const limiter = createPgRateLimiter({
    client: async () => handle,
    connect: async () => {
      const connection = await db.connect();
      await connection.query(`SET ROLE ${ROLES.runtime}`);
      return {
        query: (text, values) => connection.query(text, values),
        release: async () => {
          await connection.query("RESET ROLE").catch(() => undefined);
          await connection.release();
        },
      };
    },
    handleOf: () => handle,
    tables: {
      rate_limit_admit: "kernel.rate_limit_admit",
      budget_spend: "kernel.budget_spend",
      idempotency_key: "kernel.idempotency_key",
    },
    now: () => now,
  });
  limitedApp = new Hono();
  const limitedDeps: ProtocolSurfaceDeps = {
    ...deps,
    authorizeLimit: { limiter, trustedProxyHops: 1 },
  };
  mountDeviceSurface(limitedApp, limitedDeps);
  mountTokenSurface(limitedApp, limitedDeps);
}, 120_000);

afterAll(async () => {
  resetKernelIdentity();
  await runtime?.query("RESET ROLE").catch(() => undefined);
  await runtime?.release();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the display migration", () => {
  it("is forward-only and creates the display tables", () => {
    const files = readMigrations(KERNEL_MIGRATIONS_DIR).map((file) => file.name);
    expect(files).toContain("0007_displays.sql");
  });
});

describe("a display session over the real stores", () => {
  it("enrolls, mints a read-only service token, rotates its refresh and audits every operator act", async () => {
    const deviceResponse = await form("/device_authorization", { client_id: CLIENT_ID });
    expect(deviceResponse.status).toBe(200);
    const pair = (await deviceResponse.json()) as { device_code: string; user_code: string };

    const pending = await form("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      device_code: pair.device_code,
    });
    expect(await pending.json()).toMatchObject({ error: "authorization_pending" });

    const registry = new Registry();
    declareKernelCapabilities(
      {
        freeze: { isFrozen: async () => false },
        clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }),
      },
      registry,
    );
    const memory = memoryRuntimePorts({ app: "kernel", now: () => now });
    const invoke = createInvoker({
      ...memory.ports,
      handles: {
        begin: async ({ domain, read_only }) => ({
          domain,
          read_only,
          handle,
          commit: async () => undefined,
          rollback: async () => undefined,
        }),
      },
    });
    const capability = (name: string) => {
      const defined = registry.get(name);
      if (defined === undefined) throw new Error(`${name} was not declared`);
      return defined;
    };

    const enrolled = (await invoke(
      capability("enroll_display"),
      { user_code: pair.user_code, name: "Lobby" },
      context(),
      META,
    )) as { display_id: string; app: string; available_scopes: string[] };
    expect(enrolled.app).toBe("notes");
    expect(enrolled.available_scopes).toEqual(["notes:read"]);

    await invoke(capability("grant_display_role"), { display_id: enrolled.display_id, role: "notes.viewer" }, context(), META);
    const listed = (await invoke(capability("list_displays"), { page: 1, page_size: 10, order: "asc" }, context(), META)) as {
      items: { display_id: string; roles: string[]; scopes: string[] }[];
      total_items: number;
    };
    expect(listed.total_items).toBe(1);
    expect(listed.items[0]).toMatchObject({ display_id: enrolled.display_id, roles: ["notes.viewer"], scopes: ["notes:read"] });

    await invoke(capability("rename_display"), { display_id: enrolled.display_id, name: "Reception" }, context(), META);
    await invoke(capability("revoke_display_role"), { display_id: enrolled.display_id, role: "notes.viewer" }, context(), META);
    await invoke(capability("grant_display_role"), { display_id: enrolled.display_id, role: "notes.viewer" }, context(), META);

    now = new Date(now.getTime() + 5000);
    const tokenResponse = await form("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      device_code: pair.device_code,
    });
    expect(tokenResponse.status).toBe(200);
    const issued = (await tokenResponse.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string };
    expect(issued.expires_in).toBe(120);
    expect(issued.scope).toBe("notes:read");
    const { payload } = await jwtVerify(issued.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(payload).toMatchObject({ sub: enrolled.display_id, principal_type: "service", scopes: ["notes:read"] });

    now = new Date(now.getTime() + 5000);
    const rotated = await form("/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      refresh_token: issued.refresh_token,
    });
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as { refresh_token: string };
    expect(second.refresh_token).not.toBe(issued.refresh_token);

    const replay = await form("/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      refresh_token: issued.refresh_token,
    });
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    await invoke(capability("suspend_display"), { display_id: enrolled.display_id }, context(), META);
    await invoke(capability("resume_display"), { display_id: enrolled.display_id }, context(), META);

    // Resume restores minting for the same display: a fresh code binds to its
    // id, keeping its name and roles, and the next poll mints the same sub.
    const resumeDevice = await form("/device_authorization", { client_id: CLIENT_ID });
    expect(resumeDevice.status).toBe(200);
    const resumePair = (await resumeDevice.json()) as { device_code: string; user_code: string };
    const reenrolled = (await invoke(
      capability("enroll_display"),
      { user_code: resumePair.user_code, display_id: enrolled.display_id },
      context(),
      META,
    )) as { display_id: string; name: string };
    expect(reenrolled).toMatchObject({ display_id: enrolled.display_id, name: "Reception" });
    const resumedResponse = await form("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      device_code: resumePair.device_code,
    });
    expect(resumedResponse.status).toBe(200);
    const resumed = (await resumedResponse.json()) as { access_token: string; scope: string };
    expect(resumed.scope).toBe("notes:read");
    const resumedPayload = await jwtVerify(resumed.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(resumedPayload.payload).toMatchObject({ sub: enrolled.display_id, scopes: ["notes:read"] });

    await invoke(capability("revoke_display"), { display_id: enrolled.display_id }, context(), META);

    // Every operator capability wrote its success row through the pipeline (`AUD-10`).
    const actions = [
      "kernel.enroll_display",
      "kernel.grant_display_role",
      "kernel.list_displays",
      "kernel.rename_display",
      "kernel.revoke_display_role",
      "kernel.suspend_display",
      "kernel.resume_display",
      "kernel.revoke_display",
    ];
    for (const action of actions) {
      expect(memory.memory.rows.some((row) => row.action === action && row.result === "success")).toBe(true);
    }
  }, 60_000);
});

describe("a stopped or replaced display's codes and families over the real stores (IDN-11, JWT-17)", () => {
  const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
  const authorize = async () => {
    const response = await form("/device_authorization", { client_id: CLIENT_ID });
    expect(response.status).toBe(200);
    return (await response.json()) as { device_code: string; user_code: string };
  };
  const enroll = (userCode: string, displayId?: string, store = displayStore) =>
    enrollDisplay(store, { userCodeHash: userCodeDigest(userCode)!, name: "Atrium", ...(displayId === undefined ? {} : { displayId }), createdBy: PERSON, now });
  const redeem = (code: string) => form("/token", { grant_type: DEVICE_GRANT, client_id: CLIENT_ID, client_secret: SECRET, device_code: code });
  const liveCodes = async (displayId: string) =>
    Number((await handle.query(`SELECT count(*)::int AS n FROM kernel.display_code WHERE bound_display_id = $1 AND consumed_at IS NULL`, [displayId])).rows[0]?.["n"]);

  it("burns the codes bound to a display when it is rebound, suspended or revoked", async () => {
    now = new Date(now.getTime() + 120_000);
    const first = await authorize();
    const display = await enroll(first.user_code);
    const second = await authorize();
    await enroll(second.user_code, display.id);
    expect((await redeem(first.device_code)).status).toBe(400);
    expect(await liveCodes(display.id)).toBe(1);
    await suspendDisplay(displayStore, { displayId: display.id, now });
    expect(await liveCodes(display.id)).toBe(0);
    await resumeDisplay(displayStore, { displayId: display.id });
    const third = await authorize();
    await enroll(third.user_code, display.id);
    await revokeDisplay(displayStore, { displayId: display.id, now });
    expect(await liveCodes(display.id)).toBe(0);
  });

  const liveFamilies = async (displayId: string) =>
    Number((await handle.query(`SELECT count(DISTINCT family_id)::int AS n FROM kernel.display_refresh_token WHERE display_id = $1 AND revoked_at IS NULL`, [displayId])).rows[0]?.["n"]);

  /** Redeems `code` with `act` committed between the redemption's two writes, its burn of the code and its insert of the family. */
  const redeemAround = async (code: string, act: () => Promise<unknown>): Promise<Response> => {
    const insert = displayStore.insertRefresh.bind(displayStore);
    const consume = displayStore.consumeCode.bind(displayStore);
    let writes = 0;
    const second = async () => {
      writes += 1;
      if (writes === 2) await act();
    };
    displayStore.insertRefresh = async (token) => {
      await second();
      return insert(token);
    };
    displayStore.consumeCode = async (id, at) => {
      await second();
      return consume(id, at);
    };
    try {
      const answer = await redeem(code);
      expect(writes).toBe(2);
      return answer;
    } finally {
      displayStore.insertRefresh = insert;
      displayStore.consumeCode = consume;
    }
  };

  it("leaves a replaced or stopped screen no session when the change commits between a redemption's two writes", async () => {
    now = new Date(now.getTime() + 120_000);
    const first = await authorize();
    const display = await enroll(first.user_code);
    const fresh = await authorize();
    const replaced = await redeemAround(first.device_code, () => enroll(fresh.user_code, display.id));
    expect(await liveFamilies(display.id)).toBe(0);
    expect(await replaced.json()).toMatchObject({ error: "invalid_grant" });
    const suspended = await redeemAround(fresh.device_code, () => suspendDisplay(displayStore, { displayId: display.id, now }));
    expect(await liveFamilies(display.id)).toBe(0);
    expect(await suspended.json()).toMatchObject({ error: "invalid_grant" });
    // The screen enrolled last signs in.
    await resumeDisplay(displayStore, { displayId: display.id });
    const last = await authorize();
    await enroll(last.user_code, display.id);
    expect((await redeem(last.device_code)).status).toBe(200);
  });

  it("ends, on resume, a family still live from before the suspend", async () => {
    now = new Date(now.getTime() + 120_000);
    const pair = await authorize();
    const display = await enroll(pair.user_code);
    await suspendDisplay(displayStore, { displayId: display.id, now });
    await displayStore.insertRefresh({
      id: "tok_01DISPLAYLIVELATE",
      familyId: "fam_01DISPLAYLIVELATE",
      rotation: 1,
      tokenHash: "f".repeat(64),
      displayId: display.id,
      clientId: CLIENT_ID,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + DAY_MS),
    });
    expect(await liveFamilies(display.id)).toBe(1);
    expect((await resumeDisplay(displayStore, { displayId: display.id })).outcome).toBe("resumed");
    expect(await liveFamilies(display.id)).toBe(0);
  });

  it("leaves one code standing when two administrators rebind one display at once", async () => {
    now = new Date(now.getTime() + 120_000);
    const first = await authorize();
    const display = await enroll(first.user_code);
    const pool = runtimeDatabase(db, ROLES.runtime);
    const [left, right] = [await authorize(), await authorize()];
    let second: Promise<unknown> | undefined;
    let settled = false;
    await inTransaction(pool, async (tx) => {
      await enroll(left.user_code, display.id, createDisplayStore(tx));
      second = inTransaction(pool, (other) => enroll(right.user_code, display.id, createDisplayStore(other))).finally(() => {
        settled = true;
      });
      // Held until the second rebind waits on this one, or finished without waiting.
      await expect
        .poll(async () => settled || (await handle.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND l.locktype IN ('transactionid', 'tuple') AND a.datname = current_database()`)).rows.length > 0)
        .toBe(true);
    });
    await second;
    expect(await liveCodes(display.id)).toBe(1);
  });
});

describe("the device-code grant's real window", () => {
  it("never throttles a five-second poll for two minutes, and throttles the 21st poll of one code in a minute", async () => {
    const deviceResponse = await formOn(limitedApp, "/device_authorization", { client_id: CLIENT_ID });
    expect(deviceResponse.status).toBe(200);
    const pair = (await deviceResponse.json()) as { device_code: string; user_code: string };

    // A compliant display: 25 polls, five seconds apart, over two minutes.
    for (let pollNumber = 0; pollNumber < 25; pollNumber += 1) {
      const response = await formOn(limitedApp, "/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: pair.device_code,
      });
      expect(response.status).not.toBe(429);
      if (pollNumber < 24) now = new Date(now.getTime() + 5000);
    }

    // A code polled 21 times inside one minute: the twentieth is admitted and
    // the twenty-first is refused by the per-code window.
    const rapidResponse = await formOn(limitedApp, "/device_authorization", { client_id: CLIENT_ID });
    expect(rapidResponse.status).toBe(200);
    const rapid = (await rapidResponse.json()) as { device_code: string };
    for (let pollNumber = 0; pollNumber < 20; pollNumber += 1) {
      const response = await formOn(limitedApp, "/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: rapid.device_code,
      });
      expect(response.status).not.toBe(429);
      now = new Date(now.getTime() + 1000);
    }
    const refused = await formOn(limitedApp, "/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      device_code: rapid.device_code,
    });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });
  }, 30_000);

  it("throttles made-up codes per address at ten a minute and leaves the total for a real display", async () => {
    // A fresh minute: the test above spent this one's windows.
    now = new Date(now.getTime() + 60_000);
    const garbage = (address: string, code: string) =>
      formOn(
        limitedApp,
        "/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          client_secret: SECRET,
          device_code: code,
        },
        { "x-forwarded-for": address },
      );

    // Ten made-up codes are answered as ordinary refusals; the eleventh is the
    // address's own window, not a fresh bucket per code.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await garbage("203.0.113.9", `made-up-${String(attempt)}`)).status).toBe(400);
    }
    const refused = await garbage("203.0.113.9", "made-up-10");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });

    // Three hundred more are refused at the same address window, so they never
    // reach the 300-a-minute total.
    for (let attempt = 0; attempt < 300; attempt += 1) {
      expect((await garbage("203.0.113.9", `garbage-${String(attempt)}`)).status).toBe(429);
    }

    // A real display's poll from another address still reaches its grant.
    const deviceResponse = await formOn(
      limitedApp,
      "/device_authorization",
      { client_id: CLIENT_ID },
      { "x-forwarded-for": "198.51.100.7" },
    );
    expect(deviceResponse.status).toBe(200);
    const pair = (await deviceResponse.json()) as { device_code: string };
    const real = await formOn(
      limitedApp,
      "/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: pair.device_code,
      },
      { "x-forwarded-for": "198.51.100.7" },
    );
    expect(real.status).not.toBe(429);
    expect(await real.json()).toMatchObject({ error: "authorization_pending" });
  }, 120_000);

  it("leaves the total for a real display when one address mints real codes and polls them unauthenticated", async () => {
    // A fresh minute after the test above.
    now = new Date(now.getTime() + 120_000);
    const address = "203.0.113.20";
    const mint = () =>
      formOn(
        limitedApp,
        "/device_authorization",
        { client_id: CLIENT_ID },
        { "x-forwarded-for": address },
      );

    // Fifteen real codes: one address mints its ten a minute, then five more.
    const codes: string[] = [];
    for (let minted = 0; minted < 15; minted += 1) {
      if (minted === 10) now = new Date(now.getTime() + 61_000);
      const response = await mint();
      expect(response.status).toBe(200);
      codes.push(((await response.json()) as { device_code: string }).device_code);
    }

    // Each code is stored and live, yet a caller without the app's secret
    // stays on the source address: ten calls are answered and the rest are
    // refused there, rather than each code minting a fresh bucket its owner
    // never authenticated for.
    const withoutSecret = (code: string) =>
      formOn(
        limitedApp,
        "/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: code,
        },
        { "x-forwarded-for": address },
      );
    let answered = 0;
    let refused = 0;
    for (const code of codes) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const status = (await withoutSecret(code)).status;
        if (status === 429) {
          refused += 1;
        } else {
          answered += 1;
          expect(status).toBe(401);
        }
      }
    }
    expect(answered).toBe(10);
    expect(refused).toBe(290);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });

    // The total still has room: the app's authenticated backend polls one of
    // those real codes and is answered pending, not throttled.
    const real = await formOn(
      limitedApp,
      "/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: codes[0]!,
      },
      { "x-forwarded-for": "198.51.100.30" },
    );
    expect(real.status).not.toBe(429);
    expect(await real.json()).toMatchObject({ error: "authorization_pending" });
  }, 120_000);

  it("bounds a consumed code at the source address, not its own bucket", async () => {
    now = new Date(now.getTime() + 120_000);
    const deviceResponse = await formOn(limitedApp, "/device_authorization", { client_id: CLIENT_ID });
    expect(deviceResponse.status).toBe(200);
    const pair = (await deviceResponse.json()) as { device_code: string; user_code: string };

    await enrollDisplay(displayStore, {
      userCodeHash: userCodeDigest(pair.user_code)!,
      name: "Consumed",
      createdBy: PERSON,
      now,
    });
    now = new Date(now.getTime() + 5000);
    const issued = await formOn(limitedApp, "/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      client_secret: SECRET,
      device_code: pair.device_code,
    });
    expect(issued.status).toBe(200);

    // The backend presents the now-consumed code: it is no longer claimable,
    // so ten calls are answered as refusals and the eleventh is the address's.
    const pollConsumed = () =>
      formOn(
        limitedApp,
        "/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          client_secret: SECRET,
          device_code: pair.device_code,
        },
        { "x-forwarded-for": "198.51.100.31" },
      );
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await pollConsumed()).status).toBe(400);
    }
    const refused = await pollConsumed();
    expect(refused.status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });
  }, 60_000);
});

describe("display retention over the real tables", () => {
  it("prunes expired codes, ended families and their revocations on the tick", async () => {
    const at = new Date(now.getTime());
    const old = new Date(at.getTime() - 100 * DAY_MS);
    const displayId = "dsp_01DISPLAYRETENTION";
    await handle.query(
      `INSERT INTO kernel.display (id, name, app_id, created_by, created_at)
       VALUES ($1, 'Retention', $2, $3, $4::timestamptz)`,
      [displayId, CLIENT_ID, PERSON, old.toISOString()],
    );

    const code = async (
      id: string,
      expiresAt: Date,
      consumedAt: Date | undefined,
    ): Promise<void> => {
      await handle.query(
        `INSERT INTO kernel.display_code
           (id, device_code_hash, user_code_hash, client_id, app_id, issued_at, expires_at, last_polled_at, bound_display_id, consumed_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, NULL, NULL, $8::timestamptz)`,
        [
          id,
          `hash_${id}`,
          `user_${id}`,
          CLIENT_ID,
          CLIENT_ID,
          old.toISOString(),
          expiresAt.toISOString(),
          consumedAt?.toISOString() ?? null,
        ],
      );
    };
    await code("dc_ret_old_consumed", new Date(at.getTime() - 2 * DAY_MS + 600_000), new Date(at.getTime() - 2 * DAY_MS));
    await code("dc_ret_old_expired", new Date(at.getTime() - 2 * DAY_MS), undefined);
    await code("dc_ret_new_consumed", new Date(at.getTime() + 600_000), new Date(at.getTime() - 3_600_000));
    await code("dc_ret_new_expired", new Date(at.getTime() - 3_600_000), undefined);

    const refresh = async (
      id: string,
      family: string,
      rotation: number,
      expiresAt: Date,
      revokedAt: Date | undefined,
      retiredAt?: Date,
    ): Promise<void> => {
      await handle.query(
        `INSERT INTO kernel.display_refresh_token
           (id, family_id, rotation, token_hash, display_id, client_id, issued_at, expires_at,
            last_redeemed_at, retired_at, revoked_at, revoked_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, NULL, $9::timestamptz, $10::timestamptz, $11)`,
        [
          id,
          family,
          rotation,
          `hash_${id}`,
          displayId,
          CLIENT_ID,
          old.toISOString(),
          expiresAt.toISOString(),
          retiredAt?.toISOString() ?? null,
          revokedAt?.toISOString() ?? null,
          revokedAt === undefined ? null : "suspended",
        ],
      );
    };
    const revoke = async (family: string, atInstant: Date): Promise<void> => {
      await handle.query(
        `INSERT INTO kernel.display_refresh_family_revocation (family_id, reason, revoked_at)
         VALUES ($1, 'suspended', $2::timestamptz)`,
        [family, atInstant.toISOString()],
      );
    };

    // Ended: every row revoked, still unexpired, and older than the window.
    await refresh("rt_ret_ended_1", "dfam_ret_ended", 1, new Date(at.getTime() + 20 * DAY_MS), old);
    await refresh("rt_ret_ended_2", "dfam_ret_ended", 2, new Date(at.getTime() + 20 * DAY_MS), old);
    await revoke("dfam_ret_ended", old);
    // Idle: expired long ago, never revoked.
    await refresh("rt_ret_idle", "dfam_ret_idle", 1, old, undefined);
    // Live: an old retired row that expired before the cutoff beside a fresh
    // live row. The family is still in use, so its retired row and revocation stay.
    await refresh("rt_ret_live_old", "dfam_ret_live", 1, old, undefined, old);
    await refresh("rt_ret_live", "dfam_ret_live", 2, new Date(at.getTime() + 20 * DAY_MS), undefined);
    await revoke("dfam_ret_live", old);
    // A recorded revocation whose family has no row left blocks nothing.
    await revoke("dfam_ret_orphan", old);

    expect(await createTokenRetention(handle)(at)).toMatchObject({
      displayCodes: 2,
      displayRefreshTokens: 3,
      displayRefreshFamilyRevocations: 2,
    });

    const count = async (table: string, where: string, values: readonly unknown[]): Promise<number> => {
      const result = await handle.query(
        `SELECT count(*)::int AS n FROM kernel.${table} WHERE ${where}`,
        values,
      );
      return Number(result.rows[0]?.["n"] ?? 0);
    };
    expect(await count("display_code", "id LIKE 'dc_ret_%'", [])).toBe(2);
    // The live family keeps both rows: the retired one expired before the
    // cutoff, but a fresh member of its family is still redeemable.
    expect(await count("display_refresh_token", "family_id = 'dfam_ret_live'", [])).toBe(2);
    expect(await count("display_refresh_token", "id = 'rt_ret_live_old'", [])).toBe(1);
    // The fully ended family goes whole.
    expect(await count("display_refresh_token", "family_id = 'dfam_ret_ended'", [])).toBe(0);
    expect(await count("display_refresh_family_revocation", "family_id LIKE 'dfam_ret_%'", [])).toBe(1);
  }, 30_000);
});

describe("the state each display write requires, in its own statement", () => {
  const T0 = new Date("2026-11-02T09:00:00.000Z");
  const T1 = new Date("2026-11-02T10:00:00.000Z");
  let made = 0;

  const newDisplay = async (): Promise<string> => {
    made += 1;
    const id = `dsp_state_${String(made)}`;
    await displayStore.insertDisplay({ id, name: "Atrium", appId: CLIENT_ID, createdBy: PERSON, createdAt: T0 });
    return id;
  };
  /** One code's row in the state named, its digest the code's own. */
  const newCode = async (state: { bound?: string; consumedAt?: Date; expiresAt?: Date } = {}): Promise<{ id: string; userHash: string }> => {
    made += 1;
    const id = `dc_state_${String(made)}`;
    const userHash = made.toString(16).padStart(64, "0");
    await handle.query(
      `INSERT INTO kernel.display_code (id, device_code_hash, user_code_hash, client_id, app_id, issued_at, expires_at, bound_display_id, consumed_at)
       VALUES ($1, $2, $3, $4, $4, $5::timestamptz, $6::timestamptz, $7, $8::timestamptz)`,
      [
        id,
        `device_${id}`,
        userHash,
        CLIENT_ID,
        T0.toISOString(),
        (state.expiresAt ?? new Date("2999-01-01T00:00:00.000Z")).toISOString(),
        state.bound ?? null,
        state.consumedAt?.toISOString() ?? null,
      ],
    );
    return { id, userHash };
  };
  const token = (displayId: string, familyId: string, rotation = 1) => {
    made += 1;
    const id = `rt_state_${String(made)}`;
    return { id, familyId, rotation, tokenHash: `hash_${id}`, displayId, clientId: CLIENT_ID, issuedAt: T0, expiresAt: new Date(T0.getTime() + 30 * DAY_MS) };
  };
  const newToken = async (displayId: string, familyId: string, rotation = 1): Promise<string> => {
    const row = token(displayId, familyId, rotation);
    expect(await displayStore.insertRefresh(row)).toBe(true);
    return row.id;
  };
  const revokeRow = (id: string) =>
    handle.query(`UPDATE kernel.display_refresh_token SET revoked_at = $2::timestamptz, revoked_reason = 'replay' WHERE id = $1`, [id, T0.toISOString()]);
  const recordRevocation = (family: string) =>
    handle.query(`INSERT INTO kernel.display_refresh_family_revocation (family_id, reason, revoked_at) VALUES ($1, 'replay', $2::timestamptz)`, [family, T0.toISOString()]);
  const tokenRow = async (id: string) => (await handle.query("SELECT * FROM kernel.display_refresh_token WHERE id = $1", [id])).rows[0]!;
  const consumedAt = async (id: string) => (await handle.query("SELECT consumed_at FROM kernel.display_code WHERE id = $1", [id])).rows[0]!["consumed_at"];
  const reasonOf = async (family: string) =>
    (await handle.query("SELECT reason, revoked_at FROM kernel.display_refresh_family_revocation WHERE family_id = $1", [family])).rows[0];

  it("suspends once, keeping the first instant, and resumes only what is suspended", async () => {
    const id = await newDisplay();
    expect(await displayStore.resumeDisplay(id)).toBe(false);
    expect(await displayStore.suspendDisplay(id, T0)).toBe(true);
    expect(await displayStore.suspendDisplay(id, T1)).toBe(false);
    expect((await displayStore.findDisplay(id))?.suspendedAt).toEqual(T0);
    expect(await displayStore.resumeDisplay(id)).toBe(true);
    expect((await displayStore.findDisplay(id))?.suspendedAt).toBeUndefined();
  });

  it("revokes once, keeping the first instant, and a revoked display is never renamed, suspended or resumed", async () => {
    const id = await newDisplay();
    const suspended = await newDisplay();
    await displayStore.suspendDisplay(suspended, T0);
    for (const each of [id, suspended]) {
      expect(await displayStore.revokeDisplay(each, T0)).toBe(true);
      expect(await displayStore.revokeDisplay(each, T1)).toBe(false);
      expect((await displayStore.findDisplay(each))?.revokedAt).toEqual(T0);
      expect(await displayStore.renameDisplay(each, "Lobby")).toBe(false);
      expect((await displayStore.findDisplay(each))?.name).toBe("Atrium");
    }
    expect(await displayStore.suspendDisplay(id, T1)).toBe(false);
    expect(await displayStore.resumeDisplay(suspended)).toBe(false);
    expect((await displayStore.findDisplay(suspended))?.suspendedAt).toEqual(T0);
  });

  it("finds a role by its app as well as its name, and lists only the display's own", async () => {
    await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ('app_state_ledger', 'ledger', 'https://ledger.fixture.test')`);
    await db.raw(`INSERT INTO kernel.role (id, app_id, name, default_scopes) VALUES ('rol_state_ledger', 'app_state_ledger', 'notes.viewer', '{ledger:read}')`);
    expect(await displayStore.findRole("notes", "notes.viewer")).toMatchObject({ id: ROLE_ID, appId: CLIENT_ID });
    expect(await displayStore.findRole("ledger", "notes.viewer")).toMatchObject({ id: "rol_state_ledger", appId: "app_state_ledger" });
    expect(await displayStore.findRole("notes", "notes.absent")).toBeUndefined();
    const [mine, other] = [await newDisplay(), await newDisplay()];
    await displayStore.insertRoleGrant({ displayId: mine, appId: CLIENT_ID, roleId: ROLE_ID, grantedBy: PERSON, grantedAt: T0 });
    await displayStore.insertRoleGrant({ displayId: other, appId: "app_state_ledger", roleId: "rol_state_ledger", grantedBy: PERSON, grantedAt: T0 });
    expect((await displayStore.listRoles(mine)).map((role) => role.roleId)).toEqual([ROLE_ID]);
  });

  it("binds a code only while it is unbound, unspent and unexpired, and finds only such a code", async () => {
    const [display, other] = [await newDisplay(), await newDisplay()];
    const fresh = await newCode();
    expect((await displayStore.findPendingCodeByUserHash(fresh.userHash))?.id).toBe(fresh.id);
    expect(await displayStore.bindCode(fresh.id, display, now)).toBe(true);
    expect(await displayStore.bindCode(fresh.id, other, now)).toBe(false);
    const refused = { bound: fresh, consumed: await newCode({ consumedAt: T0 }), expired: await newCode({ expiresAt: T1 }) };
    for (const [state, code] of Object.entries(refused)) {
      expect(await displayStore.findPendingCodeByUserHash(code.userHash), state).toBeUndefined();
      expect(await displayStore.bindCode(code.id, other, T1), state).toBe(false);
    }
  });

  it("consumes a bound code once and an unbound one never", async () => {
    const bound = await newCode({ bound: await newDisplay() });
    const unbound = await newCode();
    expect(await displayStore.consumeCode(unbound.id, T0)).toBe(false);
    expect(await displayStore.consumeCode(bound.id, T0)).toBe(true);
    expect(await displayStore.consumeCode(bound.id, T1)).toBe(false);
    expect(await consumedAt(bound.id)).toEqual(T0);
  });

  it("adds no token to a family with a revoked member or a recorded revocation", async () => {
    const display = await newDisplay();
    await revokeRow(await newToken(display, "dfam_state_member"));
    expect(await displayStore.insertRefresh(token(display, "dfam_state_member", 2))).toBe(false);
    await recordRevocation("dfam_state_recorded");
    expect(await displayStore.insertRefresh(token(display, "dfam_state_recorded"))).toBe(false);
  });

  it("retires a live token once, keeping its first redemption, and never a revoked one", async () => {
    const display = await newDisplay();
    const live = await newToken(display, "dfam_state_retire");
    expect(await displayStore.retireRefresh(live, T0)).toBe(true);
    expect(await displayStore.retireRefresh(live, T1)).toBe(false);
    await displayStore.unretireRefresh(live);
    expect(await displayStore.retireRefresh(live, T1)).toBe(true);
    expect(await tokenRow(live)).toMatchObject({ retired_at: T1, last_redeemed_at: T0 });
    const revoked = await newToken(display, "dfam_state_retire_revoked");
    await revokeRow(revoked);
    expect(await displayStore.retireRefresh(revoked, T1)).toBe(false);
  });

  it("puts a retired token back only while neither it nor its family is revoked", async () => {
    const display = await newDisplay();
    const cases = { live: "dfam_state_back", revoked: "dfam_state_back_row", recorded: "dfam_state_back_family" };
    const ids: Record<string, string> = {};
    for (const [state, family] of Object.entries(cases)) {
      ids[state] = await newToken(display, family);
      await displayStore.retireRefresh(ids[state], T0);
    }
    await revokeRow(ids["revoked"]!);
    await recordRevocation(cases.recorded);
    for (const id of Object.values(ids)) await displayStore.unretireRefresh(id);
    expect((await tokenRow(ids["live"]!))["retired_at"]).toBeNull();
    expect((await tokenRow(ids["revoked"]!))["retired_at"]).toEqual(T0);
    expect((await tokenRow(ids["recorded"]!))["retired_at"]).toEqual(T0);
  });

  it("revokes one family whole, the first reason and instant standing", async () => {
    const display = await newDisplay();
    const members = [await newToken(display, "dfam_state_family"), await newToken(display, "dfam_state_family", 2)];
    const other = await newToken(display, "dfam_state_family_other");
    expect(await displayStore.revokeFamily("dfam_state_family", "replay", T0)).toBe(true);
    expect(await displayStore.revokeFamily("dfam_state_family", "suspended", T1)).toBe(false);
    expect(await reasonOf("dfam_state_family")).toEqual({ reason: "replay", revoked_at: T0 });
    for (const id of members) expect(await tokenRow(id)).toMatchObject({ revoked_at: T0, revoked_reason: "replay" });
    expect((await tokenRow(other))["revoked_at"]).toBeNull();
  });

  it("ends every live family and code of one display alone, leaving what already ended as it ended", async () => {
    const [display, other] = [await newDisplay(), await newDisplay()];
    const live = await newToken(display, "dfam_state_all_live");
    const ended = await newToken(display, "dfam_state_all_ended");
    await displayStore.revokeFamily("dfam_state_all_ended", "replay", T0);
    const unrecorded = await newToken(display, "dfam_state_all_unrecorded");
    await revokeRow(unrecorded);
    const theirs = await newToken(other, "dfam_state_all_theirs");
    const codes = {
      live: await newCode({ bound: display }),
      spent: await newCode({ bound: display, consumedAt: T0 }),
      theirs: await newCode({ bound: other }),
      unbound: await newCode(),
    };
    expect(await displayStore.revokeDisplayFamilies(display, "suspended", T1)).toBe(1);
    expect(await reasonOf("dfam_state_all_live")).toEqual({ reason: "suspended", revoked_at: T1 });
    expect(await tokenRow(live)).toMatchObject({ revoked_at: T1, revoked_reason: "suspended" });
    expect(await reasonOf("dfam_state_all_ended")).toEqual({ reason: "replay", revoked_at: T0 });
    for (const id of [ended, unrecorded]) expect(await tokenRow(id)).toMatchObject({ revoked_at: T0, revoked_reason: "replay" });
    expect(await reasonOf("dfam_state_all_theirs")).toBeUndefined();
    expect((await tokenRow(theirs))["revoked_at"]).toBeNull();
    expect(await consumedAt(codes.live.id)).toEqual(T1);
    expect(await consumedAt(codes.spent.id)).toEqual(T0);
    expect(await consumedAt(codes.theirs.id)).toBeNull();
    expect(await consumedAt(codes.unbound.id)).toBeNull();
  });
});

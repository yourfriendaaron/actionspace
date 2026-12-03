/* eslint-disable actionspace/no-framework-import-below-surfaces -- the fixture's test stack owns its own HTTP listeners */
/* eslint-disable actionspace/no-raw-env -- the stack reads the live database and its test mode from the process, as the live tier does */
/**
 * The fixture's one local stack: an isolated PostgreSQL database holding the
 * kernel's tables and the PostgreSQL app's billing schema, the kernel's HTTP
 * listener over TLS, the fixture app's own listener, and a stand-in identity
 * provider at the Google issuer's authorize hop.
 *
 * It is test-only. The display access-token lifetime is shortened under the
 * local manifest and the deploy route is mounted only under test. A person
 * signs in to the app through the kernel, with the web sign-in kit, as the
 * person the identity stand-in is told to sign in (`PEOPLE`).
 */

import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { automaticGranter } from "@yourfriendaaron/capability/automatic-grant";
import { createKernelUserStore } from "@yourfriendaaron/kernel/db/identity/users";
import { createGrantStore, grantRole } from "@yourfriendaaron/kernel/domain/grants";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { startKernelServer } from "@yourfriendaaron/kernel/surfaces/server";
import {
  applyMigrations,
  RUNTIME_PG_MIGRATIONS,
} from "@yourfriendaaron/runtime-pg";
import { readLiveDbConfig } from "@yourfriendaaron/runtime-pg/test-support";
import { writeAppMigrations } from "../src/app/migrations.js";
import { createAppServer } from "../src/surfaces/app-server.js";
import { createFixtureGoogle, TOKEN_ENDPOINT, JWKS_URI } from "../test/fixture-google.js";
import type { FixtureGoogle, FixturePerson } from "../test/fixture-google.js";
import { INVOICES_APP, INVOICES_CAPABILITY_SNAPSHOT } from "../src/kernel.js";
import { startHonoNode } from "../src/surfaces/hono-node.js";
import { localCertificate } from "../src/local-certificate.js";
import type { FixtureKernelSettings } from "../src/kernel.js";
import { fixturePeopleDirectory } from "../src/people-directory.js";
import { startFixtureKernel } from "../test/start-kernel.js";
import {
  ADMIN,
  ADMIN_SUBJECT,
  APP_BASE,
  APP_PORT,
  AUTOMATIC_PERSON,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  HEALTH_PORT,
  IDP_BASE,
  IDP_PORT,
  ISSUER,
  KERNEL_PORT,
  PEOPLE,
  PERSON_COOKIE,
} from "./constants.js";

export const MANIFEST: EnvironmentManifest = {
  environment: "local",
  issuer: ISSUER,
  apps: [
    { name: "kernel", base_url: ISSUER },
    { name: "invoices", base_url: APP_BASE },
  ],
  resources: [ISSUER, APP_BASE],
  clients: [{ id: "invoices", kind: "app", redirect_uris: [`${APP_BASE}/auth/callback`] }],
  hostnames: ["localhost"],
  identity_provider: {
    kind: "tenant",
    tenant: "example.com",
    relying_party: { client_id: GOOGLE_CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` },
  },
  secrets: [{ name: "GOOGLE_CLIENT_SECRET", store: "vault" }],
};

/**
 * The invoices app with a role for each scope set the journeys sign people in
 * with; `invoices.user` still carries every scope.
 */
const JOURNEY_APP = {
  ...INVOICES_APP,
  roles: [
    ...INVOICES_APP.roles,
    { name: "invoices.member", label: "invoices member", scopes: ["invoices:read", "invoices:write"] },
    { name: "invoices.writer", label: "invoices writer", scopes: ["invoices:read", "invoices:write", "invoices:audit"] },
    { name: "invoices.reader", label: "invoices reader", scopes: ["invoices:read"] },
    { name: "invoices.watcher", label: "invoices task watcher", scopes: ["invoices:read", "invoices:agent_tasks.read"] },
  ],
};

export interface RunningFixture {
  kernel: string;
  app: string;
  idp: string;
  admin: FixturePerson;
  close(): Promise<void>;
}

/** The app's migrations (`writeAppMigrations`), in a directory of their own. */
function appMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), "kernel-fixture-app-"));
  writeAppMigrations(dir);
  return dir;
}

/**
 * One of the journeys' people as the fixture Google issuer names them: the
 * kernel finds the person the stack seeded under the same Google `sub`. The
 * Google `sub`, email and name all come from the person's name.
 */
function journeyPerson(subject: string): FixturePerson {
  const name = PEOPLE[subject]!.name;
  return { sub: `fixture-${name}`, email: `${name.replaceAll("_", ".")}@example.com`, hd: "example.com", name };
}

/** The person a request names in the stand-in's own cookie (`signInApp`), else the fixture admin. */
function personOf(cookie: string | undefined): FixturePerson {
  for (const pair of (cookie ?? "").split(";")) {
    const at = pair.indexOf("=");
    if (at < 0 || pair.slice(0, at).trim() !== PERSON_COOKIE) continue;
    const subject = pair.slice(at + 1).trim();
    if (Object.hasOwn(PEOPLE, subject)) return journeyPerson(subject);
  }
  return ADMIN;
}

/** The fixture Google issuer's authorize hop: it answers with a code the kernel redeems, for the person the browser names. */
async function startIdentityStandIn(google: FixtureGoogle): Promise<{ close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", IDP_BASE);
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (url.pathname !== "/authorize") {
      res.writeHead(404);
      res.end();
      return;
    }
    const redirect = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    if (redirect !== `${ISSUER}/authorize/callback` || state === null) {
      res.writeHead(400);
      res.end("bad authorize request");
      return;
    }
    const code = google.issueCode(personOf(req.headers.cookie));
    const back = new URL(redirect);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    res.writeHead(302, { location: back.toString() });
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(IDP_PORT, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      }),
  };
}

/** The health listener Playwright's webServer waits on; the app itself is HTTPS. */
async function startHealth(): Promise<{ close(): Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(HEALTH_PORT, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      }),
  };
}

/** The registry-pause-all journey's cloud agents: invented, sponsored by the fixture admin. */
const REGISTRY_AGENTS = {
  running: { id: "agt_01K9REG1STRY00000000000001", name: "Registry watcher one" },
  second: { id: "agt_01K9REG1STRY00000000000002", name: "Registry watcher two" },
  paused: { id: "agt_01K9REG1STRY00000000000003", name: "Registry watcher three" },
} as const;

/**
 * Seeds the agent registry as `create_cloud_agent` and `activate_cloud_agent`
 * leave it (as-cxl.8): one definition version, two active agents and one a
 * person paused, and a settled model round today for the first, so the
 * registry page shows a pause-all to press and a spend to read.
 */
async function seedRegistryAgents(owner: { query(text: string, values?: readonly unknown[]): Promise<unknown> }): Promise<void> {
  const hash = "0f".repeat(32);
  await owner.query(
    `INSERT INTO kernel.agent_definition (hash, app, name, version, definition, grant_scopes, registered_by)
     VALUES ($1, 'invoices', 'registry_watcher', '1.4.0', '{}'::jsonb, ARRAY['invoices:read'], 'operator:fixture')`,
    [hash],
  );
  for (const agent of Object.values(REGISTRY_AGENTS)) {
    const paused = agent.id === REGISTRY_AGENTS.paused.id;
    await owner.query(
      `INSERT INTO kernel.cloud_agent (id, definition_hash, app, name, sponsor_sub, lifecycle, created_by, activated_at, paused_at, pause_reason)
       VALUES ($1, $2, 'invoices', $3, $4, 'active', 'operator:fixture', now(), CASE WHEN $5 THEN now() END, CASE WHEN $5 THEN 'paused' END)`,
      [agent.id, hash, agent.name, ADMIN_SUBJECT, paused],
    );
  }
  await owner.query(
    `INSERT INTO kernel.agent_ledger_reservation
       (id, operation_id, agent_sub, envelope_id, app, currency, amount_micro, round_deadline, release_after, state, correlation_id, resolved_at, task_id)
     VALUES ('rsv_01K9REG1STRY00000000000001', 'op_registry_round', $1, 'env_registry', 'invoices', 'USD', 50000,
             now() + interval '2 minutes', now() + interval '1 hour', 'settled', 'cor_registry', now(), 'tsk_registry')`,
    [REGISTRY_AGENTS.running.id],
  );
  await owner.query(
    `INSERT INTO kernel.agent_ledger_settlement (reservation_id, amount_micro, correlation_id, settled_at)
     VALUES ('rsv_01K9REG1STRY00000000000001', 42000, 'cor_registry', now())`,
  );
}

export async function startFixture(): Promise<RunningFixture> {
  const closers: (() => Promise<void> | void)[] = [];
  const migrationDir = appMigrations();
  closers.push(() => rmSync(migrationDir, { recursive: true, force: true }));

  const google = await createFixtureGoogle({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === TOKEN_ENDPOINT || url === JWKS_URI) return google.fetch(input, init);
    return realFetch(input, init);
  };
  closers.push(() => {
    globalThis.fetch = realFetch;
  });

  const outputDir = join(mkdtempSync(join(tmpdir(), "kernel-fixture-journey-")), "cold-start");
  closers.push(() => rmSync(join(outputDir, ".."), { recursive: true, force: true }));
  const { certificate, key } = localCertificate("localhost");
  const tls = { key: Buffer.from(key), cert: Buffer.from(certificate) };

  const logger = createKernelLogger({ write: (line) => process.stderr.write(`${line}\n`) });
  const fixture = await startFixtureKernel({
    live: readLiveDbConfig(process.env),
    prefix: "kernel_fixture_journey",
    maxConnections: 8,
    logger,
    settings: (database): FixtureKernelSettings => ({
      manifest: MANIFEST,
      productionHostnames: [],
      apps: [JOURNEY_APP],
      capabilitySnapshots: { invoices: INVOICES_CAPABILITY_SNAPSHOT },
      machineGrants: [],
      appName: "invoices",
      inviteEmailDomain: "example.com",
      peopleDirectory: fixturePeopleDirectory(),
      displayAccessTokenLifetimeSeconds: 10,
      databaseUrl: () => database.databaseUrl,
      migrationDatabaseUrl: () => database.migrationDatabaseUrl,
      databaseRoles: database.databaseRoles,
      secrets: {
        signingKeyEncryptionKey: () => Buffer.alloc(32, 7),
        protocolStateSecret: () => Buffer.alloc(32, 9),
        clientSecretMacKey: () => Buffer.alloc(32, 11),
      },
      build: { revision: "a1b2c3d4e5f60718", lock: "000000000000" },
      coldStart: { redirectUris: [`${APP_BASE}/auth/callback`], outputDir: () => outputDir },
      listener: () => ({ host: "127.0.0.1", tls }),
      assets: (() => {
        const assets = join(process.cwd(), "dist/assets");
        writeFileSync(join(assets, "admin-live.js"), "");
        // The fixture's placeholder brand: a neutral wordmark and paper-tile favicons, no adopter's artwork.
        const brand = join(process.cwd(), "brand");
        return {
          consentStylesheet: pathToFileURL(join(assets, "consent.css")),
          adminStylesheet: pathToFileURL(join(assets, "admin.css")),
          liveScript: pathToFileURL(join(assets, "admin-live.js")),
          fonts: pathToFileURL(join(assets, "fonts/")),
          icons: [
            { path: "/favicon.svg", file: pathToFileURL(join(brand, "favicon.svg")), contentType: "image/svg+xml" },
            { path: "/favicon.ico", file: pathToFileURL(join(brand, "favicon.ico")), contentType: "image/x-icon" },
          ],
          logo: pathToFileURL(join(brand, "logo.svg")),
        };
      })(),
      google: {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: () => GOOGLE_CLIENT_SECRET,
        hostedDomain: "example.com",
        authorizeEndpoint: `${IDP_BASE}/authorize`,
        tokenEndpoint: TOKEN_ENDPOINT,
        jwksUri: JWKS_URI,
        jwksFetch: (url, options) => google.fetch(url, options),
      },
      logger: (build?: string) =>
        createKernelLogger({ ...(build === undefined ? {} : { build }), write: (line) => process.stderr.write(`${line}\n`) }),
    }),
  });
  closers.push(() => fixture.close());
  const { db, owner, coldStart, runtime } = fixture;
  const clientSecret = readFileSync(join(outputDir, coldStart.web_client.secret_file), "utf8");

  // The first administrator: the person exists and holds kernel.admin before the first sign-in.
  await createKernelUserStore(owner).upsertByExternalSubject({
    idpSub: ADMIN.sub,
    email: ADMIN.email,
    displayName: ADMIN.name,
    newSubject: ADMIN_SUBJECT,
    seenAt: new Date(),
  });
  await grantRole(createGrantStore(owner), {
    userSubject: ADMIN_SUBJECT,
    appName: "kernel",
    roleName: "kernel.admin",
    grantedBy: "operator:fixture",
  });
  // The journeys' people: each exists and holds their role before their first sign-in.
  for (const [subject, { role }] of Object.entries(PEOPLE)) {
    const person = journeyPerson(subject);
    await createKernelUserStore(owner).upsertByExternalSubject({
      idpSub: person.sub,
      email: person.email,
      displayName: person.name,
      newSubject: subject,
      seenAt: new Date(),
    });
    // The read-only person's role reads as an automatic grant's, so the Authorization page shows a tagged cell.
    const grantedBy = subject === AUTOMATIC_PERSON ? automaticGranter(role) : "operator:fixture";
    await grantRole(createGrantStore(owner), { userSubject: subject, appName: "invoices", roleName: role, grantedBy });
  }
  await seedRegistryAgents(owner);

  // The app's schema and runtime tables on the same database, under the live owner.
  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    await applyMigrations(connection, { app: "invoices", dir: migrationDir, roleSplit: false });
  } finally {
    await connection.release();
  }

  const kernelServer = await startKernelServer({
    runtime,
    port: KERNEL_PORT,
    host: "127.0.0.1",
    tls,
    tickIntervalMs: false,
  });
  closers.push(() => kernelServer.close());

  const uiDir = process.env["FIXTURE_UI_DIR"] ?? join(process.cwd(), "dist/ui");
  // The deploy swap's second bundle, in this stack's own temporary directory: each worker's stack swaps its own.
  const nextUiDir = join(outputDir, "..", "ui-deploy");
  cpSync(uiDir, nextUiDir, { recursive: true });

  const channelSecret = randomBytes(24).toString("hex");
  const appServer = createAppServer({
    db: { query: (text, values) => db.raw(text, values), connect: () => db.connect() },
    kernel: ISSUER,
    appBase: APP_BASE,
    clientId: coldStart.web_client.client_id,
    clientSecret: () => clientSecret,
    uiDir,
    nextUiDir,
    build: "a1b2c3d4e5f60718.000000000000.000000000000",
    compat: 1,
    logger,
    testMode: true,
    // A per-run secret for the scripted channel provider; no vendor is reached (`SEC-20g`). No kernel inbox client is wired.
    contacts: { channelSecret: () => channelSecret, coordinatorSub: ADMIN_SUBJECT },
    // The app's placeholder paper-tile favicons, distinct from the kernel's; no adopter's artwork.
    brandDir: join(process.cwd(), "app-brand"),
  });
  const listening = await startHonoNode({ app: appServer.app, port: APP_PORT, host: "127.0.0.1", tls, logger });
  closers.push(() => listening.close());

  const standIn = await startIdentityStandIn(google);
  closers.push(() => standIn.close());
  const health = await startHealth();
  closers.push(() => health.close());

  let closed = false;
  return {
    kernel: ISSUER,
    app: APP_BASE,
    idp: IDP_BASE,
    admin: ADMIN,
    async close() {
      if (closed) return;
      closed = true;
      // Every closer runs, so a stop that fails still removes the directories.
      const failures: unknown[] = [];
      for (const close of closers.reverse()) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
  };
}

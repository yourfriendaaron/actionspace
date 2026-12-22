/**
 * A client known by its Client ID Metadata Document, end to end through the
 * kernel's HTTP surface on a migrated database, with every store running as
 * the runtime role: authorize, the consent page naming the document's
 * client_name, consent, token, an approval reused while the document holds,
 * and the consent page again once the document changes. The client's own
 * `kernel.app` row and the approval's fingerprint are written under the role
 * split's row policies, and every authorization response names the issuer.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { NewRefreshToken } from "../../src/db/identity/protocol.js";
import {
  createAuthorizationCodeStore,
  createClientStore,
  createConsentStore,
  createRefreshTokenStore,
  createServicePrincipalStore,
} from "../../src/db/identity/protocol.js";
import { createGrantStore } from "../../src/db/identity/grants.js";
import { createKernelUserStore } from "../../src/db/identity/users.js";
import { createClientMetadataResolver } from "../../src/protocol/client-metadata.js";
import type { ClientMetadataFetchOutcome } from "../../src/protocol/client-metadata.js";
import { newPkcePair } from "../../src/protocol/oauth.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../../src/surfaces/config.js";
import { createProtocolSurface } from "../../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../../src/surfaces/protocol-surface.js";
import { resetKernelIdentity } from "../../src/identity/policy.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "../identity-fixture.js";
import {
  LOOPBACK,
  PUBLIC_ADDRESS,
  consentFormFields,
  countingLimiter,
  fixtureSessionCookie,
  fixtureSigningKey,
  fixtureSurfacesConfig,
  returnedTo,
  startAssertionIssuer,
  startClientHost,
} from "../client-metadata-fixture.js";
import type { AssertionIssuer, ClientHost } from "../client-metadata-fixture.js";
import { createIdentityAssertionStore } from "../../src/db/identity/identity-assertions.js";
import { createTokenRetention } from "../../src/db/identity/token-retention.js";
import { createIssuerKeys } from "../../src/protocol/identity-assertion.js";
import { KERNEL_LOG_EVENTS } from "../../src/log-events.js";
import { createAssertionFirstSignIn, createAssertionNameFill } from "../../src/runtime.js";
import type { AddressOwner } from "../../src/identity/account-standing.js";
import { runtimeDatabase } from "./runtime-database.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";

const ROLES: KernelDatabaseRoles = runRoles({
  owner: "kernel_cimd_live_owner",
  runtime: "kernel_cimd_live_runtime",
  operator: "kernel_cimd_live_operator",
  readOnly: "kernel_cimd_live_readonly",
}).roles;

const SUBJECT = "usr_01CIMDLIVEPERSON";
const REDIRECT = "http://127.0.0.1:33418/callback";
const STATE_SECRET = Buffer.alloc(32, 7);
/** The auto-connect cases' clock: the kernel's token leg, the key cache and the issuer's `iat`. */
const LIVE_NOW = new Date("2026-11-18T12:00:00.000Z");

let db: IsolatedDatabase;
let runtime: RuntimePgConnection;
/** A second runtime-role session, so two store calls truly run at once. */
let peer: RuntimePgConnection;
let host: ClientHost;
let idp: AssertionIssuer;
let clientName = "Live Fixture Agent";
const audited: ClientMetadataFetchOutcome[] = [];

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_cimd", maxConnections: 3 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  await migrateKernel(db.client, { roles: ROLES });

  // The person and their grant on the app, as an administrator would have made them.
  await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ($1, 'idp-live', 'person@fixture.test')`, [SUBJECT]);
  await db.raw(`INSERT INTO kernel.app (id, name, audience) VALUES ('app_01CIMDLIVENOTES', 'notes', $1)`, [APP_AUDIENCE]);
  await db.raw(
    `INSERT INTO kernel.role (id, app_id, name, default_scopes)
     VALUES ('rol_01CIMDLIVENOTES', 'app_01CIMDLIVENOTES', 'notes.user', '{notes:read,notes:write}')`,
  );
  await db.raw(
    `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by)
     VALUES ($1, 'app_01CIMDLIVENOTES', 'rol_01CIMDLIVENOTES', 'operator:live')`,
    [SUBJECT],
  );

  runtime = await db.connect();
  await runtime.query(`SET ROLE ${ROLES.runtime}`);
  peer = await db.connect();
  await peer.query(`SET ROLE ${ROLES.runtime}`);

  host = await startClientHost();
  host.routes.set("/agent.json", (_req, res) => {
    // Never reused, so each request reads the document as it now stands.
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      JSON.stringify({
        client_id: host.url("/agent.json"),
        client_name: clientName,
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    );
  });
  idp = await startAssertionIssuer(host, "/idp", { audience: ISSUER, clientId: host.url("/agent.json"), email: "PERSON@fixture.test", now: LIVE_NOW });
}, 60_000);

afterAll(async () => {
  resetKernelSurfaces();
  resetKernelIdentity();
  await runtime?.query("RESET ROLE").catch(() => undefined);
  await runtime?.release();
  await peer?.query("RESET ROLE").catch(() => undefined);
  await peer?.release();
  await host?.close();
  await db?.close({ dropRoles: Object.values(ROLES) });
});

/** The directory the first-sign-in case asks: the one account holding each address. */
const directoryOwners = new Map<string, AddressOwner>();
/** The directory's name per account, and every account it was asked about. */
const directoryNames = new Map<string, string>();
const namesAsked: string[] = [];
const FIRST_SIGN_IN_GRANT = {
  app: "notes",
  role: "notes.user",
  on: "first_sign_in",
  email_domains: ["fixture.test"],
  decided_in: "docs/adr/0042-notes-for-fixture.md",
  reason: "Everyone at Fixture reads the notes.",
};

/**
 * `now`, when given, is the token leg's clock alone; the other legs read the
 * machine's. `firstSignIn` wires alias lookup, an automatic grant and the
 * runtime's first sign-in as `createKernelRuntime` does.
 */
async function surface(now?: () => Date, options: { firstSignIn?: boolean } = {}) {
  configureFixtureIdentity({ skipConsentWhenApproved: true, ...(options.firstSignIn === true ? { automaticGrants: [FIRST_SIGN_IN_GRANT] } : {}) });
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const client = { query: (text: string, values?: readonly unknown[]) => runtime.query(text, values) };
  const limiter = countingLimiter();
  const signing = await fixtureSigningKey();
  const fetchOptions = { logger: captureLogger(), resolve: async () => [PUBLIC_ADDRESS], ca: host.ca, testDial: () => LOOPBACK };
  const clientMetadata = {
    resolver: createClientMetadataResolver(
      {
        origins: [
          { origin: host.origin, resource: "notes", audience: AGENT_AUDIENCE, scopes: ["notes:read", "notes:write"], identity_assertion: true },
        ],
      },
      { limiter, ...fetchOptions },
    ),
    record: async (outcome: ClientMetadataFetchOutcome) => {
      audited.push(outcome);
    },
  };
  const deps: ProtocolSurfaceDeps = {
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: {
      clients: createClientStore(client),
      servicePrincipals: createServicePrincipalStore(client),
      consents: createConsentStore(client),
      codes: createAuthorizationCodeStore(client),
      refreshTokens: createRefreshTokenStore(client),
      grants: createGrantStore(client),
      clientMetadata,
    },
    token: {
      clients: createClientStore(client),
      servicePrincipals: createServicePrincipalStore(client),
      codes: createAuthorizationCodeStore(client),
      refreshTokens: createRefreshTokenStore(client),
      consents: createConsentStore(client),
      grants: createGrantStore(client),
      users: createKernelUserStore(client),
      activeSigningKey: async () => signing.material,
      clientSecrets: {
        check: async () => {
          throw new Error("a metadata client has no secret");
        },
      },
      issuer: ISSUER,
      ...(now === undefined ? {} : { now }),
      clientMetadata,
      identityAssertion: {
        issuer: idp.issuer,
        keyFor: createIssuerKeys({ issuer: idp.issuer }, { ...fetchOptions, ...(now === undefined ? {} : { now }) }),
        store: createIdentityAssertionStore(client),
        ...(options.firstSignIn === true
          ? {
              aliases: {
                domains: new Set(["fixture.test"]),
                ownersOfAddress: async (address: string) => {
                  const owner = directoryOwners.get(address);
                  return owner === undefined ? [] : [owner];
                },
              },
              firstSignIn: createAssertionFirstSignIn({
                db: runtimeDatabase(db, ROLES.runtime),
                app: "kernel",
                build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
                now: now ?? (() => LIVE_NOW),
                logger: captureLogger(),
              }),
              nameUnnamed: createAssertionNameFill(
                { db: runtimeDatabase(db, ROLES.runtime), logger: captureLogger({ events: KERNEL_LOG_EVENTS }) },
                {
                  provider: "fixture",
                  standing: async () => "enabled",
                  displayNameOf: async (idpSub) => {
                    namesAsked.push(idpSub);
                    return directoryNames.get(idpSub);
                  },
                },
              ),
            }
          : {}),
      },
    },
    stateSecret: STATE_SECRET,
    onConsentRenewed: async () => undefined,
    authorizeLimit: { limiter, trustedProxyHops: 0 },
  };
  return createProtocolSurface(deps);
}

function authorizeQuery(clientId: string, challenge: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "notes:read notes:write",
    state: "st-live",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: AGENT_AUDIENCE,
    ...overrides,
  };
}

function sessionCookie(): string {
  return fixtureSessionCookie(STATE_SECRET, SUBJECT);
}

describe("a metadata-document client through the kernel's surface, as the runtime role", () => {
  it("authorizes, consents, redeems, reuses the approval, and asks again once the document changes", async () => {
    const app = await surface();
    const clientId = host.url("/agent.json");

    const metadata = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(metadata["client_id_metadata_document_supported"]).toBe(true);
    expect(metadata["authorization_response_iss_parameter_supported"]).toBe(true);
    expect(metadata["revocation_endpoint"]).toBe(`${ISSUER}/revoke`);

    // The consent page names the document's client and where it is published.
    const pkce = newPkcePair();
    const query = authorizeQuery(clientId, pkce.challenge);
    const page = await app.request(`/authorize?${new URLSearchParams(query)}`, { headers: { cookie: sessionCookie() } });
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Authorize Live Fixture Agent");
    expect(pageHtml).toContain(new URL(clientId).host);

    // The client's own row, written by the runtime role.
    const { rows: apps } = await db.raw(
      "SELECT id, name, kind, is_agent_client, redirect_uris, client_secret_hash FROM kernel.app WHERE id = $1",
      [clientId],
    );
    expect(apps).toEqual([
      { id: clientId, name: clientId, kind: "metadata", is_agent_client: true, redirect_uris: [REDIRECT], client_secret_hash: null },
    ]);

    const approved = await app.request("/authorize", {
      method: "POST",
      headers: { cookie: sessionCookie(), "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...consentFormFields(pageHtml), decision: "approve" }).toString(),
    });
    expect(approved.status).toBe(200);
    const back = returnedTo(await approved.text());
    expect(back.searchParams.get("iss")).toBe(ISSUER);
    expect(back.searchParams.get("state")).toBe("st-live");
    const code = back.searchParams.get("code");
    expect(code).toBeTruthy();

    const { rows: consents } = await db.raw(
      "SELECT client_id, granted_scopes, client_metadata_fingerprint FROM kernel.consent WHERE subject = $1",
      [SUBJECT],
    );
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({ client_id: clientId, granted_scopes: ["notes:read", "notes:write"] });
    expect(String(consents[0]?.["client_metadata_fingerprint"])).toMatch(/^[0-9a-f]{64}$/);

    const tokens = await app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code: code!,
        code_verifier: pkce.verifier,
        redirect_uri: REDIRECT,
        resource: AGENT_AUDIENCE,
      }).toString(),
    });
    expect(tokens.status).toBe(200);
    const body = (await tokens.json()) as Record<string, unknown>;
    expect(body["scope"]).toBe("notes:read notes:write");
    expect(typeof body["refresh_token"]).toBe("string");

    // The same document: the stored approval covers it, so the code comes straight back.
    const again = await app.request(`/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge))}`, {
      headers: { cookie: sessionCookie() },
    });
    expect(again.status).toBe(302);
    const renewed = new URL(again.headers.get("location") ?? "");
    expect(renewed.searchParams.get("code")).toBeTruthy();
    expect(renewed.searchParams.get("iss")).toBe(ISSUER);

    // A changed document: the consent page again, naming the client as it now reads.
    clientName = "Live Fixture Agent, renamed";
    const changed = await app.request(`/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge))}`, {
      headers: { cookie: sessionCookie() },
    });
    expect(changed.status).toBe(200);
    const changedHtml = await changed.text();
    expect(changedHtml).toContain("Authorize Live Fixture Agent, renamed");
    expect(changedHtml).toContain("This client is asking to act for you.");

    // An error sent back to the client names the issuer too.
    const refused = await app.request(
      `/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge, { response_type: "token" }))}`,
      { headers: { cookie: sessionCookie() } },
    );
    expect(refused.status).toBe(302);
    const error = new URL(refused.headers.get("location") ?? "");
    expect(error.searchParams.get("error")).toBe("unsupported_response_type");
    expect(error.searchParams.get("iss")).toBe(ISSUER);

    expect(audited.length).toBeGreaterThan(0);
    expect(audited.every((outcome) => outcome.result === "fetched" && outcome.clientId === clientId)).toBe(true);
  });
});

describe("an identity assertion through the kernel's surface, as the runtime role", () => {
  const present = async (app: Awaited<ReturnType<typeof surface>>, assertion: string) => {
    const response = await app.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        client_id: host.url("/agent.json"),
        assertion,
        resource: AGENT_AUDIENCE,
      }).toString(),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  // Catches: the person lookup failing on the stored address's case, and a
  // replay accepted because the spend did not reach the shared table.
  it("signs in the person the email names, once per assertion, and records the spent id until expiry", async () => {
    const app = await surface(() => LIVE_NOW);
    const assertion = await idp.sign();
    const first = await present(app, assertion);
    expect(first.status).toBe(200);
    expect(first.body["scope"]).toBe("notes:read notes:write");
    expect("refresh_token" in first.body).toBe(false);
    expect(await present(app, assertion)).toEqual({
      status: 400,
      body: { error: "invalid_grant", error_description: "The assertion has already been used." },
    });
    // The id is stored only as its hash, kept until exp plus the 60 s skew.
    const { rows } = await db.raw(`SELECT issuer, jti_sha256, expires_at FROM kernel.identity_assertion_jti`);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["issuer"]).toBe(idp.issuer);
    expect(String(rows[0]?.["jti_sha256"])).toMatch(/^[0-9a-f]{64}$/);
  });

  // Catches: the first sign-in lost between the grant and the database: a
  // person who never opened the kernel refused, a second user made by the
  // next presentation, or their automatic grant missing from the token.
  // Catches too: the person left nameless, since an assertion carries no name,
  // or the name lookup repeated once the directory's name is stored.
  it("signs in a person who never signed in to the kernel, created once with their automatic grant and the directory's name", async () => {
    directoryOwners.set("newcomer.alias@fixture.test", { idpSub: "idp-live-newcomer", enabled: true, signInAddress: "Newcomer@fixture.test" });
    // The directory's name is kept as a person's name is: a bidi override and doubled space go.
    directoryNames.set("idp-live-newcomer", "Nia\u202E  Newcomer");
    const app = await surface(() => LIVE_NOW, { firstSignIn: true });
    const first = await present(app, await idp.sign({ email: "newcomer.alias@fixture.test", sub: "acct-newcomer" }));
    expect(first.status).toBe(200);
    expect(first.body["scope"]).toBe("notes:read notes:write");
    const users = await db.raw(`SELECT subject, email FROM kernel.kernel_user WHERE idp_sub = 'idp-live-newcomer'`);
    expect(users.rows).toEqual([{ subject: expect.stringMatching(/^usr_/), email: "Newcomer@fixture.test" }]);
    const subject = String(users.rows[0]?.["subject"]);
    const audit = await db.raw(`SELECT envelope->>'surface' AS surface FROM kernel.audit_log WHERE action = 'kernel.automatic_grant' AND envelope->'principal'->>'sub' = $1`, [
      subject,
    ]);
    expect(audit.rows).toEqual([{ surface: "rest" }]);
    expect((await present(app, await idp.sign({ email: "newcomer.alias@fixture.test", sub: "acct-newcomer" }))).status).toBe(200);
    expect((await db.raw(`SELECT count(*)::int AS n FROM kernel.kernel_user WHERE idp_sub = 'idp-live-newcomer'`)).rows).toEqual([{ n: 1 }]);
    expect((await db.raw(`SELECT display_name FROM kernel.kernel_user WHERE idp_sub = 'idp-live-newcomer'`)).rows).toEqual([{ display_name: "Nia Newcomer" }]);
    expect(namesAsked).toEqual(["idp-live-newcomer"]);
  });

  // Catches: two replicas both accepting one assertion presented at once.
  it("lets one of two concurrent presentations win", async () => {
    const store = createIdentityAssertionStore({ query: (text, values) => runtime.query(text, values) });
    const other = createIdentityAssertionStore({ query: (text, values) => peer.query(text, values) });
    const expiresAt = new Date(LIVE_NOW.getTime() + 60_000);
    const outcomes = await Promise.all([store.spend("https://idp.fixture.test", "a".repeat(64), expiresAt), other.spend("https://idp.fixture.test", "a".repeat(64), expiresAt)]);
    expect(outcomes.sort()).toEqual([false, true]);
  });

  // Catches: the link table's rules lost in SQL as the runtime role: an
  // account moving to another person, a second live account per person, a
  // release that frees the old account, or two replicas linking differently.
  it("links an account to one person for good, one live account per person, released by ending their sessions", async () => {
    const query = (text: string, values?: readonly unknown[]) => runtime.query(text, values);
    const store = createIdentityAssertionStore({ query });
    const other = createIdentityAssertionStore({ query: (text, values) => peer.query(text, values) });
    const users = createKernelUserStore({ query });
    const iss = "https://link.fixture.test";
    await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ('usr_01CIMDLIVELINKB', 'idp-live-b', 'b@fixture.test')`);

    const raced = await Promise.all([store.link(iss, "acct-1", SUBJECT), other.link(iss, "acct-1", "usr_01CIMDLIVELINKB")]);
    expect(raced.sort()).toEqual(["linked", "other_person"]);
    const { rows } = await db.raw(`SELECT subject FROM kernel.identity_assertion_link WHERE issuer = $1 AND assertion_sub = 'acct-1'`, [iss]);
    const owner = String(rows[0]?.["subject"]);
    const stranger = owner === SUBJECT ? "usr_01CIMDLIVELINKB" : SUBJECT;

    expect(await store.link(iss, "acct-1", owner)).toBe("linked");
    expect(await store.link(iss, "acct-1", stranger)).toBe("other_person");
    expect(await store.link(iss, "acct-2", owner)).toBe("other_account");
    // Another issuer's account is a separate link.
    expect(await store.link("https://other.fixture.test", "acct-1", owner)).toBe("linked");

    await users.endSessions(owner, LIVE_NOW);
    expect(await store.link(iss, "acct-2", owner)).toBe("linked");
    // The released account stays the owner's alone, and is not live again beside the new one.
    expect(await store.link(iss, "acct-1", stranger)).toBe("other_person");
    expect(await store.link(iss, "acct-1", owner)).toBe("other_account");
    // Released once more, the old account re-links to its own person.
    await users.endSessions(owner, LIVE_NOW);
    expect(await store.link(iss, "acct-1", owner)).toBe("linked");
  });

  // Catches: spent ids never pruned, or pruned while a replica whose clock
  // trails by up to the skew could still accept their assertion.
  it("is pruned by the tick's retention only a skew past its expiry", async () => {
    const store = createIdentityAssertionStore({ query: (text, values) => runtime.query(text, values) });
    const at = LIVE_NOW;
    await store.spend("https://idp.fixture.test", "b".repeat(64), new Date(at.getTime() - 61_000));
    await store.spend("https://idp.fixture.test", "d".repeat(64), new Date(at.getTime() - 30_000));
    await store.spend("https://idp.fixture.test", "c".repeat(64), new Date(at.getTime() + 60_000));
    const report = await createTokenRetention({ query: (text, values) => runtime.query(text, values) })(at);
    expect(report.identityAssertionIds).toBe(1);
    const { rows } = await db.raw(`SELECT jti_sha256 FROM kernel.identity_assertion_jti WHERE jti_sha256 = ANY($1::text[]) ORDER BY jti_sha256`, [
      ["b".repeat(64), "c".repeat(64), "d".repeat(64)],
    ]);
    expect(rows.map((row) => row["jti_sha256"])).toEqual(["c".repeat(64), "d".repeat(64)]);
  });
});

describe("the runtime role's limits on what CIMD writes", () => {
  it("writes no client row for an anonymous GET /authorize", async () => {
    const app = await surface();
    const clientId = host.url("/anonymous.json");
    host.routes.set("/anonymous.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ client_id: clientId, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      );
    });
    const hits = host.hits.length;
    const response = await app.request(`/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge))}`);
    expect(response.headers.get("location")).toBeNull();
    expect(host.hits.length).toBe(hits);
    const { rows } = await db.raw("SELECT id FROM kernel.app WHERE id = $1", [clientId]);
    expect(rows).toEqual([]);
  });

  it("leaves a registered client holding the URL as its id untouched", async () => {
    const app = await surface();
    const clientId = host.url("/squatted.json");
    host.routes.set("/squatted.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ client_id: clientId, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      );
    });
    await db.raw(
      "INSERT INTO kernel.app (id, name, audience, redirect_uris) VALUES ($1, 'squatter', $2, '{https://app.fixture.test/cb}')",
      [clientId, APP_AUDIENCE],
    );
    const before = await db.raw("SELECT * FROM kernel.app WHERE id = $1", [clientId]);
    const response = await app.request(`/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge))}`, {
      headers: { cookie: sessionCookie() },
    });
    // A registered client: its own redirect list decides, and its row is not rewritten.
    expect(response.status).toBe(400);
    // Nor can the runtime role write over it directly.
    const written = await createClientStore({ query: (text, values) => runtime.query(text, values) })
      .upsertMetadataClient({ id: clientId, audience: APP_AUDIENCE, redirectUris: [REDIRECT] })
      .catch((cause: unknown) => cause);
    // The conflict's update is held to metadata rows, so nothing comes back and nothing moves.
    expect(written).toBeUndefined();
    const after = await db.raw("SELECT * FROM kernel.app WHERE id = $1", [clientId]);
    expect(after.rows).toEqual(before.rows);
  });

  it("asks again when the document changes between the consent page and its POST", async () => {
    const app = await surface();
    const clientId = host.url("/swapped.json");
    let name = "Before the swap";
    host.routes.set("/swapped.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(
        JSON.stringify({ client_id: clientId, client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      );
    });
    const page = await app.request(`/authorize?${new URLSearchParams(authorizeQuery(clientId, newPkcePair().challenge))}`, {
      headers: { cookie: sessionCookie() },
    });
    const fields = consentFormFields(await page.text());
    name = "After the swap";
    const posted = await app.request("/authorize", {
      method: "POST",
      headers: { cookie: sessionCookie(), "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, decision: "approve" }).toString(),
    });
    expect(posted.status).toBe(200);
    expect(await posted.text()).toContain("Authorize After the swap");
    const { rows } = await db.raw("SELECT client_id FROM kernel.consent WHERE client_id = $1", [clientId]);
    expect(rows).toEqual([]);
  });
});

describe("the refresh family's revocation, as the runtime role", () => {
  function store(on: () => RuntimePgConnection = () => runtime) {
    return createRefreshTokenStore({ query: (text: string, values?: readonly unknown[]) => on().query(text, values) });
  }
  /** The same store on the second session. */
  const elsewhere = () => store(() => peer);

  /** A token as `rotate` reads it: its id and the token it rotated from. */
  const root = (id: string) => ({ id, rotatedFrom: undefined });
  const child = (id: string, rotatedFrom: string) => ({ id, rotatedFrom });

  function token(id: string, familyId: string, now = new Date()): NewRefreshToken {
    return {
      id,
      familyId,
      tokenHash: `hash_${id}`,
      subject: SUBJECT,
      clientId: "app_01CIMDLIVENOTES",
      grantedScopes: ["notes:read"],
      resource: APP_AUDIENCE,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    };
  }

  async function issued(id: string, familyId: string): Promise<void> {
    await expect(store().insert(token(id, familyId))).resolves.toBe(true);
  }

  async function children(parentId: string): Promise<{ id: string; retired: boolean }[]> {
    const { rows } = await db.raw(
      "SELECT id, retired_at IS NOT NULL AS retired FROM kernel.refresh_token WHERE rotated_from = $1 ORDER BY id",
      [parentId],
    );
    return rows.map((row) => ({ id: String(row["id"]), retired: row["retired"] === true }));
  }

  const OVERLAP = { seconds: 10, successors: 8 };

  it("reports only the call that recorded the revocation", async () => {
    await issued("rft_01LIVEREVOKEONCE", "fam_live_revoke_once");
    await expect(store().revokeFamily("fam_live_revoke_once", "logout", new Date())).resolves.toBe(true);
    await expect(store().revokeFamily("fam_live_revoke_once", "logout", new Date())).resolves.toBe(false);
    const { rows } = await db.raw("SELECT revoked_reason FROM kernel.refresh_token WHERE family_id = $1", [
      "fam_live_revoke_once",
    ]);
    expect(rows).toEqual([{ revoked_reason: "logout" }]);
  });

  it("keeps a rotated token retired through the deprecated unretire, and puts back a bare retire", async () => {
    await issued("rft_01LIVEUNRETIRE", "fam_live_unretire");
    await expect(store().retire("rft_01LIVEUNRETIRE", new Date())).resolves.toBe(true);
    await expect(store().retire("rft_01LIVEUNRETIRE", new Date())).resolves.toBe(false);
    await store().unretire("rft_01LIVEUNRETIRE");
    await expect(store().rotate(root("rft_01LIVEUNRETIRE"), token("rft_01LIVEUNRETIREC", "fam_live_unretire"), new Date()))
      .resolves.toBe("rotated");
    await store().unretire("rft_01LIVEUNRETIRE");
    const { rows } = await db.raw("SELECT retired_at IS NOT NULL AS retired FROM kernel.refresh_token WHERE id = $1", [
      "rft_01LIVEUNRETIRE",
    ]);
    expect(rows).toEqual([{ retired: true }]);
  });

  it("issues no successor into a family whose revocation is recorded, before its rows are stamped", async () => {
    await issued("rft_01LIVEROTREVOKED", "fam_live_rot_revoked");
    // The window between revokeFamily's record and its row stamp.
    await db.raw(
      `INSERT INTO kernel.refresh_family_revocation (family_id, reason, revoked_at) VALUES ($1, 'replayed', now())`,
      ["fam_live_rot_revoked"],
    );
    await expect(store().rotate(root("rft_01LIVEROTREVOKED"), token("rft_01LIVEROTREVOKEDC", "fam_live_rot_revoked"), new Date()))
      .resolves.toBe("revoked");
    expect(await children("rft_01LIVEROTREVOKED")).toEqual([]);
  });

  it("lets one of two concurrent rotations win, and serves the other through the overlap", async () => {
    await issued("rft_01LIVERACE", "fam_live_race");
    const now = new Date();
    const outcomes = await Promise.all([
      store().rotate(root("rft_01LIVERACE"), token("rft_01LIVERACEA", "fam_live_race"), now),
      elsewhere().rotate(root("rft_01LIVERACE"), token("rft_01LIVERACEB", "fam_live_race"), now),
    ]);
    expect([...outcomes].sort()).toEqual(["rotated", "spent"]);
    const loser = outcomes[0] === "spent" ? "rft_01LIVERACEA" : "rft_01LIVERACEB";
    await expect(store().overlap("rft_01LIVERACE", token(loser, "fam_live_race"), now, OVERLAP)).resolves.toBe(true);
    expect(await children("rft_01LIVERACE")).toEqual([
      { id: "rft_01LIVERACEA", retired: false },
      { id: "rft_01LIVERACEB", retired: false },
    ]);
  });

  it("holds the overlap to 8 siblings beyond the first child under concurrent presentations", async () => {
    await issued("rft_01LIVECAP", "fam_live_cap");
    const now = new Date();
    await expect(store().rotate(root("rft_01LIVECAP"), token("rft_01LIVECAPFIRST", "fam_live_cap"), now)).resolves.toBe("rotated");
    // The two sessions race; each sends its presentations in turn, as one connection runs one query at a time.
    const present = async (session: ReturnType<typeof store>, first: number): Promise<boolean[]> => {
      const answers: boolean[] = [];
      for (let n = first; n < 12; n += 2) {
        answers.push(await session.overlap("rft_01LIVECAP", token(`rft_01LIVECAPX${String(n).padStart(2, "0")}`, "fam_live_cap"), now, OVERLAP));
      }
      return answers;
    };
    const served = (await Promise.all([present(store(), 0), present(elsewhere(), 1)])).flat();
    expect(served.filter(Boolean)).toHaveLength(8);
    expect(await children("rft_01LIVECAP")).toHaveLength(9);
  });

  it("serves the overlap only under 10 s after the retire", async () => {
    await issued("rft_01LIVEWINDOW", "fam_live_window");
    const retiredAt = new Date();
    await store().rotate(root("rft_01LIVEWINDOW"), token("rft_01LIVEWINDOWC", "fam_live_window"), retiredAt);
    const at = (ms: number) => new Date(retiredAt.getTime() + ms);
    await expect(store().overlap("rft_01LIVEWINDOW", token("rft_01LIVEWINDOWL", "fam_live_window"), at(10_000), OVERLAP))
      .resolves.toBe(false);
    await expect(store().overlap("rft_01LIVEWINDOW", token("rft_01LIVEWINDOWE", "fam_live_window"), at(9_999), OVERLAP))
      .resolves.toBe(true);
  });

  it("retires the other siblings when one is redeemed, so the parent has no live child left", async () => {
    await issued("rft_01LIVESIB", "fam_live_sib");
    const now = new Date();
    await store().rotate(root("rft_01LIVESIB"), token("rft_01LIVESIBA", "fam_live_sib"), now);
    await expect(store().overlap("rft_01LIVESIB", token("rft_01LIVESIBB", "fam_live_sib"), now, OVERLAP)).resolves.toBe(true);
    await expect(store().rotate(child("rft_01LIVESIBB", "rft_01LIVESIB"), token("rft_01LIVESIBBC", "fam_live_sib"), now)).resolves.toBe("rotated");
    expect(await children("rft_01LIVESIB")).toEqual([
      { id: "rft_01LIVESIBA", retired: true },
      { id: "rft_01LIVESIBB", retired: true },
    ]);
    await expect(store().overlap("rft_01LIVESIB", token("rft_01LIVESIBX", "fam_live_sib"), now, OVERLAP)).resolves.toBe(false);
    // The orphaned sibling has no child at all: it cannot be served either.
    await expect(store().overlap("rft_01LIVESIBA", token("rft_01LIVESIBY", "fam_live_sib"), now, OVERLAP)).resolves.toBe(false);
    // Nor redeemed: its parent's line was redeemed past it.
    await expect(store().rotate(child("rft_01LIVESIBA", "rft_01LIVESIB"), token("rft_01LIVESIBZ", "fam_live_sib"), now))
      .resolves.toBe("spent");
  });

  it("refuses the overlap to another client, an expired parent and a revoked family", async () => {
    const now = new Date();
    await issued("rft_01LIVEOTHERCL", "fam_live_other_client");
    await store().rotate(root("rft_01LIVEOTHERCL"), token("rft_01LIVEOTHERCLC", "fam_live_other_client"), now);
    const foreign = { ...token("rft_01LIVEOTHERCLX", "fam_live_other_client"), clientId: "app_01CIMDLIVEOTHER" };
    await expect(store().overlap("rft_01LIVEOTHERCL", foreign, now, OVERLAP)).resolves.toBe(false);

    // Issued 55 s ago with a 60 s life: retired 4 s from now, expired 6 s from now.
    await expect(store().insert(token("rft_01LIVEEXPIRED", "fam_live_expired", new Date(now.getTime() - 55_000)))).resolves.toBe(true);
    await store().rotate(root("rft_01LIVEEXPIRED"), token("rft_01LIVEEXPIREDC", "fam_live_expired"), new Date(now.getTime() + 4_000));
    await expect(store().overlap("rft_01LIVEEXPIRED", token("rft_01LIVEEXPIREDX", "fam_live_expired"), new Date(now.getTime() + 6_000), OVERLAP))
      .resolves.toBe(false);

    await issued("rft_01LIVEREVFAM", "fam_live_revoked_family");
    await store().rotate(root("rft_01LIVEREVFAM"), token("rft_01LIVEREVFAMC", "fam_live_revoked_family"), now);
    // The window between revokeFamily's record and its row stamp.
    await db.raw(
      `INSERT INTO kernel.refresh_family_revocation (family_id, reason, revoked_at) VALUES ($1, 'replayed', now())`,
      ["fam_live_revoked_family"],
    );
    await expect(store().overlap("rft_01LIVEREVFAM", token("rft_01LIVEREVFAMX", "fam_live_revoked_family"), now, OVERLAP))
      .resolves.toBe(false);
    // The control: each parent's own client inside its window is served.
    await expect(store().overlap("rft_01LIVEOTHERCL", token("rft_01LIVEOTHERCLY", "fam_live_other_client"), now, OVERLAP))
      .resolves.toBe(true);
  });

  it("never leaves two live branches when an overlap races the live child's redemption", async () => {
    const runs = 40;
    for (let run = 0; run < runs; run += 1) {
      const n = String(run).padStart(2, "0");
      const family = `fam_live_branch_${n}`;
      const parent = `rft_01LIVEBRANCH${n}P`;
      const live = `rft_01LIVEBRANCH${n}C`;
      await issued(parent, family);
      const now = new Date();
      await store().rotate(root(parent), token(live, family), now);
      // The parent presented again by one session as its live child is redeemed by another.
      const [, rotated] = await Promise.all([
        store().overlap(parent, token(`rft_01LIVEBRANCH${n}S`, family), now, OVERLAP),
        elsewhere().rotate(child(live, parent), token(`rft_01LIVEBRANCH${n}G`, family), now),
      ]);
      expect(rotated).toBe("rotated");
      const { rows } = await db.raw(
        "SELECT id FROM kernel.refresh_token WHERE family_id = $1 AND retired_at IS NULL AND revoked_at IS NULL",
        [family],
      );
      // One live token: the redeemed child's successor. A sibling the overlap
      // issued first was swept; an overlap that came second was refused.
      expect(rows.map((row) => row["id"])).toEqual([`rft_01LIVEBRANCH${n}G`]);
    }
  });
});

describe("a stored approval under concurrent writes", () => {
  it("keeps both apps' scopes when two approvals land at once, and a changed document replaces them", async () => {
    const clientId = host.url("/concurrent.json");
    await createClientStore({ query: (text, values) => runtime.query(text, values) }).upsertMetadataClient({
      id: clientId,
      audience: APP_AUDIENCE,
      redirectUris: [REDIRECT],
    });
    const at = new Date("2026-11-16T09:00:00.000Z");
    const approval = (scopes: string[], fingerprint = "a".repeat(64)) => ({
      subject: SUBJECT,
      clientId,
      grantedScopes: scopes,
      grantedAt: at,
      clientMetadataFingerprint: fingerprint,
    });
    const mine = createConsentStore({ query: (text, values) => runtime.query(text, values) });
    const theirs = createConsentStore({ query: (text, values) => peer.query(text, values) });

    for (let round = 0; round < 5; round += 1) {
      await db.raw("DELETE FROM kernel.consent WHERE client_id = $1", [clientId]);
      await Promise.all([
        mine.record(approval(["notes:read", "notes:read"]), ["notes:read", "notes:write"]),
        theirs.record(approval(["tasks:read"]), ["tasks:read", "tasks:write"]),
      ]);
      expect([...((await mine.find(SUBJECT, clientId))?.grantedScopes ?? [])].sort()).toEqual(["notes:read", "tasks:read"]);
    }

    await mine.record(approval(["notes:write"]), ["notes:read", "notes:write"]);
    expect((await mine.find(SUBJECT, clientId))?.grantedScopes).toEqual(["tasks:read", "notes:write"]);
    await mine.record(approval(["notes:read"]), []);
    expect((await mine.find(SUBJECT, clientId))?.grantedScopes).toEqual(["tasks:read", "notes:write", "notes:read"]);

    await theirs.record(approval(["tasks:write"], "b".repeat(64)), ["tasks:read", "tasks:write"]);
    expect(await mine.find(SUBJECT, clientId)).toMatchObject({ grantedScopes: ["tasks:write"], clientMetadataFingerprint: "b".repeat(64) });
  });
});

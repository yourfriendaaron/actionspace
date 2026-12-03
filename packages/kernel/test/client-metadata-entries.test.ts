/**
 * One published client reaching several apps (`MCP-21`, `JWT-16`, `JWT-17`):
 * an origin with one allowlist entry per app, chosen by the request's
 * `resource`; an entry's exact `client_ids`; a requested scope set narrowed
 * to the person's grant; loopback redirects matched with the port ignored;
 * and the no-access page for a person with no role on the app.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jwtVerify } from "jose";
import {
  checkClientBeforeSignIn,
  issueAuthorizationCode,
  refusesForNoGrant,
  validateAuthorizationRequest,
} from "../src/protocol/authorize.js";
import type { AuthorizationRequest, AuthorizeDeps } from "../src/protocol/authorize.js";
import { createAssertionReplayGuard } from "../src/protocol/client-assertion.js";
import { ClientMetadataRefused, createClientMetadataResolver } from "../src/protocol/client-metadata.js";
import type { ClientMetadataConfig, ClientMetadataOrigin } from "../src/protocol/client-metadata.js";
import { loopbackRedirectMatches } from "../src/protocol/redirect-uri.js";
import { OAuthError, newPkcePair } from "../src/protocol/oauth.js";
import { authorizationCodeGrant, refreshTokenGrant } from "../src/protocol/token.js";
import type { TokenDeps, TokenRequest } from "../src/protocol/token.js";
import type { ClientRow } from "../src/db/identity/protocol.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { noAccessPage } from "../src/surfaces/no-access-page.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, KERNEL_AUDIENCE, NOTES_APP, NOTES_SCOPES, configureFixtureIdentity } from "./identity-fixture.js";
import {
  LOOPBACK,
  PUBLIC_ADDRESS,
  countingLimiter,
  fixtureSigningKey,
  fixtureSurfacesConfig,
  json,
  memoryStores,
  startClientHost,
} from "./client-metadata-fixture.js";
import type { ClientHost, MemoryStores } from "./client-metadata-fixture.js";

const APPROVING_SESSION = { issuedAt: new Date("2026-01-01T00:00:00.000Z") };
const SUBJECT = "usr_01FIXTUREPERSON";
const STRANGER = "usr_01FIXTURESTRANGER";
const REDIRECT = "http://127.0.0.1:33418/callback";

const TASKS_BASE = "https://tasks.fixture.test";
const TASKS_AGENT = `${TASKS_BASE}/mcp`;
const TASKS_SCOPES = ["tasks:read", "tasks:write"] as const;
const TASKS_APP: KernelAppDefinition = {
  name: "tasks",
  label: "Tasks",
  scopes: TASKS_SCOPES,
  roles: [{ name: "tasks.user", label: "tasks access" }],
};
const MANIFEST = {
  apps: [
    { name: "kernel", base_url: KERNEL_AUDIENCE },
    { name: "notes", base_url: APP_AUDIENCE },
    { name: "tasks", base_url: TASKS_BASE },
  ],
  resources: [KERNEL_AUDIENCE, APP_AUDIENCE, AGENT_AUDIENCE, TASKS_BASE, TASKS_AGENT],
} as unknown as EnvironmentManifest;

function appRow(id: string, name: string, audience: string): ClientRow {
  return {
    id,
    name,
    audience,
    redirectUris: [`${audience}/callback`],
    isAgentClient: false,
    clientSecretHash: undefined,
    clientSecretMac: undefined,
  };
}

let host: ClientHost;
let stores: MemoryStores;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;

/** A minted token's claims, read only once its signature verifies. */
async function claims(token: string) {
  return (await jwtVerify(token, signing.publicKey, { issuer: ISSUER })).payload;
}

function notesEntry(overrides: Partial<ClientMetadataOrigin> = {}): ClientMetadataOrigin {
  return { origin: host.origin, resource: "notes", audience: AGENT_AUDIENCE, scopes: ["notes:read", "notes:write", "notes:owner"], ...overrides };
}

function tasksEntry(overrides: Partial<ClientMetadataOrigin> = {}): ClientMetadataOrigin {
  return { origin: host.origin, resource: "tasks", audience: TASKS_AGENT, scopes: [...TASKS_SCOPES], ...overrides };
}

function resolverFor(config: ClientMetadataConfig) {
  return createClientMetadataResolver(config, {
    limiter: countingLimiter(),
    logger: captureLogger(),
    resolve: async () => [PUBLIC_ADDRESS],
    ca: host.ca,
    testDial: () => LOOPBACK,
  });
}

function authorizeDeps(origins: ClientMetadataOrigin[] = [notesEntry(), tasksEntry()]): AuthorizeDeps {
  return { ...stores, clientMetadata: { resolver: resolverFor({ origins }) } };
}

function tokenDeps(base: AuthorizeDeps): TokenDeps {
  return {
    ...stores,
    activeSigningKey: async () => signing.material,
    clientSecrets: {
      check: async () => {
        throw new Error("no shared secret is checked for a metadata client");
      },
    },
    issuer: ISSUER,
    ...(base.clientMetadata === undefined ? {} : { clientMetadata: base.clientMetadata }),
    assertionReplay: createAssertionReplayGuard(),
  };
}

function documentFor(path: string, redirectUris: string[] = [REDIRECT]): Record<string, unknown> {
  return {
    client_id: host.url(path),
    client_name: "Fixture Agent",
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
  };
}

function request(clientId: string, overrides: Partial<AuthorizationRequest> = {}) {
  const pkce = newPkcePair();
  return {
    pkce,
    request: {
      responseType: "code",
      clientId,
      redirectUri: REDIRECT,
      scope: "notes:read notes:write",
      state: "st-1",
      codeChallenge: pkce.challenge,
      codeChallengeMethod: "S256",
      resource: AGENT_AUDIENCE,
      ...overrides,
    } satisfies AuthorizationRequest,
  };
}

function tokenRequest(fields: Partial<TokenRequest>): TokenRequest {
  return {
    grantType: undefined,
    clientId: undefined,
    clientSecret: undefined,
    code: undefined,
    codeVerifier: undefined,
    redirectUri: undefined,
    refreshToken: undefined,
    scope: undefined,
    resource: undefined,
    subjectToken: undefined,
    subjectTokenType: undefined,
    actSub: undefined,
    ...fields,
  };
}

async function refusedWith(work: Promise<unknown> | (() => unknown)): Promise<OAuthError> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** Authorize and redeem: the token response and the code's request. */
async function signIn(deps: AuthorizeDeps, clientId: string, overrides: Partial<AuthorizationRequest> = {}) {
  const { request: req, pkce } = request(clientId, overrides);
  const resolved = await validateAuthorizationRequest(deps, req, SUBJECT);
  const { code } = await issueAuthorizationCode(deps, req, resolved, APPROVING_SESSION);
  const tokens = await authorizationCodeGrant(
    tokenDeps(deps),
    tokenRequest({
      grantType: "authorization_code",
      clientId,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: req.redirectUri,
      resource: req.resource,
    }),
  );
  return { tokens, resolved };
}

beforeAll(async () => {
  host = await startClientHost();
  signing = await fixtureSigningKey();
});

afterAll(async () => {
  await host.close();
});

beforeEach(() => {
  configureFixtureIdentity({ apps: [NOTES_APP, TASKS_APP], manifest: () => MANIFEST });
  host.routes.clear();
  host.hits.length = 0;
  stores = memoryStores({
    clients: [appRow("app_01FIXTURENOTES", "notes", APP_AUDIENCE), appRow("app_01FIXTURETASKS", "tasks", TASKS_BASE)],
    principals: [],
    scopes: (subject, app) =>
      subject !== SUBJECT ? [] : app === "notes" ? ["notes:read"] : app === "tasks" ? ["tasks:read", "tasks:write"] : [],
    users: [
      { subject: SUBJECT, email: "person@fixture.test" },
      { subject: STRANGER, email: "stranger@fixture.test" },
    ],
  });
});

describe("an origin allowlisted for several apps", () => {
  it("refuses two entries naming the same origin and resource, and client_ids off the origin", () => {
    expect(() => resolverFor({ origins: [notesEntry(), notesEntry({ scopes: ["notes:read"] })] })).toThrow(
      "an origin names the same resource twice",
    );
    expect(() => resolverFor({ origins: [notesEntry({ client_ids: ["https://elsewhere.fixture.test/agent.json"] })] })).toThrow(
      "client_ids must each be on its origin",
    );
    expect(() => resolverFor({ origins: [notesEntry({ client_ids: [] })] })).toThrow("names at least one URL");
    // Catches: a string "false" read as an opt-in to auto-connect.
    expect(() => resolverFor({ origins: [notesEntry({ identity_assertion: "false" as never })] })).toThrow(
      "identity_assertion, when given, is true or false",
    );
  });

  it("mints for the app the resource names, each with that app's ceiling and the person's grant", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");

    const notes = await signIn(deps, clientId);
    expect((await claims(notes.tokens.access_token)).aud).toBe(AGENT_AUDIENCE);
    expect(notes.tokens.scope).toBe("notes:read");

    // The notes approval covers nothing of tasks: a different resource is a different app.
    const { request: tasksReq } = request(clientId, { resource: TASKS_AGENT, scope: "tasks:read tasks:write" });
    const tasksResolved = await validateAuthorizationRequest(deps, tasksReq, SUBJECT);
    expect(tasksResolved.consentCovers).toBe(false);
    expect(tasksResolved.grantedScopes).toEqual(["tasks:read", "tasks:write"]);

    const tasks = await signIn(deps, clientId, { resource: TASKS_AGENT, scope: "tasks:read tasks:write" });
    expect((await claims(tasks.tokens.access_token)).aud).toBe(TASKS_AGENT);
    expect(tasks.tokens.scope).toBe("tasks:read tasks:write");

    // Each family stays bound to its resource.
    const refreshed = await refreshTokenGrant(
      tokenDeps(deps),
      tokenRequest({ grantType: "refresh_token", clientId, refreshToken: notes.tokens.refresh_token, resource: AGENT_AUDIENCE }),
    );
    expect((await claims(refreshed.access_token)).aud).toBe(AGENT_AUDIENCE);
    const crossed = await refusedWith(
      refreshTokenGrant(
        tokenDeps(deps),
        tokenRequest({ grantType: "refresh_token", clientId, refreshToken: tasks.tokens.refresh_token, resource: AGENT_AUDIENCE }),
      ),
    );
    expect(crossed.code).toBe("invalid_target");
    // One document fetch served both apps.
    expect(host.hits.filter((path) => path === "/agent.json")).toHaveLength(1);
  });

  it("keeps an approval for one app when another is approved under the replace storage", async () => {
    configureFixtureIdentity({ apps: [NOTES_APP, TASKS_APP], manifest: () => MANIFEST, consentStorage: "replace" });
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");
    await signIn(deps, clientId);
    await signIn(deps, clientId, { resource: TASKS_AGENT, scope: "tasks:read" });
    expect(stores.consents.rows.get(`${SUBJECT}|${clientId}`)?.grantedScopes).toEqual(["notes:read", "tasks:read"]);
  });

  it("keeps both apps' scopes when the person approves the client for two apps at once", async () => {
    for (const consentStorage of ["accumulate", "replace"] as const) {
      configureFixtureIdentity({ apps: [NOTES_APP, TASKS_APP], manifest: () => MANIFEST, consentStorage });
      stores.consents.rows.clear();
      host.routes.set("/agent.json", json(documentFor("/agent.json")));
      const deps = authorizeDeps();
      const clientId = host.url("/agent.json");
      const notes = request(clientId).request;
      const tasks = request(clientId, { resource: TASKS_AGENT, scope: "tasks:read" }).request;
      const notesResolved = await validateAuthorizationRequest(deps, notes, SUBJECT);
      const tasksResolved = await validateAuthorizationRequest(deps, tasks, SUBJECT);
      await Promise.all([
        issueAuthorizationCode(deps, notes, notesResolved, APPROVING_SESSION),
        issueAuthorizationCode(deps, tasks, tasksResolved, APPROVING_SESSION),
      ]);
      expect([...(stores.consents.rows.get(`${SUBJECT}|${clientId}`)?.grantedScopes ?? [])].sort(), consentStorage).toEqual([
        "notes:read",
        "tasks:read",
      ]);
    }
  });

  it("redeems a code and refreshes with no resource named, for the app the code and the family are bound to", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId, { resource: TASKS_AGENT, scope: "tasks:read" });
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    const base = { grantType: "authorization_code", clientId, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT };
    const tokens = await authorizationCodeGrant(tokenDeps(deps), tokenRequest(base));
    expect(tokens.scope).toBe("tasks:read");
    expect((await claims(tokens.access_token)).aud).toBe(TASKS_AGENT);
    const refreshed = await refreshTokenGrant(
      tokenDeps(deps),
      tokenRequest({ grantType: "refresh_token", clientId, refreshToken: tokens.refresh_token }),
    );
    expect((await claims(refreshed.access_token)).aud).toBe(TASKS_AGENT);
    // A resource named is still held to the binding.
    const crossed = await refusedWith(
      refreshTokenGrant(
        tokenDeps(deps),
        tokenRequest({ grantType: "refresh_token", clientId, refreshToken: refreshed.refresh_token, resource: AGENT_AUDIENCE }),
      ),
    );
    expect(crossed.code).toBe("invalid_target");
    const other = request(clientId, { resource: TASKS_AGENT, scope: "tasks:read" });
    const second = await issueAuthorizationCode(
      deps,
      other.request,
      await validateAuthorizationRequest(deps, other.request, SUBJECT),
      APPROVING_SESSION,
    );
    const wrongApp = await refusedWith(
      authorizationCodeGrant(
        tokenDeps(deps),
        tokenRequest({ ...base, code: second.code, codeVerifier: other.pkce.verifier, resource: AGENT_AUDIENCE }),
      ),
    );
    expect(wrongApp.code).toBe("invalid_target");
  });

  it("with one app, a token request that names no resource behaves as before", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps([notesEntry()]);
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId);
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    const tokens = await authorizationCodeGrant(
      tokenDeps(deps),
      tokenRequest({ grantType: "authorization_code", clientId, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT }),
    );
    expect(tokens.scope).toBe("notes:read");
  });

  it("refuses a resource no entry admitting the client names", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps([notesEntry()]);
    const refused = await refusedWith(
      validateAuthorizationRequest(deps, request(host.url("/agent.json"), { resource: TASKS_AGENT }).request, SUBJECT),
    );
    expect(refused.code).toBe("invalid_target");
  });
});

describe("an entry's exact client_ids", () => {
  it("admits only the named URLs, and fetches no other path on the origin", async () => {
    host.routes.set("/oauth/agent.json", json(documentFor("/oauth/agent.json")));
    host.routes.set("/other.json", json(documentFor("/other.json")));
    const deps = authorizeDeps([
      notesEntry({ client_ids: [host.url("/oauth/agent.json")] }),
      tasksEntry({ client_ids: [host.url("/oauth/agent.json")] }),
    ]);

    const { tokens } = await signIn(deps, host.url("/oauth/agent.json"));
    expect(tokens.scope).toBe("notes:read");

    const other = request(host.url("/other.json")).request;
    await expect(checkClientBeforeSignIn(deps, other)).rejects.toMatchObject({ reason: "not_allowlisted" });
    const refused = await refusedWith(validateAuthorizationRequest(deps, other, SUBJECT));
    expect(refused).toBeInstanceOf(ClientMetadataRefused);
    expect(host.hits).not.toContain("/other.json");
  });

  it("refuses at start an origin whose entries mix exact ids with entries that admit the whole origin", () => {
    expect(() => resolverFor({ origins: [notesEntry({ client_ids: [host.url("/oauth/agent.json")] }), tasksEntry()] })).toThrow(
      "an origin's entries all name client_ids, or none does",
    );
    expect(() => resolverFor({ origins: [notesEntry(), tasksEntry({ client_ids: [host.url("/oauth/agent.json")] })] })).toThrow(
      "an origin's entries all name client_ids, or none does",
    );
  });
});

describe("an entry's scope ceiling", () => {
  it("leaves out a scope the person holds when the entry does not list it", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    // The person holds tasks:read and tasks:write; the entry admits tasks:read alone.
    const deps = authorizeDeps([tasksEntry({ scopes: ["tasks:read"] })]);
    const { tokens, resolved } = await signIn(deps, host.url("/agent.json"), { resource: TASKS_AGENT, scope: "tasks:read tasks:write" });
    expect(resolved.grantedScopes).toEqual(["tasks:read"]);
    expect(tokens.scope).toBe("tasks:read");
    expect((await claims(tokens.access_token))["scopes"]).toEqual(["tasks:read"]);
  });
});

describe("a requested scope set beyond the person's grant", () => {
  it("is narrowed to exactly the person's granted scopes, never refused (JWT-17)", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps([notesEntry()]);
    // Every scope the app lists, as a client reading the app's metadata asks.
    const { tokens, resolved } = await signIn(deps, host.url("/agent.json"), { scope: NOTES_SCOPES.join(" ") });
    expect(resolved.requestedScopes).toEqual([...NOTES_SCOPES]);
    expect(resolved.grantedScopes).toEqual(["notes:read"]);
    expect(tokens.scope).toBe("notes:read");
    expect((await claims(tokens.access_token))["scopes"]).toEqual(["notes:read"]);
  });
});

describe("a loopback redirect for a metadata client", () => {
  it("matches the declared loopback URI with the port ignored (RFC 8252 §7.3)", async () => {
    host.routes.set(
      "/code.json",
      json(documentFor("/code.json", ["http://localhost/callback", "http://127.0.0.1/callback"])),
    );
    const deps = authorizeDeps([notesEntry()]);
    const clientId = host.url("/code.json");
    for (const redirectUri of ["http://localhost:53682/callback", "http://127.0.0.1:61001/callback", "http://localhost/callback"]) {
      const { tokens, resolved } = await signIn(deps, clientId, { redirectUri });
      expect(tokens.scope).toBe("notes:read");
      // Only the URI the document lists, string for string, may skip the consent page.
      expect(resolved.redirectRegistered, redirectUri).toBe(redirectUri === "http://localhost/callback");
    }
    for (const redirectUri of [
      "http://localhost:53682/other",
      "http://localhost.evil.example:53682/callback",
      "https://localhost:53682/callback",
      "http://localhost:53682/callback?x=1",
      "http://[::1]:53682/callback",
    ]) {
      const refused = await refusedWith(validateAuthorizationRequest(deps, request(clientId, { redirectUri }).request, SUBJECT));
      expect(refused.message).toBe("The redirect_uri is not registered for this client.");
    }
  });

  it("never lets localhost stand for 127.0.0.1, and leaves https exact", () => {
    expect(loopbackRedirectMatches("http://localhost/callback", "http://127.0.0.1:5000/callback")).toBe(false);
    expect(loopbackRedirectMatches("http://127.0.0.1:8080/cb", "http://127.0.0.1:9090/cb")).toBe(true);
    expect(loopbackRedirectMatches("https://localhost/cb", "https://localhost:9090/cb")).toBe(false);
    expect(loopbackRedirectMatches("http://localhost/cb", "http://user@localhost:9090/cb")).toBe(false);
  });

  it("is not extended to a registered client, whose redirects stay exact", async () => {
    stores.clients.rows.set("app_01FIXTURENOTES", {
      ...stores.clients.rows.get("app_01FIXTURENOTES")!,
      redirectUris: ["http://localhost/callback"],
    });
    const deps = authorizeDeps([notesEntry()]);
    const refused = await refusedWith(
      validateAuthorizationRequest(
        deps,
        request("app_01FIXTURENOTES", { redirectUri: "http://localhost:53682/callback", resource: APP_AUDIENCE }).request,
        SUBJECT,
      ),
    );
    expect(refused.message).toBe("The redirect_uri is not registered for this client.");
  });
});

describe("a person with no role on the app", () => {
  afterEach(() => resetKernelSurfaces());

  it("gets the no-access page, not a consent, for an agent client", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps([notesEntry()]);
    const resolved = await validateAuthorizationRequest(deps, request(host.url("/agent.json")).request, STRANGER);
    expect(resolved.holdsGrant).toBe(false);
    expect(refusesForNoGrant(resolved)).toBe(true);
    const held = await validateAuthorizationRequest(deps, request(host.url("/agent.json")).request, SUBJECT);
    expect(refusesForNoGrant(held)).toBe(false);
  });

  it("leaves an ordinary client's sign-in to the app's own page", async () => {
    const deps = authorizeDeps([notesEntry()]);
    stores.clients.rows.set("app_01FIXTURENOTES", {
      ...stores.clients.rows.get("app_01FIXTURENOTES")!,
      redirectUris: [REDIRECT],
    });
    const resolved = await validateAuthorizationRequest(
      deps,
      request("app_01FIXTURENOTES", { resource: APP_AUDIENCE, scope: "notes:read" }).request,
      STRANGER,
    );
    expect(resolved.holdsGrant).toBe(false);
    expect(refusesForNoGrant(resolved)).toBe(false);
  });

  it("names the app and who can grant it, with no consent button", () => {
    configureKernelSurfaces(fixtureSurfacesConfig("https://kernel.example"));
    const html = noAccessPage({
      appLabel: "Notes",
      clientName: "Fixture Agent",
      clientHost: "agents.fixture.test",
      granters: [
        { name: "Ada Admin", email: "ada@fixture.test" },
        { name: undefined, email: "ops@fixture.test" },
      ],
    });
    const text = html.replace(/<[^>]*>/g, "");
    expect(html).toContain("<title>No access to Notes</title>");
    expect(text).toContain("You do not have access to Notes");
    expect(text).toContain("Fixture Agent (published at agents.fixture.test) asked to act for you in Notes");
    expect(html).toContain("Ada Admin");
    expect(html).toContain("mailto:ops@fixture.test");
    expect(html).not.toContain("Approve");
    expect(html).not.toContain('name="decision"');
    expect(html).not.toContain('action="/authorize"');
    const nobody = noAccessPage({ appLabel: "Notes", clientName: "Fixture Agent", granters: [] });
    expect(nobody).toContain("administrator");
  });
});

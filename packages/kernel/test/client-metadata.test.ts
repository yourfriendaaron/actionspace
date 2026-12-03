/**
 * Clients known by a Client ID Metadata Document, end to end through the
 * transport-free authorize and token flows, against a local HTTPS host:
 * acceptance from an allowlisted origin, every refusal, consent bound to the
 * document, `iss` on every authorization response, the server metadata, the
 * audited and rate-limited fetch, and pre-registered clients unchanged.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SignJWT, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from "jose";
import type { CryptoKey } from "jose";
import { validateEnvelope } from "../src/db/audit/write.js";
import {
  appendingRedirect,
  checkClientBeforeSignIn,
  codeRedirectUrl,
  errorRedirectUrl,
  issueAuthorizationCode,
  maySkipConsent,
  resolveRegisteredClient,
  validateAuthorizationRequest,
} from "../src/protocol/authorize.js";
import type { AuthorizationRequest, AuthorizeDeps } from "../src/protocol/authorize.js";
import { CLIENT_ASSERTION_TYPE, createAssertionReplayGuard } from "../src/protocol/client-assertion.js";
import {
  CLIENT_METADATA_FETCH_ACTION,
  ClientMetadataRefused,
  ClientMetadataThrottled,
  clientMetadataFetchEnvelope,
  createClientMetadataResolver,
  freshnessSeconds,
} from "../src/protocol/client-metadata.js";
import type { ClientMetadataConfig, ClientMetadataFetchOutcome } from "../src/protocol/client-metadata.js";
import { authorizationServerMetadata } from "../src/protocol/metadata.js";
import { OAuthError, newPkcePair } from "../src/protocol/oauth.js";
import { authorizationCodeGrant, refreshTokenGrant } from "../src/protocol/token.js";
import type { TokenDeps, TokenRequest } from "../src/protocol/token.js";
import type { ClientRow } from "../src/db/identity/protocol.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "./identity-fixture.js";
import {
  LOOPBACK,
  PUBLIC_ADDRESS,
  countingLimiter,
  fixtureSigningKey,
  windowLimiter,
  json,
  memoryStores,
  startClientHost,
} from "./client-metadata-fixture.js";
import type { ClientHost, MemoryStores } from "./client-metadata-fixture.js";

/** The kernel session that approved a code (`issueAuthorizationCode`); no cut-off stands in these stores. */
const APPROVING_SESSION = { issuedAt: new Date("2026-01-01T00:00:00.000Z") };

const SUBJECT = "usr_01FIXTUREPERSON";
const ALLOWED = { resource: "notes", audience: AGENT_AUDIENCE, scopes: ["notes:read", "notes:write"] } as const;
const REDIRECT = "http://127.0.0.1:33418/callback";
const BUILD_STAMP = "abcdef0.0123456789ab.0123456789ab";

let host: ClientHost;
let stores: MemoryStores;
let limiter: ReturnType<typeof countingLimiter>;
let audited: ClientMetadataFetchOutcome[];

const NOTES_APP: ClientRow = {
  id: "app_01FIXTURENOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: ["https://app.fixture.test/callback"],
  isAgentClient: false,
  clientSecretHash: undefined,
  clientSecretMac: undefined,
};


function documentFor(path: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: host.url(path),
    client_name: "Fixture Agent",
    redirect_uris: [REDIRECT],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...overrides,
  };
}

function config(overrides: Partial<ClientMetadataConfig> = {}): ClientMetadataConfig {
  return { origins: [{ origin: host.origin, ...ALLOWED }], ...overrides };
}

function resolverFor(cfg: ClientMetadataConfig = config(), timeoutMs?: number, now?: () => Date) {
  return createClientMetadataResolver(
    { ...cfg, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    {
      limiter,
      logger: captureLogger(),
      resolve: async () => [PUBLIC_ADDRESS],
      ca: host.ca,
      testDial: () => LOOPBACK,
      ...(now === undefined ? {} : { now }),
    },
  );
}

function authorizeDeps(resolver = resolverFor()): AuthorizeDeps {
  return {
    ...stores,
    clientMetadata: {
      resolver,
      record: async (outcome) => {
        audited.push(outcome);
      },
    },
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

let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;

async function tokenDeps(base: AuthorizeDeps): Promise<TokenDeps> {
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

async function refusedWith(work: Promise<unknown>): Promise<OAuthError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

beforeAll(async () => {
  host = await startClientHost();
  signing = await fixtureSigningKey();
});

afterAll(async () => {
  await host.close();
});

beforeEach(() => {
  configureFixtureIdentity();
  host.routes.clear();
  host.hits.length = 0;
  limiter = countingLimiter();
  audited = [];
  stores = memoryStores({
    clients: [NOTES_APP],
    principals: [],
    scopes: (subject, app) => (subject === SUBJECT && app === "notes" ? ["notes:read", "notes:write"] : []),
    users: [{ subject: SUBJECT, email: "person@fixture.test" }],
  });
});

describe("a client_id URL on an allowlisted origin", () => {
  it("completes authorize and token, with consent naming the document's client_name", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId);

    const resolved = await validateAuthorizationRequest(deps, req, SUBJECT);
    expect(resolved.metadata?.clientName).toBe("Fixture Agent");
    expect(resolved.metadata?.host).toBe(new URL(clientId).host);
    // The client's own row: kind metadata, its id and name the URL, no secret.
    expect(resolved.client.id).toBe(clientId);
    expect(stores.clients.rows.get(clientId)).toMatchObject({
      id: clientId,
      name: clientId,
      kind: "metadata",
      isAgentClient: true,
      redirectUris: [REDIRECT],
      clientSecretHash: undefined,
    });
    expect(resolved.grantedScopes).toEqual(["notes:read", "notes:write"]);
    expect(resolved.hasConsent).toBe(false);

    const { code } = await issueAuthorizationCode(deps, req, resolved, APPROVING_SESSION);
    const location = new URL(codeRedirectUrl(req.redirectUri, code, req.state));
    expect(location.searchParams.get("iss")).toBe(ISSUER);

    const tokens = await authorizationCodeGrant(
      await tokenDeps(deps),
      tokenRequest({
        grantType: "authorization_code",
        clientId,
        code,
        codeVerifier: pkce.verifier,
        redirectUri: REDIRECT,
        resource: AGENT_AUDIENCE,
      }),
    );
    expect(tokens.scope).toBe("notes:read notes:write");
    expect(tokens.refresh_token).toBeDefined();

    // The refresh leg authenticates the same way, from the cached document.
    const refreshed = await refreshTokenGrant(
      await tokenDeps(deps),
      tokenRequest({ grantType: "refresh_token", clientId, refreshToken: tokens.refresh_token, resource: AGENT_AUDIENCE }),
    );
    expect(refreshed.scope).toBe("notes:read notes:write");
    expect(host.hits.filter((path) => path === "/agent.json")).toHaveLength(1);
  });

  it("falls back to the URL's host when the document names no client_name", async () => {
    const { client_name: _unused, ...unnamed } = documentFor("/unnamed.json");
    host.routes.set("/unnamed.json", json(unnamed));
    const resolved = await validateAuthorizationRequest(authorizeDeps(), request(host.url("/unnamed.json")).request, SUBJECT);
    expect(resolved.metadata?.clientName).toBe(new URL(host.origin).host);
  });

  it("answers a metadata resolver's own failure as a server error, not invalid_client", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const base = await tokenDeps(authorizeDeps());
    const access = base.clientMetadata!;
    const exploding: TokenDeps = {
      ...base,
      clientMetadata: {
        ...access,
        resolver: {
          ...access.resolver,
          resolve: async () => {
            throw new Error("resolver exploded");
          },
        },
      },
    };
    await expect(
      authorizationCodeGrant(
        exploding,
        tokenRequest({
          grantType: "authorization_code",
          clientId: host.url("/agent.json"),
          code: "c0de",
          codeVerifier: "verifier",
          redirectUri: REDIRECT,
        }),
      ),
    ).rejects.toThrow("resolver exploded");
  });

  it("refuses a token request that presents a secret, or an assertion a `none` document did not name", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId);
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    const base = { grantType: "authorization_code", clientId, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT };
    const withSecret = await refusedWith(authorizationCodeGrant(await tokenDeps(deps), tokenRequest({ ...base, clientSecret: "x" })));
    expect(withSecret.code).toBe("invalid_client");
    const withAssertion = await refusedWith(
      authorizationCodeGrant(await tokenDeps(deps), tokenRequest({ ...base, clientAssertion: "a.b.c", clientAssertionType: CLIENT_ASSERTION_TYPE })),
    );
    expect(withAssertion.code).toBe("invalid_client");
  });
});

describe("refusals", () => {
  async function refusalReason(clientId: string, overrides: Partial<AuthorizationRequest> = {}, deps = authorizeDeps()) {
    const error = await refusedWith(resolveRegisteredClient(deps, request(clientId, overrides).request));
    return error instanceof ClientMetadataRefused ? error.reason : `${error.code}: ${error.message}`;
  }

  it("refuses a client_name carrying a format character that could disguise it", async () => {
    host.routes.set("/hidden.json", json(documentFor("/hidden.json", { client_name: "Fixture\u202eAgent" })));
    expect(await refusalReason(host.url("/hidden.json"))).toBe("malformed_document");
  });

  it("refuses a URL off the allowlist without fetching it", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps(resolverFor(config({ origins: [{ origin: "https://other.fixture.test", ...ALLOWED }] })));
    expect(await refusalReason(host.url("/agent.json"), {}, deps)).toBe("not_allowlisted");
    expect(host.hits).toHaveLength(0);
    expect(audited).toHaveLength(0);
  });

  it("refuses a URL that is not HTTPS without fetching it", async () => {
    expect(await refusalReason(`http://${new URL(host.origin).host}/agent.json`)).toBe("not_https");
    expect(host.hits).toHaveLength(0);
  });

  it("refuses a client_id that is not a canonical metadata URL", async () => {
    for (const id of [
      `${host.origin}/`,
      `${host.origin}/agent.json#frag`,
      `${host.origin}/agent.json?x=1`,
      `${host.origin}/a/../agent.json`.replace("/a/../", "/a/%2e%2e/"),
      `https://user:pw@${new URL(host.origin).host}/agent.json`,
      `HTTPS://${new URL(host.origin).host.toUpperCase()}/agent.json`,
    ]) {
      expect(await refusalReason(id), id).toMatch(/malformed_client_id/);
    }
    expect(host.hits).toHaveLength(0);
  });

  it("refuses a document whose client_id differs from its URL", async () => {
    host.routes.set("/mismatch.json", json(documentFor("/other.json")));
    expect(await refusalReason(host.url("/mismatch.json"))).toBe("client_id_mismatch");
    expect(audited.map((outcome) => [outcome.result, outcome.reason])).toEqual([["refused", "client_id_mismatch"]]);
  });

  it("refuses a redirect_uri the document does not list, as an unredirectable refusal", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const error = await refusedWith(
      resolveRegisteredClient(authorizeDeps(), request(host.url("/agent.json"), { redirectUri: "http://127.0.0.1:9/elsewhere" }).request),
    );
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe("The redirect_uri is not registered for this client.");
  });

  it("refuses a host that resolves to a private, loopback or link-local address", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1", "fe80::1"]) {
      const resolver = createClientMetadataResolver(config(), {
        limiter,
        logger: captureLogger(),
        resolve: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
        ca: host.ca,
        testDial: () => LOOPBACK,
      });
      expect(await refusalReason(host.url("/agent.json"), {}, authorizeDeps(resolver)), address).toBe("special_use_address");
    }
    expect(host.hits).toHaveLength(0);
  });

  it("refuses an HTTP redirect", async () => {
    host.routes.set("/moved.json", (_req, res) => {
      res.writeHead(301, { location: host.url("/agent.json") }).end();
    });
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    expect(await refusalReason(host.url("/moved.json"))).toBe("redirect");
    expect(host.hits).toEqual(["/moved.json"]);
  });

  it("refuses an oversize document", async () => {
    host.routes.set("/big.json", json(documentFor("/big.json", { padding: "x".repeat(6 * 1024) })));
    expect(await refusalReason(host.url("/big.json"))).toBe("oversize");
  });

  it("refuses a slow document", async () => {
    host.routes.set("/slow.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      setTimeout(() => res.end(JSON.stringify(documentFor("/slow.json"))), 1_500).unref();
    });
    expect(await refusalReason(host.url("/slow.json"), {}, authorizeDeps(resolverFor(config(), 200)))).toBe("timeout");
  });

  it("refuses a document naming a shared-secret method, or carrying a secret", async () => {
    host.routes.set("/basic.json", json(documentFor("/basic.json", { token_endpoint_auth_method: "client_secret_basic" })));
    host.routes.set("/secret.json", json(documentFor("/secret.json", { client_secret: "s" })));
    expect(await refusalReason(host.url("/basic.json"))).toBe("auth_method");
    expect(await refusalReason(host.url("/secret.json"))).toBe("auth_method");
  });

  it("holds its redirect URIs to a registered client's rule: HTTPS, or http on a loopback host, bounded", async () => {
    const bad: Record<string, string[]> = {
      "/plain-http.json": ["http://client.fixture.test/callback"],
      "/wildcard.json": ["https://*.fixture.test/callback"],
      "/credentials.json": ["https://user:pw@client.fixture.test/callback"],
      "/custom-scheme.json": ["com.example.app:/callback"],
      "/long.json": [`https://client.fixture.test/${"a".repeat(520)}`],
      "/many.json": Array.from({ length: 11 }, (_, index) => `https://client.fixture.test/cb${index}`),
    };
    for (const [path, uris] of Object.entries(bad)) {
      host.routes.set(path, json(documentFor(path, { redirect_uris: uris })));
      expect(await refusalReason(host.url(path)), path).toBe("malformed_document");
    }
    host.routes.set("/fine.json", json(documentFor("/fine.json", { redirect_uris: [REDIRECT, "http://localhost:8080/cb", "https://client.fixture.test/cb"] })));
    const client = await resolveRegisteredClient(authorizeDeps(), request(host.url("/fine.json")).request);
    expect(client.metadata?.redirectUris).toEqual([REDIRECT, "http://localhost:8080/cb", "https://client.fixture.test/cb"]);
  });

  it("refuses a malformed document and never caches it", async () => {
    host.routes.set("/bad.json", json({ ...documentFor("/bad.json"), redirect_uris: "not-a-list" }));
    expect(await refusalReason(host.url("/bad.json"))).toBe("malformed_document");
    expect(await refusalReason(host.url("/bad.json"))).toBe("malformed_document");
    expect(host.hits).toEqual(["/bad.json", "/bad.json"]);
  });

  it("refuses a client_id longer than a principal id holds, without fetching it", async () => {
    expect(await refusalReason(host.url(`/${"a".repeat(130)}.json`))).toBe("malformed_client_id");
    expect(host.hits).toHaveLength(0);
  });

  it("never writes over a registered client that holds the id", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const clientId = host.url("/agent.json");
    stores.clients.rows.set(clientId, { ...NOTES_APP, id: clientId, name: "squatter", redirectUris: ["https://app.fixture.test/cb"] });
    // A registered row is a registered client: its own redirect list decides, and no document is read.
    expect(await refusalReason(clientId)).toBe("invalid_request: The redirect_uri is not registered for this client.");
    expect(host.hits).toHaveLength(0);
    expect(stores.clients.rows.get(clientId)?.name).toBe("squatter");
  });

  it("refuses a stored metadata row once its origin leaves the allowlist", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const clientId = host.url("/agent.json");
    await resolveRegisteredClient(authorizeDeps(), request(clientId).request);
    expect(stores.clients.rows.get(clientId)?.kind).toBe("metadata");
    expect(await refusalReason(clientId, {}, { ...stores })).toBe("unauthorized_client: Unknown client.");
    const otherOrigin = authorizeDeps(resolverFor(config({ origins: [{ origin: "https://other.fixture.test", ...ALLOWED }] })));
    expect(await refusalReason(clientId, {}, otherOrigin)).toBe("not_allowlisted");
  });
});

describe("before sign-in", () => {
  it("checks a client_id URL's shape and origin only: no fetch, no row", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const checked = await checkClientBeforeSignIn(deps, request(host.url("/agent.json")).request);
    expect(checked.provenRedirectUri).toBeUndefined();
    expect(host.hits).toHaveLength(0);
    expect(stores.clients.rows.has(host.url("/agent.json"))).toBe(false);
    expect(limiter.taken.size).toBe(0);
    const off = await refusedWith(checkClientBeforeSignIn(deps, request("https://other.fixture.test/agent.json").request));
    expect(off instanceof ClientMetadataRefused && off.reason).toBe("not_allowlisted");
    const shape = await refusedWith(checkClientBeforeSignIn(deps, request(`${host.origin}/agent.json?x=1`).request));
    expect(shape instanceof ClientMetadataRefused && shape.reason).toBe("malformed_client_id");
  });

  it("proves a registered client's redirect as before", async () => {
    const deps = authorizeDeps();
    const checked = await checkClientBeforeSignIn(deps, { clientId: NOTES_APP.id, redirectUri: NOTES_APP.redirectUris[0]! });
    expect(checked.provenRedirectUri).toBe(NOTES_APP.redirectUris[0]);
    const unknown = await refusedWith(checkClientBeforeSignIn({ ...stores }, request(host.url("/agent.json")).request));
    expect(unknown.message).toBe("Unknown client.");
  });
});

describe("consent bound to the document", () => {
  it("re-prompts when the document changes, and not before", async () => {
    configureFixtureIdentity({ skipConsentWhenApproved: true });
    let name = "Fixture Agent";
    host.routes.set("/agent.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(documentFor("/agent.json", { client_name: name })));
    });
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");

    const first = request(clientId).request;
    const approved = await validateAuthorizationRequest(deps, first, SUBJECT);
    expect(maySkipConsent(first, approved)).toBe(false);
    await issueAuthorizationCode(deps, first, approved, APPROVING_SESSION);
    const stored = stores.consents.rows.get(`${SUBJECT}|${clientId}`);
    expect(stored?.clientMetadataFingerprint).toBe(approved.metadata?.fingerprint);
    expect(stored?.grantedScopes).toEqual(["notes:read", "notes:write"]);

    const same = request(clientId).request;
    const again = await validateAuthorizationRequest(deps, same, SUBJECT);
    expect(again.hasConsent).toBe(true);
    expect(maySkipConsent(same, again)).toBe(true);

    name = "Fixture Agent, renamed";
    const changed = request(clientId).request;
    const reprompt = await validateAuthorizationRequest(deps, changed, SUBJECT);
    expect(reprompt.metadata?.clientName).toBe("Fixture Agent, renamed");
    expect(reprompt.hasConsent).toBe(false);
    expect(reprompt.consentCovers).toBe(false);
    expect(maySkipConsent(changed, reprompt)).toBe(false);
  });

  it("refuses a refresh after the document changes, before consuming the grant", async () => {
    let name = "Fixture Agent";
    host.routes.set("/changed.json", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(documentFor("/changed.json", { client_name: name })));
    });
    const deps = authorizeDeps();
    const clientId = host.url("/changed.json");
    const { request: req, pkce } = request(clientId);
    const resolved = await validateAuthorizationRequest(deps, req, SUBJECT);
    const { code } = await issueAuthorizationCode(deps, req, resolved, APPROVING_SESSION);
    const tokens = await authorizationCodeGrant(
      await tokenDeps(deps),
      tokenRequest({
        grantType: "authorization_code",
        clientId,
        code,
        codeVerifier: pkce.verifier,
        redirectUri: REDIRECT,
        resource: AGENT_AUDIENCE,
      }),
    );
    expect(tokens.refresh_token).toBeDefined();

    name = "Fixture Agent, renamed";
    const refused = await refusedWith(
      refreshTokenGrant(
        await tokenDeps(deps),
        tokenRequest({ grantType: "refresh_token", clientId, refreshToken: tokens.refresh_token, resource: AGENT_AUDIENCE }),
      ),
    );
    expect(refused.code).toBe("invalid_grant");
    expect(refused.message).toBe("The client's metadata changed; consent is required again.");
  });

  it("keeps each client's approval its own, even on one origin", async () => {
    host.routes.set("/one.json", json(documentFor("/one.json")));
    host.routes.set("/two.json", json(documentFor("/two.json")));
    const deps = authorizeDeps();
    const one = request(host.url("/one.json")).request;
    await issueAuthorizationCode(deps, one, await validateAuthorizationRequest(deps, one, SUBJECT), APPROVING_SESSION);
    const two = await validateAuthorizationRequest(deps, request(host.url("/two.json")).request, SUBJECT);
    expect(two.hasConsent).toBe(false);
    expect(stores.consents.rows.has(`${SUBJECT}|${host.url("/two.json")}`)).toBe(false);
  });
});

describe("what a metadata client may reach", () => {
  it("targets only its origin's audience, within its origin's scopes", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps(
      resolverFor(config({ origins: [{ origin: host.origin, ...ALLOWED, scopes: ["notes:read"] }] })),
    );
    const resolved = await validateAuthorizationRequest(deps, request(host.url("/agent.json")).request, SUBJECT);
    expect(resolved.grantedScopes).toEqual(["notes:read"]);
    const elsewhere = await refusedWith(
      validateAuthorizationRequest(deps, request(host.url("/agent.json"), { resource: APP_AUDIENCE }).request, SUBJECT),
    );
    expect(elsewhere.code).toBe("invalid_target");
  });

  it("mints a token acting for the person, as the client, for its audience", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    const deps = authorizeDeps();
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId);
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    const tokens = await authorizationCodeGrant(
      await tokenDeps(deps),
      tokenRequest({ grantType: "authorization_code", clientId, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT }),
    );
    const { payload: claims } = await jwtVerify(tokens.access_token, signing.publicKey, { issuer: ISSUER });
    expect(claims.sub).toBe(clientId);
    expect(claims.aud).toBe(AGENT_AUDIENCE);
    expect(claims["act"]).toMatchObject({ sub: SUBJECT });
  });

  it("refuses a configuration whose scopes are not its resource's, or whose audience is not listed", () => {
    expect(() => resolverFor(config({ origins: [{ origin: host.origin, ...ALLOWED, scopes: ["kernel:audit.read"] }] }))).toThrow(
      /client metadata configuration/,
    );
    expect(() =>
      resolverFor(config({ origins: [{ origin: host.origin, ...ALLOWED, audience: "https://unlisted.fixture.test" }] })),
    ).toThrow(/client metadata configuration/);
  });
});

describe("private_key_jwt documents", () => {
  let privateKey: CryptoKey;
  let publicJwk: Record<string, unknown>;

  beforeAll(async () => {
    const pair = await generateKeyPair("ES256");
    privateKey = pair.privateKey;
    publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" };
  });

  async function assertion(clientId: string, overrides: { aud?: string | string[]; jti?: string; expSeconds?: number } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(clientId)
      .setSubject(clientId)
      .setAudience(overrides.aud ?? ISSUER)
      .setIssuedAt(now)
      .setExpirationTime(now + (overrides.expSeconds ?? 60))
      .setJti(overrides.jti ?? crypto.randomUUID())
      .sign(privateKey);
    expect(decodeProtectedHeader(jwt).alg).toBe("ES256");
    return jwt;
  }

  async function codeFor(path: string) {
    const deps = authorizeDeps();
    const clientId = host.url(path);
    const { request: req, pkce } = request(clientId);
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    return { deps, clientId, code, pkce };
  }

  it("authenticates with an assertion signed by a key from the document's jwks_uri", async () => {
    host.routes.set(
      "/keyed.json",
      json(documentFor("/keyed.json", {
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_signing_alg: "ES256",
        jwks_uri: host.url("/jwks.json"),
      })),
    );
    host.routes.set("/jwks.json", json({ keys: [publicJwk] }));
    const { deps, clientId, code, pkce } = await codeFor("/keyed.json");
    const tokens = await authorizationCodeGrant(
      await tokenDeps(deps),
      tokenRequest({
        grantType: "authorization_code",
        clientId,
        code,
        codeVerifier: pkce.verifier,
        redirectUri: REDIRECT,
        clientAssertion: await assertion(clientId),
        clientAssertionType: CLIENT_ASSERTION_TYPE,
      }),
    );
    expect(tokens.scope).toBe("notes:read notes:write");
    expect(audited.map((outcome) => outcome.document)).toEqual(["client_metadata", "key_set"]);
  });

  it("refuses a missing, mis-addressed, long-lived or replayed assertion", async () => {
    host.routes.set(
      "/inline.json",
      json(documentFor("/inline.json", {
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_signing_alg: "ES256",
        jwks: { keys: [publicJwk] },
      })),
    );
    const { deps, clientId, code, pkce } = await codeFor("/inline.json");
    const tokenDepsShared = await tokenDeps(deps);
    const base = { grantType: "authorization_code", clientId, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT };
    const cases: Partial<TokenRequest>[] = [
      {},
      { clientAssertion: await assertion(clientId), clientAssertionType: "urn:other" },
      { clientAssertion: await assertion(clientId, { aud: "https://elsewhere.fixture.test" }), clientAssertionType: CLIENT_ASSERTION_TYPE },
      // draft-ietf-oauth-rfc7523bis §4: the issuer as the sole value, never the token endpoint or an array.
      { clientAssertion: await assertion(clientId, { aud: `${ISSUER}/token` }), clientAssertionType: CLIENT_ASSERTION_TYPE },
      { clientAssertion: await assertion(clientId, { aud: [ISSUER] }), clientAssertionType: CLIENT_ASSERTION_TYPE },
      { clientAssertion: await assertion(clientId, { aud: [ISSUER, "https://elsewhere.fixture.test"] }), clientAssertionType: CLIENT_ASSERTION_TYPE },
      { clientAssertion: await assertion(clientId, { expSeconds: 3_600 }), clientAssertionType: CLIENT_ASSERTION_TYPE },
    ];
    for (const extra of cases) {
      const error = await refusedWith(authorizationCodeGrant(tokenDepsShared, tokenRequest({ ...base, ...extra })));
      expect(error.code).toBe("invalid_client");
    }
    const once = await assertion(clientId, { jti: "only-once" });
    await authorizationCodeGrant(tokenDepsShared, tokenRequest({ ...base, clientAssertion: once, clientAssertionType: CLIENT_ASSERTION_TYPE }));
    const replay = await refusedWith(
      refreshTokenGrant(tokenDepsShared, tokenRequest({ grantType: "refresh_token", clientId, refreshToken: "irrelevant", clientAssertion: once, clientAssertionType: CLIENT_ASSERTION_TYPE })),
    );
    expect(replay.code).toBe("invalid_client");
  });

  it("refuses a jwks_uri on another origin", async () => {
    host.routes.set(
      "/foreign.json",
      json(documentFor("/foreign.json", { token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://keys.fixture.test/jwks.json" })),
    );
    const error = await refusedWith(resolveRegisteredClient(authorizeDeps(), request(host.url("/foreign.json")).request));
    expect(error instanceof ClientMetadataRefused && error.reason).toBe("malformed_document");
  });

  it("shares one document fetch between concurrent cache misses", async () => {
    host.routes.set("/shared.json", (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(documentFor("/shared.json")));
      }, 300).unref();
    });
    const record = async (outcome: ClientMetadataFetchOutcome) => {
      audited.push(outcome);
    };
    const resolver = resolverFor();
    const clientId = host.url("/shared.json");
    const both = await Promise.all([resolver.resolve(clientId, record), resolver.resolve(clientId, record)]);
    expect(both[0]).toEqual(both[1]);
    // One fetch, one window spend, one audit row — never one per concurrent caller.
    expect(host.hits.filter((path) => path === "/shared.json")).toHaveLength(1);
    expect(audited.filter((outcome) => outcome.document === "client_metadata")).toHaveLength(1);
  });

  it("shares one key-set fetch between concurrent cache misses", async () => {
    host.routes.set(
      "/keyed.json",
      json(
        documentFor("/keyed.json", {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_signing_alg: "ES256",
          jwks_uri: host.url("/jwks.json"),
        }),
        { "cache-control": "no-store" },
      ),
    );
    host.routes.set("/jwks.json", (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ keys: [publicJwk] }));
      }, 300).unref();
    });
    const record = async (outcome: ClientMetadataFetchOutcome) => {
      audited.push(outcome);
    };
    const resolver = resolverFor();
    const client = await resolver.resolve(host.url("/keyed.json"), record);
    const both = await Promise.all([resolver.keySet(client, record), resolver.keySet(client, record)]);
    expect(both[0]).toEqual(both[1]);
    // One fetch, one window spend, one audit row — never one per concurrent caller.
    expect(host.hits.filter((path) => path === "/jwks.json")).toHaveLength(1);
    expect(audited.filter((outcome) => outcome.document === "key_set")).toHaveLength(1);
  });
});

describe("iss on every authorization response (RFC 9207)", () => {
  it("names the issuer on the code redirect and on every error redirect", () => {
    const code = new URL(codeRedirectUrl("https://app.fixture.test/callback", "c0de", "st"));
    expect(code.searchParams.get("iss")).toBe(ISSUER);
    expect(code.searchParams.get("code")).toBe("c0de");
    for (const error of [
      new OAuthError("access_denied", "The person declined."),
      new OAuthError("invalid_scope", "No scope."),
      new OAuthError("server_error", "Failed."),
    ]) {
      const location = new URL(errorRedirectUrl("https://app.fixture.test/callback?keep=1", error, "st"));
      expect(location.searchParams.get("iss")).toBe(ISSUER);
      expect(location.searchParams.get("error")).toBe(error.code);
      expect(location.searchParams.get("keep")).toBe("1");
    }
  });

  it("takes an explicit issuer byte for byte", () => {
    expect(new URL(codeRedirectUrl("https://a.test/cb", "c", undefined, "https://kernel.example/tenant")).searchParams.get("iss")).toBe(
      "https://kernel.example/tenant",
    );
    expect(appendingRedirect("https://a.test/cb", { iss: undefined })).toBe("https://a.test/cb");
  });
});

describe("server metadata", () => {
  it("always advertises iss in authorization responses, and metadata documents only with an allowlist", () => {
    const closed = authorizationServerMetadata(ISSUER);
    expect(closed.authorization_response_iss_parameter_supported).toBe(true);
    expect("client_id_metadata_document_supported" in closed).toBe(false);
    expect(closed.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic", "client_secret_post"]);
    // RFC 8628: the device route a screen opens, and the grant it polls with.
    expect(closed.device_authorization_endpoint).toBe(`${ISSUER}/device_authorization`);
    expect(closed.grant_types_supported).toEqual([
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:device_code",
    ]);
    // RFC 7009 via RFC 8414 §2: /revoke authenticates as /token does.
    expect(closed.revocation_endpoint).toBe(`${ISSUER}/revoke`);
    expect(closed.revocation_endpoint_auth_methods_supported).toEqual(closed.token_endpoint_auth_methods_supported);

    const empty = authorizationServerMetadata(ISSUER, { origins: [] });
    expect("client_id_metadata_document_supported" in empty).toBe(false);

    const open = authorizationServerMetadata(ISSUER, { origins: [{ origin: "https://client.fixture.test", ...ALLOWED }] });
    expect(open.client_id_metadata_document_supported).toBe(true);
    expect(open.authorization_response_iss_parameter_supported).toBe(true);
    expect(open.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic", "client_secret_post", "none", "private_key_jwt"]);
    expect(open.revocation_endpoint_auth_methods_supported).toEqual(open.token_endpoint_auth_methods_supported);
    expect(open.grant_types_supported).not.toContain("urn:ietf:params:oauth:grant-type:jwt-bearer");

    // A trusted identity-assertion issuer lists the jwt-bearer grant, after the others.
    const autoConnect = authorizationServerMetadata(ISSUER, { origins: [{ origin: "https://client.fixture.test", ...ALLOWED }] }, { identityAssertion: true });
    expect(autoConnect.grant_types_supported).toEqual([
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:device_code",
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    ]);
  });
});

describe("the fetch is audited and limited per origin", () => {
  it("records each fetch, never a cache hit, as a valid audit row", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json"), { "cache-control": "max-age=120" }));
    const deps = authorizeDeps();
    await resolveRegisteredClient(deps, request(host.url("/agent.json")).request);
    await resolveRegisteredClient(deps, request(host.url("/agent.json")).request);
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ result: "fetched", origin: host.origin, clientId: host.url("/agent.json"), document: "client_metadata" });

    const { fingerprint: _fingerprint, ...attempt } = audited[0]!;
    const outcomes: ClientMetadataFetchOutcome[] = [
      audited[0]!,
      { ...attempt, result: "refused", reason: "special_use_address" },
      { ...attempt, result: "refused", reason: "timeout" },
      { ...attempt, result: "throttled", url: `${host.origin}/${"x".repeat(200)}` },
    ];
    const rows = outcomes.map((outcome, index) =>
      clientMetadataFetchEnvelope({
        id: `aud_0${index}`,
        ts: "2026-10-20T12:00:00.000Z",
        app: "kernel",
        build_stamp: BUILD_STAMP,
        requestId: "req_1",
        correlationId: "cor_1",
        outcome,
      }),
    );
    for (const row of rows) expect(() => validateEnvelope(row)).not.toThrow();
    expect(rows.map((row) => [row.action, row.result])).toEqual([
      [CLIENT_METADATA_FETCH_ACTION, "success"],
      [CLIENT_METADATA_FETCH_ACTION, "denied"],
      [CLIENT_METADATA_FETCH_ACTION, "error"],
      [CLIENT_METADATA_FETCH_ACTION, "denied"],
    ]);
    expect(rows[3]?.resource.id).toBe(`${host.origin}/${"x".repeat(200)}`);
  });

  it("takes a per-client window under the origin's ceiling, and refuses a spent one", async () => {
    for (const path of ["/a.json", "/b.json", "/c.json"]) {
      host.routes.set(path, json(documentFor(path), { "cache-control": "no-store" }));
    }
    limiter = windowLimiter();
    const deps = authorizeDeps(resolverFor(config({ clientFetchLimit: "2/minute", fetchLimit: "3/minute" })));
    const a = host.url("/a.json");
    await resolveRegisteredClient(deps, request(a).request);
    await resolveRegisteredClient(deps, request(a).request);
    // The client's own window is spent; its origin's is not touched by the refusal.
    const own = await refusedWith(resolveRegisteredClient(deps, request(a).request));
    expect(own).toBeInstanceOf(ClientMetadataThrottled);
    expect((own as ClientMetadataThrottled).window).toBe("client");
    expect((own as ClientMetadataThrottled).retryAfterSeconds).toBe(42);
    expect(own.code).toBe("temporarily_unavailable");
    // The answer and the audit row name the window that refused.
    expect(own.message).toBe("Too many client metadata fetches for this client; retry later.");
    // Another client on the origin still fetches, until the origin's ceiling.
    await resolveRegisteredClient(deps, request(host.url("/b.json")).request);
    const ceiling = await refusedWith(resolveRegisteredClient(deps, request(host.url("/c.json")).request));
    expect(ceiling).toBeInstanceOf(ClientMetadataThrottled);
    expect((ceiling as ClientMetadataThrottled).window).toBe("origin");
    expect(ceiling.message).toBe("Too many client metadata fetches for this origin; retry later.");
    expect(limiter.taken.get(`kernel.client_metadata_fetch|${host.origin}`)).toBe(4);
    expect(limiter.taken.get(`kernel.client_metadata_fetch_client|${host.origin}|${a}`)).toBe(3);
    expect(host.hits).toEqual(["/a.json", "/a.json", "/b.json"]);
    expect(audited.map((outcome) => outcome.result)).toEqual(["fetched", "fetched", "throttled", "fetched", "throttled"]);
    expect(audited[2]).toMatchObject({ result: "throttled", throttledWindow: "client" });
    expect(audited[4]).toMatchObject({ result: "throttled", throttledWindow: "origin" });
    const throttledRows = [audited[2]!, audited[4]!].map((outcome, index) =>
      clientMetadataFetchEnvelope({
        id: `aud_t${index}`,
        ts: "2026-10-20T12:00:00.000Z",
        app: "kernel",
        build_stamp: BUILD_STAMP,
        requestId: "req_1",
        correlationId: "cor_1",
        outcome,
      }),
    );
    for (const row of throttledRows) expect(() => validateEnvelope(row)).not.toThrow();
    expect(throttledRows.map((row) => row.reason)).toEqual([
      `client_metadata fetch for ${host.origin} refused: the client's window is spent`,
      `client_metadata fetch for ${host.origin} refused: the origin's window is spent`,
    ]);
  });

  it("keys the client's window on the pair (origin, client id), so two clients on one origin hold their own", async () => {
    for (const path of ["/a.json", "/b.json"]) {
      host.routes.set(path, json(documentFor(path), { "cache-control": "no-store" }));
    }
    limiter = windowLimiter();
    const deps = authorizeDeps(resolverFor(config({ clientFetchLimit: "2/minute", fetchLimit: "30/minute" })));
    const a = host.url("/a.json");
    const b = host.url("/b.json");
    await resolveRegisteredClient(deps, request(a).request);
    await resolveRegisteredClient(deps, request(a).request);
    const own = await refusedWith(resolveRegisteredClient(deps, request(a).request));
    expect((own as ClientMetadataThrottled).window).toBe("client");
    // The other client on the same origin still fetches, from a window of its own.
    await resolveRegisteredClient(deps, request(b).request);
    expect(limiter.taken.get(`kernel.client_metadata_fetch_client|${host.origin}|${a}`)).toBe(3);
    expect(limiter.taken.get(`kernel.client_metadata_fetch_client|${host.origin}|${b}`)).toBe(1);
    expect(limiter.taken.get(`kernel.client_metadata_fetch|${host.origin}`)).toBe(3);
    expect(host.hits).toEqual(["/a.json", "/a.json", "/b.json"]);
  });

  /** A code leg and its first tokens for the metadata client at `/agent.json`. */
  async function signedInAgent(deps: AuthorizeDeps) {
    const clientId = host.url("/agent.json");
    const { request: req, pkce } = request(clientId);
    const { code } = await issueAuthorizationCode(deps, req, await validateAuthorizationRequest(deps, req, SUBJECT), APPROVING_SESSION);
    const tokens = await authorizationCodeGrant(
      await tokenDeps(deps),
      tokenRequest({
        grantType: "authorization_code",
        clientId,
        code,
        codeVerifier: pkce.verifier,
        redirectUri: REDIRECT,
        resource: AGENT_AUDIENCE,
      }),
    );
    expect(tokens.refresh_token).toBeDefined();
    return { clientId, refreshToken: tokens.refresh_token! };
  }

  it("revalidates a document it already validated on the client's own window, so a spent origin ceiling never locks it out", async () => {
    const clock = { at: Date.now() };
    host.routes.set("/agent.json", json(documentFor("/agent.json"), { "cache-control": "max-age=60" }));
    for (const path of ["/other.json", "/third.json"]) {
      host.routes.set(path, json(documentFor(path), { "cache-control": "no-store" }));
    }
    limiter = windowLimiter();
    const deps = authorizeDeps(resolverFor(config({ fetchLimit: "2/minute" }), undefined, () => new Date(clock.at)));
    const { clientId, refreshToken } = await signedInAgent(deps);

    // The document is past its freshness, and other URLs on the origin spend its ceiling.
    clock.at += 120_000;
    await resolveRegisteredClient(deps, request(host.url("/other.json")).request);
    const spent = await refusedWith(resolveRegisteredClient(deps, request(host.url("/third.json")).request));
    expect((spent as ClientMetadataThrottled).window).toBe("origin");

    // `/token` reads the document fresh, on the client's own window alone.
    const refreshed = await refreshTokenGrant(
      await tokenDeps(deps),
      tokenRequest({ grantType: "refresh_token", clientId, refreshToken, resource: AGENT_AUDIENCE }),
    );
    expect(refreshed.scope).toBe("notes:read notes:write");
    expect(host.hits.filter((path) => path === "/agent.json")).toHaveLength(2);
    expect(limiter.taken.get(`kernel.client_metadata_fetch|${host.origin}`)).toBe(3);
    expect(limiter.taken.get(`kernel.client_metadata_fetch_client|${host.origin}|${clientId}`)).toBe(2);
    expect(audited.filter((outcome) => outcome.clientId === clientId).map((outcome) => outcome.result)).toEqual([
      "fetched",
      "fetched",
    ]);

    // An unknown URL on the origin still meets the spent ceiling.
    const unknown = await refusedWith(resolveRegisteredClient(deps, request(host.url("/fourth.json")).request));
    expect((unknown as ClientMetadataThrottled).window).toBe("origin");
  });

  it("never answers from a document past its freshness: with the client's window spent, /token and /authorize fail closed", async () => {
    const clock = { at: Date.now() };
    host.routes.set("/agent.json", json(documentFor("/agent.json"), { "cache-control": "max-age=60" }));
    limiter = windowLimiter();
    const deps = authorizeDeps(
      resolverFor(config({ clientFetchLimit: "1/minute" }), undefined, () => new Date(clock.at)),
    );
    const { clientId, refreshToken } = await signedInAgent(deps);

    clock.at += 120_000;
    const refused = await refusedWith(
      refreshTokenGrant(
        await tokenDeps(deps),
        tokenRequest({ grantType: "refresh_token", clientId, refreshToken, resource: AGENT_AUDIENCE }),
      ),
    );
    expect(refused).toBeInstanceOf(ClientMetadataThrottled);
    expect((refused as ClientMetadataThrottled).window).toBe("client");
    expect(refused.code).toBe("temporarily_unavailable");
    const authorize = await refusedWith(resolveRegisteredClient(deps, request(clientId).request));
    expect(authorize).toBeInstanceOf(ClientMetadataThrottled);
    // Nothing was fetched past the first read, and the refusals are the rows.
    expect(host.hits.filter((path) => path === "/agent.json")).toHaveLength(1);
    expect(audited.map((outcome) => outcome.result)).toEqual(["fetched", "throttled", "throttled"]);
  });

  it("bounds reuse by the document's cache headers and the ceiling", () => {
    const limits = { cacheCeilingSeconds: 3_600, defaultCacheSeconds: 300 };
    expect(freshnessSeconds(undefined, limits)).toBe(300);
    expect(freshnessSeconds("max-age=60", limits)).toBe(60);
    expect(freshnessSeconds("public, max-age=86400", limits)).toBe(3_600);
    expect(freshnessSeconds("no-store", limits)).toBe(0);
    expect(freshnessSeconds("no-cache, max-age=60", limits)).toBe(0);
    expect(freshnessSeconds("max-age=bogus", limits)).toBe(0);
  });
});

describe("pre-registered clients and an empty allowlist", () => {
  it("resolves a registered client exactly as before, with no fetch", async () => {
    const deps = authorizeDeps();
    const client = await resolveRegisteredClient(deps, { clientId: NOTES_APP.id, redirectUri: NOTES_APP.redirectUris[0]! });
    expect(client).toEqual(NOTES_APP);
    expect(host.hits).toHaveLength(0);
    expect(limiter.taken.size).toBe(0);
  });

  it("answers a URL client_id as an unknown client when nothing is allowlisted", async () => {
    host.routes.set("/agent.json", json(documentFor("/agent.json")));
    for (const deps of [{ ...stores }, authorizeDeps(resolverFor(config({ origins: [] })))]) {
      const error = await refusedWith(resolveRegisteredClient(deps, request(host.url("/agent.json")).request));
      expect(error.code).toBe("unauthorized_client");
      expect(error.message).toBe("Unknown client.");
    }
    expect(host.hits).toHaveLength(0);
  });

  it("refuses a configuration with an origin that is not an exact https origin", () => {
    for (const origin of ["http://client.fixture.test", "https://client.fixture.test/", "https://client.fixture.test/path", "not a url"]) {
      expect(() => resolverFor(config({ origins: [{ origin, ...ALLOWED }] })), origin).toThrow(/client metadata configuration/);
    }
  });
});

describe("the private_key_jwt replay guard", () => {
  it("never evicts another client's live assertion to admit one client past the cap", () => {
    const guard = createAssertionReplayGuard(2);
    const now = Date.now();
    const later = now + 60_000;
    expect(guard.admit("client-b", "b1", later, now)).toBe(true);
    expect(guard.admit("client-b", "b2", later, now)).toBe(true);
    // At the cap with no entry of its own, a third client is refused rather than evicting b's.
    expect(guard.admit("client-a", "a1", later, now)).toBe(false);
    // B's live assertions are still held, so both replays are refused.
    expect(guard.admit("client-b", "b1", later, now)).toBe(false);
    expect(guard.admit("client-b", "b2", later, now)).toBe(false);
  });
});

describe("an audited fetch's surface (AUD-06b)", () => {
  it("is ui from the authorize path and rest from the token path", async () => {
    host.routes.set("/authorize.json", json(documentFor("/authorize.json")));
    host.routes.set("/token.json", json(documentFor("/token.json")));
    await resolveRegisteredClient(authorizeDeps(), request(host.url("/authorize.json")).request);
    await refusedWith(
      authorizationCodeGrant(
        await tokenDeps(authorizeDeps()),
        tokenRequest({
          grantType: "authorization_code",
          clientId: host.url("/token.json"),
          code: "c0de",
          codeVerifier: "verifier",
          redirectUri: REDIRECT,
        }),
      ),
    );
    expect(audited.map((outcome) => outcome.surface)).toEqual(["ui", "rest"]);
  });
});

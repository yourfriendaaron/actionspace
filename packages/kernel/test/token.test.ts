/**
 * The token endpoint's ordinary-client legs: token exchange bounded by the
 * person's stored consent, the consent an approval widens and never shrinks,
 * refresh rotation's reuse detection with its one overlap window, and the
 * account standing every mint for a person asks the identity provider.
 */
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { AuthorizationRequest, AuthorizeDeps } from "../src/protocol/authorize.js";
import type { ClientRow, ServicePrincipalRow } from "../src/db/identity/protocol.js";
import type { SubjectTokenClaims, TokenDeps, TokenRequest } from "../src/protocol/token.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, NOTES_SCOPES, configureFixtureIdentity } from "./identity-fixture.js";
import { OAuthError, hashClientSecret, newPkcePair } from "../src/protocol/oauth.js";
import {
  authorizationCodeGrant,
  clientCredentialsGrant,
  handleTokenRequest,
  refreshTokenGrant,
  revokeRefreshToken,
  tokenExchangeGrant,
} from "../src/protocol/token.js";
import { issueAuthorizationCode, maySkipConsent, validateAuthorizationRequest } from "../src/protocol/authorize.js";
import { fixtureSigningKey, memoryStores } from "./client-metadata-fixture.js";
import { ACCOUNT_DISABLED_REASON, AccountStandingUnavailable } from "../src/protocol/token.js";
import { ACCOUNT_STANDING_FRESH_MS, ACCOUNT_STANDING_GRACE_MS, createAccountGate } from "../src/identity/account-standing.js";
import type { AccountDirectory, AccountStanding } from "../src/identity/account-standing.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jwtVerify } from "jose";

/** The kernel session that approved a code (`issueAuthorizationCode`); no cut-off stands in these stores. */
const APPROVING_SESSION = { issuedAt: new Date("2026-01-01T00:00:00.000Z") };

const SUBJECT = "usr_01TOKENPERSON";
const REDIRECT = "https://app.fixture.test/callback";
const SECRET = "fixture-secret";

/** An ordinary registered client: no agent grant, its ceiling the closed registry's. */
const ORDINARY: ClientRow = {
  id: "app_01TOKENNOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: [REDIRECT],
  isAgentClient: false,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};

/** A second registered client, for a refresh token in the wrong hands. */
const OTHER: ClientRow = { ...ORDINARY, id: "app_01TOKENOTHER" };

const PRINCIPAL: ServicePrincipalRow = {
  id: "spr_01TOKENWORKER",
  name: "worker",
  scopes: ["notes:read", "notes:owner"],
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
  revokedAt: undefined,
};

// The person's live grant; `notes:owner` is the fixture's human-only scope.
const PERSON_SCOPES = ["notes:read", "notes:write", "notes:owner"];

let stores: ReturnType<typeof memoryStores>;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;

const authorizeDeps = (): AuthorizeDeps => ({ ...stores });

async function tokenDeps(subject: SubjectTokenClaims): Promise<TokenDeps> {
  return {
    ...stores,
    activeSigningKey: async () => signing.material,
    // The secret's own verification is another test's; the exchange's subject
    // is what these tests vary.
    clientSecrets: { check: async () => true },
    issuer: ISSUER,
    verifySubjectToken: async () => subject,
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

function authorizeRequest(scope: string, overrides: Partial<AuthorizationRequest> = {}) {
  const pkce = newPkcePair();
  const request: AuthorizationRequest = {
    responseType: "code",
    clientId: ORDINARY.id,
    redirectUri: REDIRECT,
    scope,
    state: "st-token",
    codeChallenge: pkce.challenge,
    codeChallengeMethod: "S256",
    resource: APP_AUDIENCE,
    ...overrides,
  };
  return { pkce, request };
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

/** One code leg for `scope`, as the consent flow completes it. */
async function codeFor(scope: string, session: { issuedAt: Date } = APPROVING_SESSION) {
  const deps = authorizeDeps();
  const { pkce, request } = authorizeRequest(scope);
  const resolved = await validateAuthorizationRequest(deps, request, SUBJECT);
  const { code } = await issueAuthorizationCode(deps, request, resolved, session);
  return { deps, pkce, request, code };
}

/** The person's stored consent for the ordinary client: exactly `scopes` of the notes app, as a replacing approval leaves it. */
async function storedConsent(scopes: string[] = ["notes:read", "notes:write"]) {
  await stores.consents.record({ subject: SUBJECT, clientId: ORDINARY.id, grantedScopes: scopes, grantedAt: new Date() }, NOTES_SCOPES);
}

beforeEach(async () => {
  configureFixtureIdentity();
  signing = await fixtureSigningKey();
  stores = memoryStores({
    clients: [ORDINARY, OTHER],
    principals: [PRINCIPAL],
    scopes: (subject, app) => (subject === SUBJECT && app === "notes" ? PERSON_SCOPES : []),
    users: [{ subject: SUBJECT, email: "person@fixture.test" }],
  });
});

describe("token exchange with a subject_token", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };

  it("bounds an ordinary client by its stored consent, not an empty row grant", async () => {
    // The consent holds less than the request asks: the delegation gets its
    // intersection, never an empty grant.
    await storedConsent(["notes:read"]);
    const response = await tokenExchangeGrant(await tokenDeps(person), tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      scope: "notes:read notes:write",
      resource: APP_AUDIENCE,
    }));
    // Requested ∩ the person's grant ∩ the consent ∩ the ordinary ceiling.
    expect(response.scope).toBe("notes:read");
    const { payload } = await jwtVerify(response.access_token, signing.publicKey, { issuer: ISSUER });
    expect(payload.sub).toBe(ORDINARY.id);
    expect(payload["act"]).toMatchObject({ sub: SUBJECT, principal_type: "user" });
    expect(payload["scopes"]).toEqual(["notes:read"]);
  });

  it("refuses an app client with no consent from the person", async () => {
    const error = await refusedWith(tokenExchangeGrant(await tokenDeps(person), tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      scope: "notes:read",
      resource: APP_AUDIENCE,
    })));
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("No consent from this user exists for this client.");
  });

  it("keeps a service principal on its own grant, with no consent to resolve", async () => {
    const response = await tokenExchangeGrant(await tokenDeps(person), tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: PRINCIPAL.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      // The principal's scopes hold the human-only one; it is subtracted.
      scope: "notes:read notes:owner",
      resource: APP_AUDIENCE,
    }));
    expect(response.scope).toBe("notes:read");
  });

  it("subtracts a human-only scope the stored consent carries", async () => {
    await storedConsent(["notes:read", "notes:owner"]);
    const response = await tokenExchangeGrant(await tokenDeps(person), tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      scope: "notes:read notes:owner",
      resource: APP_AUDIENCE,
    }));
    expect(response.scope).toBe("notes:read");
  });
});

describe("token exchange under subjectTokenExchange: \"client-grant\"", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };
  const exchange = (fields: Partial<TokenRequest>) =>
    tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      scope: "notes:read notes:write",
      resource: APP_AUDIENCE,
      ...fields,
    });

  beforeEach(() => configureFixtureIdentity({ subjectTokenExchange: "client-grant" }));

  it("bounds an ordinary client's subject_token leg by its own grant, which is empty, not by the consent", async () => {
    await storedConsent(["notes:read", "notes:write"]);
    const response = await tokenExchangeGrant(await tokenDeps(person), exchange({ subjectToken: "an-access-token" }));
    expect(response.scope).toBe("");
    const { payload } = await jwtVerify(response.access_token, signing.publicKey, { issuer: ISSUER });
    expect(payload["act"]).toMatchObject({ sub: SUBJECT, principal_type: "user" });
    expect(payload["scopes"]).toEqual([]);
  });

  it("still refuses an app client's subject_token with no consent from the person", async () => {
    const error = await refusedWith(tokenExchangeGrant(await tokenDeps(person), exchange({ subjectToken: "an-access-token" })));
    expect(error.code).toBe("invalid_grant");
  });

  it("leaves the act_sub leg bounded by the consent", async () => {
    await storedConsent(["notes:read"]);
    const response = await tokenExchangeGrant(await tokenDeps(person), exchange({ actSub: SUBJECT }));
    expect(response.scope).toBe("notes:read");
  });
});

describe("the consent a code issuance records", () => {
  it("widens only: a covered re-authorization for fewer scopes keeps the wider approval", async () => {
    const deps = authorizeDeps();
    const wide = authorizeRequest("notes:read notes:write");
    await issueAuthorizationCode(deps, wide.request, await validateAuthorizationRequest(deps, wide.request, SUBJECT), APPROVING_SESSION);
    expect((await stores.consents.find(SUBJECT, ORDINARY.id))?.grantedScopes).toEqual(["notes:read", "notes:write"]);

    const narrow = authorizeRequest("notes:read");
    await issueAuthorizationCode(deps, narrow.request, await validateAuthorizationRequest(deps, narrow.request, SUBJECT), APPROVING_SESSION);
    const stored = await stores.consents.find(SUBJECT, ORDINARY.id);
    expect(stored?.grantedScopes).toEqual(["notes:read", "notes:write"]);
  });

  /** Approves `wide`, re-authorizes covered for `narrow`, then resolves `wide` again. */
  async function narrowThenWide() {
    const deps = authorizeDeps();
    const wide = authorizeRequest("notes:read notes:write");
    await issueAuthorizationCode(deps, wide.request, await validateAuthorizationRequest(deps, wide.request, SUBJECT), APPROVING_SESSION);
    const narrow = authorizeRequest("notes:read");
    const narrowResolved = await validateAuthorizationRequest(deps, narrow.request, SUBJECT);
    // The narrow request is covered by the first approval: the GET skips the page.
    expect(maySkipConsent(narrow.request, narrowResolved)).toBe(true);
    await issueAuthorizationCode(deps, narrow.request, narrowResolved, APPROVING_SESSION);
    const stored = (await stores.consents.find(SUBJECT, ORDINARY.id))?.grantedScopes;
    const again = authorizeRequest("notes:read notes:write");
    return { stored, request: again.request, resolved: await validateAuthorizationRequest(deps, again.request, SUBJECT) };
  }

  it("under consentStorage: \"replace\", records the approved scopes alone, so a later wider request shows the page", async () => {
    configureFixtureIdentity({ consentStorage: "replace", skipConsentWhenApproved: true });
    const { stored, request, resolved } = await narrowThenWide();
    expect(stored).toEqual(["notes:read"]);
    expect(resolved.consentCovers).toBe(false);
    expect(maySkipConsent(request, resolved)).toBe(false);
  });

  it("under the default \"accumulate\", the kept wider approval lets a later wider request skip the page", async () => {
    configureFixtureIdentity({ skipConsentWhenApproved: true });
    const { stored, request, resolved } = await narrowThenWide();
    expect(stored).toEqual(["notes:read", "notes:write"]);
    expect(maySkipConsent(request, resolved)).toBe(true);
  });
});

describe("a resource spelled with a trailing slash on its empty path", () => {
  // RFC 3986 §6.2.3: `https://app.fixture.test/` is the listed
  // `https://app.fixture.test`, as an MCP client derives it from `/mcp`.
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };
  const SLASHED = `${APP_AUDIENCE}/`;
  const audienceOf = async (token: string) => (await jwtVerify(token, signing.publicKey, { issuer: ISSUER })).payload.aud;

  it("signs in, redeems and refreshes, each token minted for the listed audience", async () => {
    const deps = authorizeDeps();
    const { pkce, request } = authorizeRequest("notes:read", { resource: SLASHED });
    const resolved = await validateAuthorizationRequest(deps, request, SUBJECT);
    const { code } = await issueAuthorizationCode(deps, request, resolved, APPROVING_SESSION);
    const issued = await authorizationCodeGrant(await tokenDeps(person), tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
      resource: SLASHED,
    }));
    expect(await audienceOf(issued.access_token)).toBe(APP_AUDIENCE);
    const refreshed = await refreshTokenGrant(await tokenDeps(person), tokenRequest({
      grantType: "refresh_token",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken: issued.refresh_token!,
      resource: SLASHED,
    }));
    expect(await audienceOf(refreshed.access_token)).toBe(APP_AUDIENCE);
  });

  it("exchanges a subject token for the listed audience", async () => {
    await storedConsent(["notes:read"]);
    const response = await tokenExchangeGrant(await tokenDeps(person), tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      scope: "notes:read",
      resource: SLASHED,
    }));
    expect(await audienceOf(response.access_token)).toBe(APP_AUDIENCE);
  });

  it("still refuses a slash added to a non-empty path, which names another resource", async () => {
    const { request } = authorizeRequest("notes:read", { resource: `${AGENT_AUDIENCE}/` });
    const refused = await refusedWith(validateAuthorizationRequest(authorizeDeps(), request, SUBJECT));
    expect(refused.code).toBe("invalid_target");
  });
});

describe("the scopes a person could be granted, on the code and refresh answers", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };
  /** An agent client whose live grant holds one scope the person has and one human-only scope. */
  const HELPER: ClientRow = { ...ORDINARY, id: "app_01TOKENHELPER", name: "helper", isAgentClient: true };
  const HELPER_GRANT: ServicePrincipalRow = { ...PRINCIPAL, id: HELPER.id, name: "helper", scopes: ["notes:read", "notes:owner"] };
  /** The person's live grant on the notes app, which a test narrows between answers. */
  let granted: string[];
  const setOf = (value: string | undefined) => new Set((value ?? "").split(" ").filter((scope) => scope !== ""));

  beforeEach(() => {
    granted = ["notes:read", "notes:write", "notes:owner"];
    stores = memoryStores({
      clients: [ORDINARY, HELPER],
      principals: [HELPER_GRANT],
      scopes: (subject, app) => (subject === SUBJECT && app === "notes" ? granted : []),
      users: [{ subject: SUBJECT, email: "person@fixture.test" }],
    });
  });

  async function signIn(client: ClientRow, scope: string) {
    const deps = authorizeDeps();
    const { pkce, request } = authorizeRequest(scope, { clientId: client.id });
    const { code } = await issueAuthorizationCode(deps, request, await validateAuthorizationRequest(deps, request, SUBJECT), APPROVING_SESSION);
    return authorizationCodeGrant(await tokenDeps(person), tokenRequest({
      grantType: "authorization_code", clientId: client.id, clientSecret: SECRET, code, codeVerifier: pkce.verifier, redirectUri: REDIRECT, resource: APP_AUDIENCE,
    }));
  }
  const refresh = async (client: ClientRow, refreshToken: string) =>
    refreshTokenGrant(await tokenDeps(person), tokenRequest({ grantType: "refresh_token", clientId: client.id, clientSecret: SECRET, refreshToken, resource: APP_AUDIENCE }));

  it("names every scope the person's roles allow under the client's ceiling, whatever was asked, and follows the roles at each refresh", async () => {
    const issued = await signIn(ORDINARY, "notes:read");
    expect(issued.scope).toBe("notes:read");
    // The person holds `notes:owner` too; the ordinary client's ceiling is `notes:read notes:write`.
    expect(setOf(issued.grantable_scope)).toEqual(new Set(["notes:read", "notes:write"]));
    granted = ["notes:read"];
    const narrowed = await refresh(ORDINARY, issued.refresh_token!);
    expect(setOf(narrowed.grantable_scope)).toEqual(new Set(["notes:read"]));
    granted = ["notes:read", "notes:write"];
    const widened = await refresh(ORDINARY, narrowed.refresh_token!);
    expect(widened.scope).toBe("notes:read");
    expect(setOf(widened.grantable_scope)).toEqual(new Set(["notes:read", "notes:write"]));
  });

  it("never names a scope beyond the client's ceiling: an agent client's grant without its human-only scope", async () => {
    const issued = await signIn(HELPER, "notes:read notes:write notes:owner");
    expect(setOf(issued.grantable_scope)).toEqual(new Set(["notes:read"]));
    const refreshed = await refresh(HELPER, issued.refresh_token!);
    expect(setOf(refreshed.grantable_scope)).toEqual(new Set(["notes:read"]));
  });
});

describe("refresh rotation's reuse detection", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };
  /** The grant's clock, which each test moves on by hand. */
  let clock: Date;
  const later = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  async function exchange(deps: TokenDeps, fields: Partial<TokenRequest>) {
    return refreshTokenGrant(deps, tokenRequest({ grantType: "refresh_token", resource: APP_AUDIENCE, ...fields }));
  }

  /** A family founded by a code, and deps whose clock is `clock`. */
  async function founded(): Promise<{ deps: TokenDeps; first: string }> {
    const { code, pkce } = await codeFor("notes:read notes:write");
    const issued = await authorizationCodeGrant(await tokenDeps(person), tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
      resource: APP_AUDIENCE,
    }));
    clock = new Date();
    return { deps: { ...(await tokenDeps(person)), now: () => clock }, first: issued.refresh_token! };
  }

  async function redeem(deps: TokenDeps, refreshToken: string, clientId = ORDINARY.id): Promise<string> {
    const issued = await exchange(deps, { clientId, clientSecret: SECRET, refreshToken });
    expect(issued.access_token).toBeDefined();
    return issued.refresh_token!;
  }

  /** A refusal that must be a replay: the family is revoked, so its live token is too. */
  async function replayed(deps: TokenDeps, refreshToken: string, live: string, clientId = ORDINARY.id) {
    const replay = await refusedWith(exchange(deps, { clientId, clientSecret: SECRET, refreshToken }));
    expect(replay.code).toBe("invalid_grant");
    expect(replay.message).toBe("The refresh token has already been used.");
    const dead = await refusedWith(exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: live }));
    expect(dead.message).toBe("The refresh token is revoked.");
  }

  const familyLive = () => [...stores.refreshTokens.rows.values()].every((row) => row.revokedAt === undefined);

  it("serves the direct parent again to its own client under 10 s, and the family stays live", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    later(9_999);
    const sibling = await redeem(deps, first);
    expect(new Set([first, second, sibling]).size).toBe(3);
    expect(familyLive()).toBe(true);
    // Either sibling carries the family on.
    await redeem(deps, sibling);
    expect(familyLive()).toBe(true);
  });

  it("revokes the family when the direct parent is presented again at 10 s", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    later(10_000);
    await replayed(deps, first, second);
  });

  it("revokes the family when a grandparent is presented under 10 s", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    const third = await redeem(deps, second);
    later(1_000);
    await replayed(deps, first, third);
  });

  it("revokes the family when another client presents the direct parent under 10 s", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    later(1_000);
    await replayed(deps, first, second, OTHER.id);
  });

  it("serves at most 8 extra successors, and the 9th revokes the family", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    for (let extra = 1; extra <= 8; extra += 1) {
      later(100);
      await redeem(deps, first);
    }
    later(100);
    await replayed(deps, first, second);
  });

  it("revokes the family when a sibling is presented after another sibling was redeemed", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    const sibling = await redeem(deps, first);
    const next = await redeem(deps, sibling);
    later(1_000);
    await replayed(deps, second, next);
  });

  it("resolves two concurrent presentations of one token through the overlap, not a revocation", async () => {
    const { deps, first } = await founded();
    const rotate = stores.refreshTokens.rotate;
    const outcomes: string[] = [];
    stores.refreshTokens.rotate = async (...args) => {
      const outcome = await rotate(...args);
      outcomes.push(outcome);
      return outcome;
    };
    const [a, b] = await Promise.all([redeem(deps, first), redeem(deps, first)]);
    // One won the rotation; the other lost the race and was served by the overlap.
    expect(outcomes.sort()).toEqual(["rotated", "spent"]);
    expect(a).not.toBe(b);
    expect(familyLive()).toBe(true);
    await redeem(deps, b);
    expect(familyLive()).toBe(true);
  });

  /** A retired token under the window that fails a later check: refused as `code`, and the family ends. */
  async function refusedAndRevoked(deps: TokenDeps, retired: string, live: string, code: string, fields: Partial<TokenRequest> = {}) {
    const refused = await refusedWith(exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: retired, ...fields }));
    expect(refused.code).toBe(code);
    const dead = await refusedWith(exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: live }));
    expect(dead.message).toBe("The refresh token is revoked.");
  }

  it("revokes the family when the direct parent under 10 s has expired", async () => {
    const { deps, first } = await founded();
    // The first redemption a second before the 90-day refresh lifetime ends.
    later(90 * 24 * 60 * 60 * 1000 - 1_000);
    const second = await redeem(deps, first);
    later(2_000);
    await refusedAndRevoked(deps, first, second, "invalid_grant");
  });

  it("revokes the family when the direct parent under 10 s names another resource", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    later(1_000);
    await refusedAndRevoked(deps, first, second, "invalid_target", { resource: "https://elsewhere.fixture.test" });
  });

  it("revokes the family when the direct parent under 10 s has no consent behind it", async () => {
    const { deps, first } = await founded();
    const second = await redeem(deps, first);
    stores.consents.rows.clear();
    later(1_000);
    await refusedAndRevoked(deps, first, second, "invalid_grant");
  });

  it("keeps the family when a live token names another resource", async () => {
    const { deps, first } = await founded();
    const refused = await refusedWith(exchange(deps, {
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken: first,
      resource: "https://elsewhere.fixture.test",
    }));
    expect(refused.code).toBe("invalid_target");
    expect(familyLive()).toBe(true);
    await redeem(deps, first);
  });

  // An MCP client authorizes with the resource its server's metadata names (the app's base URL) and refreshes naming
  // its server URL (`/mcp`); every such refresh was refused invalid_target, so its session lost access at expiry.
  it("refreshes a family that names a URI beneath its own resource, minted for the family's audience", async () => {
    const { deps, first } = await founded();
    const issued = await exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: first, resource: `${APP_AUDIENCE}/v1/mcp` });
    expect((await jwtVerify(issued.access_token, signing.publicKey, { issuer: ISSUER })).payload.aud).toBe(APP_AUDIENCE);
    expect(familyLive()).toBe(true);
  });

  it("still refuses another listed audience beneath its resource, another origin or scheme, or a query", async () => {
    const { deps, first } = await founded();
    for (const resource of [AGENT_AUDIENCE, "https://app.fixture.test.elsewhere.test/v1/mcp", `${APP_AUDIENCE}/v1/mcp?x=1`, "http://app.fixture.test/v1/mcp"]) {
      const refused = await refusedWith(exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: first, resource }));
      expect(refused.code).toBe("invalid_target");
    }
    expect(familyLive()).toBe(true);
  });

  it("revokes the family when another client presents a live refresh token", async () => {
    const { deps, first } = await founded();
    const stolen = await refusedWith(exchange(deps, { clientId: OTHER.id, clientSecret: SECRET, refreshToken: first }));
    expect(stolen.code).toBe("invalid_grant");
    expect(stolen.message).toBe("The refresh token was issued to another client.");
    const rows = [...stores.refreshTokens.rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedAt).toBeDefined();
  });

  it("leaves the presented token redeemable when its rotation fails", async () => {
    const { deps, first } = await founded();
    // A transient store failure at the rotation: nothing is spent or issued.
    const rotate = stores.refreshTokens.rotate;
    let failed = false;
    stores.refreshTokens.rotate = async (...args) => {
      if (!failed) {
        failed = true;
        throw new Error("store unavailable");
      }
      return rotate(...args);
    };

    await expect(exchange(deps, { clientId: ORDINARY.id, clientSecret: SECRET, refreshToken: first }))
      .rejects.toThrow("store unavailable");

    // The client's retry, well past the overlap window, redeems rather than replays.
    later(60_000);
    const retried = await redeem(deps, first);
    expect(retried).not.toBe(first);
    expect(familyLive()).toBe(true);
  });
});

describe("the client_credentials grant", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };

  it("mints for a service principal on its own scopes, minus the human-only ones", async () => {
    const response = await clientCredentialsGrant(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: PRINCIPAL.id,
      clientSecret: SECRET,
      scope: "notes:read notes:owner",
      resource: APP_AUDIENCE,
    }));
    expect(response.scope).toBe("notes:read");
    const { payload } = await jwtVerify(response.access_token, signing.publicKey, { issuer: ISSUER });
    expect(payload.sub).toBe(PRINCIPAL.id);
    expect(payload["scopes"]).toEqual(["notes:read"]);
  });

  it("refuses an unknown id and a wrong secret as invalid_client", async () => {
    const unknown = await refusedWith(clientCredentialsGrant(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: "spr_01TOKENNOBODY",
      clientSecret: SECRET,
      resource: APP_AUDIENCE,
    })));
    expect(unknown.code).toBe("invalid_client");

    const wrongSecret = await refusedWith(clientCredentialsGrant(
      { ...await tokenDeps(person), clientSecrets: { check: async () => false } },
      tokenRequest({ grantType: "client_credentials", clientId: PRINCIPAL.id, clientSecret: "not-the-secret", resource: APP_AUDIENCE }),
    ));
    expect(wrongSecret.code).toBe("invalid_client");
    expect(wrongSecret.message).toBe("Client authentication failed.");
  });

  it("refuses a principal with no stored secret hash and a revoked principal", async () => {
    const noHash = { ...PRINCIPAL, id: "spr_01TOKENNOHASH", clientSecretHash: undefined };
    stores.servicePrincipals.findById = async (id) => (id === noHash.id ? noHash : undefined);
    const missing = await refusedWith(clientCredentialsGrant(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: noHash.id,
      clientSecret: SECRET,
      resource: APP_AUDIENCE,
    })));
    expect(missing.code).toBe("invalid_client");

    const revoked = { ...PRINCIPAL, id: "spr_01TOKENREVOKED", revokedAt: new Date(1_000) };
    stores.servicePrincipals.findById = async (id) => (id === revoked.id ? revoked : undefined);
    const refused = await refusedWith(clientCredentialsGrant(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: revoked.id,
      clientSecret: SECRET,
      resource: APP_AUDIENCE,
    })));
    expect(refused.code).toBe("invalid_grant");
    expect(refused.message).toBe("The service principal is revoked.");
  });

  it("refuses an id that is also an ordinary client with no registered ceiling", async () => {
    const unlisted: ClientRow = { ...ORDINARY, id: "app_01TOKENUNLISTED", name: "unlisted" };
    stores.clients.rows.set(unlisted.id, unlisted);
    // A service principal sharing the id: the grant reaches its ceiling check.
    stores.servicePrincipals.findById = async (id) => (id === unlisted.id ? { ...PRINCIPAL, id } : undefined);
    const refused = await refusedWith(clientCredentialsGrant(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: unlisted.id,
      clientSecret: SECRET,
      resource: APP_AUDIENCE,
    })));
    expect(refused.code).toBe("unauthorized_client");
  });
});

describe("handleTokenRequest dispatch", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };

  it("routes client_credentials to the service-principal grant", async () => {
    const response = await handleTokenRequest(await tokenDeps(person), tokenRequest({
      grantType: "client_credentials",
      clientId: PRINCIPAL.id,
      clientSecret: SECRET,
      scope: "notes:read",
      resource: APP_AUDIENCE,
    }));
    expect(response.access_token).toBeDefined();
  });

  it("refuses a grant type the kernel does not serve", async () => {
    const refused = await refusedWith(handleTokenRequest(await tokenDeps(person), tokenRequest({
      grantType: "password",
      clientId: PRINCIPAL.id,
      clientSecret: SECRET,
    })));
    expect(refused.code).toBe("unsupported_grant_type");
  });
});

describe("/revoke's server half of sign-out", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };

  async function familyForRefresh() {
    const { code, pkce } = await codeFor("notes:read");
    const first = await authorizationCodeGrant(await tokenDeps(person), tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
      resource: APP_AUDIENCE,
    }));
    return { deps: await tokenDeps(person), refreshToken: first.refresh_token! };
  }

  it("revokes the family the client holds, and its next refresh is invalid_grant", async () => {
    const { deps, refreshToken } = await familyForRefresh();
    const revoked = await revokeRefreshToken(deps, tokenRequest({
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
    }));
    expect(revoked).toEqual({ subject: SUBJECT, clientId: ORDINARY.id, renewed: false });
    const refused = await refusedWith(refreshTokenGrant(deps, tokenRequest({
      grantType: "refresh_token",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
      resource: APP_AUDIENCE,
    })));
    expect(refused.code).toBe("invalid_grant");
    expect(refused.message).toBe("The refresh token is revoked.");
    // A second revoke of the ended family names no subject, so no second sign-out row.
    await expect(revokeRefreshToken(deps, tokenRequest({
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
    }))).resolves.toBeUndefined();
  });

  it("names no subject for a family a replay already revoked", async () => {
    const { deps, refreshToken } = await familyForRefresh();
    const refresh = (token: string, at: Date) => refreshTokenGrant({ ...deps, now: () => at }, tokenRequest({
      grantType: "refresh_token",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken: token,
      resource: APP_AUDIENCE,
    }));
    const redeemedAt = new Date();
    await refresh(refreshToken, redeemedAt);
    // The replay, past the 10 s overlap, revokes the family (IDN-09).
    expect((await refusedWith(refresh(refreshToken, new Date(redeemedAt.getTime() + 10_000)))).code).toBe("invalid_grant");
    await expect(revokeRefreshToken(deps, tokenRequest({
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
    }))).resolves.toBeUndefined();
  });

  it("leaves the family live for another client, an unknown token, and no token at all", async () => {
    const { deps, refreshToken } = await familyForRefresh();
    // RFC 7009 §2.1: the token is required; an empty one is none.
    for (const missing of [undefined, ""]) {
      const refused = await refusedWith(revokeRefreshToken(deps, tokenRequest({
        clientId: ORDINARY.id,
        clientSecret: SECRET,
        refreshToken: missing,
      })));
      expect(refused.code).toBe("invalid_request");
    }
    await expect(revokeRefreshToken(deps, tokenRequest({
      clientId: OTHER.id,
      clientSecret: SECRET,
      refreshToken,
    }))).resolves.toBeUndefined();
    await expect(revokeRefreshToken(deps, tokenRequest({
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken: "no-such-token",
    }))).resolves.toBeUndefined();
    // Still redeemable: nothing above named a family this client holds.
    const rotated = await refreshTokenGrant(deps, tokenRequest({
      grantType: "refresh_token",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
      resource: APP_AUDIENCE,
    }));
    expect(rotated.refresh_token).toBeDefined();
  });

  it("refuses an unauthenticated client as invalid_client", async () => {
    const refused = await refusedWith(revokeRefreshToken(
      { ...await tokenDeps(person), clientSecrets: { check: async () => false } },
      tokenRequest({ clientId: ORDINARY.id, clientSecret: "not-the-secret", refreshToken: "any" }),
    ));
    expect(refused.code).toBe("invalid_client");
  });
});

describe("a person disabled at the identity provider", () => {
  const person: SubjectTokenClaims = { sub: SUBJECT, principalType: "user" };
  let clock: Date;
  let standing: AccountStanding | "down";
  let asks: number;

  const directory: AccountDirectory = {
    provider: "fixture",
    standing: async () => {
      asks += 1;
      if (standing === "down") throw new Error("the provider is down");
      return standing;
    },
  };

  beforeEach(() => {
    clock = new Date("2026-03-02T09:00:00Z");
    standing = "enabled";
    asks = 0;
  });

  async function gatedDeps(): Promise<TokenDeps> {
    return {
      ...(await tokenDeps(person)),
      now: () => clock,
      accounts: createAccountGate(directory, captureLogger(), { now: () => clock.getTime() }),
    };
  }

  async function family(deps: TokenDeps): Promise<string> {
    const { code, pkce } = await codeFor("notes:read notes:write");
    const issued = await authorizationCodeGrant(deps, tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
      resource: APP_AUDIENCE,
    }));
    return issued.refresh_token!;
  }

  const refresh = (deps: TokenDeps, refreshToken: string) =>
    refreshTokenGrant(deps, tokenRequest({
      grantType: "refresh_token",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      refreshToken,
      resource: APP_AUDIENCE,
    }));

  const rows = () => [...stores.refreshTokens.rows.values()];

  it("refuses the next refresh invalid_grant and ends every family the person holds", async () => {
    const deps = await gatedDeps();
    const first = await family(deps);
    const second = await family(deps);
    standing = "disabled";
    clock = new Date(clock.getTime() + ACCOUNT_STANDING_FRESH_MS);
    const error = await refusedWith(refresh(deps, first));
    expect(error.code).toBe("invalid_grant");
    expect(rows().every((row) => row.revokedAt !== undefined && row.revokedReason === ACCOUNT_DISABLED_REASON)).toBe(true);
    // The person's other session is already over, with no refresh of its own.
    expect((await refusedWith(refresh(deps, second))).message).toBe("The refresh token is revoked.");
  });

  it("refuses a deleted account the same way", async () => {
    const deps = await gatedDeps();
    const token = await family(deps);
    standing = "absent";
    clock = new Date(clock.getTime() + ACCOUNT_STANDING_FRESH_MS);
    expect((await refusedWith(refresh(deps, token))).code).toBe("invalid_grant");
    expect(rows().every((row) => row.revokedReason === ACCOUNT_DISABLED_REASON)).toBe(true);
  });

  it("refreshes an enabled person, asking the provider at most once in the fresh window", async () => {
    const deps = await gatedDeps();
    const token = await family(deps);
    const next = await refresh(deps, token);
    expect(next.refresh_token).toBeDefined();
    expect(asks).toBe(1);
    clock = new Date(clock.getTime() + ACCOUNT_STANDING_FRESH_MS);
    await refresh(deps, next.refresh_token!);
    expect(asks).toBe(2);
  });

  it("refuses the code for a disabled person, though their kernel session still stands", async () => {
    const deps = await gatedDeps();
    standing = "disabled";
    const { code, pkce } = await codeFor("notes:read");
    const error = await refusedWith(authorizationCodeGrant(deps, tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
      resource: APP_AUDIENCE,
    })));
    expect(error.code).toBe("invalid_grant");
  });

  it("leaves the code redeemable when the provider gives no answer, so the retry Retry-After asks for mints", async () => {
    const deps = { ...(await gatedDeps()), accounts: createAccountGate(directory, captureLogger(), { now: () => clock.getTime(), graceMs: 0, freshMs: 0 }) };
    standing = "down";
    const { code, pkce } = await codeFor("notes:read");
    const redeem = () =>
      authorizationCodeGrant(deps, tokenRequest({
        grantType: "authorization_code",
        clientId: ORDINARY.id,
        clientSecret: SECRET,
        code,
        codeVerifier: pkce.verifier,
        redirectUri: REDIRECT,
        resource: APP_AUDIENCE,
      }));
    expect((await refusedWith(redeem())).code).toBe("temporarily_unavailable");
    standing = "enabled";
    expect((await redeem()).access_token).toBeDefined();
  });

  it("refuses a consent-founded delegation for a disabled person", async () => {
    await storedConsent(["notes:read"]);
    const deps = await gatedDeps();
    standing = "disabled";
    const error = await refusedWith(tokenExchangeGrant(deps, tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      actSub: SUBJECT,
      scope: "notes:read",
      resource: APP_AUDIENCE,
    })));
    expect(error.code).toBe("invalid_grant");
  });

  it("mints through an outage inside the grace, then answers 503 and ends nothing", async () => {
    const deps = await gatedDeps();
    const token = await family(deps);
    standing = "down";
    clock = new Date(clock.getTime() + ACCOUNT_STANDING_FRESH_MS);
    const inside = await refresh(deps, token);
    expect(inside.refresh_token).toBeDefined();
    clock = new Date(clock.getTime() + ACCOUNT_STANDING_GRACE_MS);
    const error = await refusedWith(refresh(deps, inside.refresh_token!));
    expect(error).toBeInstanceOf(AccountStandingUnavailable);
    expect(error.code).toBe("temporarily_unavailable");
    expect(rows().every((row) => row.revokedAt === undefined)).toBe(true);
    // The provider answers again: the same token redeems.
    standing = "enabled";
    expect((await refresh(deps, inside.refresh_token!)).refresh_token).toBeDefined();
  });

  it("keeps the family when the overlap's retired parent meets an outage", async () => {
    // No fresh window and no grace, so the outage reaches the retired parent at once.
    const deps = { ...(await gatedDeps()), accounts: createAccountGate(directory, captureLogger(), { now: () => clock.getTime(), graceMs: 0, freshMs: 0 }) };
    const token = await family(deps);
    await refresh(deps, token);
    standing = "down";
    const error = await refusedWith(refresh(deps, token));
    expect(error.code).toBe("temporarily_unavailable");
    expect(rows().every((row) => row.revokedAt === undefined)).toBe(true);
  });
});

describe("a person whose sessions were ended", () => {
  // Codes take their issue time from the clock; pin it so the cut-off sits a known distance away.
  const CODE_ISSUED = new Date("2026-03-02T09:00:00Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(CODE_ISSUED);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The person's stores with a session cut-off at `cutOff`. */
  function endedAt(deps: TokenDeps, cutOff: Date): TokenDeps {
    return {
      ...deps,
      users: {
        ...deps.users,
        findBySubject: async (subject: string) => {
          const user = await deps.users.findBySubject(subject);
          return user === undefined ? undefined : { ...user, sessionsEndedAt: cutOff };
        },
      },
    };
  }

  const redeem = (deps: TokenDeps, code: string, verifier: string) =>
    authorizationCodeGrant(deps, tokenRequest({
      grantType: "authorization_code",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      code,
      codeVerifier: verifier,
      redirectUri: REDIRECT,
      resource: APP_AUDIENCE,
    }));

  it("refuses a code issued at or before the cut-off invalid_grant, and consumes it", async () => {
    const { code, pkce } = await codeFor("notes:read");
    const deps = await tokenDeps({ sub: SUBJECT, principalType: "user" });
    const error = await refusedWith(redeem(endedAt(deps, new Date(CODE_ISSUED.getTime() + 60_000)), code, pkce.verifier));
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("The authorization code is not valid.");
    // Consumed: the same code is a replay even with no cut-off.
    expect((await refusedWith(redeem(deps, code, pkce.verifier))).message).toBe("The authorization code has already been redeemed.");
  });

  it("refuses a code stamped after the cut-off when the session that approved it was issued at or before it", async () => {
    const { code, pkce } = await codeFor("notes:read", { issuedAt: new Date(CODE_ISSUED.getTime() - 120_000) });
    const deps = await tokenDeps({ sub: SUBJECT, principalType: "user" });
    const error = await refusedWith(redeem(endedAt(deps, new Date(CODE_ISSUED.getTime() - 60_000)), code, pkce.verifier));
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("The authorization code is not valid.");
  });

  it("redeems a code issued after the cut-off", async () => {
    const { code, pkce } = await codeFor("notes:read", { issuedAt: CODE_ISSUED });
    const deps = await tokenDeps({ sub: SUBJECT, principalType: "user" });
    const issued = await redeem(endedAt(deps, new Date(CODE_ISSUED.getTime() - 60_000)), code, pkce.verifier);
    expect(issued.access_token).toBeDefined();
  });

  it("refuses a subject token issued at or before the cut-off, and exchanges one issued after it", async () => {
    await storedConsent(["notes:read"]);
    const cutOff = new Date("2026-03-02T09:00:00Z");
    const exchange = async (issuedAt: Date) =>
      tokenExchangeGrant(endedAt(await tokenDeps({ sub: SUBJECT, principalType: "user", issuedAt }), cutOff), tokenRequest({
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        clientId: ORDINARY.id,
        clientSecret: SECRET,
        subjectToken: "an-access-token",
        scope: "notes:read",
        resource: APP_AUDIENCE,
      }));
    const error = await refusedWith(exchange(cutOff));
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("The subject token is no longer valid.");
    expect((await exchange(new Date(cutOff.getTime() + 1000))).scope).toBe("notes:read");
  });

  it("refuses a subject token whose verifier gave no issue time once a cut-off stands, and exchanges it with none", async () => {
    await storedConsent(["notes:read"]);
    const request = tokenRequest({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      clientId: ORDINARY.id,
      clientSecret: SECRET,
      subjectToken: "an-access-token",
      scope: "notes:read",
      resource: APP_AUDIENCE,
    });
    const deps = await tokenDeps({ sub: SUBJECT, principalType: "user" });
    const error = await refusedWith(tokenExchangeGrant(endedAt(deps, new Date(CODE_ISSUED.getTime() - 60_000)), request));
    expect(error.code).toBe("invalid_grant");
    expect((await tokenExchangeGrant(deps, request)).scope).toBe("notes:read");
  });

  it("ends the family a redemption founded when the cut-off lands between its check and its insert", async () => {
    const { code, pkce } = await codeFor("notes:read");
    const deps = await tokenDeps({ sub: SUBJECT, principalType: "user" });
    // The administrator's unit commits once the redemption has passed its check: from the family's insert on,
    // the person reads as ended.
    let inserted = false;
    const raced: TokenDeps = {
      ...deps,
      refreshTokens: {
        ...deps.refreshTokens,
        insert: async (row) => {
          const stood = await deps.refreshTokens.insert(row);
          inserted = true;
          return stood;
        },
      },
      users: {
        ...deps.users,
        findBySubject: async (subject: string) => {
          const user = await deps.users.findBySubject(subject);
          return user === undefined || !inserted ? user : { ...user, sessionsEndedAt: new Date(CODE_ISSUED.getTime() + 60_000) };
        },
      },
    };
    const error = await refusedWith(redeem(raced, code, pkce.verifier));
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("The authorization code is not valid.");
    const rows = [...stores.refreshTokens.rows.values()];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.revokedAt !== undefined)).toBe(true);
  });
});

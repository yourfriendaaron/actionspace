/**
 * A machine principal's lifecycle and grant (`IDN-11`), offline over the
 * in-memory protocol stores:
 *
 * - a suspended principal is refused at every mint path, each leg by its own
 *   check, and mints again once resumed; a revoked one is never resumed;
 * - suspend ends the client's refresh families and keeps its first instant;
 * - a refresh mints the family's approval ∩ the person's stored consent ∩ the
 *   live grant, so a narrowed consent narrows it and a widened grant mints
 *   nothing new until the person approves it again;
 * - the committed lists are checked at composition, applied in place with one
 *   audit row per change carrying both lists, never to a revoked principal;
 * - the coverage report names each agent tool a client's grant does not reach.
 */

import { Conflict, NotFound, Registry } from "@yourfriendaaron/capability";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuditRow } from "../src/db/audit/chain.js";
import type { AuditStore } from "../src/db/audit/write.js";
import { validateEnvelope } from "../src/db/audit/write.js";
import type { ClientRow, ServicePrincipalRow } from "../src/db/identity/protocol.js";
import type { MachineGrantPrincipal, MachineGrantStore } from "../src/db/identity/machine-grants.js";
import { reconcileMachineGrants } from "../src/domain/machine-grants.js";
import { declarePrincipalCapabilities } from "../src/capabilities/principals/principals.js";
import { resumeServicePrincipal, suspendAgentClients, suspendServicePrincipal } from "../src/domain/principals.js";
import { MACHINE_GRANT_LIST_MAX_CHARS, MACHINE_GRANT_LIST_MAX_NAMES, machineGrantEnvelope } from "../src/domain/audit.js";
import { grantCoverage } from "../src/identity/coverage.js";
import { KernelConfigError, kernelIdentity } from "../src/identity/policy.js";
import type { MachineGrantDefinition } from "../src/identity/policy.js";
import type { AuthorizationRequest, AuthorizeDeps } from "../src/protocol/authorize.js";
import { issueAuthorizationCode, maySkipConsent, validateAuthorizationRequest } from "../src/protocol/authorize.js";
import { OAuthError, hashClientSecret, newPkcePair } from "../src/protocol/oauth.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import type { TokenDeps, TokenRequest } from "../src/protocol/token.js";
import {
  authorizationCodeGrant,
  clientCredentialsGrant,
  refreshTokenGrant,
  tokenExchangeGrant,
} from "../src/protocol/token.js";
import { fixtureSigningKey, memoryStores } from "./client-metadata-fixture.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, NOTES_APP, NOTES_SCOPES, configureFixtureIdentity } from "./identity-fixture.js";

/** The kernel session that approved a code (`issueAuthorizationCode`); no cut-off stands in these stores. */
const APPROVING_SESSION = { issuedAt: new Date("2026-01-01T00:00:00.000Z") };

const PERSON = "usr_01MACHINEPERSON";
const REDIRECT = "https://app.fixture.test/callback";
const AGENT_REDIRECT = "https://agent.fixture.test/callback";
const SECRET = "fixture-secret";

const ORDINARY: ClientRow = {
  id: "app_01MACHINENOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: [REDIRECT],
  isAgentClient: false,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};

/** The fixture's approved connector, registered: its grant is the principal with its id. */
const AGENT: ClientRow = {
  id: "app_01MACHINEAGENT",
  name: "notes-connector",
  audience: APP_AUDIENCE,
  redirectUris: [AGENT_REDIRECT],
  isAgentClient: true,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};

const AGENT_GRANT: ServicePrincipalRow = {
  id: AGENT.id,
  name: "notes connector",
  scopes: ["notes:read", "notes:write"],
  clientSecretHash: undefined,
  clientSecretMac: undefined,
  revokedAt: undefined,
};

const SERVICE: ServicePrincipalRow = {
  id: "svc_01MACHINESERVICE0000000000",
  name: "notes worker",
  scopes: ["notes:read"],
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
  revokedAt: undefined,
};

let stores: ReturnType<typeof memoryStores>;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;
let principals: Map<string, ServicePrincipalRow>;

function setUp(agentScopes: string[] = AGENT_GRANT.scopes): void {
  stores = memoryStores({
    clients: [ORDINARY, AGENT],
    principals: [{ ...AGENT_GRANT, scopes: agentScopes }, SERVICE],
    scopes: (subject, app) => (subject === PERSON && app === "notes" ? ["notes:read", "notes:write", "notes:owner"] : []),
    users: [{ subject: PERSON, email: "person@fixture.test" }],
  });
  // The memory store's rows, for a test that changes a grant the way the reconcile does.
  principals = new Map();
  const find = stores.servicePrincipals.findById.bind(stores.servicePrincipals);
  stores.servicePrincipals.findById = async (id) => principals.get(id) ?? (await find(id));
}

/** Changes a principal's live grant, as the deploy's reconcile writes it. */
async function setGrant(id: string, scopes: string[]): Promise<void> {
  const row = await stores.servicePrincipals.findById(id);
  if (row === undefined) throw new Error("no such principal");
  principals.set(id, { ...row, scopes });
}

const authorizeDeps = (): AuthorizeDeps => ({ ...stores });

/** The stores a suspend or a resume writes in its one unit. */
const stopStores = () => ({ principals: stores.servicePrincipals, refreshTokens: stores.refreshTokens });

function tokenDeps(): TokenDeps {
  return {
    ...stores,
    activeSigningKey: async () => signing.material,
    clientSecrets: { check: async () => true },
    issuer: ISSUER,
    verifySubjectToken: async () => ({ sub: PERSON, principalType: "user" }),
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

function authorizeRequest(client: ClientRow, scope: string) {
  const pkce = newPkcePair();
  const agent = client.isAgentClient;
  const request: AuthorizationRequest = {
    responseType: "code",
    clientId: client.id,
    redirectUri: agent ? AGENT_REDIRECT : REDIRECT,
    scope,
    state: "st-machine",
    codeChallenge: pkce.challenge,
    codeChallengeMethod: "S256",
    resource: agent ? AGENT_AUDIENCE : APP_AUDIENCE,
  };
  return { pkce, request };
}

/** The consent flow completed for `scope`: the code, its verifier and the request it answers. */
async function approvedCode(client: ClientRow, scope: string) {
  const { pkce, request } = authorizeRequest(client, scope);
  const resolved = await validateAuthorizationRequest(authorizeDeps(), request, PERSON);
  const { code } = await issueAuthorizationCode(authorizeDeps(), request, resolved, APPROVING_SESSION);
  return { code, verifier: pkce.verifier, request };
}

async function redeem(client: ClientRow, issued: Awaited<ReturnType<typeof approvedCode>>) {
  return authorizationCodeGrant(
    tokenDeps(),
    tokenRequest({
      grantType: "authorization_code",
      clientId: client.id,
      clientSecret: SECRET,
      code: issued.code,
      codeVerifier: issued.verifier,
      redirectUri: issued.request.redirectUri,
      resource: issued.request.resource,
    }),
  );
}

async function refresh(client: ClientRow, refreshToken: string) {
  return refreshTokenGrant(
    tokenDeps(),
    tokenRequest({ grantType: "refresh_token", clientId: client.id, clientSecret: SECRET, refreshToken }),
  );
}

async function refusal(work: Promise<unknown>): Promise<OAuthError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

beforeEach(async () => {
  configureFixtureIdentity();
  signing = await fixtureSigningKey();
  setUp();
});

describe("a suspended agent client", () => {
  it("is refused at /authorize, at the code and refresh legs and at the exchange, each by its own check, and mints again once resumed", async () => {
    const before = await approvedCode(AGENT, "notes:read notes:write");
    const live = await redeem(AGENT, before);
    expect(live.scope).toBe("notes:read notes:write");
    const pending = await approvedCode(AGENT, "notes:read");

    // The stamp alone, with no family ended, so each leg is shown refusing on its own.
    expect(await stores.servicePrincipals.suspend(AGENT.id, new Date())).toBe(true);

    const { request } = authorizeRequest(AGENT, "notes:read");
    const atAuthorize = await refusal(validateAuthorizationRequest(authorizeDeps(), request, PERSON));
    expect(atAuthorize.code).toBe("unauthorized_client");

    expect((await refusal(redeem(AGENT, pending))).code).toBe("unauthorized_client");
    expect((await refusal(refresh(AGENT, live.refresh_token ?? ""))).code).toBe("unauthorized_client");

    const exchanged = tokenExchangeGrant(
      tokenDeps(),
      tokenRequest({ grantType: "urn:ietf:params:oauth:grant-type:token-exchange", clientId: AGENT.id, clientSecret: SECRET, actSub: PERSON, resource: AGENT_AUDIENCE }),
    );
    expect((await refusal(exchanged)).code).toBe("unauthorized_client");

    // The refused refresh put its token back, so after resume the same token redeems.
    expect(await stores.servicePrincipals.resume(AGENT.id)).toBe(true);
    const again = await refresh(AGENT, live.refresh_token ?? "");
    expect(again.scope).toBe("notes:read notes:write");
  });
});

describe("a suspended service principal", () => {
  const credentials = () =>
    clientCredentialsGrant(
      tokenDeps(),
      tokenRequest({ grantType: "client_credentials", clientId: SERVICE.id, clientSecret: SECRET, scope: "notes:read", resource: APP_AUDIENCE }),
    );
  const exchange = () =>
    tokenExchangeGrant(
      tokenDeps(),
      tokenRequest({
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        clientId: SERVICE.id,
        clientSecret: SECRET,
        subjectToken: "a-verified-person-token",
        scope: "notes:read",
        resource: APP_AUDIENCE,
      }),
    );

  it("is refused client credentials and the exchange with invalid_grant, and mints again once resumed", async () => {
    expect((await credentials()).scope).toBe("notes:read");
    await stores.servicePrincipals.suspend(SERVICE.id, new Date());
    for (const refused of [await refusal(credentials()), await refusal(exchange())]) {
      expect(refused.code).toBe("invalid_grant");
      expect(refused.message).toBe("The service principal is suspended.");
    }
    await resumeServicePrincipal(stopStores(), { id: SERVICE.id });
    expect((await credentials()).scope).toBe("notes:read");
    expect((await exchange()).scope).toBe("notes:read");
  });
});

describe("suspend and resume", () => {
  it("ends the client's refresh families, keeps the first instant on a repeat, and resumes once", async () => {
    const live = await redeem(AGENT, await approvedCode(AGENT, "notes:read"));
    const first = new Date("2026-10-21T10:00:00.000Z");
    const suspended = await suspendServicePrincipal(
      { principals: stores.servicePrincipals, refreshTokens: stores.refreshTokens },
      { id: AGENT.id, now: first },
    );
    expect(suspended).toEqual({ id: AGENT.id, outcome: "suspended", suspendedAt: first, familiesEnded: 1 });
    const repeat = await suspendServicePrincipal(
      { principals: stores.servicePrincipals, refreshTokens: stores.refreshTokens },
      { id: AGENT.id, now: new Date("2026-10-21T11:00:00.000Z") },
    );
    expect(repeat).toEqual({ id: AGENT.id, outcome: "already_suspended", suspendedAt: first, familiesEnded: 0 });

    expect(await resumeServicePrincipal(stopStores(), { id: AGENT.id })).toEqual({ id: AGENT.id, outcome: "resumed", familiesEnded: 0 });
    expect(await resumeServicePrincipal(stopStores(), { id: AGENT.id })).toEqual({ id: AGENT.id, outcome: "not_suspended", familiesEnded: 0 });
    // The family stays ended: the person signs in to the client again.
    const ended = await refusal(refresh(AGENT, live.refresh_token ?? ""));
    expect(ended).toMatchObject({ code: "invalid_grant", message: "The refresh token is revoked." });
    expect([...stores.refreshTokens.rows.values()].every((row) => row.revokedReason === "suspended")).toBe(true);
  });

  it.each([
    ["suspend_service_principal", () => suspendServicePrincipal(stopStores(), { id: AGENT.id })],
    ["suspend_agent_clients", () => suspendAgentClients(stopStores())],
  ])("burns, at %s, a code approved before it, so the client signs in again after the resume", async (_name, suspend) => {
    const approved = await approvedCode(AGENT, "notes:read");
    await suspend();
    await resumeServicePrincipal(stopStores(), { id: AGENT.id });
    expect(await refusal(redeem(AGENT, approved))).toMatchObject({ code: "invalid_grant" });
    expect((await redeem(AGENT, await approvedCode(AGENT, "notes:read"))).scope).toBe("notes:read");
  });

  it("refuses a revoked principal both ways, and names an unknown one", async () => {
    principals.set(SERVICE.id, { ...SERVICE, revokedAt: new Date() });
    const deps = { principals: stores.servicePrincipals, refreshTokens: stores.refreshTokens };
    await expect(suspendServicePrincipal(deps, { id: SERVICE.id })).rejects.toBeInstanceOf(Conflict);
    await expect(resumeServicePrincipal(stopStores(), { id: SERVICE.id })).rejects.toBeInstanceOf(Conflict);
    await expect(suspendServicePrincipal(deps, { id: "svc_unknown" })).rejects.toBeInstanceOf(NotFound);
    await expect(resumeServicePrincipal(stopStores(), { id: "svc_unknown" })).rejects.toBeInstanceOf(NotFound);
  });

  it("ends, at resume, a family a redemption founded in the instant the suspend committed", async () => {
    await suspendServicePrincipal(stopStores(), { id: AGENT.id });
    // The race: a code redeemed past its live check lands its family after the suspend's sweep.
    await stores.servicePrincipals.resume(AGENT.id);
    const raced = await redeem(AGENT, await approvedCode(AGENT, "notes:read"));
    await stores.servicePrincipals.suspend(AGENT.id, new Date());

    const resumed = await resumeServicePrincipal(stopStores(), { id: AGENT.id });
    expect(resumed).toEqual({ id: AGENT.id, outcome: "resumed", familiesEnded: 1 });
    const refused = await refusal(refresh(AGENT, raced.refresh_token ?? ""));
    expect(refused).toMatchObject({ code: "invalid_grant", message: "The refresh token is revoked." });
  });

  it("suspends every registered agent client that is not revoked in one call, and no standalone service", async () => {
    const live = await redeem(AGENT, await approvedCode(AGENT, "notes:read"));
    const first = await suspendAgentClients(stopStores());
    expect(first).toEqual({ suspended: 1, alreadySuspended: 0, familiesEnded: 1 });
    expect((await stores.servicePrincipals.findById(AGENT.id))?.suspendedAt).toBeInstanceOf(Date);
    expect((await stores.servicePrincipals.findById(SERVICE.id))?.suspendedAt).toBeUndefined();
    expect((await refusal(refresh(AGENT, live.refresh_token ?? ""))).code).toBe("invalid_grant");
    expect(await suspendAgentClients(stopStores())).toEqual({ suspended: 0, alreadySuspended: 1, familiesEnded: 0 });
  });
});

describe("the exchange of a machine's own token", () => {
  /** The service principal exchanges a token another machine holds for the person it acts for. */
  const exchangeFor = (subject: { sub: string; principalType: "user" | "service"; actSub?: string }) =>
    tokenExchangeGrant(
      { ...tokenDeps(), verifySubjectToken: async () => subject },
      tokenRequest({
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        clientId: SERVICE.id,
        clientSecret: SECRET,
        subjectToken: "a-verified-machine-token",
        scope: "notes:read",
        resource: APP_AUDIENCE,
      }),
    );
  const agentToken = { sub: AGENT.id, principalType: "service" as const, actSub: PERSON };

  it("is refused while the token's own principal is suspended or revoked, or unknown, and allowed for a live one or a client row", async () => {
    expect((await exchangeFor(agentToken)).scope).toBe("notes:read");

    await stores.servicePrincipals.suspend(AGENT.id, new Date());
    expect(await refusal(exchangeFor(agentToken))).toMatchObject({ code: "invalid_grant", message: "The service principal is suspended." });

    principals.set(AGENT.id, { ...AGENT_GRANT, revokedAt: new Date() });
    expect(await refusal(exchangeFor(agentToken))).toMatchObject({ code: "invalid_grant", message: "The service principal is revoked." });

    expect((await refusal(exchangeFor({ sub: "svc_unknown", principalType: "service", actSub: PERSON }))).code).toBe("invalid_grant");
    // An ordinary app's delegated token names its client row, which no principal bounds.
    expect((await exchangeFor({ sub: ORDINARY.id, principalType: "service", actSub: PERSON })).scope).toBe("notes:read");
  });
});

describe("the reconcile's audit row", () => {
  const row = (before: string[], after: string[]) =>
    machineGrantEnvelope({
      id: "aud_bound",
      ts: "2026-10-21T12:00:00.000Z",
      app: "kernel",
      build_stamp: "0f1e2d3c4b5a6978.a1b2c3d4e5f6.0a1b2c3d4e5f",
      requestId: "req_bound",
      correlationId: "cor_bound",
      principalId: SERVICE.id,
      target: "app:notes",
      before,
      after,
    });
  const names = (count: number, length: number) =>
    Array.from({ length: count }, (_, index) => `notes:${String(index).padStart(length - "notes:".length, "a")}`);

  it("carries two lists at the bound, and refuses one over it, too long, or holding anything but scope names", () => {
    const atBound = names(MACHINE_GRANT_LIST_MAX_NAMES, 16);
    expect(row([], atBound).extra).toEqual({ "kernel.scopes_before": "", "kernel.scopes_after": atBound.join(" ") });
    expect(() => validateEnvelope(row([], atBound))).not.toThrow();
    expect(() => row([], names(MACHINE_GRANT_LIST_MAX_NAMES + 1, 16))).toThrow(/more than 64 scopes/);
    // 64 names of 64 characters, joined, pass the name count and not the character bound.
    expect(names(MACHINE_GRANT_LIST_MAX_NAMES, 64).join(" ").length).toBeGreaterThan(MACHINE_GRANT_LIST_MAX_CHARS);
    expect(() => row(names(MACHINE_GRANT_LIST_MAX_NAMES, 64), [])).toThrow(/over 4096 characters/);
    expect(() => row(["notes:read", "an address someone@example.com"], [])).toThrow(/not a scope name/);
  });
});

describe("a refresh", () => {
  it("is bounded by the person's stored consent: a narrowed consent narrows it, and none refuses it", async () => {
    const live = await redeem(ORDINARY, await approvedCode(ORDINARY, "notes:read notes:write"));
    expect(live.scope).toBe("notes:read notes:write");
    await stores.consents.record({ subject: PERSON, clientId: ORDINARY.id, grantedScopes: ["notes:read"], grantedAt: new Date() }, NOTES_SCOPES);
    const narrowed = await refresh(ORDINARY, live.refresh_token ?? "");
    expect(narrowed.scope).toBe("notes:read");

    stores.consents.rows.clear();
    const refused = await refusal(refresh(ORDINARY, narrowed.refresh_token ?? ""));
    expect(refused).toMatchObject({ code: "invalid_grant" });
  });

  it("keeps an agent client's old scopes after its grant widens, until the person approves the new ones", async () => {
    configureFixtureIdentity({ skipConsentWhenApproved: true });
    setUp(["notes:read"]);
    const live = await redeem(AGENT, await approvedCode(AGENT, "notes:read notes:write"));
    expect(live.scope).toBe("notes:read");

    await setGrant(AGENT.id, ["notes:read", "notes:write"]);
    const refreshed = await refresh(AGENT, live.refresh_token ?? "");
    expect(refreshed.scope).toBe("notes:read");

    // The next sign-in shows the consent page for the wider grant, even where an approval would skip it.
    const { request } = authorizeRequest(AGENT, "notes:read notes:write");
    const resolved = await validateAuthorizationRequest(authorizeDeps(), request, PERSON);
    expect(resolved.grantedScopes).toEqual(["notes:read", "notes:write"]);
    expect(resolved.consentCovers).toBe(false);
    expect(maySkipConsent(request, resolved)).toBe(false);

    const approved = await redeem(AGENT, await approvedCode(AGENT, "notes:read notes:write"));
    expect(approved.scope).toBe("notes:read notes:write");
  });
});

describe("the committed machine grants at composition", () => {
  const refused = (machineGrants: unknown[]): void => {
    expect(() => configureFixtureIdentity({ machineGrants: machineGrants as MachineGrantDefinition[] })).toThrow(KernelConfigError);
  };

  it("are copied, and refuse a human-only, unknown, repeated or missing scope, a repeated or ambiguous target and an unknown app", () => {
    configureFixtureIdentity({
      machineGrants: [
        { connector: "notes-connector", scopes: ["notes:read"] },
        { app: "notes", scopes: ["kernel:audit.write"] },
      ],
    });
    // The bug: a composition that built its own grants committed no kernel:spend.write, so every spend report its drain sent was refused (CAP-18d).
    expect(kernelIdentity().machineGrants).toEqual([
      { connector: "notes-connector", scopes: ["notes:read"] },
      { app: "notes", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"] },
    ]);
    refused([{ connector: "notes-connector", scopes: ["notes:owner"] }]);
    refused([{ connector: "notes-connector", scopes: ["notes:delete"] }]);
    refused([{ connector: "notes-connector", scopes: ["notes:read", "notes:read"] }]);
    refused([{ connector: "notes-connector", scopes: [] }]);
    refused([
      { connector: "notes-connector", scopes: ["notes:read"] },
      { connector: "notes-connector", scopes: ["notes:write"] },
    ]);
    refused([{ connector: "notes-connector", app: "notes", scopes: ["notes:read"] }]);
    refused([{ scopes: ["notes:read"] }]);
    refused([{ app: "calendar", scopes: ["notes:read"] }]);
    refused([{ app: "notes", scopes: ["kernel:grant.write"] }]);
    refused([{ app: "notes", scopes: ["kernel:client.write"] }]);
    refused([{ app: "notes", scopes: ["kernel:principal.write"] }]);
  });

  it("adds the spend policy's scopes to an enrolled app's grant, and refuses them listed for an app the policy does not enroll (CAP-18d)", () => {
    configureFixtureIdentity({
      apps: [{ ...NOTES_APP, spendPolicy: true }],
      machineGrants: [{ app: "notes", scopes: ["kernel:audit.write"] }],
    });
    expect(kernelIdentity().machineGrants).toEqual([
      { app: "notes", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report", "kernel:spend_policy.read", "kernel:spend_policy.receipt"] },
    ]);
    expect(() => configureFixtureIdentity({ machineGrants: [{ app: "notes", scopes: ["kernel:audit.write", "kernel:spend_policy.read"] }] })).toThrow(
      /lists "kernel:spend_policy.read", but the spend policy does not enroll notes/,
    );
  });

  it("refuses a list the kernel's additions push past AUD-06e's name bound, naming them", () => {
    const scopes = Array.from({ length: 63 }, (_, index) => `notes:s${String(index)}`);
    expect(() =>
      configureFixtureIdentity({
        apps: [{ name: "notes", label: "Notes", scopes, roles: NOTES_APP.roles }],
        machineGrants: [{ app: "notes", scopes }],
      }),
    ).toThrow(/must come to 64 scopes at most once the kernel adds .*kernel:spend\.write.*; it comes to 65/);
  });

  it("refuses a kernel admin-only scope at create_service_principal", () => {
    configureFixtureIdentity();
    const registry = new Registry();
    declarePrincipalCapabilities(createClientSecretMac({ current: Buffer.alloc(32, 7) }), registry);
    const input = (registry.get("create_service_principal") as unknown as {
      input: { safeParse: (value: unknown) => { success: boolean } };
    }).input;
    for (const scope of ["kernel:grant.write", "kernel:client.write", "kernel:principal.write"]) {
      expect(input.safeParse({ name: "worker", scopes: [scope] }).success, scope).toBe(false);
    }
    expect(input.safeParse({ name: "worker", scopes: ["notes:read"] }).success).toBe(true);
  });

  it("refuses a list within the name count whose joined characters pass AUD-06e's bound", () => {
    const scopes = Array.from(
      { length: 62 },
      (_, index) => `notes:${String(index).padStart(64, "a")}`,
    );
    expect(scopes.join(" ").length).toBeGreaterThan(4096);
    expect(() =>
      configureFixtureIdentity({
        apps: [{ name: "notes", label: "Notes", scopes, roles: NOTES_APP.roles }],
        machineGrants: [{ app: "notes", scopes }],
      }),
    ).toThrow(/over 4096 characters/);
  });
});

/** The reconcile's store over rows in memory, as the migration owner sees them. */
function memoryGrantStore(input: {
  connector?: Record<string, MachineGrantPrincipal>;
  bound?: Record<string, MachineGrantPrincipal[]>;
}): MachineGrantStore & { written: Map<string, readonly string[]> } {
  const written = new Map<string, readonly string[]>();
  const current = (principal: MachineGrantPrincipal): MachineGrantPrincipal => ({
    ...principal,
    scopes: [...(written.get(principal.id) ?? principal.scopes)],
  });
  return {
    written,
    principalOfConnector: async (name) => {
      const principal = input.connector?.[name];
      return principal === undefined ? undefined : current(principal);
    },
    principalsBoundTo: async (app) => (input.bound?.[app] ?? []).map(current),
    setScopes: async (id, scopes) => {
      written.set(id, [...scopes]);
      return true;
    },
  };
}

function memoryAudit(): AuditStore & { rows: AuditEnvelope[] } {
  const rows: AuditEnvelope[] = [];
  return {
    rows,
    insertChained: async (envelope) => {
      rows.push(envelope);
      return { kind: "inserted", row: { id: envelope.id } as unknown as AuditRow };
    },
    list: async () => [],
  };
}

const STAMP = "0f1e2d3c4b5a6978.a1b2c3d4e5f6.0a1b2c3d4e5f";
const NOW = new Date("2026-10-21T12:00:00.000Z");

describe("the machine grant reconcile", () => {
  it("applies each committed list in place with one audit row carrying both lists, and leaves an unchanged one alone", async () => {
    configureFixtureIdentity({
      machineGrants: [
        { connector: "notes-connector", scopes: ["notes:read", "notes:write"] },
        { app: "notes", scopes: ["kernel:audit.write"] },
      ],
    });
    const store = memoryGrantStore({
      connector: { "notes-connector": { id: AGENT.id, name: "notes connector", scopes: ["notes:read"], revoked: false } },
      bound: { notes: [{ id: SERVICE.id, name: "notes worker", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"], revoked: false }] },
    });
    const audit = memoryAudit();
    const report = await reconcileMachineGrants({ store, audit, now: NOW, buildStamp: () => STAMP, correlationId: "cor_reconcile" });

    expect(report.changes).toEqual([
      {
        target: "connector:notes-connector",
        principalId: AGENT.id,
        outcome: "applied",
        added: ["notes:write"],
        removed: [],
        auditEnvelopeId: audit.rows[0]?.id,
      },
      { target: "app:notes", principalId: SERVICE.id, outcome: "unchanged", added: [], removed: [] },
    ]);
    expect(store.written).toEqual(new Map([[AGENT.id, ["notes:read", "notes:write"]]]));
    expect(audit.rows).toHaveLength(1);
    const row = audit.rows[0]!;
    // The kernel's own validator admits it: a tokenless pair, never a prefix rule.
    expect(() => validateEnvelope(row)).not.toThrow();
    expect(row).toMatchObject({
      action: "kernel.reconcile_machine_grant",
      app: "kernel",
      build_stamp: STAMP,
      principal: { sub: "operator:reconcile", type: "service", jti: null },
      acting_for: { sub: "operator:reconcile", type: "service" },
      resource: { type: "kernel.service_principal", id: AGENT.id },
      request: { correlation_id: "cor_reconcile" },
      extra: { "kernel.scopes_before": "notes:read", "kernel.scopes_after": "notes:read notes:write" },
    });

    // A second run finds the list in place and writes nothing.
    const second = memoryAudit();
    const again = await reconcileMachineGrants({ store, audit: second, now: NOW, buildStamp: () => STAMP, correlationId: "cor_again" });
    expect(again.changes.map((change) => change.outcome)).toEqual(["unchanged", "unchanged"]);
    expect(second.rows).toEqual([]);
  });

  it("never writes a revoked principal, reports one not yet provisioned, and refuses a connector it does not approve", async () => {
    configureFixtureIdentity({
      machineGrants: [
        { connector: "notes-connector", scopes: ["notes:read"] },
        { app: "notes", scopes: ["kernel:audit.write", "kernel:spend.write"] },
      ],
    });
    const store = memoryGrantStore({
      bound: { notes: [{ id: SERVICE.id, name: "notes worker", scopes: ["kernel:audit.write"], revoked: true }] },
    });
    const audit = memoryAudit();
    const report = await reconcileMachineGrants({ store, audit, now: NOW, buildStamp: () => STAMP, correlationId: "cor_r" });
    expect(report.changes).toEqual([
      { target: "connector:notes-connector", outcome: "absent", added: [], removed: [] },
      { target: "app:notes", principalId: SERVICE.id, outcome: "revoked", added: [], removed: [] },
    ]);
    expect(store.written.size).toBe(0);
    expect(audit.rows).toEqual([]);

    configureFixtureIdentity({ machineGrants: [{ connector: "calendar-connector", scopes: ["notes:read"] }] });
    await expect(
      reconcileMachineGrants({ store, audit, now: NOW, buildStamp: () => STAMP, correlationId: "cor_r" }),
    ).rejects.toThrow(/names no approved connector/);
  });

  it("reads no build stamp when nothing is committed", async () => {
    const report = await reconcileMachineGrants({
      store: memoryGrantStore({}),
      audit: memoryAudit(),
      now: NOW,
      buildStamp: () => {
        throw new Error("the build stamp was read");
      },
      correlationId: "cor_none",
    });
    expect(report).toEqual({ changes: [], gaps: [] });
  });

  it("reports each agent tool the connector's grant does not reach, after the lists are applied", async () => {
    configureFixtureIdentity({
      apps: [
        {
          ...NOTES_APP,
          capabilities: [
            { name: "read_note", title: "Read a note", action: "notes.read_note", requiredScope: "notes:read", agentTool: true },
            { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write", agentTool: true },
            { name: "export_notes", title: "Export notes", action: "notes.export_notes", requiredScope: "notes:write" },
          ],
        },
      ],
      machineGrants: [{ connector: "notes-connector", scopes: ["notes:read"] }],
    });
    const store = memoryGrantStore({
      connector: { "notes-connector": { id: AGENT.id, name: "notes connector", scopes: ["notes:read", "notes:write"], revoked: false } },
    });
    const report = await reconcileMachineGrants({ store, audit: memoryAudit(), now: NOW, buildStamp: () => STAMP, correlationId: "cor_g" });
    expect(report.gaps).toEqual([{ clientId: AGENT.id, client: "notes-connector", tool: "write_note", scope: "notes:write" }]);
  });
});

describe("the grant coverage report", () => {
  it("names each agent tool of the client's app its grant lacks, and no other app's tool or a non-agent capability", () => {
    const apps = [
      {
        ...NOTES_APP,
        capabilities: [
          { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write", agentTool: true },
          { name: "read_note", title: "Read a note", action: "notes.read_note", requiredScope: "notes:read", agentTool: true },
          { name: "purge_notes", title: "Purge notes", action: "notes.purge_notes", requiredScope: "notes:owner" },
        ],
      },
      { ...NOTES_APP, name: "calendar", scopes: [], capabilities: [{ name: "read_event", title: "Read", action: "calendar.read_event", requiredScope: "calendar:read", agentTool: true }] },
    ];
    expect(
      grantCoverage({
        clients: [
          { clientId: "app_a", name: "notes-connector", resource: "notes", grant: [] },
          { clientId: "app_b", name: "notes-reader", resource: "notes", grant: ["notes:read"] },
        ],
        apps,
      }),
    ).toEqual([
      { clientId: "app_a", client: "notes-connector", tool: "read_note", scope: "notes:read" },
      { clientId: "app_a", client: "notes-connector", tool: "write_note", scope: "notes:write" },
      { clientId: "app_b", client: "notes-reader", tool: "write_note", scope: "notes:write" },
    ]);
  });
});

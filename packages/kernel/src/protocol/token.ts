/**
 * The token endpoint's grants: authorization code, refresh, client
 * credentials, RFC 8693 token exchange, the device code (`device.ts`) and the
 * identity assertion (`identity-assertion.ts`). Transport-free; every grant ends at
 * the one mint (`identity/claims.ts`), so `JWT-05` and `JWT-17` apply to all.
 *
 * SECURITY: PKCE is required (`JWT-16`). A code or refresh token is consumed
 * by one conditional UPDATE, and any replay revokes the whole family
 * (`IDN-09`: revoked, replayed and expired all mean stop). The one overlap
 * (`JWT-16`, `REFRESH_OVERLAP`): a retired refresh token that is the direct
 * parent of a live, unredeemed one, presented again by its own client under
 * 10 s after it retired, mints a sibling, at most 8 times, after every check
 * the normal path runs; redeeming one sibling retires the others. Anything
 * else is a replay, and a retired token that fails any of those checks
 * revokes the family too; a live token that fails one keeps its family. A
 * refresh mints before it spends the presented token, then claims the
 * parent's row and lands the retire and its successor in one statement, so a
 * failed redemption leaves the token live and the client's retry redeems; a
 * family revoked by a replay stays revoked. A display rotates strictly
 * (`device.ts`).
 * Every mint that names a person asks whether their account is still enabled
 * at the identity provider (`IDN-09c`, `requireLivePerson`).
 * Scopes are re-resolved live at every mint; the stored grant is a bound, not
 * the answer. The audience comes from `resource` (`JWT-16`) and a refresh
 * cannot retarget it. Nothing here logs (`JWT-08`, `SEC-05`).
 *
 * A client known by its metadata document (`protocol/client-metadata.ts`)
 * redeems codes and refresh tokens as its own row, authenticating as its
 * document says: `none` (PKCE alone) or
 * `private_key_jwt` (`protocol/client-assertion.ts`). It has no
 * client-credentials or exchange grant; it alone presents an identity
 * assertion, for an entry that opts in.
 */

import { assertLifetime, resolveScopes, withoutHumanOnlyScopes } from "../identity/claims.js";
import { prefixedId } from "../id/ulid.js";
import { OAuthError, constantTimeHexEqual, newOpaqueToken, sha256Hex, verifyPkce } from "./oauth.js";
import { DEVICE_CODE_GRANT, displayRefreshTokenGrant, exchangeDeviceCode } from "./device.js";
import { JWT_BEARER_GRANT, exchangeIdentityAssertion } from "./identity-assertion.js";
import type { TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";
export type { SubjectTokenClaims, SubjectTokenVerifier, TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";
import { metadataClientRow } from "./client-metadata.js";
import type { ClientMetadataFetchOutcome } from "./client-metadata.js";
import type { AuthorizingClient } from "./authorize.js";
import { createAssertionReplayGuard, verifyClientAssertion } from "./client-assertion.js";
import { kernelIdentity } from "../identity/policy.js";
import { resolveClientIssuancePolicy, splitScope } from "./authorize.js";
import { ordinaryClientCeiling } from "../identity/client-policy.js";
import { assertMayTarget } from "./resource.js";
import { namesBoundResource } from "../identity/resources.js";
import { CODE_FAMILY_PREFIX } from "../db/identity/protocol.js";
import type { ClientRow, NewRefreshToken, RefreshTokenRow } from "../db/identity/protocol.js";
import { REFRESH_OVERLAP } from "@yourfriendaaron/capability/jwt";
import { exchangeOnEnvelope, presentsRecord } from "./envelope-exchange.js";
import {
  ACCESS_TOKEN_TYPE,
  grantScopes,
  liveAgentOf,
  mintAccess,
  mintForPerson,
  personActingGrant,
  refuseSubjectPrincipal,
  refuseUnlessLive,
  requireLivePerson,
  resolveResourceApp,
  toPersonResponse,
  toResponse,
} from "./token-issue.js";
import { AccountStandingUnavailable } from "./token-issue.js";
import type { ActingPrincipal, IssuedAccessToken } from "./token-issue.js";
import { SESSIONS_ENDED_REASON, sessionEndedFor } from "../identity/session-cutoff.js";
export { ACCESS_TOKEN_TYPE, ACCOUNT_DISABLED_REASON, AccountStandingUnavailable } from "./token-issue.js";

/** `RFC 8693` §2.1. */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

/** The family a code founds (`CODE_FAMILY_PREFIX`). */
export function familyForCode(codeHash: string): string {
  return `${CODE_FAMILY_PREFIX}${codeHash}`;
}

/** An agent client's refresh is idle-bounded (`JWT-05`). */
export function refreshLifetimeSeconds(isAgentClient: boolean): number {
  return isAgentClient ? 30 * 24 * 60 * 60 : 90 * 24 * 60 * 60;
}

const moduleReplayGuard = createAssertionReplayGuard();

/**
 * A metadata client at `/token`: its document, its own row, and the
 * authentication its document names. `undefined` when the id is not
 * one, so the caller's unknown-client refusal stands. Every refusal is
 * `invalid_client`, except a spent fetch window, which leaves no fresh
 * document to authenticate against: `temporarily_unavailable`.
 */
type ClientAuthentication = Pick<
  TokenRequest,
  "clientId" | "clientSecret" | "clientAssertion" | "clientAssertionType" | "correlationId"
>;

async function authenticateMetadataClient(
  deps: TokenDeps,
  request: ClientAuthentication,
  existing: ClientRow | undefined,
  now: Date,
): Promise<AuthorizingClient | undefined> {
  const access = deps.clientMetadata;
  const clientId = request.clientId ?? "";
  if (access === undefined || access.resolver.config.origins.length === 0) return undefined;
  if (!access.resolver.isMetadataClientId(clientId)) return undefined;
  const failed = new OAuthError("invalid_client", "Client authentication failed.");
  // No shared secret can exist with a metadata client (the draft's §4.1).
  if (request.clientSecret !== undefined) throw failed;
  const recordOutcome = access.record;
  const record =
    recordOutcome === undefined
      ? undefined
      : (outcome: ClientMetadataFetchOutcome) => recordOutcome({ ...outcome, surface: "rest" }, request.correlationId);
  try {
    // Only a fresh document authenticates: its keys and its fingerprint are
    // never read past their freshness. A spent fetch window fails closed with
    // `temporarily_unavailable`, which the client retries.
    const metadata = await access.resolver.resolve(clientId, record);
    const row = await metadataClientRow(deps.clients, existing, metadata);
    if (metadata.authMethod === "private_key_jwt") {
      await verifyClientAssertion({
        assertion: request.clientAssertion,
        assertionType: request.clientAssertionType,
        client: metadata,
        keys: await access.resolver.keySet(metadata, record),
        issuer: deps.issuer ?? kernelIdentity().issuer(),
        replay: deps.assertionReplay ?? moduleReplayGuard,
        now,
      });
    } else if (request.clientAssertion !== undefined || request.clientAssertionType !== undefined) {
      throw failed;
    }
    return row;
  } catch (error) {
    // A refusal this server made is `invalid_client`; anything else is the
    // server's own failure, which the surface answers as `server_error`.
    if (!(error instanceof OAuthError) || error.code === "temporarily_unavailable") throw error;
    throw failed;
  }
}

async function authenticateClient(
  deps: TokenDeps,
  request: ClientAuthentication,
  now: Date,
): Promise<AuthorizingClient> {
  const clientId = request.clientId;
  const clientSecret = request.clientSecret;
  if (clientId === undefined || clientId === "") {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  const client = await deps.clients.findById(clientId);
  if (client === undefined || client.kind === "metadata") {
    const metadataClient = await authenticateMetadataClient(deps, request, client, now);
    if (metadataClient !== undefined) return metadataClient;
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  // A NULL hash is a public client (`JWT-16`: PKCE, no secret); otherwise the
  // secret is required.
  if (client.clientSecretHash !== undefined) {
    if (
      clientSecret === undefined ||
      !(await deps.clientSecrets.check(client.id, clientSecret, client.clientSecretHash, client.clientSecretMac))
    ) {
      throw new OAuthError("invalid_client", "Client authentication failed.");
    }
  }
  return client;
}

/** A new refresh token's opaque value and the row that stores it, only as a hash. */
function newRefresh(input: {
  familyId: string;
  subject: string;
  clientId: string;
  grantedScopes: string[];
  resource: string;
  isAgentClient: boolean;
  now: Date;
}): { value: string; row: NewRefreshToken } {
  const value = newOpaqueToken();
  const lifetime = refreshLifetimeSeconds(input.isAgentClient);
  const expiresAt = new Date(input.now.getTime() + lifetime * 1000);
  assertLifetime(input.isAgentClient ? "agent_refresh_idle" : "refresh_token", input.now, expiresAt);
  return {
    value,
    row: {
      id: prefixedId("tok", input.now.getTime()),
      familyId: input.familyId,
      tokenHash: sha256Hex(value),
      subject: input.subject,
      clientId: input.clientId,
      grantedScopes: input.grantedScopes,
      resource: input.resource,
      issuedAt: input.now,
      expiresAt,
    },
  };
}

/**
 * A family's first token. `undefined` when the family was revoked before the
 * insert landed; the caller fails closed rather than hand out a dead credential.
 */
async function issueRefresh(deps: TokenDeps, input: Parameters<typeof newRefresh>[0]): Promise<string | undefined> {
  const { value, row } = newRefresh(input);
  return (await deps.refreshTokens.insert(row)) ? value : undefined;
}

/** `JWT-16`'s overlap window: strictly under `REFRESH_OVERLAP.seconds` since the retire. */
function withinOverlap(retiredAt: Date, now: Date): boolean {
  return now.getTime() - retiredAt.getTime() < REFRESH_OVERLAP.seconds * 1000;
}

/** Also the agent-client minting path `JWT-17` names: it produces an `act` claim. */
export async function authorizationCodeGrant(
  deps: TokenDeps,
  request: TokenRequest,
): Promise<TokenResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const client = await authenticateClient(deps, request, now);
  if (request.code === undefined || request.code === "") {
    throw new OAuthError("invalid_request", "code is required.");
  }
  if (request.codeVerifier === undefined || request.codeVerifier === "") {
    throw new OAuthError("invalid_request", "code_verifier is required.");
  }

  const codeHash = sha256Hex(request.code);
  const familyId = familyForCode(codeHash);
  const row = await deps.codes.findByHash(codeHash);
  if (row === undefined) {
    throw new OAuthError("invalid_grant", "The authorization code is not valid.");
  }
  // Wrong client, wrong redirect or already burned is a replay (`JWT-16`), and
  // ends the family the code would have founded: the revocation is recorded by
  // family id, so it holds before the family has any row.
  if (row.clientId !== client.id || row.redirectUri !== (request.redirectUri ?? "")) {
    await deps.refreshTokens.revokeFamily(familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The authorization code is not valid.");
  }
  if (row.consumedAt !== undefined) {
    await deps.refreshTokens.revokeFamily(familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The authorization code has already been redeemed.");
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthError("invalid_grant", "The authorization code has expired.");
  }
  if (!verifyPkce(request.codeVerifier, row.codeChallenge)) {
    // Burn the code and its family too, so a failed verifier is not a free retry.
    await deps.codes.consume(codeHash, now);
    await deps.refreshTokens.revokeFamily(familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The code_verifier does not match.");
  }
  // The kernel session that issued the code outlives the provider sign-in, so
  // the account is asked again here, for a person's own mint and an agent
  // client's alike (`IDN-09c`). Before the code is spent: a 503 leaves it
  // redeemable for the retry its Retry-After asks for.
  const person = await requireLivePerson(deps, row.subject, now);
  // A code the person's kernel session issued at or before their cut-off
  // (`end_person_sessions`) mints nothing: that session is ended.
  // The approving session's issue time where the code kept it, so a session
  // read before the cut-off whose code is stamped after it is refused too.
  const approvedAt = row.sessionIssuedAt ?? row.issuedAt;
  if (sessionEndedFor(person, approvedAt)) {
    await deps.codes.consume(codeHash, now);
    throw new OAuthError("invalid_grant", "The authorization code is not valid.");
  }
  // Losing this race means another redemption won: a replay.
  if (!(await deps.codes.consume(codeHash, now))) {
    await deps.refreshTokens.revokeFamily(familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The authorization code has already been redeemed.");
  }

  // RFC 8707 §2.2: a `resource` sent with the code must name the one it was
  // issued for (`namesBoundResource`); with none, the code's own app stands (`MCP-21`).
  if (request.resource !== undefined && request.resource !== "" && !namesBoundResource(request.resource, row.resource)) {
    throw new OAuthError("invalid_target", "The authorization code is bound to another resource.");
  }
  const resourceApp = await resolveResourceApp(deps, row.resource);
  assertMayTarget(client, row.resource);
  const policy = await resolveClientIssuancePolicy(deps, client, row.resource);
  const actingGrant = policy.actingGrant;
  const { scopes, roles, grantable } = await grantScopes(deps, {
    subject: row.subject,
    requested: row.grantedScopes,
    issuance: policy,
    resourceApp,
  });

  const minted = actingGrant === undefined
    ? await mintAccess(deps, now, {
        audience: row.resource,
        subject: row.subject,
        principalType: "user",
        email: person.email,
        scopes,
        roles,
        issuanceCeiling: policy.ceiling,
      })
    : await mintAccess(deps, now, {
        audience: row.resource,
        // `IDN-04`: the agent client acts; the person is the effective principal.
        subject: client.id,
        principalType: "service",
        scopes,
        roles,
        act: { sub: row.subject, principal_type: "user" },
        actingGrant,
        issuanceCeiling: policy.ceiling,
      });

  const refresh = await issueRefresh(deps, {
    familyId,
    subject: row.subject,
    clientId: client.id,
    grantedScopes: row.grantedScopes,
    resource: row.resource,
    isAgentClient: client.isAgentClient,
    now,
  });
  // The family was revoked mid-grant (the store's replay-race guard, which
  // refuses the family's first row too): the refresh half never outlives the
  // revocation it raced with.
  if (refresh === undefined) {
    throw new OAuthError("invalid_grant", "The grant was revoked during redemption.");
  }
  // The person's sessions can end between the cut-off check above and this
  // insert: `end_person_sessions` ends only the families that hold a row, and
  // this one had none. Read the cut-off again now the row stands, so either
  // the administrator's unit saw the family or this read sees the cut-off.
  const after = await deps.users.findBySubject(row.subject);
  if (after === undefined || sessionEndedFor(after, approvedAt)) {
    await deps.refreshTokens.revokeFamily(familyId, SESSIONS_ENDED_REASON, now);
    throw new OAuthError("invalid_grant", "The authorization code is not valid.");
  }
  return toPersonResponse(minted, refresh, grantable);
}

/** Refresh with rotation and reuse detection (`JWT-16` bullet 3). */
export async function refreshTokenGrant(
  deps: TokenDeps,
  request: TokenRequest,
): Promise<TokenResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const client = await authenticateClient(deps, request, now);
  if (request.refreshToken === undefined || request.refreshToken === "") {
    throw new OAuthError("invalid_request", "refresh_token is required.");
  }
  const presented = await deps.refreshTokens.findByHash(sha256Hex(request.refreshToken));
  if (presented === undefined) {
    // A display's family has its own table (`IDN-09` for displays): the same
    // opaque shape, the same rotation and replay rules, a different subject.
    if (deps.displays !== undefined) {
      return displayRefreshTokenGrant(deps, request, client, now);
    }
    throw new OAuthError("invalid_grant", "The refresh token is not valid.");
  }
  if (presented.revokedAt !== undefined) {
    throw new OAuthError("invalid_grant", "The refresh token is revoked.");
  }
  // A retired token is a replay that revokes the family, except `JWT-16`'s one
  // overlap: its own client, under the window. Whether it is still the direct
  // parent of a live token, under the successor cap, is the store's to decide
  // atomically at the issue below. Another client holding a retired token is
  // theft at any age.
  if (
    presented.retiredAt !== undefined &&
    (presented.clientId !== client.id || !withinOverlap(presented.retiredAt, now))
  ) {
    await deps.refreshTokens.revokeFamily(presented.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token has already been used.");
  }
  // Presenting a retired token revokes the family unless the overlap serves
  // it, so on the retired path any refusal below revokes before it is
  // returned: a stolen token cannot be probed check by check. A live token
  // refused here keeps its family.
  let prepared: PreparedRefresh;
  try {
    prepared = await prepareRefresh(deps, request, client, presented, now);
  } catch (error) {
    // A provider that gave no answer about the account says nothing about the
    // token, so it ends nothing; a refused account has already ended them all.
    if (presented.retiredAt !== undefined && !(error instanceof AccountStandingUnavailable)) {
      await deps.refreshTokens.revokeFamily(presented.familyId, "replayed", now);
    }
    throw error;
  }
  const { minted, successor, grantable } = prepared;
  if (presented.retiredAt === undefined) {
    // Single use: claim the parent, then retire, retire the siblings and issue
    // the successor in one statement. `spent` lost the race to another
    // redemption, or found its parent's line redeemed past it, and takes the
    // same overlap test as a token presented retired.
    const outcome = await deps.refreshTokens.rotate(presented, successor.row, now);
    if (outcome === "rotated") return toPersonResponse(minted, successor.value, grantable);
    if (outcome === "revoked") {
      throw new OAuthError("invalid_grant", "The grant was revoked during redemption.");
    }
  }
  if (!(await deps.refreshTokens.overlap(presented.id, successor.row, now, REFRESH_OVERLAP))) {
    // Not the direct parent of a live token, a parent whose child was
    // redeemed, over the cap, out of the window or in a revoked family: a replay.
    await deps.refreshTokens.revokeFamily(presented.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token has already been used.");
  }
  return toPersonResponse(minted, successor.value, grantable);
}

interface PreparedRefresh {
  minted: IssuedAccessToken;
  successor: { value: string; row: NewRefreshToken };
  /** What the client could be granted for the person now (`grantScopes`). */
  grantable: string[];
}

/**
 * Every check a refresh runs on the presented token, then the mint: all of it
 * before the token is spent, so a failure here leaves a live token live and
 * the client's retry redeems.
 */
async function prepareRefresh(
  deps: TokenDeps,
  request: TokenRequest,
  client: AuthorizingClient,
  presented: RefreshTokenRow,
  now: Date,
): Promise<PreparedRefresh> {
  if (presented.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthError("invalid_grant", "The refresh token has expired.");
  }
  if (presented.clientId !== client.id) {
    // A live token in another client's hands means it left its holder: theft,
    // so revoke the family (`JWT-16`).
    await deps.refreshTokens.revokeFamily(presented.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token was issued to another client.");
  }
  // `JWT-16`: a different resource is a different app, not a narrowing; a URI
  // beneath the family's own names it (`namesBoundResource`), and with none
  // named the family's own app stands (`MCP-21`).
  if (request.resource !== undefined && request.resource !== "" && !namesBoundResource(request.resource, presented.resource)) {
    throw new OAuthError("invalid_target", "The refresh token is bound to another resource.");
  }
  // The person's stored consent for this client bounds every refresh, beside
  // the family's own approval (`IDN-11`, `JWT-17`): a consent narrowed since
  // the family began narrows it from this mint on, and a grant widened since
  // then mints nothing new until the person approves it at the next sign-in.
  const consent = await deps.consents.find(presented.subject, client.id);
  if (consent === undefined) {
    throw new OAuthError("invalid_grant", "No consent from this user exists for this client; consent is required again.");
  }
  // A metadata client's approval is the document's fingerprint at consent
  // (`authorize.ts`); a document that changed since then is a different
  // client and asks the person again, rather than minting from the old grant.
  if (client.kind === "metadata" && consent.clientMetadataFingerprint !== client.metadata?.fingerprint) {
    throw new OAuthError("invalid_grant", "The client's metadata changed; consent is required again.");
  }
  const consented = presented.grantedScopes.filter((scope) => consent.grantedScopes.includes(scope));

  const resourceApp = await resolveResourceApp(deps, presented.resource);
  assertMayTarget(client, presented.resource);
  // The person is still enabled at the identity provider (`IDN-09`, `IDN-10`):
  // a disabled or deleted account refuses here and ends every family the
  // person holds, so a session in use ends within one access-token lifetime.
  const person = await requireLivePerson(deps, presented.subject, now);
  const policy = await resolveClientIssuancePolicy(deps, client, presented.resource);
  const actingGrant = policy.actingGrant;
  const { scopes, roles, grantable } = await grantScopes(deps, {
    subject: presented.subject,
    requested: consented,
    issuance: policy,
    resourceApp,
  });

  const minted = actingGrant === undefined
    ? await mintAccess(deps, now, {
        audience: presented.resource,
        subject: presented.subject,
        principalType: "user",
        email: person.email,
        scopes,
        roles,
        issuanceCeiling: policy.ceiling,
      })
    : await mintAccess(deps, now, {
        audience: presented.resource,
        subject: client.id,
        principalType: "service",
        scopes,
        roles,
        act: { sub: presented.subject, principal_type: "user" },
        actingGrant,
        issuanceCeiling: policy.ceiling,
      });

  const successor = newRefresh({
    familyId: presented.familyId,
    subject: presented.subject,
    clientId: client.id,
    grantedScopes: presented.grantedScopes,
    resource: presented.resource,
    isAgentClient: client.isAgentClient,
    now,
  });
  return { minted, successor, grantable };
}

/** A service principal with its own scopes, no `act`, no person (`IDN-04`). */
export async function clientCredentialsGrant(
  deps: TokenDeps,
  request: TokenRequest,
): Promise<TokenResponse> {
  const now = (deps.now ?? (() => new Date()))();
  if (request.clientId === undefined || request.clientId === "") {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  const principal = await deps.servicePrincipals.findById(request.clientId);
  if (principal === undefined) {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  if (
    principal.clientSecretHash === undefined ||
    request.clientSecret === undefined ||
    !(await deps.clientSecrets.check(principal.id, request.clientSecret, principal.clientSecretHash, principal.clientSecretMac))
  ) {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  refuseUnlessLive(principal);
  const resourceApp = await resolveResourceApp(deps, request.resource);
  // A cloud agent's own token (as-fsy.3): its definition's committed grant and
  // nothing beyond it, while the agent is active. No `act` and no envelope, so
  // an app's verifier refuses it: an agent acts for a person only through the
  // request-record exchange.
  const agent = await liveAgentOf(deps, principal.id);
  if (agent !== undefined) {
    if (!agent.apps.includes(resourceApp.app.name)) {
      throw new OAuthError("invalid_target", "The cloud agent's definition does not reach that app.");
    }
    const ceiling = withoutHumanOnlyScopes(principal.scopes).filter((scope) => agent.grant.includes(scope));
    const minted = await mintAccess(deps, now, {
      audience: resourceApp.audience,
      subject: principal.id,
      principalType: "agent",
      scopes: resolveScopes({
        requested: splitScope(request.scope),
        effectivePrincipalGrant: principal.scopes,
        issuanceCeiling: ceiling,
      }),
      roles: [],
      issuanceCeiling: ceiling,
    });
    return toResponse(minted);
  }
  // An id that is also a registered ordinary client takes that client's
  // ceiling; an unrecognized ordinary client is refused, never minted unbounded.
  const clientRow = await deps.clients.findById(principal.id);
  assertMayTarget(clientRow, resourceApp.audience);
  let ceiling: readonly string[] = withoutHumanOnlyScopes(principal.scopes);
  if (clientRow !== undefined && !clientRow.isAgentClient) {
    const ordinary = ordinaryClientCeiling(clientRow.name);
    if (ordinary === undefined) {
      throw new OAuthError(
        "unauthorized_client",
        "The client is not a registered ordinary client.",
      );
    }
    ceiling = withoutHumanOnlyScopes(ordinary);
  }
  const scopes = resolveScopes({
    requested: splitScope(request.scope),
    effectivePrincipalGrant: principal.scopes,
    issuanceCeiling: ceiling,
  });

  const minted = await mintAccess(deps, now, {
    audience: resourceApp.audience,
    subject: principal.id,
    principalType: "service",
    scopes,
    roles: [],
    issuanceCeiling: ceiling,
  });
  return toResponse(minted);
}

/**
 * RFC 7009 revocation, the server half of sign-out (`SEC-22`): the client
 * authenticates as at `/token` and presents the refresh token its session
 * holds; a request that presents none is `invalid_request` (§2.1). Only the
 * family issued to that client is revoked, and the caller answers the same
 * way whether or not the token named one, so the endpoint is no oracle for
 * another client's tokens. A person family's subject is returned only when
 * this call ended the family, so the surface writes one sign-out audit row
 * per family, never one per repeated revoke. A display family (`IDN-09`)
 * ends the same way, records `logout` on its rows and returns nothing, since
 * a display is no person. `renewed` names a family a scope renewal ended while
 * the person stays signed in: the family records it, and nothing else differs.
 */
export async function revokeRefreshToken(
  deps: TokenDeps,
  request: TokenRequest,
  renewed = false,
): Promise<{ subject: string; clientId: string; renewed: boolean } | undefined> {
  const now = (deps.now ?? (() => new Date()))();
  const client = await authenticateClient(deps, request, now);
  // Only a client that proved a secret is believed: anyone holding a public client's token could say it.
  const isRenewal = renewed && client.clientSecretHash !== undefined;
  if (request.refreshToken === undefined || request.refreshToken === "") {
    throw new OAuthError("invalid_request", "token is required.");
  }
  const digest = sha256Hex(request.refreshToken);
  const presented = await deps.refreshTokens.findByHash(digest);
  if (presented === undefined) {
    // A display's family lives in its own table (`IDN-09`): the app's sign-out
    // ends it the same way (`SEC-22`). A display is no person, so no
    // `kernel.end_session` row is written; the family row records "logout".
    const display = await deps.displays?.findRefreshByHash(digest);
    if (display !== undefined && display.clientId === client.id && constantTimeHexEqual(display.tokenHash, digest)) {
      await deps.displays?.revokeFamily(display.familyId, "logout", now);
    }
    return undefined;
  }
  if (presented.clientId !== client.id) return undefined;
  // A family a replay or an earlier revoke already ended stays ended, and no
  // second sign-out row is written for it.
  const wasLive = presented.revokedAt === undefined;
  // `logout` is the reason the sign-out path records (`domain/sessions.ts`): one family, one logout.
  const recorded = await deps.refreshTokens.revokeFamily(presented.familyId, isRenewal ? "renewed" : "logout", now);
  return recorded && wasLive ? { subject: presented.subject, clientId: presented.clientId, renewed: isRenewal } : undefined;
}

/**
 * RFC 8693 token exchange (`IDN-04`): exactly one of two proofs.
 *
 * - `subject_token`: a verified kernel-minted access token naming the person
 *   (a user token, or a delegated token whose `act.sub` does). An app client
 *   must also hold that person's stored consent.
 * - `act_sub` alone, app clients only: the person's stored consent for this
 *   client is the proof (ADR-0023), so a scheduled worker can hold it. A
 *   service principal has no consent to resolve and is refused.
 *
 * Scopes are requested ∩ the person's live grant ∩ the acting grant (the
 * consent, or the service grant; under `subjectTokenExchange: "client-grant"`
 * an app client's `subject_token` leg takes its own grant instead of the
 * consent, `identity/policy.ts`) ∩ the live client ceiling (`JWT-17`), so a
 * stale consent is a bound, never a bypass. No refresh token is issued, so a
 * delegation cannot become a standing credential (`IDN-09`).
 */
export async function tokenExchangeGrant(
  deps: TokenDeps,
  request: TokenRequest,
): Promise<TokenResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const acting = await authenticateActingPrincipal(deps, request.clientId, request.clientSecret);

  const subjectToken = request.subjectToken;
  const actSub = request.actSub;
  const presentedSubjectToken = subjectToken !== undefined && subjectToken !== "";
  const presentedActSub = actSub !== undefined && actSub !== "";
  const presentedRecord = presentsRecord(request);

  // Both shapes is ambiguous: refused rather than resolved by precedence.
  if ([presentedSubjectToken, presentedActSub, presentedRecord].filter(Boolean).length > 1) {
    throw new OAuthError("invalid_request", "Present one of a subject_token, an act_sub or a request record, not two.");
  }

  // A cloud agent acts only on its envelope and the record that founds it (as-fsy.4, `IDN-14`).
  const agent = await liveAgentOf(deps, acting.subject);
  if (agent !== undefined || presentedRecord) {
    return exchangeOnEnvelope(deps, { leg: "agent", request, acting, agent, now });
  }

  let userSubject: string;
  let actingGrant: string[];

  if (presentedActSub) {
    if (acting.kind !== "app") {
      throw new OAuthError(
        "invalid_request",
        "Only an app client may found a delegation on stored consent.",
      );
    }
    const consent = await deps.consents.find(actSub, acting.subject);
    if (consent === undefined) {
      throw new OAuthError("invalid_grant", "No consent from this user exists for this client.");
    }
    userSubject = actSub;
    // The consent is the acting grant (`JWT-17`); human-only scopes in a stored
    // consent row are subtracted.
    actingGrant = withoutHumanOnlyScopes(consent.grantedScopes);
  } else {
    if (!presentedSubjectToken) {
      throw new OAuthError("invalid_request", "subject_token is required.");
    }
    if (request.subjectTokenType !== undefined && request.subjectTokenType !== ACCESS_TOKEN_TYPE) {
      // `IDN-09`: a refresh token is never exchanged.
      throw new OAuthError("invalid_request", "The subject_token type is not supported.");
    }
    if (deps.verifySubjectToken === undefined) {
      throw new OAuthError("server_error", "Token exchange is not configured.");
    }
    const claims = await deps.verifySubjectToken(subjectToken);
    // A cloud agent's token, or one derived from it, carries its envelope and only narrows (as-fsy.4).
    if (claims.principalType === "agent" || claims.envelopeId !== undefined) {
      return exchangeOnEnvelope(deps, { leg: "subject", request, acting, claims, now });
    }
    // A plain service token names nobody and cannot found a delegation.
    const named = claims.actSub ?? (claims.principalType === "user" ? claims.sub : undefined);
    if (named === undefined) {
      throw new OAuthError("invalid_request", "The subject token names no user to act for.");
    }
    userSubject = named;
    // A subject token issued at or before the person's cut-off
    // (`end_person_sessions`) founds no new token, so no exchange outlives it;
    // one whose verifier gave no issue time is refused once a cut-off stands.
    const person = await deps.users.findBySubject(named);
    if (
      person?.sessionsEndedAt !== undefined &&
      (claims.issuedAt === undefined || sessionEndedFor(person, claims.issuedAt))
    ) {
      throw new OAuthError("invalid_grant", "The subject token is no longer valid.");
    }
    // A machine's token outlives its principal's suspension by its own
    // lifetime; exchanging it would mint a fresh one past the stop (`IDN-11`).
    if (claims.principalType !== "user") await refuseSubjectPrincipal(deps, claims.sub);
    actingGrant = await personActingGrant(deps, acting, userSubject);
  }

  const resourceApp = await resolveResourceApp(deps, request.resource);
  assertMayTarget(acting.client, resourceApp.audience);
  return mintForPerson(deps, now, { request, acting, person: userSubject, actingGrant, resourceApp });
}

/**
 * An app client must present a secret here: the exchange has no PKCE, so a
 * public app row would act with no credential at all (`JWT-16`).
 */
async function authenticateActingPrincipal(
  deps: TokenDeps,
  clientId: string | undefined,
  clientSecret: string | undefined,
): Promise<ActingPrincipal> {
  if (clientId === undefined || clientId === "") {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  const client = await deps.clients.findById(clientId);
  if (client !== undefined) {
    if (
      client.clientSecretHash === undefined ||
      clientSecret === undefined ||
      !(await deps.clientSecrets.check(client.id, clientSecret, client.clientSecretHash, client.clientSecretMac))
    ) {
      throw new OAuthError("invalid_client", "Client authentication failed.");
    }
    // Classified from the row: an unknown ordinary client is refused here and
    // never falls through to a service principal that happens to share its id.
    const policy = await resolveClientIssuancePolicy(deps, client);
    return {
      kind: "app",
      subject: client.id,
      grant: [...(policy.actingGrant ?? [])],
      ceiling: policy.ceiling,
      client,
    };
  }
  const principal = await deps.servicePrincipals.findById(clientId);
  if (principal === undefined) {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  if (
    principal.clientSecretHash === undefined ||
    clientSecret === undefined ||
    !(await deps.clientSecrets.check(principal.id, clientSecret, principal.clientSecretHash, principal.clientSecretMac))
  ) {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  refuseUnlessLive(principal);
  // A service principal's ceiling is its exact live grant, minus human-only scopes.
  const live = withoutHumanOnlyScopes(principal.scopes);
  return { kind: "service", subject: principal.id, grant: live, ceiling: live };
}

/**
 * RFC 8628's device-code grant (`protocol/device.ts`): the client authenticates
 * as at any other grant, then the code decides `authorization_pending`,
 * `slow_down`, `expired_token` or the display's tokens.
 *
 * `admit` is the surface's rate-limit hook (`CAP-17`). It runs once the
 * client's identity is settled, with the authenticated client or `undefined`
 * when authentication failed, so the caller window can key on a code only the
 * app that owns it can claim.
 */
export type DeviceGrantAdmission = (
  client: ClientRow | undefined,
  deviceCode: string | undefined,
) => Promise<void>;

export async function deviceCodeGrant(
  deps: TokenDeps,
  request: TokenRequest,
  admit?: DeviceGrantAdmission,
): Promise<TokenResponse> {
  const now = (deps.now ?? (() => new Date()))();
  let client: ClientRow;
  try {
    client = await authenticateClient(deps, request, now);
  } catch (error) {
    // An unauthenticated caller still spends the route's address window and
    // the total, then is refused as it would be without the windows.
    await admit?.(undefined, request.deviceCode);
    throw error;
  }
  await admit?.(client, request.deviceCode);
  return exchangeDeviceCode(deps, request, client, now);
}

/** RFC 7523 §2.1 with an identity assertion: no consent page, no refresh token. */
export async function identityAssertionGrant(deps: TokenDeps, request: TokenRequest): Promise<TokenResponse> {
  if (deps.identityAssertion === undefined) {
    throw new OAuthError("unsupported_grant_type", "The grant_type is not one the kernel supports.");
  }
  const now = (deps.now ?? (() => new Date()))();
  const client = await authenticateClient(deps, request, now);
  return exchangeIdentityAssertion(deps, request, client, now);
}

export async function handleTokenRequest(
  deps: TokenDeps,
  request: TokenRequest,
  admitDeviceGrant?: DeviceGrantAdmission,
): Promise<TokenResponse> {
  switch (request.grantType) {
    case "authorization_code":
      return authorizationCodeGrant(deps, request);
    case "refresh_token":
      return refreshTokenGrant(deps, request);
    case DEVICE_CODE_GRANT:
      return deviceCodeGrant(deps, request, admitDeviceGrant);
    case "client_credentials":
      return clientCredentialsGrant(deps, request);
    case TOKEN_EXCHANGE_GRANT:
      return tokenExchangeGrant(deps, request);
    case JWT_BEARER_GRANT:
      return identityAssertionGrant(deps, request);
    default:
      throw new OAuthError(
        "unsupported_grant_type",
        "The grant_type is not one the kernel supports.",
      );
  }
}

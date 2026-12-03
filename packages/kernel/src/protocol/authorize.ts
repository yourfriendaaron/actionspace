/**
 * The authorize flow: request validation, consent, and single-use code
 * issuance (`JWT-16`). Transport-free; the surface owns cookies,
 * redirects and the provider leg.
 *
 * SECURITY: redirect matching is exact equality, but for a metadata client's
 * loopback port (`redirect-uri.ts`); PKCE `S256` is required of
 * every client, confidential included; consent is keyed on `(subject,
 * client_id)` so one client cannot ride another's approval. A code is issued
 * from the consent POST, or, where the composition turns it on
 * (`skipConsentWhenApproved`, `identity/policy.ts`), from the GET when the
 * subject's stored approval for this client already covers every scope the
 * request resolves to and the request does not ask for the consent prompt
 * (`maySkipConsent`): a new or widened scope set always shows the page.
 *
 * A client known by its metadata document (`protocol/client-metadata.ts`) is
 * resolved here too, once the person is signed in and when the composition
 * allowlists its origin: it is its own client row, its redirect URIs are the
 * document's, its reach is its origin's allowlist entry, and its approval is
 * bound to the document's fingerprint, so a changed document shows the page
 * again. Before sign-in only the URL's shape and origin are checked
 * (`checkMetadataClientId`): nothing is fetched and no row is written.
 *
 * Every authorization response names the kernel (RFC 9207): `iss` rides on
 * the code redirect and on every error redirect.
 */

import { OAuthError, PKCE_METHOD, newOpaqueToken, sha256Hex } from "./oauth.js";
import { assertLifetime, resolveScopes, withoutHumanOnlyScopes } from "../identity/claims.js";
import { ordinaryClientCeiling } from "../identity/client-policy.js";
import { kernelIdentity } from "../identity/policy.js";
import { entryForAudience, metadataClientRow } from "./client-metadata.js";
import type { ClientMetadataAccess, MetadataClient } from "./client-metadata.js";
import { assertMayTarget, resolveResource } from "./resource.js";
import { loopbackRedirectMatches } from "./redirect-uri.js";
import { effectiveScopes } from "../domain/grants.js";
import type { GrantStore } from "../db/identity/grants.js";
import type {
  AuthorizationCodeRow,
  AuthorizationCodeStore,
  ClientRow,
  ClientStore,
  ConsentStore,
  RefreshTokenStore,
  ServicePrincipalStore,
} from "../db/identity/protocol.js";
import type { AccessGranterRow } from "../db/identity/access.js";

export interface AuthorizationRequest {
  responseType: string;
  clientId: string;
  redirectUri: string;
  scope: string | undefined;
  state: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  /** `JWT-16`: the resource indicator, required on the request. */
  resource: string | undefined;
  /** OIDC `prompt`; `consent` among its values always shows the consent page. */
  prompt?: string | undefined;
}

export interface AuthorizeDeps {
  clients: ClientStore;
  servicePrincipals: ServicePrincipalStore;
  consents: ConsentStore;
  codes: AuthorizationCodeStore;
  refreshTokens: RefreshTokenStore;
  grants: GrantStore;
  /** Present when the composition accepts clients by metadata document. */
  clientMetadata?: ClientMetadataAccess;
  /** Who can grant access to an app, for the no-access page; absent, the page names no one. */
  granters?: () => Promise<readonly AccessGranterRow[]>;
  now?: () => Date;
}

/** A registered client, or a client known by its metadata document, with that document. */
export type AuthorizingClient = ClientRow & { metadata?: MetadataClient };

export interface ResolvedAuthorization {
  client: AuthorizingClient;
  resourceApp: ClientRow;
  /** The listed audience the request's `resource` names, which the code is bound to and its token minted for. */
  audience: string;
  subject: string;
  requestedScopes: string[];
  /** The consent screen shows this. */
  grantedScopes: string[];
  /**
   * The person holds at least one scope on the resource's app. An agent
   * client acting for a person who holds none gets the no-access page, never
   * a consent.
   */
  holdsGrant: boolean;
  actingGrant: string[] | undefined;
  /** Informational only. */
  hasConsent: boolean;
  /**
   * The stored approval names every granted scope, and at least one scope is
   * granted. Decides nothing alone: `maySkipConsent` also honours `prompt`.
   */
  consentCovers: boolean;
  /**
   * The requested redirect URI is one the client registered or its document
   * lists, string for string. A loopback redirect admitted on another port
   * (RFC 8252 §7.3) is not: any program on the person's machine may listen
   * there, so it always shows the consent page (`JWT-16`).
   */
  redirectRegistered: boolean;
  /**
   * The document of a client known by one: the consent page names
   * `metadata.clientName` and shows `metadata.host`. Absent for a registered client.
   */
  metadata?: MetadataClient;
}

export function splitScope(scope: string | undefined): string[] {
  if (scope === undefined || scope.trim() === "") return [];
  return scope.split(/\s+/).filter((part) => part.length > 0);
}

/**
 * An agent client's own grant is the `service_principal` row with its `app.id`
 * (`IDN-04`). With no live row it is refused: that grant is the whole bound
 * between a compromised client and everyone it serves (`JWT-17`). A suspended
 * row is refused the same way until it is resumed (`IDN-11`), so the
 * authorization, code and refresh legs and the token exchange all stop at once.
 */
export async function agentClientGrant(
  deps: Pick<AuthorizeDeps, "servicePrincipals">,
  client: ClientRow,
): Promise<string[] | undefined> {
  if (!client.isAgentClient) return undefined;
  const principal = await deps.servicePrincipals.findById(client.id);
  if (principal === undefined || principal.revokedAt !== undefined) {
    throw new OAuthError(
      "unauthorized_client",
      "The agent client has no live grant to act under.",
    );
  }
  if (principal.suspendedAt !== undefined) {
    throw new OAuthError("unauthorized_client", "The agent client is suspended.");
  }
  return principal.scopes;
}

/**
 * The client's issuance ceiling, from its registration and never a request
 * field (`JWT-17`). An agent client's ceiling and acting grant are its live
 * grant; an ordinary client's ceiling is the closed registry; an unrecognized
 * ordinary client is refused before anything is assembled.
 */
export interface ClientIssuancePolicy {
  ceiling: readonly string[];
  actingGrant: string[] | undefined;
}

export async function resolveClientIssuancePolicy(
  deps: Pick<AuthorizeDeps, "servicePrincipals">,
  client: AuthorizingClient,
  /** The audience the token is for, which picks a metadata client's allowlist entry. */
  audience?: string,
): Promise<ClientIssuancePolicy> {
  // A metadata client's ceiling and acting grant are the allowlist entry the
  // audience picks; its row, read without its document, is no client at all.
  if (client.metadata !== undefined) {
    const allowed = withoutHumanOnlyScopes(entryForAudience(client.metadata, audience).scopes);
    return { ceiling: allowed, actingGrant: allowed };
  }
  if (client.kind === "metadata") {
    throw new OAuthError("unauthorized_client", "Unknown client.");
  }
  const grant = await agentClientGrant(deps, client);
  if (grant !== undefined) {
    // Drop forced human-only scopes here, closing the code and refresh legs at once.
    const live = withoutHumanOnlyScopes(grant);
    return { ceiling: live, actingGrant: live };
  }
  const ceiling = ordinaryClientCeiling(client.name);
  if (ceiling === undefined) {
    throw new OAuthError(
      "unauthorized_client",
      "The client is not a registered ordinary client.",
    );
  }
  // No subtraction: the ordinary ceiling names the human-only write on purpose,
  // and ordinary clients mint user tokens.
  return { ceiling, actingGrant: undefined };
}

/**
 * The one check that a request names a registered client and one of its
 * registered redirect URIs. It needs no subject, so the surface runs it before
 * the provider sign-in leg as well as inside `validateAuthorizationRequest`,
 * and a refusal from it is never sent to the request's `redirect_uri`
 * (RFC 6749 §4.1.2.1).
 */
export async function resolveRegisteredClient(
  deps: Pick<AuthorizeDeps, "clients" | "clientMetadata">,
  request: Pick<AuthorizationRequest, "clientId" | "redirectUri">,
  correlationId?: string,
  /** The row the caller already read, so it is not read twice. */
  row?: ClientRow,
): Promise<AuthorizingClient> {
  const read = row ?? (await deps.clients.findById(request.clientId));
  const client: AuthorizingClient | undefined =
    read !== undefined && read.kind !== "metadata"
      ? read
      : await resolveMetadataClient(deps, request.clientId, read, correlationId);
  if (client === undefined) {
    throw new OAuthError("unauthorized_client", "Unknown client.");
  }
  // `JWT-16`: exact equality; anything cleverer is the vulnerability. The one
  // exception is RFC 8252's loopback port, for a client known by its document.
  const matches =
    client.redirectUris.includes(request.redirectUri) ||
    (client.metadata !== undefined &&
      client.redirectUris.some((registered) => loopbackRedirectMatches(registered, request.redirectUri)));
  if (!matches) {
    throw new OAuthError("invalid_request", "The redirect_uri is not registered for this client.");
  }
  return client;
}

/**
 * The check `/authorize` makes before the person signs in. A registered
 * client is proven as `resolveRegisteredClient` proves it, and its redirect
 * URI is returned. A client_id URL is checked for shape and an allowlisted
 * origin only: its document is not fetched and no row is written for a caller
 * with no session, so no redirect URI is proven and any later refusal before
 * sign-in is answered as a body. An unknown client is refused.
 */
export async function checkClientBeforeSignIn(
  deps: Pick<AuthorizeDeps, "clients" | "clientMetadata">,
  request: Pick<AuthorizationRequest, "clientId" | "redirectUri">,
): Promise<{ provenRedirectUri: string | undefined }> {
  const row = await deps.clients.findById(request.clientId);
  if (row !== undefined && row.kind !== "metadata") {
    await resolveRegisteredClient(deps, request, undefined, row);
    return { provenRedirectUri: request.redirectUri };
  }
  const access = deps.clientMetadata;
  if (
    access === undefined ||
    access.resolver.config.origins.length === 0 ||
    !access.resolver.isMetadataClientId(request.clientId)
  ) {
    throw new OAuthError("unauthorized_client", "Unknown client.");
  }
  access.resolver.check(request.clientId);
  return { provenRedirectUri: undefined };
}

/**
 * A `client_id` no registered row holds, read as a metadata document URL when
 * the composition allowlists origins, its row written as the document reads;
 * `undefined` when the composition allowlists none, so the refusal is the
 * unknown client's, a stored metadata row included. Any refusal from the
 * document itself is its own `ClientMetadataRefused`.
 */
export async function resolveMetadataClient(
  deps: Pick<AuthorizeDeps, "clients" | "clientMetadata">,
  clientId: string,
  row: ClientRow | undefined,
  correlationId?: string,
): Promise<AuthorizingClient | undefined> {
  const access = deps.clientMetadata;
  if (access === undefined || access.resolver.config.origins.length === 0) return undefined;
  if (!access.resolver.isMetadataClientId(clientId)) return undefined;
  const record = access.record;
  const metadata = await access.resolver.resolve(
    clientId,
    record === undefined ? undefined : (outcome) => record({ ...outcome, surface: "ui" }, correlationId),
  );
  return metadataClientRow(deps.clients, row, metadata);
}

/**
 * `subject` is the session's established kernel subject, never a request
 * parameter (`IDN-04`). The surface decides whether a refusal may go back on
 * the redirect or must be shown as a body.
 */
export async function validateAuthorizationRequest(
  deps: AuthorizeDeps,
  request: AuthorizationRequest,
  subject: string,
  correlationId?: string,
  /** The client `resolveRegisteredClient` already proved for this request, so it is not resolved twice. */
  proven?: AuthorizingClient,
): Promise<ResolvedAuthorization> {
  const client = proven ?? (await resolveRegisteredClient(deps, request, correlationId));
  if (request.responseType !== "code") {
    throw new OAuthError("unsupported_response_type", "Only response_type=code is supported.");
  }
  if (
    request.codeChallenge === undefined ||
    request.codeChallenge === "" ||
    request.codeChallengeMethod !== PKCE_METHOD
  ) {
    throw new OAuthError("invalid_request", "code_challenge with method S256 is required.");
  }
  // `JWT-16`: an exact listed audience, resolved to its app by the exact pair.
  const resolvedResource = await resolveResource(deps.clients, request.resource);
  if (resolvedResource === undefined) {
    throw new OAuthError("invalid_target", "The resource parameter must name a known app.");
  }
  const resourceApp = resolvedResource.app;

  const requestedScopes = splitScope(request.scope);
  assertMayTarget(client, resolvedResource.audience);
  const policy = await resolveClientIssuancePolicy(deps, client, resolvedResource.audience);
  const effective = await effectiveScopes(deps.grants, subject, resourceApp.name);
  const grantedScopes = resolveScopes({
    requested: requestedScopes,
    effectivePrincipalGrant: effective,
    issuanceCeiling: policy.ceiling,
    ...(policy.actingGrant === undefined ? {} : { actingClientGrant: policy.actingGrant }),
  });
  const consent = await deps.consents.find(subject, client.id);
  // A metadata client's approval holds only for the document it was given for.
  const approved =
    consent !== undefined &&
    (client.metadata === undefined || consent.clientMetadataFingerprint === client.metadata.fingerprint);

  return {
    client,
    resourceApp,
    audience: resolvedResource.audience,
    subject,
    requestedScopes,
    grantedScopes,
    holdsGrant: effective.length > 0,
    actingGrant: policy.actingGrant,
    redirectRegistered: client.redirectUris.includes(request.redirectUri),
    hasConsent: approved,
    consentCovers:
      consent !== undefined &&
      approved &&
      grantedScopes.length > 0 &&
      grantedScopes.every((scope) => consent.grantedScopes.includes(scope)),
    ...(client.metadata === undefined ? {} : { metadata: client.metadata }),
  };
}

/**
 * A person who holds no scope on the app an agent client asks for: no consent
 * can give that client anything to act with, so the page says so instead and
 * names who can grant access. An ordinary client is the app's own sign-in,
 * which takes its code and answers its own no-access page, so the person's
 * sign-in still reaches access requests.
 */
export function refusesForNoGrant(resolved: ResolvedAuthorization): boolean {
  return resolved.client.isAgentClient && !resolved.holdsGrant;
}

/**
 * The GET may issue the code without the page: the composition allows it
 * (`skipConsentWhenApproved`), the subject already approved this client for
 * every scope the request resolves to, the redirect URI is a registered one
 * string for string, and the request did not ask for the consent prompt. A
 * widened set, a grant that resolves to nothing, a loopback redirect on a
 * port the client did not register, or `prompt=consent` shows the page.
 */
export function maySkipConsent(
  request: AuthorizationRequest,
  resolved: ResolvedAuthorization,
): boolean {
  return (
    kernelIdentity().skipConsentWhenApproved &&
    resolved.consentCovers &&
    resolved.redirectRegistered &&
    !splitScope(request.prompt).includes("consent")
  );
}

/**
 * Reached from POST `/authorize`, or from the GET when `maySkipConsent` holds:
 * no code without an approval covering its scopes. Re-recording the approval
 * renews its `granted_at`. Under `consentStorage: "accumulate"` (the default,
 * `identity/policy.ts`) the stored scopes are only ever widened: a covered
 * re-authorization resolving fewer scopes keeps the wider approval, which is
 * also the acting grant a delegation is bounded by. Under `"replace"` the
 * approval's scopes of this request's app are the scopes it resolved to, and
 * nothing more. Either way an approval for one app leaves the client's
 * approval for another app as it was (`JWT-16`: a different resource is a
 * different app), since every scope names its app.
 */
export async function issueAuthorizationCode(
  deps: AuthorizeDeps,
  request: AuthorizationRequest,
  resolved: ResolvedAuthorization,
  /** The kernel session that approved the code, whose issue time redemption compares with the person's cut-off. */
  session: { issuedAt: Date },
): Promise<{ code: string; codeRow: AuthorizationCodeRow }> {
  const now = (deps.now ?? (() => new Date()))();
  const code = newOpaqueToken();
  const codeHash = sha256Hex(code);
  const issuedAt = now;
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);
  // `JWT-05`: refused rather than written if past the ceiling.
  assertLifetime("authorization_code", issuedAt, expiresAt);

  // One statement merges the approval into the stored one, so two approvals
  // for different apps at once each keep the other's scopes.
  await deps.consents.record(
    {
      subject: resolved.subject,
      clientId: resolved.client.id,
      grantedScopes: resolved.grantedScopes,
      grantedAt: now,
      // A metadata client's approval names the document it was given for.
      ...(resolved.metadata === undefined ? {} : { clientMetadataFingerprint: resolved.metadata.fingerprint }),
    },
    kernelIdentity().consentStorage === "replace" ? kernelIdentity().scopesForApp(resolved.resourceApp.name) : [],
  );

  const codeRow: AuthorizationCodeRow = {
    codeHash,
    clientId: resolved.client.id,
    subject: resolved.subject,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge!,
    codeChallengeMethod: PKCE_METHOD,
    resource: resolved.audience,
    grantedScopes: resolved.grantedScopes,
    issuedAt,
    expiresAt,
    redeemedAt: undefined,
    consumedAt: undefined,
    sessionIssuedAt: session.issuedAt,
  };
  await deps.codes.insert(codeRow);
  return { code, codeRow };
}

export function appendingRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  return url.toString();
}

/** RFC 9207 §2: `iss` is the issuer byte for byte, defaulting to the composition's. */
export function codeRedirectUrl(
  redirectUri: string,
  code: string,
  state: string | undefined,
  issuer: string = kernelIdentity().issuer(),
): string {
  return appendingRedirect(redirectUri, { code, state, iss: issuer });
}

/** Only for error classes where the redirect URI is already proven registered. Carries `iss` too (RFC 9207 §2). */
export function errorRedirectUrl(
  redirectUri: string,
  error: OAuthError,
  state: string | undefined,
  issuer: string = kernelIdentity().issuer(),
): string {
  return appendingRedirect(redirectUri, {
    error: error.code,
    error_description: error.message,
    state,
    iss: issuer,
  });
}

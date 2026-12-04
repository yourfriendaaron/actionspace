/**
 * What every minting grant shares: the resource it targets (`JWT-16`), the
 * liveness of the principal behind it (`IDN-11`), the cloud agent an `agt_`
 * principal is, the scopes and roles it mints with (`JWT-17`) and the one
 * mint (`identity/claims.ts`), and the account standing of the person a
 * mint names (`identity/account-standing.ts`). `protocol/token.ts` and
 * `protocol/envelope-exchange.ts` both read it, so neither depends on the
 * other's internals. Each function takes the narrowest slice of `TokenDeps`
 * it reads. Nothing here logs (`JWT-08`, `SEC-05`).
 */

import { prefixedId } from "../id/ulid.js";
import {
  accessTokenCeilingSeconds,
  mintToken,
  resolveRolesForToken,
  resolveScopes,
  withoutHumanOnlyScopes,
} from "../identity/claims.js";
import type { MintTokenInput } from "../identity/claims.js";
import { kernelIdentity } from "../identity/policy.js";
import { effectiveScopes, roleNameRows } from "../domain/grants.js";
import { appsOf } from "../domain/agent-requests.js";
import type { CloudAgentRow } from "../db/agents/store.js";
import type { ClientRow, ServicePrincipalRow } from "../db/identity/protocol.js";
import type { KernelUserRow } from "../db/identity/users.js";
import { OAuthError } from "./oauth.js";
import { splitScope } from "./authorize.js";
import type { ClientIssuancePolicy } from "./authorize.js";
import { resolveResource } from "./resource.js";
import type { ResolvedResource } from "./resource.js";
import type { TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";

/** `RFC 8693` §3: what an exchange issues. */
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** The principal an exchange authenticated: an app client or a service principal. */
export interface ActingPrincipal {
  kind: "app" | "service";
  subject: string;
  grant: string[];
  ceiling: readonly string[];
  /** The app row, for an app-kind principal: its resource binding is checked. */
  client?: ClientRow;
}

/** `JWT-16`: the exact listed audience and its app (`protocol/resource.ts`). */
export async function resolveResourceApp(deps: Pick<TokenDeps, "clients">, resource: string | undefined): Promise<ResolvedResource> {
  if (resource === undefined || resource === "") {
    throw new OAuthError("invalid_target", "The resource this token is for must be named.");
  }
  const resolved = await resolveResource(deps.clients, resource);
  if (resolved === undefined) {
    throw new OAuthError("invalid_target", "The resource names no app the kernel knows.");
  }
  return resolved;
}

/**
 * A revoked principal mints nothing again; a suspended one mints nothing until
 * it is resumed (`IDN-11`). Both are the grant's `invalid_grant`: the client
 * authenticated, and its grant is what stopped.
 */
export function refuseUnlessLive(principal: ServicePrincipalRow): void {
  if (principal.revokedAt !== undefined) {
    throw new OAuthError("invalid_grant", "The service principal is revoked.");
  }
  if (principal.suspendedAt !== undefined) {
    throw new OAuthError("invalid_grant", "The service principal is suspended.");
  }
}

/**
 * The machine a `subject_token` names, at the exchange: its service principal
 * must be live, so a suspended or revoked client's still-valid token is not
 * exchanged. A subject with no principal row is refused unless it is a client
 * row the kernel holds (an ordinary app's or a metadata document's), whose
 * own token is bounded by its registration, not by a principal.
 */
export async function refuseSubjectPrincipal(
  deps: Pick<TokenDeps, "servicePrincipals" | "clients">,
  subject: string,
): Promise<void> {
  const principal = await deps.servicePrincipals.findById(subject);
  if (principal !== undefined) {
    refuseUnlessLive(principal);
    return;
  }
  if ((await deps.clients.findById(subject)) === undefined) {
    throw new OAuthError("invalid_grant", "The subject token names a service the kernel does not hold.");
  }
}

/** A cloud agent able to mint, with its definition's committed grant and the apps it may reach. */
export interface LiveAgent {
  row: CloudAgentRow;
  grant: readonly string[];
  apps: readonly string[];
}

/**
 * The cloud agent an `agt_` principal is, refusing one that is not active
 * (as-fsy.3); `undefined` for any other principal. Pause is not checked here:
 * the live checks read it, and no token is revoked by it.
 */
export async function liveAgentOf(deps: Pick<TokenDeps, "agents">, id: string): Promise<LiveAgent | undefined> {
  if (!id.startsWith("agt_")) return undefined;
  const agent = deps.agents === undefined ? undefined : await deps.agents.findAgent(id);
  if (agent === undefined || deps.agents === undefined) {
    throw new OAuthError("invalid_grant", "The cloud agent is not one the kernel holds.");
  }
  if (agent.lifecycle !== "active") {
    throw new OAuthError("invalid_grant", "The cloud agent is not active.");
  }
  const definition = await deps.agents.findDefinition(agent.definitionHash);
  if (definition === undefined) throw new OAuthError("invalid_grant", "The cloud agent's definition is not registered.");
  return {
    row: agent,
    grant: definition.grantScopes,
    apps: [...new Set([definition.app, ...appsOf(definition.definition.offered_capabilities)])],
  };
}

/** Refused rather than minted for an unknown subject (`IDN-08`). */
export async function requireUser(deps: Pick<TokenDeps, "users">, subject: string): Promise<KernelUserRow> {
  const user = await deps.users.findBySubject(subject);
  if (user === undefined) {
    throw new OAuthError("invalid_grant", "The grant names a user the kernel does not know.");
  }
  return user;
}

/** What a refused account's families record as their revocation reason. */
export const ACCOUNT_DISABLED_REASON = "account_disabled";

/** How long a client is told to wait when the provider gives no answer about an account. */
export const ACCOUNT_STANDING_RETRY_AFTER_SECONDS = 30;

/**
 * The provider gave no answer about the person's account past the gate's
 * grace: `503` `temporarily_unavailable` with `Retry-After`. Not
 * `invalid_grant`, so an app keeps its session and serves its current access
 * token to `exp` (`IDN-09b`), and nothing is revoked.
 */
export class AccountStandingUnavailable extends OAuthError {
  readonly retryAfterSeconds = ACCOUNT_STANDING_RETRY_AFTER_SECONDS;

  constructor(description = "The identity provider could not confirm the account; retry later.") {
    super("temporarily_unavailable", description);
    this.name = "AccountStandingUnavailable";
  }
}

/**
 * The person a mint names, known (`requireUser`) and still enabled at the
 * identity provider (`IDN-09c`). Every mint that names a person asks
 * it: a code, a refresh, a delegation and a cloud agent's act for a person.
 *
 * A disabled or deleted account is `invalid_grant`, and every refresh family
 * the person holds, on every client, ends with `ACCOUNT_DISABLED_REASON`, so
 * no other session waits for its own refresh. A provider with no answer is
 * `AccountStandingUnavailable` and ends nothing. With no gate composed the
 * person is only required to be known.
 */
export async function requireLivePerson(
  deps: Pick<TokenDeps, "users"> & Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>,
  subject: string,
  now: Date,
): Promise<KernelUserRow> {
  const user = await requireUser(deps, subject);
  await requireLiveAccount(deps, user, now);
  return user;
}

/**
 * The account-standing half of `requireLivePerson`, for a mint that has the
 * person's row already (the kernel's page and inbox tokens): nothing without
 * an account gate; `AccountStandingUnavailable` when the provider gives no
 * answer past the grace; `invalid_grant`, every refresh family revoked, when
 * the person is disabled or gone (`IDN-09c`).
 */
export async function requireLiveAccount(
  deps: Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>,
  user: Pick<KernelUserRow, "subject" | "idpSub">,
  now: Date,
): Promise<void> {
  if (deps.accounts === undefined) return;
  const verdict = await deps.accounts.verdict(user.idpSub);
  if (verdict === "enabled") return;
  if (verdict === "unavailable") throw new AccountStandingUnavailable();
  // Without the store only this mint is refused; every later mint asks again.
  await deps.refreshTokens?.revokeSubjectFamilies(user.subject, ACCOUNT_DISABLED_REASON, now);
  throw new OAuthError("invalid_grant", "The person's account is disabled or no longer exists at the identity provider.");
}

/**
 * The acting grant a `subject_token` delegation for `person` takes (`JWT-17`):
 * an app-kind acting principal needs the person's stored consent, which is the
 * grant unless the composition keeps the client's own (`subjectTokenExchange:
 * "client-grant"`, `identity/policy.ts`); a service principal's own
 * authentication is its proof and its grant the acting one.
 */
export async function personActingGrant(
  deps: Pick<TokenDeps, "consents">,
  acting: ActingPrincipal,
  person: string,
): Promise<string[]> {
  if (acting.kind !== "app") return acting.grant;
  const consent = await deps.consents.find(person, acting.subject);
  if (consent === undefined) {
    throw new OAuthError("invalid_grant", "No consent from this user exists for this client.");
  }
  return kernelIdentity().subjectTokenExchange === "client-grant" ? acting.grant : withoutHumanOnlyScopes(consent.grantedScopes);
}

/**
 * The scopes and roles a grant mints with, resolved once for every minting
 * grant: requested ∩ the person's live grant ∩ the issuance ceiling (∩ the
 * acting grant under delegation, `JWT-17`). The stored grant is a bound, not
 * the answer (`IDN-09`).
 *
 * `roles` is informational (`AUTHZ-03`) and belongs to the person the token is
 * minted for, so only a mint that is not delegated carries any; the same
 * `actingGrant` that makes a mint delegated keeps a service token's roles empty.
 *
 * `grantable` is the same bound with the person's whole live grant as the
 * request: what this client could be granted for them now, whatever was asked
 * (`IDN-09`). It never names a scope past the ceiling or the acting grant.
 */
export async function grantScopes(
  deps: Pick<TokenDeps, "grants">,
  input: {
    /** Whose live grant keys the scopes: the code's or refresh token's subject. */
    subject: string;
    /** The stored grant, or the request's `scope` on a path with none. */
    requested: readonly string[];
    issuance: ClientIssuancePolicy;
    resourceApp: ResolvedResource;
  },
): Promise<{ scopes: string[]; roles: string[]; grantable: string[] }> {
  const appName = input.resourceApp.app.name;
  const effective = await effectiveScopes(deps.grants, input.subject, appName);
  const bound = (requested: readonly string[]) =>
    resolveScopes({
      requested,
      effectivePrincipalGrant: effective,
      issuanceCeiling: input.issuance.ceiling,
      ...(input.issuance.actingGrant === undefined ? {} : { actingClientGrant: input.issuance.actingGrant }),
    });
  const roles =
    input.issuance.actingGrant === undefined
      ? resolveRolesForToken(await roleNameRows(deps.grants, input.subject, appName))
      : [];
  return { scopes: bound(input.requested), roles, grantable: bound(effective) };
}

/**
 * An access token as the endpoint answers with it: the typed facts of the
 * issuance, never the claim bag read back.
 */
export interface IssuedAccessToken {
  token: string;
  scopes: readonly string[];
  /** The life the mint gave it (`JWT-05`): an access token lives its ceiling. */
  expiresIn: number;
  /** An identifier, not a secret (`JWT-08`). */
  jti: string;
}

/** The jti and the lifetime are the mint's own (`JWT-03`, `JWT-05`), so no grant decides them. */
export type MintRequest = Omit<MintTokenInput, "signingKey" | "now" | "issuer" | "jti" | "lifetimeSeconds">;

export async function mintAccess(
  deps: Pick<TokenDeps, "activeSigningKey" | "issuer">,
  now: Date,
  input: MintRequest,
): Promise<IssuedAccessToken> {
  const signingKey = await deps.activeSigningKey(now);
  const jti = prefixedId("tok", now.getTime());
  const { token } = await mintToken({
    ...input,
    jti,
    signingKey,
    now,
    ...(deps.issuer === undefined ? {} : { issuer: deps.issuer }),
  });
  return { token, scopes: input.scopes, expiresIn: accessTokenCeilingSeconds(input.principalType), jti };
}

export function toResponse(issued: IssuedAccessToken, refreshToken?: string, issuedTokenType?: string): TokenResponse {
  return {
    access_token: issued.token,
    token_type: "Bearer",
    expires_in: issued.expiresIn,
    scope: issued.scopes.join(" "),
    ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    ...(issuedTokenType === undefined ? {} : { issued_token_type: issuedTokenType }),
    jti: issued.jti,
  };
}

/** A person's code or refresh answer: the token's own fields and the scopes they could be granted (`IDN-09`). */
export function toPersonResponse(issued: IssuedAccessToken, refreshToken: string, grantable: readonly string[]): TokenResponse {
  return { ...toResponse(issued, refreshToken), grantable_scope: grantable.join(" ") };
}

/**
 * A delegated token for a person (`IDN-04`, `JWT-17`): `sub` the acting
 * principal, `act.sub` the person, scopes requested ∩ the person's live grant
 * ∩ `actingGrant` ∩ the live client ceiling, so a consent older than the
 * current ceiling never raises the delegation past it. No refresh token
 * (`IDN-09`). `envelopeId` is carried when the token derives from a cloud
 * agent's.
 */
export async function mintForPerson(
  deps: Pick<TokenDeps, "grants" | "users" | "activeSigningKey" | "issuer"> & Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>,
  now: Date,
  input: {
    request: Pick<TokenRequest, "scope">;
    acting: ActingPrincipal;
    person: string;
    actingGrant: string[];
    resourceApp: ResolvedResource;
    envelopeId?: string;
  },
): Promise<TokenResponse> {
  const { scopes, roles } = await grantScopes(deps, {
    subject: input.person,
    requested: splitScope(input.request.scope),
    issuance: { ceiling: input.acting.ceiling, actingGrant: input.actingGrant },
    resourceApp: input.resourceApp,
  });
  const user = await requireLivePerson(deps, input.person, now);
  const minted = await mintAccess(deps, now, {
    audience: input.resourceApp.audience,
    subject: input.acting.subject,
    principalType: "service",
    scopes,
    roles,
    act: { sub: user.subject, principal_type: "user" },
    actingGrant: input.actingGrant,
    issuanceCeiling: input.acting.ceiling,
    ...(input.envelopeId === undefined ? {} : { envelopeId: input.envelopeId }),
  });
  return toResponse(minted, undefined, ACCESS_TOKEN_TYPE);
}

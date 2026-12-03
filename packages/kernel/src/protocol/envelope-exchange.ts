/**
 * The token exchange's cloud-agent legs (as-fsy.4, as-8wp.5, `IDN-04`,
 * `IDN-07`, `IDN-14`, `JWT-17`), behind one entry, `exchangeOnEnvelope`:
 *
 * - **The agent's own exchange** (`leg: "agent"`): the agent authenticates
 *   with its own client credentials and presents its envelope, standing and
 *   its own, with the record that founds it. The token is `sub` the agent and
 *   carries `envelope_id`, for an app the envelope names. By mode: on request
 *   (`request_id`), `act.sub` the requester and scopes requested ∩ the
 *   requester's live grant ∩ the agent's committed grant; mandated
 *   (`mandate_id`), `act.sub` the grantor and scopes requested ∩ the scopes of
 *   the mandate's covered capabilities ∩ the agent's grant; own account
 *   (neither), no `act` and scopes requested ∩ the scopes of its
 *   `own_account_capabilities` ∩ its grant.
 * - **A token derived from an agent's** (`leg: "subject"`): an app the act
 *   reached presents the agent's token, or one derived from it, as its
 *   `subject_token`. The envelope must stand and match the token, and only
 *   narrows: the derived token is for an app it names, within the agent's
 *   grant, a mitigation's acts and a mandate's covered capabilities. An
 *   own-account act's token names no person, so its derived token has
 *   `act.sub` the agent itself (`IDN-14a`, `IDN-14d`); any other is a person
 *   delegation as `protocol/token.ts` mints one, carrying the envelope.
 *
 * No leg issues a refresh token (`IDN-09`). Nothing here logs (`JWT-08`).
 */

import { resolveScopes } from "../identity/claims.js";
import { kernelIdentity } from "../identity/policy.js";
import { envelopeNamesApp, readEnvelope } from "../domain/envelopes.js";
import type { EnvelopeState } from "../domain/envelopes.js";
import { OAuthError } from "./oauth.js";
import { splitScope } from "./authorize.js";
import { assertMayTarget } from "./resource.js";
import type { ResolvedResource } from "./resource.js";
import {
  ACCESS_TOKEN_TYPE,
  grantScopes,
  liveAgentOf,
  mintAccess,
  mintForPerson,
  personActingGrant,
  refuseSubjectPrincipal,
  requireLivePerson,
  resolveResourceApp,
  toResponse,
} from "./token-issue.js";
import type { ActingPrincipal, LiveAgent } from "./token-issue.js";
import type { SubjectTokenClaims, TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";

/** What the legs read: the agent and mandate tables, the principals, the grants, and the mint. */
export type EnvelopeExchangeDeps = Pick<
  TokenDeps,
  | "agents"
  | "mandates"
  | "servicePrincipals"
  | "clients"
  | "grants"
  | "users"
  | "consents"
  | "activeSigningKey"
  | "issuer"
> &
  Partial<Pick<TokenDeps, "accounts" | "refreshTokens">>;

type ExchangeFields = Pick<TokenRequest, "scope" | "resource" | "envelopeId" | "requestId" | "mandateId">;

export type EnvelopeExchange =
  | {
      /** The acting principal presents an envelope and its founding record, or is a cloud agent. */
      leg: "agent";
      request: ExchangeFields;
      acting: ActingPrincipal;
      /** The cloud agent the acting principal is, as `liveAgentOf` read it; `undefined` for any other. */
      agent: LiveAgent | undefined;
      now: Date;
    }
  | {
      /** The verified `subject_token` is a cloud agent's, or carries an envelope. */
      leg: "subject";
      request: ExchangeFields;
      acting: ActingPrincipal;
      claims: SubjectTokenClaims;
      now: Date;
    };

/** The one entry: a cloud agent's exchange, or one on a token derived from an agent's. */
export async function exchangeOnEnvelope(deps: EnvelopeExchangeDeps, exchange: EnvelopeExchange): Promise<TokenResponse> {
  if (exchange.leg === "agent") {
    if (exchange.agent === undefined || !presentsRecord(exchange.request)) {
      throw new OAuthError("invalid_request", "A cloud agent exchanges only on its envelope, and only a cloud agent does.");
    }
    return agentExchange(deps, exchange.request, exchange.acting, exchange.agent, exchange.now);
  }
  const { claims } = exchange;
  if (claims.principalType === "agent" && claims.actSub === undefined) {
    return ownAccountDerivedExchange(deps, exchange.request, exchange.acting, claims, exchange.now);
  }
  return personDerivedExchange(deps, exchange.request, exchange.acting, claims, exchange.now);
}

/** Whether a request names an envelope or a record that founds one. */
export function presentsRecord(request: Pick<TokenRequest, "envelopeId" | "requestId" | "mandateId">): boolean {
  return [request.requestId, request.mandateId, request.envelopeId].some((field) => field !== undefined && field !== "");
}

/** An envelope that stands now, or `invalid_grant` (as-fsy.4). */
async function standingEnvelope(deps: EnvelopeExchangeDeps, envelopeId: string, now: Date): Promise<EnvelopeState> {
  const state =
    deps.agents === undefined
      ? undefined
      : await readEnvelope(
          { agents: deps.agents, principals: deps.servicePrincipals, grants: deps.grants, ...(deps.mandates === undefined ? {} : { mandates: deps.mandates }) },
          envelopeId,
          now,
        );
  if (state === undefined || !state.active) {
    throw new OAuthError("invalid_grant", "The authority envelope does not stand.");
  }
  return state;
}

/** An envelope only narrows: a token derived under it is for an app it names (`JWT-16`). */
function assertEnvelopeTarget(state: EnvelopeState, resourceApp: ResolvedResource): void {
  if (!envelopeNamesApp(state, resourceApp.app.name)) {
    throw new OAuthError("invalid_target", "The authority envelope does not reach that app.");
  }
}

/**
 * `JWT-17`, `CAP-31c`: a mitigation envelope's token names the grantor and
 * reaches only the mitigation acts its mandate granted for that act. A
 * request for any scope outside theirs on the target app is refused
 * `invalid_scope`, never quietly narrowed, so a cleanup that asks wider stops
 * before a token exists. Any other envelope passes.
 */
function assertMitigationScope(state: EnvelopeState, request: ExchangeFields, resourceApp: ResolvedResource): void {
  if (state.mitigation === undefined) return;
  const requested = splitScope(request.scope);
  const within = new Set(scopesOfCapabilities(state.mitigation.capabilities, resourceApp.app.name));
  if (requested.length === 0 || requested.some((scope) => !within.has(scope))) {
    throw new OAuthError("invalid_scope", "A mitigation envelope's token asks only the scopes of its mitigation acts.");
  }
}

/**
 * The scopes the capabilities an envelope carries on `app` require, as the
 * kernel's composition declares them (`JWT-17`): what a mandated or
 * own-account token's effective grant is. A capability whose scope the
 * kernel cannot read grants nothing.
 */
function scopesOfCapabilities(capabilities: readonly string[], app: string): string[] {
  const identity = kernelIdentity();
  const scopes = new Set<string>();
  for (const qualified of capabilities) {
    if (!qualified.startsWith(`${app}.`)) continue;
    const required = identity.capability(qualified)?.requiredScope;
    if (required !== undefined) scopes.add(required);
  }
  return [...scopes].sort();
}

async function agentExchange(
  deps: EnvelopeExchangeDeps,
  request: ExchangeFields,
  acting: ActingPrincipal,
  agent: LiveAgent,
  now: Date,
): Promise<TokenResponse> {
  if (request.envelopeId === undefined || request.envelopeId === "") {
    throw new OAuthError("invalid_request", "An agent's exchange names its envelope_id.");
  }
  const requestId = request.requestId === "" ? undefined : request.requestId;
  const mandateId = request.mandateId === "" ? undefined : request.mandateId;
  const state = await standingEnvelope(deps, request.envelopeId, now);
  const founded =
    state.envelope.mode === "on_request"
      ? requestId !== undefined && mandateId === undefined && state.envelope.requestId === requestId
      : state.envelope.mode === "mandated"
        ? mandateId !== undefined && requestId === undefined && state.envelope.mandateId === mandateId
        : requestId === undefined && mandateId === undefined;
  if (!founded || state.agent.id !== acting.subject) {
    throw new OAuthError("invalid_grant", "The envelope is not this agent's, or the record presented does not found it.");
  }
  const resourceApp = await resolveResourceApp(deps, request.resource);
  assertEnvelopeTarget(state, resourceApp);
  assertMitigationScope(state, request, resourceApp);
  const agentGrant = new Set(agent.grant);
  const actingGrant = acting.grant.filter((scope) => agentGrant.has(scope));
  let scopes: string[];
  if (state.envelope.mode === "on_request") {
    ({ scopes } = await grantScopes(deps, {
      subject: state.accountableSub,
      requested: splitScope(request.scope),
      issuance: { ceiling: acting.ceiling, actingGrant },
      resourceApp,
    }));
  } else {
    scopes = resolveScopes({
      requested: splitScope(request.scope),
      effectivePrincipalGrant: scopesOfCapabilities(state.envelope.capabilities, resourceApp.app.name),
      issuanceCeiling: acting.ceiling,
      actingClientGrant: actingGrant,
    });
  }
  // Own account names no person; on request and mandated, the accountable one is a person the kernel holds.
  const act =
    state.envelope.mode === "own_account"
      ? undefined
      : { sub: (await requireLivePerson(deps, state.accountableSub, now)).subject, principal_type: "user" as const };
  const minted = await mintAccess(deps, now, {
    audience: resourceApp.audience,
    subject: acting.subject,
    principalType: "agent",
    scopes,
    roles: [],
    ...(act === undefined ? {} : { act }),
    actingGrant,
    issuanceCeiling: acting.ceiling,
    envelopeId: state.envelope.id,
  });
  return toResponse(minted, undefined, ACCESS_TOKEN_TYPE);
}

/**
 * An own-account act's token as the `subject_token`: the derived token is
 * `sub` the calling app with `act.sub` the agent itself, and its scopes are
 * requested ∩ the calling app's grant ∩ the agent's grant ∩ the scopes of its
 * own-account capabilities on the target app. Admission there holds it to the
 * same envelope.
 */
async function ownAccountDerivedExchange(
  deps: EnvelopeExchangeDeps,
  request: ExchangeFields,
  acting: ActingPrincipal,
  claims: SubjectTokenClaims,
  now: Date,
): Promise<TokenResponse> {
  await refuseSubjectPrincipal(deps, claims.sub);
  const subjectAgent = await liveAgentOf(deps, claims.sub);
  if (subjectAgent === undefined || claims.envelopeId === undefined) {
    throw new OAuthError("invalid_grant", "A cloud agent's token is exchanged only under its envelope.");
  }
  const state = await standingEnvelope(deps, claims.envelopeId, now);
  if (state.envelope.mode !== "own_account" || state.agent.id !== subjectAgent.row.id) {
    throw new OAuthError("invalid_grant", "The subject token does not match its authority envelope.");
  }
  const resourceApp = await resolveResourceApp(deps, request.resource);
  assertMayTarget(acting.client, resourceApp.audience);
  assertEnvelopeTarget(state, resourceApp);
  const agentGrant = new Set(subjectAgent.grant);
  const actingGrant = acting.grant.filter((scope) => agentGrant.has(scope));
  const scopes = resolveScopes({
    requested: splitScope(request.scope),
    effectivePrincipalGrant: scopesOfCapabilities(state.envelope.capabilities, resourceApp.app.name),
    issuanceCeiling: acting.ceiling,
    actingClientGrant: actingGrant,
  });
  const minted = await mintAccess(deps, now, {
    audience: resourceApp.audience,
    subject: acting.subject,
    principalType: "service",
    scopes,
    roles: [],
    act: { sub: subjectAgent.row.id, principal_type: "agent" },
    actingGrant,
    issuanceCeiling: acting.ceiling,
    envelopeId: state.envelope.id,
  });
  return toResponse(minted, undefined, ACCESS_TOKEN_TYPE);
}

/**
 * An on-request or mandated act's token, or one derived from it, as the
 * `subject_token`: the envelope must stand, name the token's person and, for
 * an agent's own token, the same agent. The derived token is a person
 * delegation whose acting grant is also bounded by the agent's committed
 * grant and, mandated, by the mandate's covered capabilities on the target.
 */
async function personDerivedExchange(
  deps: EnvelopeExchangeDeps,
  request: ExchangeFields,
  acting: ActingPrincipal,
  claims: SubjectTokenClaims,
  now: Date,
): Promise<TokenResponse> {
  const person = claims.actSub ?? (claims.principalType === "user" ? claims.sub : undefined);
  if (person === undefined) {
    throw new OAuthError("invalid_request", "The subject token names no user to act for.");
  }
  // A machine's token outlives its principal's suspension by its own lifetime (`IDN-11`).
  if (claims.principalType !== "user") await refuseSubjectPrincipal(deps, claims.sub);
  const subjectAgent = claims.principalType === "agent" ? await liveAgentOf(deps, claims.sub) : undefined;
  if (claims.envelopeId === undefined || (claims.principalType === "agent" && subjectAgent === undefined)) {
    throw new OAuthError("invalid_grant", "A cloud agent's token is exchanged only under its envelope.");
  }
  const envelope = await standingEnvelope(deps, claims.envelopeId, now);
  if (
    envelope.envelope.mode === "own_account" ||
    envelope.accountableSub !== person ||
    (subjectAgent !== undefined && envelope.agent.id !== subjectAgent.row.id)
  ) {
    throw new OAuthError("invalid_grant", "The subject token does not match its authority envelope.");
  }
  const definition = await deps.agents?.findDefinition(envelope.agent.definitionHash);
  const agentGrant = new Set(definition?.grantScopes ?? []);
  let actingGrant = (await personActingGrant(deps, acting, person)).filter((scope) => agentGrant.has(scope));

  const resourceApp = await resolveResourceApp(deps, request.resource);
  assertMayTarget(acting.client, resourceApp.audience);
  assertEnvelopeTarget(envelope, resourceApp);
  assertMitigationScope(envelope, request, resourceApp);
  if (envelope.envelope.mode === "mandated") {
    const covered = new Set(scopesOfCapabilities(envelope.envelope.capabilities, resourceApp.app.name));
    actingGrant = actingGrant.filter((scope) => covered.has(scope));
  }
  return mintForPerson(deps, now, { request, acting, person, actingGrant, resourceApp, envelopeId: envelope.envelope.id });
}

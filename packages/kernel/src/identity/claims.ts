/**
 * The one mint path every grant type uses (`JWT-03`–`JWT-05`, `JWT-11`–`JWT-17`).
 *
 * SECURITY: the lifetime ceiling, the scope intersection (never a union), the
 * required issuance ceiling, the acting-grant re-check and the human-only
 * refusal are all enforced inside `mintToken`, so no caller can skip them.
 * `roles` is informational and never an authorization input (`AUTHZ-03`).
 */

import { SignJWT } from "jose";
import type { JWTPayload } from "jose";
import { JWT_LIFETIME_CEILINGS } from "@yourfriendaaron/capability/jwt";
import { prefixedId } from "../id/ulid.js";
import { kernelIdentity } from "./policy.js";
import type { SigningKeyMaterial } from "../db/identity/keys.js";

/** `JWT-04`; `agent` is a cloud agent, a kernel principal of its own kind (as-fsy). */
export type PrincipalType = "user" | "service" | "agent";

/** `JWT-04`: the delegation claim, optionally nested for a chain. */
export interface DelegationClaim {
  sub: string;
  principal_type: PrincipalType;
  act?: DelegationClaim;
}

/**
 * `JWT-05`'s ceilings, in seconds, read from the capability package's one
 * table. `refresh` is the shared name for a refresh token's ceiling.
 */
export const LIFETIME_CEILING_SECONDS = {
  user_access: JWT_LIFETIME_CEILINGS.user_access,
  service_access: JWT_LIFETIME_CEILINGS.service_access,
  authorization_code: JWT_LIFETIME_CEILINGS.authorization_code,
  refresh_token: JWT_LIFETIME_CEILINGS.refresh,
  agent_refresh_idle: JWT_LIFETIME_CEILINGS.agent_refresh_idle,
} as const;

export type LifetimeKind =
  | "user_access"
  | "service_access"
  | "authorization_code"
  | "refresh_token"
  | "agent_refresh_idle";

export class MintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MintError";
  }
}

export function accessTokenCeilingSeconds(principalType: PrincipalType): number {
  return principalType === "user"
    ? LIFETIME_CEILING_SECONDS.user_access
    : LIFETIME_CEILING_SECONDS.service_access;
}

/**
 * Drop human-only scopes from a programmatic ceiling or acting grant, so a
 * force-seeded grant row can never issue one. Subtractive rather than a throw,
 * so such a row degrades to the ordinary `403` instead of a `500` at mint.
 */
export function withoutHumanOnlyScopes(scopes: readonly string[]): string[] {
  const { isHumanOnlyScope } = kernelIdentity();
  return scopes.filter((scope) => !isHumanOnlyScope(scope));
}

/**
 * Requested ∩ effective grant ∩ issuance ceiling (∩ acting grant under
 * delegation), `JWT-17`. Requested order is preserved so two mints diff cleanly.
 */
export interface ScopeResolutionInput {
  requested: readonly string[];
  effectivePrincipalGrant: readonly string[];
  /** Required: an optional ceiling would make an unbounded mint the default. */
  issuanceCeiling: readonly string[];
  actingClientGrant?: readonly string[];
}

export function resolveScopes(input: ScopeResolutionInput): string[] {
  // `new Set(undefined)` is empty, so a cast-around caller would otherwise mint silently.
  if (input.issuanceCeiling === undefined) {
    throw new Error("resolveScopes requires an issuance ceiling (JWT-17, §9.6)");
  }
  const effective = new Set(input.effectivePrincipalGrant);
  const ceiling = new Set(input.issuanceCeiling);
  const acting = input.actingClientGrant === undefined ? undefined : new Set(input.actingClientGrant);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const scope of input.requested) {
    if (seen.has(scope)) continue;
    if (!effective.has(scope)) continue;
    if (!ceiling.has(scope)) continue;
    if (acting !== undefined && !acting.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out;
}

/** Sorted and deduplicated so the claim is stable across mints. */
export function resolveRolesForToken(
  grants: readonly { role_name: string }[],
): string[] {
  return [...new Set(grants.map((grant) => grant.role_name))].sort();
}

/** `JWT-05` for issued rows (codes, refresh tokens), checked at issue time. */
export function assertLifetime(kind: LifetimeKind, issuedAt: Date, expiresAt: Date): void {
  const seconds = (expiresAt.getTime() - issuedAt.getTime()) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new MintError(`${kind}: expires_at must be after issued_at`);
  }
  const ceiling = LIFETIME_CEILING_SECONDS[kind];
  if (seconds > ceiling) {
    throw new MintError(
      `${kind}: ${seconds}s exceeds the ${ceiling}s ceiling (JWT-05)`,
    );
  }
}

export interface MintTokenInput {
  signingKey: SigningKeyMaterial;
  audience: string;
  subject: string;
  principalType: PrincipalType;
  scopes: readonly string[];
  issuanceCeiling: readonly string[];
  roles?: readonly string[];
  email?: string;
  name?: string;
  act?: DelegationClaim;
  /** Required with `act`: a pre-intersected `scopes` array is not evidence (`JWT-17`). */
  actingGrant?: readonly string[];
  /**
   * A cloud agent's authority envelope (as-fsy): carried by the agent's
   * per-act token and copied into every token derived from it. Only with `act`.
   */
  envelopeId?: string;
  /** Clamped to the ceiling rather than refused (`JWT-05`). */
  lifetimeSeconds?: number;
  issuer?: string;
  jti?: string;
  now?: Date;
}

export interface MintedToken {
  token: string;
  claims: JWTPayload;
}

export async function mintToken(input: MintTokenInput): Promise<MintedToken> {
  if (input.principalType === "user" && (input.email === undefined || input.email === "")) {
    throw new MintError(
      "a user token carries `email` (the kernel's rule, stricter than JWT-04); the verifier supplies it at sign-in",
    );
  }
  if (input.principalType !== "user" && input.email !== undefined) {
    throw new MintError(
      "`email` is carried only when principal_type is `user` (JWT-04)",
    );
  }
  // An own-account act's token is the one an envelope rides with no `act`: the agent acts for itself (`IDN-14d`).
  if (input.envelopeId !== undefined && input.act === undefined && input.principalType !== "agent") {
    throw new MintError(
      "an `envelope_id` names whom a cloud agent acts for, so it is carried only with `act`, or on an agent's own-account token (as-fsy, IDN-14d)",
    );
  }
  if (input.act !== undefined && input.act.sub === input.subject) {
    throw new MintError(
      "a token cannot act for itself: `act.sub` names the effective principal (IDN-04)",
    );
  }
  if (input.act !== undefined && input.actingGrant === undefined) {
    throw new MintError(
      "a token with an `act` claim must carry the acting principal's own grant as `actingGrant` (JWT-17)",
    );
  }
  if (input.issuanceCeiling === undefined) {
    throw new MintError(
      "every mint carries a required issuance ceiling (JWT-17, GRAPH-CAPABILITY-SPEC §9.6)",
    );
  }
  const ceilingScopes = new Set(input.issuanceCeiling);
  // SECURITY: keyed on principal type, not grant path, so no future grant type
  // can mint a human-only scope to a service or a cloud agent by not being listed.
  // A machine's own token (no `act`) holds only what a machine may hold
  // (`IDN-11`), for rows written outside the principal door; a delegated one
  // carries a person's authority, bounded by its acting grant, and only a
  // human-only scope is refused there.
  if (input.principalType !== "user") {
    const { isHumanOnlyScope, machineMayHold } = kernelIdentity();
    const mayCarry = input.act === undefined ? machineMayHold : (scope: string) => !isHumanOnlyScope(scope);
    const refused = [...new Set(input.scopes)].filter((scope) => !mayCarry(scope));
    if (refused.length > 0) {
      throw new MintError(
        `${input.act === undefined ? "scopes no machine may hold" : "human-only scopes"} may not be minted to a service principal (${refused.join(", ")})`,
      );
    }
  }
  const aboveIssuanceCeiling = [...new Set(input.scopes)].filter(
    (scope) => !ceilingScopes.has(scope),
  );
  if (aboveIssuanceCeiling.length > 0) {
    throw new MintError(
      `scopes above the client issuance ceiling are refused (JWT-17, §9.6): ${aboveIssuanceCeiling.join(", ")}`,
    );
  }
  if (input.act !== undefined && input.actingGrant !== undefined) {
    const acting = new Set(input.actingGrant);
    const outside = [...new Set(input.scopes)].filter((scope) => !acting.has(scope));
    if (outside.length > 0) {
      throw new MintError(
        `scopes outside the acting principal's grant are refused (JWT-17): ${outside.join(", ")}`,
      );
    }
  }

  const now = input.now ?? new Date();
  const iat = Math.floor(now.getTime() / 1000);
  const ceiling = accessTokenCeilingSeconds(input.principalType);
  const requested = input.lifetimeSeconds ?? ceiling;
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new MintError(`lifetimeSeconds must be a positive integer, got ${requested}`);
  }
  const lifetime = Math.min(requested, ceiling);
  const exp = iat + lifetime;
  const jti = input.jti ?? prefixedId("tok", now.getTime());

  const issuer = input.issuer ?? kernelIdentity().issuer();

  const payload: JWTPayload = {
    principal_type: input.principalType,
    scopes: [...input.scopes],
    roles: [...(input.roles ?? [])],
    ...(input.principalType === "user" ? { email: input.email } : {}),
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.act === undefined ? {} : { act: serializeAct(input.act) }),
    ...(input.envelopeId === undefined ? {} : { envelope_id: input.envelopeId }),
  };

  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: input.signingKey.algorithm, kid: input.signingKey.keyId })
    .setIssuer(issuer)
    .setAudience(input.audience)
    .setSubject(input.subject)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(jti)
    .sign(input.signingKey.privateKey);

  return {
    token,
    claims: {
      iss: issuer,
      aud: input.audience,
      sub: input.subject,
      iat,
      exp,
      jti,
      ...payload,
    },
  };
}

function serializeAct(act: DelegationClaim): JWTPayload {
  return {
    sub: act.sub,
    principal_type: act.principal_type,
    ...(act.act === undefined ? {} : { act: serializeAct(act.act) }),
  };
}

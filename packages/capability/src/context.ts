/** `AUTHZ-01`. Branded with an unexported symbol so a surface cannot assemble one (compile-time only). */

/** `JWT-04`; `agent` is a cloud agent (as-fsy). */
export type PrincipalType = "user" | "service" | "agent";

/** `AUTHZ-08`. */
export type ClaimStatus = "fresh" | "degraded";

export interface Principal {
  /** `IDN-08`; an `operator:` identity on the bootstrap (`AUD-06d`). */
  readonly sub: string;
  readonly type: PrincipalType;
  /** Informational, never an authorization input. */
  readonly email?: string;
}

/** `AUD-06a`. */
export interface TokenRef {
  readonly jti: string;
  readonly iss: string;
  readonly aud: string;
  readonly exp: number;
  /** The token's `iat`, in seconds; the verifier sets it from the checked claim. */
  readonly iat?: number;
}

export interface AuthzFacts {
  /** Acting (`AUD-06`). */
  readonly principal: Principal;
  /** Effective: what authorization applies to. */
  readonly acting_for: Principal;
  /** Informational; the pipeline never reads roles (`AUTHZ-03`). */
  readonly roles: readonly string[];
  /** Under delegation, already the grant intersection (`JWT-17`). */
  readonly scopes: readonly string[];
  /** No default, so "fresh" is never given by omission. */
  readonly claims: ClaimStatus;
  /** A cloud agent's authority envelope, from the token's `envelope_id` claim. */
  readonly envelope_id?: string;
}

export interface AuthzFields extends AuthzFacts {
  readonly token: TokenRef;
}

/** `AUD-06d`. */
export interface OperatorFields extends AuthzFacts {
  readonly token: null;
}

// Not exported; the name is chosen for the compiler's error message.
declare const fromVerifiedToken: unique symbol;

export type AuthzContext = AuthzFields & { readonly [fromVerifiedToken]: true };

export type OperatorContext = OperatorFields & { readonly [fromVerifiedToken]: true };

/** `JWT-06`. Frozen whole, so nothing after the verifier rewrites a scope or what is audited. */
export function buildAuthzContext(fields: AuthzFields): AuthzContext {
  Object.freeze(fields.principal);
  Object.freeze(fields.acting_for);
  Object.freeze(fields.token);
  Object.freeze(fields.roles);
  Object.freeze(fields.scopes);
  return Object.freeze(fields) as AuthzContext;
}

/** Composition root only. */
export function buildOperatorContext(fields: OperatorFields): OperatorContext {
  Object.freeze(fields.principal);
  Object.freeze(fields.acting_for);
  Object.freeze(fields.roles);
  Object.freeze(fields.scopes);
  return Object.freeze(fields) as OperatorContext;
}

export function isDelegated(ctx: AuthzFacts): boolean {
  return ctx.principal.sub !== ctx.acting_for.sub;
}

/** `CAP-17`: under delegation, one bucket per (client, person), not one they all share. */
export function limiterBucket(ctx: AuthzFacts): string {
  return isDelegated(ctx) ? `${ctx.principal.sub}|${ctx.acting_for.sub}` : ctx.principal.sub;
}

/** Fails closed: anything but "fresh" is degraded. */
export function claimsAreDegraded(ctx: AuthzFacts): boolean {
  return ctx.claims !== "fresh";
}

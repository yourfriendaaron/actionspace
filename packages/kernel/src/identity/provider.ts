/**
 * The identity-provider port: the provider → kernel verifier, the second token
 * system, separate from the kernel → app verifier (`SEC-02`, `SEC-03`).
 *
 * The kernel holds no password, no local account and no social sign-in
 * (`IDN-10`): every person signs in at the organisation's own provider, and the
 * kernel trusts only a provider token this verifier accepts. The port holds
 * what every OIDC provider shares: the issuer allow-list checked on every token,
 * the audience, the key set (a remote JWKS refetched on an unknown `kid`), the
 * pinned algorithms, and the failure reasons. An adapter supplies what differs
 * by vendor: the stable subject claim (`IDN-08`), the email it reads, and the
 * guest and domain gate. There is no built-in adapter.
 *
 * SECURITY: issuer and audience both checked (`JWT-06`); algorithms pinned by
 * the adapter, never read from the token's header (`SEC-03`); token contents
 * are never logged (`JWT-08`), and every failure reaches the caller as one
 * fixed `invalid_token` (`JWT-07`).
 */

import { jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { InvalidToken } from "@yourfriendaaron/capability";
import { personName } from "../domain/people-directory.js";

export type ProviderKeySet = Parameters<typeof jwtVerify>[1];

/** Which half of the gate refused. Internal only: it never reaches the caller (`JWT-07`). */
export type SignInRefusalReason = "guest_marker" | "foreign_domain";

/** The audit row's facts (`AUD-03`): identifiers and a domain, never the local part (`AUD-09`). */
export interface SignInRefusal {
  reason: SignInRefusalReason;
  idpSub: string;
  emailDomain: string | undefined;
  providerTokenId: string | undefined;
}

/** One fixed message for both refusal reasons; only the operator log names the reason. */
const SIGN_IN_REFUSED = "the sign-in was refused";

/** Operator-log reason: each value names a control, never a token or claim value (`SEC-05`, `JWT-08`). */
export type SignInFailureReason =
  | "audience_mismatch"
  | "issuer_mismatch"
  | "signature_invalid"
  | "token_expired"
  | "token_not_yet_valid"
  | "algorithm_rejected"
  | "jwks_unavailable"
  | "malformed_token"
  | "missing_subject"
  | "missing_email"
  | "refused_guest"
  | "refused_foreign_domain"
  | "refusal_audit_failed"
  | "upsert_failed"
  | "invite_redeem_failed"
  | "step_up_claim_missing"
  | "lookup_failed"
  | "fresh_login_auth_time_missing"
  | "fresh_login_auth_time_stale"
  | "unknown";

/** The caller still sees `invalid_token` with a fixed detail (`JWT-07`); only `signInReason` is logged. */
export class SignInVerificationFailed extends InvalidToken {
  readonly signInReason: SignInFailureReason;
  constructor(reason: SignInFailureReason, detail?: string) {
    super(detail, "unverified");
    this.signInReason = reason;
  }
}

/** A failure after verification. `cause` is carried, never logged; messages are fixed. */
export class SignInSessionFailed extends Error {
  readonly reason: SignInFailureReason;
  constructor(reason: SignInFailureReason, cause: unknown) {
    super("the sign-in could not be completed", cause === undefined ? undefined : { cause });
    this.name = "SignInSessionFailed";
    this.reason = reason;
  }
}

/** Verified but not allowed. Distinct from `InvalidToken` because only a refusal writes an audit row. */
export class SignInRefused extends Error {
  readonly refusal: SignInRefusal;
  constructor(refusal: SignInRefusal) {
    super(SIGN_IN_REFUSED);
    this.name = "SignInRefused";
    this.refusal = refusal;
  }
}

/** Internal tag so `verificationReason` recognises a key-resolution failure. */
class ProviderKeyResolutionFailed extends Error {
  constructor(cause: unknown) {
    super(
      "the provider key set could not be read",
      cause === undefined ? undefined : { cause },
    );
    this.name = "ProviderKeyResolutionFailed";
  }
}

/**
 * Tag every resolver throw as `jwks_unavailable`: jose's remote JWKS throws
 * transport and non-200 failures without a JWKS code. Signature and claim
 * failures happen after the resolver returns, so they keep their own codes.
 */
export function taggingKeyResolver(resolver: ProviderKeySet): ProviderKeySet {
  if (typeof resolver !== "function") return resolver;
  const resolve = resolver;
  return async (...args: Parameters<typeof resolve>) => {
    try {
      return await resolve(...args);
    } catch (error) {
      throw new ProviderKeyResolutionFailed(error);
    }
  };
}

/** Reads only the stable jose `code` and claim name; anything unmapped is `unknown` (`SEC-05`). */
function verificationReason(error: unknown): SignInFailureReason {
  if (error instanceof ProviderKeyResolutionFailed) return "jwks_unavailable";
  const code = (error as { code?: unknown } | undefined)?.code;
  switch (code) {
    case "ERR_JWT_EXPIRED":
      return "token_expired";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED": {
      const claim = (error as { claim?: unknown }).claim;
      if (claim === "iss") return "issuer_mismatch";
      if (claim === "aud") return "audience_mismatch";
      if (claim === "exp") return "token_expired";
      if (claim === "nbf") return "token_not_yet_valid";
      if (claim === "auth_time" || claim === "acr" || claim === "nonce") return "step_up_claim_missing";
      return "unknown";
    }
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return "signature_invalid";
    case "ERR_JWKS_NO_MATCHING_KEY":
    case "ERR_JWKS_INVALID":
    case "ERR_JWKS_TIMEOUT":
    case "ERR_JWKS_MULTIPLE_MATCHING_KEYS":
      return "jwks_unavailable";
    case "ERR_JOSE_ALG_NOT_ALLOWED":
    case "ERR_JOSE_NOT_SUPPORTED":
      return "algorithm_rejected";
    case "ERR_JWS_INVALID":
    case "ERR_JWT_INVALID":
    case "ERR_JWK_INVALID":
      return "malformed_token";
    default:
      return "unknown";
  }
}

/** The person a provider token names, after the gate. */
export interface ProviderIdentity {
  /** The adapter's stable subject, never the email: it survives renames (`IDN-08`). */
  idpSub: string;
  /** Informational (`JWT-04`): never a primary key, never an authorization input. */
  email: string;
  displayName?: string | undefined;
  /** Seconds since the epoch the person last authenticated, when the token says (`auth_time`). */
  authTime?: number | undefined;
  /** The authentication context class the provider reports (`acr`). */
  acr?: string | undefined;
  /** The `nonce` the relying party sent, echoed. */
  nonce?: string | undefined;
}

export interface ProviderVerifyOptions {
  /** Claims the token must carry, beyond the port's own checks; a missing one is `step_up_claim_missing`. */
  requiredClaims?: readonly string[];
}

export type ProviderTokenVerifier = ((token: string, options?: ProviderVerifyOptions) => Promise<ProviderIdentity>) & {
  /**
   * The adapter's word that this provider re-authenticates on `max_age=0` and
   * `prompt=login` and reports `auth_time`, so the first sign-in after a
   * person's cut-off can be held to a fresh login (`IDN-10a`). Absent, the
   * kernel cannot prove one and signs the person in as before.
   */
  readonly freshLogin?: boolean;
};

/** What an adapter supplies to the port. */
export interface OidcProviderProfile {
  /**
   * Every issuer a token may carry, exact strings. Checked on each token, so a
   * provider's multi-tenant endpoint is never an issuer here.
   */
  issuers: readonly string[];
  /** The kernel's client id at the provider; read at the first verification. */
  audience: () => string;
  /**
   * The provider's keys: a remote JWKS (refetched on an unknown `kid`), wrapped
   * in `taggingKeyResolver` so a fetch failure reads as `jwks_unavailable`, or
   * fixture keys.
   */
  keys: ProviderKeySet;
  /** Pinned here rather than read from the token's header (`SEC-03`). */
  algorithms: readonly string[];
  /**
   * The stable subject the person is keyed on, read from the verified claims.
   * `undefined` is `missing_subject`; a claim that contradicts the issuer
   * throws `SignInVerificationFailed` itself.
   */
  subject(payload: JWTPayload): string | undefined;
  /** The guest and domain gate. Throws `SignInRefused`; runs before the email is derived. */
  gate(payload: JWTPayload, idpSub: string): void;
  /**
   * The email the session carries; `undefined` is `missing_email`. Only an
   * address the provider verified, or one its gate holds to the tenant's own
   * domain: an automatic grant (`AUTHZ-14`) grants on its domain.
   */
  email(payload: JWTPayload): string | undefined;
  /** Whether the provider honours a fresh-login request and reports `auth_time` (`ProviderTokenVerifier.freshLogin`). */
  freshLogin?: boolean;
}

/** `JWT-06` step 5's skew allowance, applied to the provider's clock. */
export const CLOCK_TOLERANCE_SECONDS = 60;

/** The port's one verifier over an adapter's profile. */
export function createOidcVerifier(profile: OidcProviderProfile): ProviderTokenVerifier {
  if (profile.issuers.length === 0) throw new Error("an identity provider names at least one issuer");
  if (profile.algorithms.length === 0) throw new Error("an identity provider pins at least one algorithm");
  const issuers = [...profile.issuers];
  const algorithms = [...profile.algorithms];
  const keys = profile.keys;
  // Read lazily: a job-mode runtime builds this verifier, never verifies, and has no client id.
  let audience: string | undefined;

  const verify = async (token: string, options?: ProviderVerifyOptions): Promise<ProviderIdentity> => {
    audience ??= profile.audience();
    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(token, keys, {
        issuer: issuers,
        audience,
        algorithms,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        ...(options?.requiredClaims === undefined ? {} : { requiredClaims: [...options.requiredClaims] }),
      });
      payload = verified.payload;
    } catch (error) {
      throw new SignInVerificationFailed(verificationReason(error));
    }

    const idpSub = profile.subject(payload);
    if (idpSub === undefined || idpSub === "") {
      throw new SignInVerificationFailed(
        "missing_subject",
        "the provider token carries no stable subject claim",
      );
    }
    // Before the email is derived or anything is provisioned.
    profile.gate(payload, idpSub);
    const email = profile.email(payload);
    if (email === undefined || !email.includes("@")) {
      throw new SignInVerificationFailed(
        "missing_email",
        "the provider token carries no usable email claim",
      );
    }
    const nameValue = payload["name"];
    const authTime = payload["auth_time"];
    const acr = payload["acr"];
    const nonce = payload["nonce"];
    return {
      idpSub,
      email,
      displayName: personName(nameValue),
      authTime: typeof authTime === "number" && Number.isFinite(authTime) ? authTime : undefined,
      acr: typeof acr === "string" && acr !== "" ? acr : undefined,
      nonce: typeof nonce === "string" && nonce !== "" ? nonce : undefined,
    };
  };
  return profile.freshLogin === true ? Object.assign(verify, { freshLogin: true as const }) : verify;
}

/**
 * A step-up sign-in (as-fsy.6, `IDN-13a`): a fresh login at the provider, at the
 * authentication context the deployment names. `max_age=0` makes the
 * provider authenticate again whatever session it holds; `acr_values` asks
 * for the context. Whether a provider honours `acr_values` is the adapter's
 * to state; the kernel verifies what comes back by hand (`checkStepUp`) and
 * refuses a token that names no `acr`.
 */
export interface StepUpRequest {
  readonly maxAge: 0;
  readonly acrValues: readonly string[];
}

/** A provider's step-up, per adapter in the composition's config. */
export interface StepUpConfig {
  /** Sent as `acr_values`, in preference order. */
  acrValues: readonly string[];
  /** The `acr` values a confirmation accepts back; anything else is refused. */
  acceptedAcr: readonly string[];
}

/** The claims a step-up token must carry; jose refuses a token missing one. */
export const STEP_UP_REQUIRED_CLAIMS: readonly string[] = ["auth_time", "acr", "nonce"];

/**
 * The provider authorize parameters that ask for a fresh login whatever
 * session the provider holds: OIDC `max_age=0`, and `prompt=login` for a
 * provider that does not honour `max_age`. Neither proves anything on return:
 * the kernel reads `auth_time` from the verified token.
 */
export function freshLogin(): Record<string, string> {
  return { max_age: "0", prompt: "login" };
}

/** The provider authorize parameters a step-up adds to the sign-in leg's. */
export function stepUp(request: StepUpRequest): Record<string, string> {
  if (request.acrValues.length === 0) throw new Error("a step-up names at least one authentication context");
  return { ...freshLogin(), acr_values: request.acrValues.join(" ") };
}

/** Why a verified step-up token does not prove a fresh login at the context asked for. Never a claim value (`JWT-08`). */
export type StepUpRefusal = "acr_missing" | "acr_not_accepted" | "auth_time_missing" | "auth_time_stale" | "nonce_mismatch";

/**
 * The by-hand checks jose does not make: `maxTokenAge` reads `iat`, never
 * `auth_time`. The login happened at or after the step-up started and no later
 * than the check (each less the clock skew: a future `auth_time` proves nothing),
 * the `nonce` is the one sent, and the `acr` is one the deployment accepts.
 * No `acr` is a refusal: a provider that reports none proves no context.
 */
export function checkStepUp(
  identity: Pick<ProviderIdentity, "authTime" | "acr" | "nonce">,
  expected: { nonce: string; startedAt: Date; acceptedAcr: readonly string[]; now: Date },
): StepUpRefusal | undefined {
  if (identity.nonce === undefined || identity.nonce !== expected.nonce) return "nonce_mismatch";
  if (identity.authTime === undefined) return "auth_time_missing";
  if (
    identity.authTime * 1000 < expected.startedAt.getTime() - CLOCK_TOLERANCE_SECONDS * 1000 ||
    identity.authTime * 1000 > expected.now.getTime() + CLOCK_TOLERANCE_SECONDS * 1000
  ) {
    return "auth_time_stale";
  }
  if (identity.acr === undefined) return "acr_missing";
  if (!expected.acceptedAcr.includes(identity.acr)) return "acr_not_accepted";
  return undefined;
}

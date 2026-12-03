/**
 * The Google Workspace adapter for the identity-provider port
 * (`identity/provider.ts`).
 *
 * - Issuer: Google signs ID tokens under `https://accounts.google.com` and,
 *   for older integrations, `accounts.google.com`; both are accepted, and no
 *   other.
 * - Subject: a person is keyed on `sub`, unique among all Google accounts and
 *   never reused; the email is informational (`JWT-04`), since one account
 *   holds different addresses over time.
 * - Keys: Google's JWKS, refetched on an unknown `kid` once the cooldown since
 *   the last fetch has passed. RS256 only.
 * - Gate: the `hd` claim, the account's Workspace domain, equals the
 *   organisation's own, checked here on the verified token and never trusted
 *   from the sign-in request's `hd` hint; an account outside any Workspace
 *   carries no `hd` and is refused. The email must be verified. The email's
 *   own domain decides nothing: a Workspace account may hold an address on an
 *   alias domain, and only `hd` names the organisation.
 *
 * Group membership is not in Google's token, so this adapter reads none.
 *
 * SECURITY: no human credential is handled (`IDN-10`); token contents are
 * never logged (`JWT-08`).
 */

import { createRemoteJWKSet, customFetch } from "jose";
import type { FetchImplementation, JWTPayload } from "jose";
import { createOidcVerifier, SignInRefused, SignInVerificationFailed, taggingKeyResolver } from "../../identity/provider.js";
import type { ProviderKeySet, ProviderTokenVerifier } from "../../identity/provider.js";

export {
  SignInRefused,
  SignInSessionFailed,
  SignInVerificationFailed,
} from "../../identity/provider.js";
export type {
  ProviderIdentity,
  ProviderKeySet,
  ProviderTokenVerifier,
  SignInFailureReason,
  SignInRefusal,
  SignInRefusalReason,
} from "../../identity/provider.js";

/** Both spellings Google's ID tokens carry in `iss`. */
export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;

/** `SEC-03`: RS256 only, Google's one ID-token algorithm; a named constant so the conformance lint reads it as pinned. */
export const GOOGLE_ALGORITHMS = ["RS256"] as const;

/** The `jwks_uri` Google's discovery document names. */
export const GOOGLE_JWKS_URI = "https://www.googleapis.com/oauth2/v3/certs";

/** The sign-in leg's endpoints, from Google's discovery document, for the composition's `ProviderConfig`. */
export const GOOGLE_AUTHORIZE_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/** `email` is what puts `email` and `email_verified` in the ID token; no Google API scope is asked for. */
export const GOOGLE_SIGN_IN_SCOPES: readonly string[] = ["openid", "email", "profile"];

/** jose's default: an unknown `kid` refetches at most once per 30 seconds. */
export const DEFAULT_JWKS_COOLDOWN_MS = 30_000;

export interface GoogleVerifierConfig {
  /** The kernel's OAuth client id at Google: a value, or a function read at the first verification. */
  audience: string | (() => string);
  /** The organisation's Workspace domain, the exact `hd` its people's tokens carry, without `@`. */
  hostedDomain: string;
  /** Fixture keys; otherwise the remote JWKS at `jwksUri`. */
  keys?: ProviderKeySet;
  /** Defaults to `GOOGLE_JWKS_URI`. */
  jwksUri?: string;
  /** The JWKS fetch, for a fixture provider. */
  fetch?: FetchImplementation;
  /** The least time between two fetches an unknown `kid` may trigger. */
  jwksCooldownMs?: number;
}

function refuseConfig(why: string): never {
  throw new Error(`the Google identity provider is misconfigured: ${why}`);
}

function domainOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = value.lastIndexOf("@");
  return at === -1 ? undefined : value.slice(at + 1).toLowerCase();
}

/** Google's ID tokens carry no `jti`; one is read when present. */
function providerTokenId(payload: JWTPayload): string | undefined {
  return typeof payload.jti === "string" && payload.jti !== "" ? payload.jti : undefined;
}

/**
 * True only for a verified email. The claim is a JSON boolean in the ID
 * token; Google's own examples also print it as the string `"true"`, which is
 * read the same. Anything else is unverified.
 */
function emailVerified(payload: JWTPayload): boolean {
  const value = payload["email_verified"];
  return value === true || value === "true";
}

/**
 * The organisation gate. Fails closed: no `hd`, or an `hd` naming another
 * domain, is a refusal before anything is provisioned. The refusal names a
 * domain only, never the local part (`AUD-09`).
 */
function assertSignInAllowed(payload: JWTPayload, idpSub: string, hostedDomain: string): void {
  const hd = payload["hd"];
  if (typeof hd === "string" && hd.toLowerCase() === hostedDomain) return;
  throw new SignInRefused({
    reason: "foreign_domain",
    idpSub,
    emailDomain: typeof hd === "string" && hd !== "" ? hd.toLowerCase() : domainOf(payload["email"]),
    providerTokenId: providerTokenId(payload),
  });
}

/** The Google profile over the port's one verifier. */
export function createGoogleVerifier(config: GoogleVerifierConfig): ProviderTokenVerifier {
  // Read once, so one process cannot admit and refuse the same identity.
  const hostedDomain = config.hostedDomain.trim().toLowerCase();
  if (hostedDomain === "" || hostedDomain !== config.hostedDomain.toLowerCase() || hostedDomain.includes("@")) {
    refuseConfig("the hosted domain is empty, padded or carries an @");
  }
  if (hostedDomain === "*") refuseConfig("the hosted domain names every Workspace, not the organisation's own");
  const keys =
    config.keys ??
    taggingKeyResolver(
      createRemoteJWKSet(new URL(config.jwksUri ?? GOOGLE_JWKS_URI), {
        cooldownDuration: config.jwksCooldownMs ?? DEFAULT_JWKS_COOLDOWN_MS,
        ...(config.fetch === undefined ? {} : { [customFetch]: config.fetch }),
      }),
    );
  const audience = config.audience;

  return createOidcVerifier({
    // Google documents no forced re-login and sends `auth_time` only on request
    // behind an admin setting, so a fresh login cannot be proven (`IDN-10a`).
    freshLogin: false,
    issuers: GOOGLE_ISSUERS,
    audience: typeof audience === "string" ? () => audience : audience,
    keys,
    algorithms: GOOGLE_ALGORITHMS,
    subject(payload) {
      return typeof payload.sub === "string" && payload.sub !== "" ? payload.sub : undefined;
    },
    gate(payload, idpSub) {
      assertSignInAllowed(payload, idpSub, hostedDomain);
    },
    email(payload) {
      const value = payload["email"];
      if (typeof value !== "string") return undefined;
      if (!emailVerified(payload)) {
        throw new SignInVerificationFailed("missing_email", "the provider token carries no verified email");
      }
      return value;
    },
  });
}

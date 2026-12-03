/**
 * The Microsoft Entra ID adapter for the identity-provider port
 * (`identity/provider.ts`).
 *
 * - Issuer: one v2.0 issuer per allowed tenant,
 *   `https://login.microsoftonline.com/<tenant>/v2.0`, checked on every token.
 *   `common`, `organizations` and `consumers` are sign-in endpoints, never
 *   issuers, and are refused as a tenant.
 * - Subject: a person is keyed on `(tid, oid)`. `oid` is stable across the
 *   person's renames and across clients, where `sub` is pairwise per client;
 *   `oid` is unique only within its tenant, so `tid` is read too, and must
 *   name the tenant whose issuer the token carries.
 * - Keys: the tenant's JWKS, refetched on an unknown `kid` once the cooldown
 *   since the last fetch has passed. RS256 only.
 * - Gate: Entra's B2B guest marker in any address claim, then the
 *   organisation's own email domain on every present address claim. The email
 *   is informational (`JWT-04`): Entra's `email` claim is mutable and
 *   unverified, so it never keys a person.
 *
 * SECURITY: no human credential is handled (`IDN-10`); token contents are
 * never logged (`JWT-08`).
 */

import { createRemoteJWKSet, customFetch } from "jose";
import type { FetchImplementation, JWTPayload } from "jose";
import { createOidcVerifier, SignInRefused, SignInVerificationFailed, taggingKeyResolver } from "../../identity/provider.js";
import type {
  ProviderIdentity,
  ProviderKeySet,
  ProviderTokenVerifier,
  SignInRefusalReason,
} from "../../identity/provider.js";

export {
  SignInRefused,
  SignInSessionFailed,
  SignInVerificationFailed,
} from "../../identity/provider.js";
export type {
  ProviderKeySet,
  SignInFailureReason,
  SignInRefusal,
  SignInRefusalReason,
} from "../../identity/provider.js";
export { signInWithProviderToken as signInWithEntraToken } from "../../identity/sign-in.js";
export type { SignInDeps, SignInResult } from "../../identity/sign-in.js";

/** `SEC-03`: RS256 only; a named constant so the conformance lint reads it as pinned. */
export const ENTRA_ALGORITHMS = ["RS256"] as const;

/**
 * Entra's B2B guest UPN marker (`mallory_evil.test#EXT#@example.com`). Checked
 * independently of the domain: a guest's UPN ends in the tenant's own domain.
 */
export const GUEST_UPN_MARKER = "#EXT#";

/**
 * SECURITY: every present address claim is checked, not the first in
 * derivation order, so controlling which claims are present can only make the
 * gate stricter. A UPN on an unverified domain is refused (fail closed).
 */
export const SIGN_IN_EMAIL_CLAIMS = ["preferred_username", "email", "upn"] as const;

/** Entra's sign-in endpoints that name no tenant: never an issuer. */
const NOT_TENANTS = new Set(["common", "organizations", "consumers"]);

const LOGIN_HOST = "https://login.microsoftonline.com";

/** jose's default: an unknown `kid` refetches at most once per 30 seconds. */
export const DEFAULT_JWKS_COOLDOWN_MS = 30_000;

/** @deprecated `ProviderIdentity`, which this aliases. */
export type EntraIdentity = ProviderIdentity;
/** @deprecated `ProviderTokenVerifier`, which this aliases. */
export type EntraTokenVerifier = ProviderTokenVerifier;

/** One allowed tenant: its directory id and, when not the default v2.0 one, its exact issuer. */
export interface EntraTenant {
  id: string;
  issuer?: string;
}

/**
 * - `"tenant-and-object"` keys a person on `<tid>:<oid>` and requires `tid`.
 * - `"object"` keys a person on `oid` alone, for a kernel whose stored people
 *   are keyed so; it allows exactly one tenant, which makes `oid` unique, and
 *   refuses a token whose `tid`, when present, names another.
 */
export type EntraStableSubject = "tenant-and-object" | "object";

export interface EntraVerifierConfig {
  /** The allowed tenants; at least one. */
  tenants: readonly EntraTenant[];
  /** The kernel's client id at Entra: a value, or a function read at the first verification. */
  audience: string | (() => string);
  /** The organisation's email domain, without `@`. */
  allowedEmailDomain: string;
  /** Fixture keys; otherwise the remote JWKS at `jwksUri`. */
  keys?: ProviderKeySet;
  /** Defaults to the one tenant's discovery keys, or the shared keys for several tenants. */
  jwksUri?: string;
  /** The JWKS fetch, for a fixture provider. */
  fetch?: FetchImplementation;
  /** The least time between two fetches an unknown `kid` may trigger. */
  jwksCooldownMs?: number;
  /** Defaults to `"tenant-and-object"`. */
  stableSubject?: EntraStableSubject;
}

/** A tenant's v2.0 issuer. */
export function entraIssuerFor(tenantId: string): string {
  return `${LOGIN_HOST}/${tenantId}/v2.0`;
}

/** A tenant's discovery keys. */
export function entraJwksUriFor(tenantId: string): string {
  return `${LOGIN_HOST}/${tenantId}/discovery/v2.0/keys`;
}

function refuseConfig(why: string): never {
  throw new Error(`the Entra identity provider is misconfigured: ${why}`);
}

function domainOf(value: string): string | undefined {
  const at = value.lastIndexOf("@");
  return at === -1 ? undefined : value.slice(at + 1).toLowerCase();
}

/** The provider token's own id. Entra v2 spells it `uti`; OIDC spells it `jti`. */
function providerTokenId(payload: JWTPayload): string | undefined {
  for (const claim of ["uti", "jti"] as const) {
    const value = payload[claim];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The organisation-domain gate. Issuer pinning does not exclude a B2B guest,
 * so this runs before provisioning and fails closed. The guest marker is
 * checked across every claim before any domain; the domain test is an exact
 * `@` + domain suffix on an address with one `@`, never a substring, so
 * `ada@example.com@<domain>` is foreign.
 */
function assertSignInAllowed(payload: JWTPayload, idpSub: string, allowedDomain: string): void {
  const refuse = (reason: SignInRefusalReason, value: string): never => {
    throw new SignInRefused({
      reason,
      idpSub,
      emailDomain: domainOf(value),
      providerTokenId: providerTokenId(payload),
    });
  };

  const present: string[] = [];
  for (const claim of SIGN_IN_EMAIL_CLAIMS) {
    const value = payload[claim];
    if (typeof value === "string" && value !== "") present.push(value);
  }
  // Case-insensitive: the marker is a directory convention, not a protocol constant.
  for (const value of present) {
    if (value.toUpperCase().includes(GUEST_UPN_MARKER)) refuse("guest_marker", value);
  }
  // The length test refuses a bare `@<domain>`; the one-`@` test refuses an address whose local part holds another.
  const suffix = `@${allowedDomain}`;
  for (const value of present) {
    if (value.length <= suffix.length || value.indexOf("@") !== value.lastIndexOf("@") || !value.toLowerCase().endsWith(suffix)) {
      refuse("foreign_domain", value);
    }
  }
}

function checkedTenants(tenants: readonly EntraTenant[]): Map<string, string> {
  if (tenants.length === 0) refuseConfig("no tenant is allowed");
  const byIssuer = new Map<string, string>();
  for (const tenant of tenants) {
    const id = tenant.id.trim();
    if (id === "" || id !== tenant.id) refuseConfig("a tenant id is empty or padded");
    if (NOT_TENANTS.has(id.toLowerCase())) refuseConfig(`"${id}" is a sign-in endpoint, not a tenant`);
    const issuer = tenant.issuer ?? entraIssuerFor(id);
    const segments = issuer.toLowerCase().split("/");
    if (segments.some((segment) => NOT_TENANTS.has(segment))) {
      refuseConfig("an issuer names a sign-in endpoint, not a tenant");
    }
    if (byIssuer.has(issuer)) refuseConfig("two tenants share an issuer");
    byIssuer.set(issuer, id);
  }
  return byIssuer;
}

/** The Entra profile over the port's one verifier. */
export function createEntraVerifier(config: EntraVerifierConfig): ProviderTokenVerifier {
  const tenantByIssuer = checkedTenants(config.tenants);
  const stableSubject = config.stableSubject ?? "tenant-and-object";
  if (stableSubject === "object" && tenantByIssuer.size !== 1) {
    refuseConfig("a person keyed on oid alone needs exactly one tenant");
  }
  // Read once, so one process cannot admit and refuse the same identity.
  const allowedEmailDomain = config.allowedEmailDomain.toLowerCase();
  if (allowedEmailDomain === "" || allowedEmailDomain.includes("@")) {
    refuseConfig("the email domain is empty or carries an @");
  }
  const only = config.tenants.length === 1 ? config.tenants[0] : undefined;
  const keys =
    config.keys ??
    taggingKeyResolver(
      createRemoteJWKSet(new URL(config.jwksUri ?? entraJwksUriFor(only?.id ?? "common")), {
        cooldownDuration: config.jwksCooldownMs ?? DEFAULT_JWKS_COOLDOWN_MS,
        ...(config.fetch === undefined ? {} : { [customFetch]: config.fetch }),
      }),
    );
  const audience = config.audience;

  return createOidcVerifier({
    // Entra re-authenticates on `prompt=login` and reports `auth_time` once the
    // app registration names it as an optional ID token claim (`IDN-10a`).
    freshLogin: true,
    issuers: [...tenantByIssuer.keys()],
    audience: typeof audience === "string" ? () => audience : audience,
    keys,
    algorithms: ENTRA_ALGORITHMS,
    subject(payload) {
      const oid = payload["oid"];
      if (typeof oid !== "string" || oid === "") return undefined;
      // The verifier admitted `iss` from the allow-list, so it names a tenant.
      const tenant = tenantByIssuer.get(String(payload.iss));
      const tid = payload["tid"];
      if (tid !== undefined && tid !== tenant) {
        throw new SignInVerificationFailed("issuer_mismatch");
      }
      if (stableSubject === "object") return oid;
      if (tid === undefined) return undefined;
      return `${tid}:${oid}`;
    },
    gate(payload, idpSub) {
      assertSignInAllowed(payload, idpSub, allowedEmailDomain);
    },
    email(payload) {
      const value = payload["preferred_username"] ?? payload["email"] ?? payload["upn"];
      return typeof value === "string" ? value : undefined;
    },
  });
}

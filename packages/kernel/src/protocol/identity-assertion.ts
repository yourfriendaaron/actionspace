/**
 * The identity-assertion grant: an Identity Assertion JWT Authorization Grant
 * (ID-JAG, draft-ietf-oauth-identity-assertion-authz-grant) presented at
 * `/token` over RFC 7523's jwt-bearer grant, so a person signed in to an
 * organisation's assistant reaches an app's MCP server signed in, with no
 * consent page ("auto-connect"). Transport-free, like `device.ts`: `token.ts`
 * authenticates the client and hands over.
 *
 * Opt-in twice. The composition names one trusted issuer
 * (`KernelCompositionConfig.identityAssertion`); without one the grant is
 * `unsupported_grant_type` and the metadata does not list it. Each
 * client-metadata allowlist entry opts in with `identity_assertion: true`;
 * the operator's opt-in for that app stands in for the consent page, so no
 * consent row is read or written. Only a client known by its metadata
 * document (`client-metadata.ts`) presents one.
 *
 * Validation runs in the order the assertion's consumer guide gives, every
 * failure `invalid_grant` (RFC 7523 §3), each description naming its cause
 * and never a claim's value:
 *   1. `iss` equals the trusted issuer as an exact string, before any fetch.
 *   2. Keys from the issuer's own discovery document (`issuer` equal to `iss`,
 *      an https `jwks_uri`), never from the assertion's header (`jku`, `jwk`,
 *      `x5u` are ignored). Both are fetched through `pinnedGet`
 *      (`client-metadata-fetch.ts`) under one deadline each, cached for their
 *      `Cache-Control` freshness within a ceiling, and an unknown `kid`
 *      fetches the key set again once the cooldown since the last fetch passed.
 *   3. ES256 or RS256 only (`SEC-03`); `none` and HMAC are refused.
 *   4. `typ` is `oauth-id-jag+jwt`.
 *   5. `aud` is the kernel's issuer, a string or a one-element array.
 *   6. `client_id` is the authenticated client's id.
 *   7. `sub` is present. The person is found by `email`, never `sub`; `sub`
 *      keys the account's link to them.
 *   8. `exp` not passed, `iat` not in the future, `nbf` passed, 60 s of skew.
 *   9. `jti` present and spent once per issuer in the database, until `exp`
 *      plus the skew; a store that cannot answer is `server_error`, never an
 *      acceptance.
 *
 * The person: the `email` claim names exactly one kernel user by the address
 * their provider sign-in stored (whole, case ignored). When none has it and
 * the composition names alias domains, an address in one of them goes to the
 * identity provider's directory (`AccountDirectory.ownersOfAddress`): exactly
 * one enabled account must hold it. A directory that fails or passes
 * `ALIAS_LOOKUP_DEADLINE_MS` is a `503` to retry, never a match. An account
 * that never signed in to the kernel signs in here for the first time when an
 * automatic grant gives the address the directory says it signs in with
 * (`AddressOwner.signInAddress`) a role on the app the request names: its
 * kernel user is created keyed on the directory's subject, as a provider
 * sign-in would key it, its automatic grants applied and the invites held
 * for that address redeemed (`IdentityAssertionAccess.firstSignIn`); with no
 * such grant it is refused and nothing is written. An assertion carries no
 * name, so once an exchange is accepted a person the kernel holds no name
 * for takes the directory's (`IdentityAssertionAccess.nameUnnamed`). Either
 * way the person is still enabled at the identity provider (`IDN-09c`). A person whose
 * sessions an administrator ended (`end_person_sessions`) is refused until
 * they sign in to the kernel again: an assertion proves no fresh login
 * (`IDN-10a`), and `last_seen_at` is the last provider sign-in the kernel
 * accepted.
 *
 * The link: the account an assertion names (`iss`, `sub`) stays linked to the
 * one person it first signed in (`identity_assertion_link`), so an address or
 * alias the provider later gives to someone else never brings that account to
 * them, and a person holds one live account per issuer. Ending the person's
 * sessions releases their account so a new one may link; the released account
 * still signs in no one else. The link is written once every other check
 * passed, so a refusal links nothing.
 *
 * Issuance is the code grant's after redemption: the entry's app, its
 * ceiling, the person's live grant (`JWT-17`), the same subject and `act`. A
 * person holding no scope on the app gets nothing, as the interactive path's
 * no-access page. No refresh token: the client presents a new assertion when
 * the access token expires. Nothing here logs (`JWT-08`, `SEC-05`).
 */

import { createHash } from "node:crypto";
import { createLocalJWKSet, decodeJwt, errors, jwtVerify } from "jose";
import type { FlattenedJWSInput, JSONWebKeySet, JWSHeaderParameters, JWTPayload, JWTVerifyGetKey } from "jose";
import type { Logger } from "@yourfriendaaron/capability";
import { automaticGrantApplies } from "@yourfriendaaron/capability/automatic-grant";
import { OAuthError } from "./oauth.js";
import { PinnedFetchRefused, pinnedGet, systemResolver } from "./client-metadata-fetch.js";
import type { HostResolver, ResolvedAddress } from "./client-metadata-fetch.js";
import { entryForAudience, freshnessSeconds } from "./client-metadata.js";
import type { AuthorizingClient } from "./authorize.js";
import { resolveClientIssuancePolicy, splitScope } from "./authorize.js";
import { assertMayTarget } from "./resource.js";
import { AccountStandingUnavailable, grantScopes, mintAccess, requireLivePerson, resolveResourceApp, toResponse } from "./token-issue.js";
import { effectiveScopes } from "../domain/grants.js";
import { kernelIdentity } from "../identity/policy.js";
import { sessionEndedFor } from "../identity/session-cutoff.js";
import type { IdentityAssertionAccess, IdentityAssertionAliases, TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";
import type { AccountDirectory, AddressOwner } from "../identity/account-standing.js";
import type { KernelUserRow } from "../db/identity/users.js";

/** RFC 7523 §2.1. */
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** The ID-JAG's `typ` header. */
export const IDENTITY_ASSERTION_TYPE = "oauth-id-jag+jwt";

/** `SEC-03`: the algorithms an assertion may be signed with. */
export const IDENTITY_ASSERTION_ALGORITHMS = ["ES256", "RS256"] as const;

/** The clock skew allowed on `exp`, `iat` and `nbf`, and past `exp` on a spent id. */
export const IDENTITY_ASSERTION_SKEW_SECONDS = 60;

/** The composition's trusted issuer and the bounds of its fetches. */
export interface IdentityAssertionConfig {
  /** An exact https URL: the assertions' `iss`, compared as a string. */
  issuer: string;
  /** One fetch's deadline, resolution to last byte; two run in sequence at worst. */
  timeoutMs?: number | undefined;
  /** The longest a discovery document or key set is reused, whatever its `Cache-Control` says. */
  cacheCeilingSeconds?: number | undefined;
  /** How long one with no `max-age` is reused, within the ceiling. */
  defaultCacheSeconds?: number | undefined;
  /** The least time between two key-set fetches an unknown `kid` may trigger. */
  cooldownSeconds?: number | undefined;
  /**
   * The mail domains whose aliases name a person: an assertion `email` that
   * matches no kernel user's stored address, in one of these domains, is
   * looked up in the identity provider's directory
   * (`AccountDirectory.ownersOfAddress`, needs `accountDirectory`). Lower
   * case, no `@`. Absent or empty: only the stored address matches.
   */
  aliasDomains?: readonly string[] | undefined;
}

/** An address the alias lookup asks about: one `@`, and no space, quote other than `'`, bracket or control character. */
const ALIAS_ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+$/;

/** One alias lookup's deadline: inside the assistant's token budget with the standing check after it. */
export const ALIAS_LOOKUP_DEADLINE_MS = 3_000;

/**
 * The grant's alias lookup for a composition: none without alias domains;
 * throws when they are named and the directory cannot answer
 * `ownersOfAddress`, so a kernel never boots refusing every alias.
 */
export function identityAssertionAliases(
  config: Pick<IdentityAssertionConfig, "aliasDomains">,
  directory: AccountDirectory | undefined,
): IdentityAssertionAliases | undefined {
  const domains = checkAliasDomains(config.aliasDomains);
  if (domains.length === 0) return undefined;
  const ownersOfAddress = directory?.ownersOfAddress?.bind(directory);
  if (ownersOfAddress === undefined) {
    throw new Error("identity assertion configuration: aliasDomains needs an accountDirectory that answers ownersOfAddress");
  }
  return { domains: new Set(domains), ownersOfAddress };
}

/** Throws unless every alias domain is a lower-case domain name with no `@`. */
export function checkAliasDomains(domains: unknown): readonly string[] {
  if (domains === undefined) return [];
  if (!Array.isArray(domains)) throw new Error("identity assertion configuration: aliasDomains is not a list");
  for (const domain of domains) {
    if (typeof domain !== "string" || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
      throw new Error("identity assertion configuration: each alias domain must be a lower-case domain name");
    }
  }
  return domains as string[];
}

export const DEFAULT_IDENTITY_ASSERTION_LIMITS = Object.freeze({
  timeoutMs: 3_000,
  cacheCeilingSeconds: 60 * 60,
  defaultCacheSeconds: 5 * 60,
  cooldownSeconds: 30,
  maxDocumentBytes: 16 * 1024,
  maxKeySetBytes: 64 * 1024,
});

/**
 * Throws unless `issuer` is an https URL written as `URL` writes it (a bare
 * origin may omit the final `/`, as `https://accounts.example.com` does), with
 * no query, fragment or credentials. Written that way, the exact string an
 * assertion's `iss` must equal is the one the operator reads.
 */
export function checkIdentityAssertionIssuer(issuer: unknown): string {
  let url: URL;
  try {
    url = new URL(String(issuer));
  } catch {
    throw new Error("identity assertion configuration: the issuer is not a URL");
  }
  if (
    typeof issuer !== "string" ||
    url.protocol !== "https:" ||
    (url.href !== issuer && url.href !== `${issuer}/`) ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error("identity assertion configuration: the issuer must be an exact https URL");
  }
  return issuer;
}

/** The OpenID discovery document's URL for an issuer (OIDC Discovery §4.1). */
export function discoveryUrl(issuer: string): URL {
  return new URL(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
}

/** Why the issuer's keys could not be had; each refusal names it. */
class IssuerKeysUnavailable extends OAuthError {
  constructor(description: string) {
    super("invalid_grant", description);
    this.name = "IssuerKeysUnavailable";
  }
}

export interface IssuerKeyOptions {
  /** Takes each fetch's `outbound_call_failed` line (`ARCH-21b`). */
  logger: Logger;
  /** Defaults to the system resolver. */
  resolve?: HostResolver;
  /** Tests only: trust anchors for a fixture's certificate. */
  ca?: string | Buffer;
  /** Tests only: see `PinnedFetchOptions.testDial`. */
  testDial?: (pinned: ResolvedAddress) => ResolvedAddress;
  now?: () => Date;
}

interface Cached<T> {
  value: T;
  expiresAt: number;
}

/**
 * The trusted issuer's verification keys: its discovery document, then the
 * key set it names, each held for its freshness. The function jose calls with
 * an assertion's protected header; only the key set is consulted.
 */
export function createIssuerKeys(config: IdentityAssertionConfig, options: IssuerKeyOptions): JWTVerifyGetKey {
  const issuer = checkIdentityAssertionIssuer(config.issuer);
  // Field by field, so an override spread in as `undefined` keeps its default.
  const defaults = DEFAULT_IDENTITY_ASSERTION_LIMITS;
  const limits = {
    ...defaults,
    timeoutMs: config.timeoutMs ?? defaults.timeoutMs,
    cacheCeilingSeconds: config.cacheCeilingSeconds ?? defaults.cacheCeilingSeconds,
    defaultCacheSeconds: config.defaultCacheSeconds ?? defaults.defaultCacheSeconds,
    cooldownSeconds: config.cooldownSeconds ?? defaults.cooldownSeconds,
  };
  const now = options.now ?? (() => new Date());
  const resolve = options.resolve ?? systemResolver;
  let discovery: Cached<URL> | undefined;
  let keySet: (Cached<ReturnType<typeof createLocalJWKSet>> & { fetchedAt: number }) | undefined;

  async function fetchJson(url: URL, maxBytes: number, what: string): Promise<{ body: unknown; seconds: number }> {
    let fetched: Awaited<ReturnType<typeof pinnedGet>>;
    try {
      fetched = await pinnedGet(url, {
        maxBytes,
        timeoutMs: limits.timeoutMs,
        resolve,
        logger: options.logger,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        ...(options.testDial === undefined ? {} : { testDial: options.testDial }),
      });
    } catch (error) {
      if (error instanceof PinnedFetchRefused) {
        throw new IssuerKeysUnavailable(
          error.reason === "timeout" ? `The assertion issuer's ${what} took too long to fetch.` : `The assertion issuer's ${what} could not be fetched.`,
        );
      }
      throw error;
    }
    let body: unknown;
    try {
      body = JSON.parse(fetched.body.toString("utf8"));
    } catch {
      throw new IssuerKeysUnavailable(`The assertion issuer's ${what} is not valid JSON.`);
    }
    return { body, seconds: freshnessSeconds(fetched.cacheControl, limits) };
  }

  async function jwksUri(at: number): Promise<URL> {
    if (discovery !== undefined && discovery.expiresAt > at) return discovery.value;
    const { body, seconds } = await fetchJson(discoveryUrl(issuer), limits.maxDocumentBytes, "discovery document");
    const document = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
    // Only `issuer` and `jwks_uri` are read: an assertion issuer's document
    // need hold no authorization or token endpoint.
    if (document["issuer"] !== issuer) {
      throw new IssuerKeysUnavailable("The assertion issuer's discovery document names another issuer.");
    }
    let uri: URL;
    try {
      uri = new URL(String(document["jwks_uri"]));
    } catch {
      throw new IssuerKeysUnavailable("The assertion issuer's discovery document names no jwks_uri.");
    }
    if (typeof document["jwks_uri"] !== "string" || uri.protocol !== "https:") {
      throw new IssuerKeysUnavailable("The assertion issuer's jwks_uri is not an https URL.");
    }
    discovery = { value: uri, expiresAt: at + seconds * 1000 };
    return uri;
  }

  async function loadKeys(at: number): Promise<ReturnType<typeof createLocalJWKSet>> {
    const uri = await jwksUri(at);
    const { body, seconds } = await fetchJson(uri, limits.maxKeySetBytes, "key set");
    const keys = body !== null && typeof body === "object" ? (body as Record<string, unknown>)["keys"] : undefined;
    if (!Array.isArray(keys)) throw new IssuerKeysUnavailable("The assertion issuer's key set is not a JWK set.");
    let local: ReturnType<typeof createLocalJWKSet>;
    try {
      local = createLocalJWKSet({ keys } as JSONWebKeySet);
    } catch {
      throw new IssuerKeysUnavailable("The assertion issuer's key set is not a JWK set.");
    }
    keySet = { value: local, expiresAt: at + seconds * 1000, fetchedAt: at };
    return local;
  }

  return async (header: JWSHeaderParameters, token: FlattenedJWSInput) => {
    const at = now().getTime();
    const fresh = keySet !== undefined && keySet.expiresAt > at ? keySet : undefined;
    const keys = fresh?.value ?? (await loadKeys(at));
    try {
      return await keys(header, token);
    } catch (error) {
      // A `kid` the held set does not have: the issuer may have rotated.
      // Fetch again once per cooldown, never on every unknown id.
      const held = keySet;
      if (
        !(error instanceof errors.JWKSNoMatchingKey) ||
        held === undefined ||
        at - held.fetchedAt < limits.cooldownSeconds * 1000
      ) {
        throw error;
      }
      return (await loadKeys(at))(header, token);
    }
  };
}

const refuse = (description: string): never => {
  throw new OAuthError("invalid_grant", description);
};

/** The refusal a jose verification error names, in the guide's words. */
function verificationRefusal(error: unknown): OAuthError {
  if (error instanceof OAuthError) return error;
  if (error instanceof errors.JOSEAlgNotAllowed) {
    return new OAuthError("invalid_grant", "The assertion's signing algorithm is not accepted; ES256 and RS256 are.");
  }
  if (error instanceof errors.JWKSNoMatchingKey) {
    return new OAuthError("invalid_grant", "No key in the assertion issuer's key set matches the assertion.");
  }
  if (error instanceof errors.JWSSignatureVerificationFailed) {
    return new OAuthError("invalid_grant", "The assertion's signature does not verify.");
  }
  if (error instanceof errors.JWTExpired) {
    return new OAuthError("invalid_grant", "The assertion has expired.");
  }
  if (error instanceof errors.JWTClaimValidationFailed) {
    switch (error.claim) {
      case "typ":
        return new OAuthError("invalid_grant", `The assertion's typ header is not ${IDENTITY_ASSERTION_TYPE}.`);
      case "aud":
        return new OAuthError("invalid_grant", "The assertion's audience is not this authorization server's issuer.");
      case "nbf":
        return new OAuthError("invalid_grant", "The assertion is not valid yet.");
      case "exp":
      case "iat":
        return new OAuthError("invalid_grant", `The assertion's ${error.claim} claim is missing or not a time.`);
      default:
        return new OAuthError("invalid_grant", "The assertion's claims are not valid.");
    }
  }
  return new OAuthError("invalid_grant", "The assertion is not a valid signed JWT.");
}

/** What a verified assertion says that the grant reads. */
interface VerifiedAssertion {
  email: string;
  /** The account at the issuer: the link's key, never how the person is found. */
  sub: string;
}

/**
 * The assertion's `iss` before verification, `null` when it is no JWT. Read
 * only to refuse an issuer other than the trusted one before anything is
 * fetched; every claim the grant acts on comes from `jwtVerify`.
 */
function unverifiedIssuer(assertion: string): unknown {
  try {
    // eslint-disable-next-line actionspace/no-unverified-jwt -- the guide's check 1: `iss` is compared to the one trusted issuer before any fetch, and refuses only; nothing is granted on it
    return decodeJwt(assertion).iss;
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- an undecodable assertion is the caller's malformed input: the sentinel becomes its invalid_grant refusal, and nothing about it is logged (`SEC-05`)
  } catch {
    return null;
  }
}

/** The guide's nine checks, in order; resolves to the claims the grant reads. */
async function verifyAssertion(
  access: IdentityAssertionAccess,
  assertion: string,
  clientId: string,
  kernelIssuer: string,
  now: Date,
): Promise<VerifiedAssertion> {
  // 1. The issuer, before any fetch.
  const issuer = unverifiedIssuer(assertion);
  if (issuer === null) refuse("The assertion is not a JWT.");
  if (issuer !== access.issuer) refuse("The assertion's issuer is not the one this kernel trusts.");
  // 2-5 and the expiry and `nbf` of 8: the keys, signature, algorithm, type and audience.
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(assertion, access.keyFor, {
      algorithms: [...IDENTITY_ASSERTION_ALGORITHMS],
      typ: IDENTITY_ASSERTION_TYPE,
      issuer: access.issuer,
      audience: kernelIssuer,
      clockTolerance: IDENTITY_ASSERTION_SKEW_SECONDS,
      currentDate: now,
      requiredClaims: ["exp", "iat"],
    });
    payload = verified.payload;
  } catch (error) {
    throw verificationRefusal(error);
  }
  // 5, the rest: jose admits an array that merely contains the kernel's
  // issuer, so an assertion made for this server and another is refused here.
  if (Array.isArray(payload.aud) && payload.aud.length !== 1) {
    refuse("The assertion's audience is not this authorization server's issuer.");
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  // 6. The client.
  if (payload["client_id"] !== clientId) refuse("The assertion's client_id is not the client making this request.");
  // 7. The subject.
  if (typeof payload.sub !== "string" || payload.sub === "") refuse("The assertion carries no sub claim.");
  // 8. `iat` in the future, which jose checks only under a maximum age.
  if (typeof payload.iat !== "number" || payload.iat > nowSeconds + IDENTITY_ASSERTION_SKEW_SECONDS) {
    refuse("The assertion's iat is in the future.");
  }
  // 9. The replay check, once every other check passed.
  const jti = payload.jti;
  if (typeof jti !== "string" || jti === "") refuse("The assertion carries no jti claim.");
  const email = payload["email"];
  if (typeof email !== "string" || email.trim() === "") refuse("The assertion carries no email address.");
  const expiresAt = new Date(((payload.exp as number) + IDENTITY_ASSERTION_SKEW_SECONDS) * 1000);
  const jtiSha256 = createHash("sha256").update(jti as string, "utf8").digest("hex");
  if (!(await access.store.spend(access.issuer, jtiSha256, expiresAt))) {
    refuse("The assertion has already been used.");
  }
  return { email: email as string, sub: payload.sub as string };
}

/**
 * The person an address no stored one matches names, through the identity
 * provider's directory: an address in an alias domain, held by exactly one
 * enabled account there, signed in for the first time when it never was
 * (`firstSignIn`). A directory that does not answer in time refuses with a
 * retry, never a match.
 */
async function personByAlias(
  deps: TokenDeps,
  access: IdentityAssertionAccess,
  aliases: IdentityAssertionAliases,
  email: string,
  audience: string,
  now: Date,
  correlationId: string | undefined,
): Promise<KernelUserRow> {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0 || !aliases.domains.has(address.slice(at + 1))) {
    refuse("No kernel user has the assertion's email address, and its domain is not one whose aliases are looked up.");
  }
  // An address a directory filter could not carry as data never reaches one.
  if (!ALIAS_ADDRESS.test(address)) refuse("The assertion's email address is not one the directory is asked about.");
  const controller = new AbortController();
  const deadlineMs = aliases.deadlineMs ?? ALIAS_LOOKUP_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let owners: readonly AddressOwner[];
  try {
    owners = await Promise.race([
      (async () => aliases.ownersOfAddress(address, { signal: controller.signal }))(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("alias lookup deadline passed"));
        }, deadlineMs);
      }),
    ]);
  } catch {
    throw new AccountStandingUnavailable("The identity provider's directory did not answer who holds the assertion's email address; retry later.");
  } finally {
    clearTimeout(timer);
  }
  if (owners.length === 0) refuse("No kernel user has the assertion's email address, and the identity provider's directory names no account holding it.");
  if (owners.length > 1) refuse("The identity provider's directory names more than one account holding the assertion's email address.");
  const owner = owners[0]!;
  if (!owner.enabled) refuse("The account holding the assertion's email address is disabled at the identity provider.");
  const person = await deps.users.findByExternalSubject(owner.idpSub);
  if (person !== undefined) return person;
  return await firstSignIn(deps, access, owner, audience, now, correlationId);
}

const NEVER_SIGNED_IN =
  "The account holding the assertion's email address has not signed in to the kernel, and no automatic grant gives it a role on this app.";

/**
 * A directory account no kernel user holds: its first sign-in, when an
 * automatic grant gives the address it signs in with a role the kernel holds
 * on the app the request names (`AUTHZ-14`), so the person it creates always
 * gets that role. An address a kernel user already holds is that person's:
 * the directory then keys them differently from the provider sign-in, and a
 * second user is never made for them. Anything else is refused and writes
 * nothing.
 */
async function firstSignIn(
  deps: TokenDeps,
  access: IdentityAssertionAccess,
  owner: AddressOwner,
  audience: string,
  now: Date,
  correlationId: string | undefined,
): Promise<KernelUserRow> {
  if (access.firstSignIn === undefined) refuse(NEVER_SIGNED_IN);
  const address = owner.signInAddress?.trim() ?? "";
  if (address === "") refuse(NEVER_SIGNED_IN);
  const app = (await resolveResourceApp(deps, audience)).app.name;
  let granted = false;
  for (const declaration of kernelIdentity().automaticGrants) {
    if (declaration.app !== app || !automaticGrantApplies(declaration, address)) continue;
    // A role the reconcile has not written yet is skipped unspent, so the person would get nothing.
    if ((await deps.grants.findRole(declaration.app, declaration.role)) !== undefined) {
      granted = true;
      break;
    }
  }
  if (!granted) refuse(NEVER_SIGNED_IN);
  if ((await access.store.findUsersByEmail(address)).length > 0) {
    refuse("A kernel user already signs in with the address the directory gives this account, under another subject; the directory and the sign-in key people differently.");
  }
  return await access.firstSignIn!({ idpSub: owner.idpSub, email: address, now, correlationId });
}

/**
 * The grant once `token.ts` authenticated `client`: the entry's opt-in, the
 * assertion, the person, then the code grant's issuance with no refresh token.
 */
export async function exchangeIdentityAssertion(
  deps: TokenDeps,
  request: TokenRequest,
  client: AuthorizingClient,
  now: Date,
): Promise<TokenResponse> {
  const access = deps.identityAssertion;
  if (access === undefined) {
    throw new OAuthError("unsupported_grant_type", "The grant_type is not one the kernel supports.");
  }
  if (client.metadata === undefined) {
    throw new OAuthError("unauthorized_client", "Only a client known by its metadata document may present an identity assertion.");
  }
  if (request.assertion === undefined || request.assertion === "") {
    throw new OAuthError("invalid_request", "assertion is required.");
  }
  // The app the request names, and whether its operator opted in, before anything is fetched.
  const entry = entryForAudience(client.metadata, request.resource);
  if (entry.identity_assertion !== true) {
    throw new OAuthError("invalid_grant", "This app does not accept auto-connect: sign in to it from the connector instead.");
  }
  const kernelIssuer = deps.issuer ?? kernelIdentity().issuer();
  const { email, sub } = await verifyAssertion(access, request.assertion, client.id, kernelIssuer, now);

  // The person: one kernel user by the address their provider sign-in stored,
  // else, in an alias domain, the one the provider's directory says holds it.
  const matches = await access.store.findUsersByEmail(email.trim());
  if (matches.length > 1) refuse("More than one kernel user has the assertion's email address.");
  let found = matches[0];
  if (found === undefined) {
    if (access.aliases === undefined) refuse("No kernel user has the assertion's email address.");
    found = await personByAlias(deps, access, access.aliases!, email, entry.audience, now, request.correlationId);
  }
  const person = await requireLivePerson(deps, found.subject, now);
  // An assertion is no fresh login (`IDN-10a`): after `end_person_sessions`,
  // only a kernel sign-in since the cut-off lets one in again.
  if (person.sessionsEndedAt !== undefined && sessionEndedFor(person, person.lastSeenAt)) {
    refuse("The person's sessions were ended; they must sign in to the kernel once before auto-connect works again.");
  }

  const audience = entry.audience;
  const resourceApp = await resolveResourceApp(deps, audience);
  assertMayTarget(client, audience);
  const policy = await resolveClientIssuancePolicy(deps, client, audience);
  // The interactive path's no-access rule (`refusesForNoGrant`): nothing for a person with no role.
  if ((await effectiveScopes(deps.grants, person.subject, resourceApp.app.name)).length === 0) {
    refuse("The person holds no role on this app.");
  }
  const requested = splitScope(request.scope);
  const { scopes, roles } = await grantScopes(deps, {
    subject: person.subject,
    requested: requested.length > 0 ? requested : [...entry.scopes],
    issuance: policy,
    resourceApp,
  });
  if (scopes.length === 0) refuse("The person holds none of the requested scopes on this app.");
  // The account's link: one person per account at the issuer, for good, so an
  // address the provider later gives to someone else never brings it to them.
  const linked = await access.store.link(access.issuer, sub, person.subject);
  if (linked === "other_person") {
    refuse("The assertion's account at its issuer is linked to another kernel user; it never signs in anyone else.");
  }
  if (linked === "other_account") {
    refuse("The person is linked to another account at the assertion's issuer; an administrator ending their sessions releases it.");
  }
  // An assertion carries no name, so a person first signed in here has none until the directory gives it.
  if (person.displayName === undefined && access.nameUnnamed !== undefined) await access.nameUnnamed(person);

  // A metadata client's policy always carries its entry as the acting grant
  // (`resolveClientIssuancePolicy`), so the token is always the delegated shape.
  const actingGrant = policy.actingGrant;
  if (actingGrant === undefined) {
    throw new OAuthError("server_error", "The client has no acting grant.");
  }
  const minted = await mintAccess(deps, now, {
    audience,
    // `IDN-04`: the client acts; the person is the effective principal.
    subject: client.id,
    principalType: "service",
    scopes,
    roles,
    act: { sub: person.subject, principal_type: "user" },
    actingGrant,
    issuanceCeiling: policy.ceiling,
  });
  return toResponse(minted);
}

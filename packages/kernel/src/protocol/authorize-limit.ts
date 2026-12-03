/**
 * The request limits at `/authorize`, taken through the pipeline's rate limiter over the kernel's admit log
 * (`kernel.rate_limit_admit`, the `CAP-17` table and idiom), so a limit holds
 * across replicas. Transport-free: the surface hands over the forwarded entry
 * and answers the refusal.
 *
 * Two bounds, one per kind of caller:
 *   * The caller, on a request with no session, before the client registry is
 *     read. No principal exists yet and the `client_id` is the caller's own
 *     text, so the only key that bounds registry reads for unknown ids is
 *     where the request came from: the address the trusted ingress hop wrote
 *     (an IPv6 address by its /64, since one host holds a whole /64), or one
 *     shared bucket when the entry is absent or is not an address.
 *   * The person, on a request with a session, once the request is valid: the
 *     pair of the proven client and the session's subject, the shape of
 *     `CAP-17`'s delegation pair, so each person has a bucket of their own for
 *     each client.
 *
 * No window is keyed on the client alone: a `client_id` is public, so such a
 * bucket could be spent by callers with no session and would refuse every
 * person of that client. A caller with no session spends only its own
 * address's window, and a signed-in person only their own.
 *
 * The rows share the admit log under reserved `capability` values that no
 * registry name can take (`CAP-12` names are snake_case, with no `.`).
 *
 * SECURITY: the caller's key is an HMAC-SHA-256 of the address under the
 * protocol state secret: a pseudonym of the address, stable while the secret
 * is, that only the kernel can recompute. No log line carries the address or
 * the key (`SEC-05`). Nothing here sees a credential.
 */

import { createHmac } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type { RateLimiter } from "@yourfriendaaron/capability";
import { OAuthError } from "./oauth.js";

/** The admit log's `capability` value for the per-caller rows. */
export const AUTHORIZE_CALLER_LIMIT_KEY = "kernel.authorize_caller";

/** The admit log's `capability` value for the per-person rows. */
export const AUTHORIZE_PERSON_LIMIT_KEY = "kernel.authorize_person";

/**
 * Sessionless requests one address may make. A sign-in spends one, so a
 * person's retries and tabs, and an office behind one address, sit far inside
 * the minute tier; the hour tier bounds a sustained trickle.
 */
export const AUTHORIZE_CALLER_LIMIT = "60/minute,600/hour";

/**
 * Valid signed-in requests one person may make for one client. A sign-in
 * spends one (the return from the provider, which issues the code under a
 * covering stored approval) or two (that and the consent submission), and a
 * signed-in app renews on its refresh token, never here.
 */
export const AUTHORIZE_PERSON_LIMIT = "60/minute,600/hour";

/** The per-caller key of a request that carries no trusted address. */
export const UNADDRESSED_CALLER = "unaddressed";

/** `API-17`'s wait when the limiter names none. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export type AuthorizeBound = "caller" | "person";

/**
 * A window at `/authorize` is spent. RFC 6749 §4.1.2.1's
 * `temporarily_unavailable` is the code and RFC 6585's `429` with
 * `Retry-After` the status; the surface answers it as a body, never as a
 * redirect to the client.
 */
export class AuthorizeThrottled extends OAuthError {
  readonly bound: AuthorizeBound;
  readonly retryAfterSeconds: number;

  constructor(bound: AuthorizeBound, retryAfterSeconds: number) {
    super("temporarily_unavailable", "Too many authorization requests; retry later.");
    this.name = "AuthorizeThrottled";
    this.bound = bound;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface AuthorizeLimits {
  /** Before the registry read on a sessionless request; `forwarded` is the trusted hop's entry, if any. */
  admitCaller(forwarded: string | undefined): Promise<void>;
  /** Once a signed-in request is valid: `clientId` is proven and `subject` is the session's. */
  admitPerson(clientId: string, subject: string): Promise<void>;
}

/** The eight groups of an IPv6 address `isIPv6` accepted, with no zone; nothing when the form is not one this reads. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  // A dotted tail (`::ffff:192.0.2.1`) is its last two groups.
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail !== null) {
    const octets = (tail[2] ?? "").split(".").map(Number);
    if (!isIPv4(tail[2] ?? "")) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${tail[1] ?? ""}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return undefined;
  const groups = [...head, ...Array.from({ length: fill }, () => 0), ...rest];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : undefined;
}

/**
 * What a forwarded entry is limited as: an IPv4 address whole, an IPv6 address
 * by its /64, an IPv4-mapped IPv6 address as its IPv4 address. A port, the
 * brackets around an IPv6 address and a zone are dropped. Nothing when the
 * entry is absent or is not an address, so a malformed entry cannot name a
 * bucket of its own.
 */
export function callerNetwork(forwarded: string | undefined): string | undefined {
  let text = forwarded?.trim().toLowerCase() ?? "";
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(text);
  if (bracketed !== null) text = bracketed[1] ?? "";
  else if (/^[^:]+:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(":"));
  if (isIPv4(text)) return text;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  if (!isIPv6(text)) return undefined;
  const groups = ipv6Groups(text);
  if (groups === undefined) return undefined;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${String(g6 >> 8)}.${String(g6 & 0xff)}.${String(g7 >> 8)}.${String(g7 & 0xff)}`;
  }
  return `${[g0, g1, g2, g3].map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * The per-caller key: the keyed digest of the caller's network, or the shared
 * bucket. The label keeps this use of the secret apart from the signed state
 * envelope, whose HMAC input is base64url text and so never holds a `:`.
 */
export function callerKeyFor(secret: Buffer, label: string, forwarded: string | undefined): string {
  const network = callerNetwork(forwarded);
  if (network === undefined) return UNADDRESSED_CALLER;
  return createHmac("sha256", secret).update(`${label}:${network}`, "utf8").digest("hex");
}

export function callerKey(secret: Buffer, forwarded: string | undefined): string {
  return callerKeyFor(secret, AUTHORIZE_CALLER_LIMIT_KEY, forwarded);
}

/** The per-person key: the client and the subject, as `CAP-17` pairs an actor with the person acted for. */
export function personKey(clientId: string, subject: string): string {
  return `${clientId}|${subject}`;
}

/** The two windows, in the limiter's `<n>/<unit>,...` form; each defaults to its constant above. */
export interface AuthorizeLimitOptions {
  callerLimit?: string;
  personLimit?: string;
}

/** `secret` keys the caller digest; the surface passes the protocol state secret. */
export function createAuthorizeLimits(
  limiter: RateLimiter,
  secret: Buffer,
  options: AuthorizeLimitOptions = {},
): AuthorizeLimits {
  const callerLimit = options.callerLimit ?? AUTHORIZE_CALLER_LIMIT;
  const personLimit = options.personLimit ?? AUTHORIZE_PERSON_LIMIT;
  async function take(bound: AuthorizeBound, capability: string, principalSub: string, limit: string): Promise<void> {
    const taken = await limiter.take({ capability, principalSub, limit });
    if (taken.allowed) return;
    throw new AuthorizeThrottled(bound, taken.retry_after_seconds ?? DEFAULT_RETRY_AFTER_SECONDS);
  }
  return {
    admitCaller: (forwarded) =>
      take("caller", AUTHORIZE_CALLER_LIMIT_KEY, callerKey(secret, forwarded), callerLimit),
    admitPerson: (clientId, subject) =>
      take("person", AUTHORIZE_PERSON_LIMIT_KEY, personKey(clientId, subject), personLimit),
  };
}

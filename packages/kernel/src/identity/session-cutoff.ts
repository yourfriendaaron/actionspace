/**
 * The per-person session cut-off `end_person_sessions` sets: a kernel
 * session, an authorization code or a subject token issued at or before it
 * is refused, so the person signs in again. The comparison is in whole
 * seconds, as a session's `iat` is, and an `iat` in the cut-off's own second
 * is refused: a sign-in that lands in that second signs in again.
 *
 * The sign-in after it is a fresh login (`IDN-10a`) at the identity provider: a provider
 * token whose `auth_time` is before the cut-off (less clock skew), absent, or
 * in the future is refused (`freshLoginShortfall`) where the provider adapter declares it
 * can prove a fresh login (`ProviderTokenVerifier.freshLogin`), so a device still signed in
 * at the provider does not sign straight back in. The check is stateless: a
 * login after the cut-off keeps passing it, so later sign-ins are ordinary.
 */

import type { KernelUserRow } from "../db/identity/users.js";
import { CLOCK_TOLERANCE_SECONDS } from "./provider.js";

/** The revocation reason a refresh family ended by `end_person_sessions` carries. */
export const SESSIONS_ENDED_REASON = "sessions_ended";

export function sessionEndedFor(user: Pick<KernelUserRow, "sessionsEndedAt">, issuedAt: Date): boolean {
  const cutOff = user.sessionsEndedAt;
  if (cutOff === undefined) return false;
  return Math.floor(issuedAt.getTime() / 1000) <= Math.floor(cutOff.getTime() / 1000);
}

/** Why a provider sign-in does not prove a fresh login after the person's cut-off. */
export type FreshLoginShortfall = "auth_time_missing" | "auth_time_stale";

/**
 * What a provider sign-in for this person lacks (`IDN-10a`), or `undefined`
 * when it needs no fresh login: the person has a cut-off and the token's
 * `auth_time` (seconds) is missing, before the cut-off less the skew, or after
 * `now` plus the skew. A sign-in exactly the skew before the cut-off passes.
 */
export function freshLoginShortfall(
  user: Pick<KernelUserRow, "sessionsEndedAt"> | undefined,
  authTime: number | undefined,
  now: Date,
): FreshLoginShortfall | undefined {
  const cutOff = user?.sessionsEndedAt;
  if (cutOff === undefined) return undefined;
  if (authTime === undefined) return "auth_time_missing";
  const at = authTime * 1000;
  const skew = CLOCK_TOLERANCE_SECONDS * 1000;
  return at < cutOff.getTime() - skew || at > now.getTime() + skew ? "auth_time_stale" : undefined;
}

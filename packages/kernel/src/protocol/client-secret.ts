/**
 * The one client-secret check every `/token` grant runs.
 *
 * A row with a fast keyed verifier under a key this process holds, sealed for
 * the row's current hash, is decided by it alone (`protocol/client-secret-mac.ts`, `docs/adr/0045`): a match
 * authenticates and a mismatch refuses, each for one HMAC, with no limit
 * consulted and no scrypt run. So nobody who lacks the secret can spend that
 * client's failure window, on any replica, warm or cold.
 *
 * A row without one (none stored, a malformed one, one under a key no longer
 * held, or one sealed for a hash the row no longer carries) takes the slow path: the failed-attempt limit first, then the scrypt
 * compare, so a burst of bad secrets is refused before the CPU-bound KDF runs
 * (`db/identity/client-auth-limiter.ts`).
 *
 * On the slow path, a secret already verified in this process is answered from
 * memory: an HMAC under a per-process random key over `(client id, stored hash,
 * secret)`.
 * That keeps a client that has authenticated minting while another caller is
 * spending its client id's failure window, and spares a repeat caller the KDF.
 * The stored hash is in the MAC, so a rotated secret never matches an entry
 * made under the old one. The MAC is not stored anywhere, and guessing against
 * it is guessing the 32-byte secret itself; scrypt's stretching protects a
 * leaked hash, which this does not change.
 *
 * SECURITY: the presented secret is never logged or kept in clear (`SEC-05`).
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ClientAuthThrottled, verifyClientSecret } from "./oauth.js";
import type { ClientSecretMac } from "./client-secret-mac.js";
import type { ClientAuthLimiter } from "../db/identity/client-auth-limiter.js";

export interface ClientSecretChecker {
  /**
   * `true` when `presented` verifies: against `storedMac` when this process
   * can judge it, else against `storedHash`. Throws `ClientAuthThrottled` only
   * on the slow path, when `clientId`'s failure window is spent and the secret
   * is not one this process has already verified.
   */
  check(clientId: string, presented: string, storedHash: string, storedMac: string | undefined): Promise<boolean>;
}

/** Bounds the memory a process gives verified clients; the oldest entry leaves first. */
const MAX_VERIFIED_ENTRIES = 1024;

export function createClientSecretChecker(
  limiter: ClientAuthLimiter,
  mac: ClientSecretMac,
  options: { verify?: (presented: string, stored: string) => boolean } = {},
): ClientSecretChecker {
  const verify = options.verify ?? verifyClientSecret;
  const key = randomBytes(32);
  const verified = new Map<string, Buffer>();

  const macOf = (clientId: string, storedHash: string, presented: string): Buffer =>
    createHmac("sha256", key)
      .update(clientId, "utf8")
      .update("\0")
      .update(storedHash, "utf8")
      .update("\0")
      .update(presented, "utf8")
      .digest();

  const knownGood = (clientId: string, entryMac: Buffer): boolean => {
    const entry = verified.get(clientId);
    return entry !== undefined && timingSafeEqual(entry, entryMac);
  };

  const remember = (clientId: string, entryMac: Buffer): void => {
    verified.delete(clientId);
    verified.set(clientId, entryMac);
    if (verified.size > MAX_VERIFIED_ENTRIES) {
      const oldest = verified.keys().next().value;
      if (oldest !== undefined) verified.delete(oldest);
    }
  };

  return {
    async check(clientId: string, presented: string, storedHash: string, storedMac: string | undefined): Promise<boolean> {
      const fast = mac.verify(presented, storedHash, storedMac);
      if (fast !== undefined) return fast;
      const known = macOf(clientId, storedHash, presented);
      if (knownGood(clientId, known)) return true;
      const reservation = await limiter.reserve(clientId);
      if (!reservation.allowed) throw new ClientAuthThrottled(reservation.retryAfterSeconds);
      if (!verify(presented, storedHash)) return false;
      await reservation.release();
      remember(clientId, known);
      return true;
    },
  };
}

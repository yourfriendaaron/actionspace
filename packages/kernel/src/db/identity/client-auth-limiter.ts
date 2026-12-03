/**
 * The failed-client-authentication limit at `/token`: a sliding window of
 * secret checks per presented `client_id`, over the kernel's rate-limit admit
 * log (`kernel.rate_limit_admit`, the `CAP-17` table and idiom).
 *
 * Every scrypt compare costs real CPU, so the limit is taken BEFORE the compare
 * and counts reservations, not completed failures: a check reserves a slot
 * under `pg_advisory_xact_lock` (so concurrent checks on any replica never pass
 * the limit), and a secret that verifies hands its slot back. What stays in the
 * window is failures, plus checks still in flight. The key is the client id the
 * caller claims, never an address (`API-17`): an unknown id is refused before
 * any compare, so the compares an attacker can buy are bounded by the limit
 * times the number of registered clients.
 *
 * The rows share the admit log under one reserved `capability` value that no
 * registry name can take (`CAP-12` names are snake_case, with no `.`), and are pruned to the
 * longest tier on every reservation. Instants come from the injected clock.
 *
 * SECURITY: nothing here sees a secret; the key is an identifier (`SEC-05`).
 */

import { parseLimit } from "@yourfriendaaron/runtime-pg";
import { beginTransaction } from "../../db-client.js";
import type { KernelDatabase } from "../../db-client.js";

/** The admit log's `capability` value for these rows. */
export const CLIENT_AUTH_LIMIT_KEY = "kernel.token_client_auth";

/**
 * Failed secret checks one client id may spend. A legitimate client fails only
 * on a misconfigured or rotated secret, so its retries fit inside the minute
 * tier; the hour tier bounds a sustained trickle.
 */
export const CLIENT_AUTH_FAILURE_LIMIT = "10/minute,100/hour";

export type ClientAuthReservation =
  | {
      allowed: true;
      /** The secret verified: return the slot, so a success never counts. */
      release(): Promise<void>;
    }
  | { allowed: false; retryAfterSeconds: number };

export interface ClientAuthLimiter {
  reserve(clientId: string): Promise<ClientAuthReservation>;
}

function asDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(value);
  return undefined;
}

export function createClientAuthLimiter(
  db: KernelDatabase,
  options: { now?: () => Date; limit?: string } = {},
): ClientAuthLimiter {
  const now = options.now ?? (() => new Date());
  const tiers = parseLimit(options.limit ?? CLIENT_AUTH_FAILURE_LIMIT);
  const longestSeconds = Math.max(...tiers.map((tier) => tier.window_seconds));

  return {
    async reserve(clientId: string): Promise<ClientAuthReservation> {
      const key = [CLIENT_AUTH_LIMIT_KEY, clientId] as const;
      const tx = await beginTransaction(db);
      let reservedId: string | undefined;
      const waits: number[] = [];
      try {
        await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", [
          `${CLIENT_AUTH_LIMIT_KEY}:${clientId}`,
        ]);
        // Sampled after the lock, so a queued check is stamped when it runs.
        const at = now();
        for (const tier of tiers) {
          const cutoff = new Date(at.getTime() - tier.window_seconds * 1000);
          const counted = await tx.client.query(
            `SELECT count(*)::int AS n FROM kernel.rate_limit_admit
              WHERE capability = $1 AND principal_sub = $2 AND admitted_at > $3::timestamptz`,
            [...key, cutoff],
          );
          const n = Number(counted.rows[0]?.["n"] ?? 0);
          if (n < tier.limit) continue;
          // `API-17`'s wait: until the (n − limit + 1)th oldest row leaves the tier.
          const exit = await tx.client.query(
            `SELECT admitted_at FROM kernel.rate_limit_admit
              WHERE capability = $1 AND principal_sub = $2 AND admitted_at > $3::timestamptz
              ORDER BY admitted_at ASC OFFSET $4::int LIMIT 1`,
            [...key, cutoff, n - tier.limit],
          );
          const leaving = asDate(exit.rows[0]?.["admitted_at"]) ?? at;
          waits.push((leaving.getTime() + tier.window_seconds * 1000 - at.getTime()) / 1000);
        }
        if (waits.length === 0) {
          const inserted = await tx.client.query(
            `INSERT INTO kernel.rate_limit_admit (capability, principal_sub, admitted_at)
             VALUES ($1, $2, $3::timestamptz) RETURNING id::text AS id`,
            [...key, at],
          );
          reservedId = String(inserted.rows[0]?.["id"]);
        }
        await tx.client.query(
          `DELETE FROM kernel.rate_limit_admit
            WHERE capability = $1 AND principal_sub = $2 AND admitted_at <= $3::timestamptz`,
          [...key, new Date(at.getTime() - longestSeconds * 1000)],
        );
        await tx.commit();
      } catch (error) {
        // The transaction may already be aborted; the original error is the one to surface.
        await tx.rollback().catch(() => undefined);
        throw error;
      }

      if (reservedId === undefined) {
        // At least 1: `Retry-After: 0` reads as "retry now", the loop this refuses.
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(Math.max(...waits))) };
      }
      const id = reservedId;
      return {
        allowed: true,
        async release(): Promise<void> {
          await db.query(
            "DELETE FROM kernel.rate_limit_admit WHERE id = $1::bigint AND capability = $2",
            [id, CLIENT_AUTH_LIMIT_KEY],
          );
        },
      };
    },
  };
}

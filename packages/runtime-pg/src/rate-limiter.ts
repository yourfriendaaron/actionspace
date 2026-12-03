/**
 * The PostgreSQL rate limiter (`CAP-17`): per-principal sliding windows over a
 * log of admits. Grammar: one to three `<n>/<unit>` tiers (`second`, `minute`,
 * `hour`, `day`), no unit twice, `n` a positive whole number.
 *
 * Under READ COMMITTED two takes could both count below the limit, so each take
 * is one transaction on one held connection, serialized per
 * `(capability, principal)` by `pg_advisory_xact_lock`. Instants come from the
 * injected clock, never SQL `now()`.
 */

import type { RateLimit, RateLimiter } from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import type { RuntimePgConfig, RuntimePgConnection } from "./types.js";
import { clockOf } from "./types.js";

export interface ParsedLimit {
  limit: number;
  window_seconds: number;
}

export interface RateLimiterConfig extends RuntimePgConfig {
  /** One connection for the whole take: on `client` the lock could serialize nothing. */
  connect: () => Promise<RuntimePgConnection>;
}

const MAX_TIERS = 3;
const TIER_FORM = /^(\d+)\/(second|minute|hour|day)$/;
const UNIT_SECONDS: Readonly<Record<string, number>> = {
  second: 1,
  minute: 60,
  hour: 60 * 60,
  day: 24 * 60 * 60,
};
/** No row older than the grammar's longest window is ever counted. */
const LONGEST_WINDOW_SECONDS = 24 * 60 * 60;

export function parseLimit(limit: string): ParsedLimit[] {
  const segments = limit.split(",");
  if (segments.length > MAX_TIERS) {
    throw new Error(
      `Rate limit "${limit}" declares ${String(segments.length)} tiers; at most ${String(MAX_TIERS)} (CAP-17).`,
    );
  }
  const tiers: ParsedLimit[] = [];
  const units = new Set<string>();
  for (const segment of segments) {
    const match = TIER_FORM.exec(segment.trim());
    const count = match?.[1];
    const unit = match?.[2];
    const seconds = unit === undefined ? undefined : UNIT_SECONDS[unit];
    if (count === undefined || unit === undefined || seconds === undefined) {
      throw new Error(`Rate limit "${limit}" is not the "<N>/<unit>" form (CAP-17).`);
    }
    const parsed = Number(count);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(`Rate limit "${limit}" does not carry a positive whole number (CAP-17).`);
    }
    if (units.has(unit)) {
      throw new Error(`Rate limit "${limit}" declares the "${unit}" window twice (CAP-17).`);
    }
    units.add(unit);
    tiers.push({ limit: parsed, window_seconds: seconds });
  }
  return tiers;
}

/** Boot-time check: throws naming the first bad `rate_limit.per_principal`, a search's typing-ahead rate among them. */
export function assertRateLimitGrammar(
  capabilities: readonly {
    name: string;
    rate_limit?: RateLimit;
    search?: { typing_ahead?: { rate_limit: { per_principal: string } } };
  }[],
): void {
  const check = (capability: string, field: string, limit: string): void => {
    try {
      parseLimit(limit);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Capability "${capability}" declares ${field} "${limit}", ` +
          `which is not CAP-17's grammar: ${reason} ` +
          `(one to three comma-separated "<N>/<unit>" tiers).`,
      );
    }
  };
  for (const capability of capabilities) {
    const rateLimit = capability.rate_limit;
    if (rateLimit !== undefined && "per_principal" in rateLimit) check(capability.name, "rate_limit.per_principal", rateLimit.per_principal);
    const typing = capability.search?.typing_ahead?.rate_limit;
    if (typing !== undefined) check(capability.name, "search.typing_ahead.rate_limit.per_principal", typing.per_principal);
  }
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(value);
  return null;
}

export function createPgRateLimiter(config: RateLimiterConfig): RateLimiter {
  const table = assertTableName(config.tables.rate_limit_admit, "tables.rate_limit_admit");
  const clock = clockOf(config);

  return {
    async take(args: {
      capability: string;
      principalSub: string;
      limit: string;
    }): Promise<{ allowed: boolean; retry_after_seconds?: number }> {
      const tiers = parseLimit(args.limit);
      const longestSeconds = Math.max(...tiers.map((tier) => tier.window_seconds));
      const key = [args.capability, args.principalSub];

      const connection = await config.connect();
      try {
        await connection.query("BEGIN");
        await connection.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", [
          `${args.capability}:${args.principalSub}`,
        ]);
        // Sampled after the lock: a take that queued behind another must not
        // stamp its admit with the instant it arrived.
        const now = clock();

        // `admitted_at > cutoff`: a row exactly at the boundary has aged out.
        const waits: number[] = [];
        for (const tier of tiers) {
          const cutoff = new Date(now.getTime() - tier.window_seconds * 1000);
          const counted = await connection.query(
            `SELECT count(*)::int AS n FROM ${table}
             WHERE capability = $1 AND principal_sub = $2 AND admitted_at > $3::timestamptz`,
            [...key, cutoff],
          );
          const n = Number(counted.rows[0]?.["n"] ?? 0);
          if (n < tier.limit) continue;
          // `API-17`'s wait: until the (n − limit + 1)th oldest admit exits.
          const exit = await connection.query(
            `SELECT admitted_at FROM ${table}
             WHERE capability = $1 AND principal_sub = $2 AND admitted_at > $3::timestamptz
             ORDER BY admitted_at ASC OFFSET $4::int LIMIT 1`,
            [...key, cutoff, n - tier.limit],
          );
          const leaving = asDate(exit.rows[0]?.["admitted_at"]) ?? now;
          waits.push((leaving.getTime() + tier.window_seconds * 1000 - now.getTime()) / 1000);
        }

        if (waits.length === 0) {
          await connection.query(
            `INSERT INTO ${table} (capability, principal_sub, admitted_at) VALUES ($1, $2, $3::timestamptz)`,
            [...key, now],
          );
        }
        await connection.query(
          `DELETE FROM ${table}
           WHERE capability = $1 AND principal_sub = $2 AND admitted_at <= $3::timestamptz`,
          [...key, new Date(now.getTime() - longestSeconds * 1000)],
        );
        await connection.query("COMMIT");

        if (waits.length === 0) return { allowed: true };
        // At least 1: `Retry-After: 0` reads as "retry now", the loop this refuses.
        return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil(Math.max(...waits))) };
      } catch (error) {
        // The transaction may already be aborted; the original error is the one to surface.
        await connection.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        await connection.release();
      }
    },
  };
}

/** Delete admits older than a day, which no tier counts. Returns rows removed. */
export async function pruneRateLimitAdmits(
  config: Pick<RuntimePgConfig, "client" | "tables" | "now">,
): Promise<number> {
  const table = assertTableName(config.tables.rate_limit_admit, "tables.rate_limit_admit");
  const cutoff = new Date(clockOf(config)().getTime() - LONGEST_WINDOW_SECONDS * 1000);
  const db = await config.client();
  const pruned = await db.query(
    `WITH gone AS (DELETE FROM ${table} WHERE admitted_at <= $1::timestamptz RETURNING 1)
     SELECT count(*)::int AS n FROM gone`,
    [cutoff],
  );
  return Number(pruned.rows[0]?.["n"] ?? 0);
}

/**
 * The PostgreSQL idempotency store (`API-13`, `CAP-23`). It reports what it
 * holds; the pipeline compares intent hashes and decides.
 *
 * `claim` autocommits on the standalone connection so a concurrent duplicate
 * sees it before the business transaction opens. `complete` and `release` must
 * present the claim's fresh `claim_token` and change exactly one row, so a
 * holder whose lease was taken over cannot touch the new claim.
 *
 * The lease must exceed the longest keyed invocation. Too short, a duplicate
 * takes over, the first `complete` is refused and its unit rolls back; side
 * effects outside the unit are not undone.
 *
 * `output` holds the response, never the request body, and an erasure of the
 * record it describes does not reach it (`DATA-20`). A repeat inside
 * `retention_seconds` is answered with it and none after; the text stays in
 * the row until the key is claimed again or `pruneIdempotencyKeys` deletes
 * it, so an app that hard-deletes schedules that prune and states retention
 * plus the job's lag as the window (`API-13a`).
 * `unobserved` holds the call a marked invocation could not confirm
 * (`AUD-17`), so its replay audits as the first run did; `NULL` is no mark.
 */

import { randomUUID } from "node:crypto";
import type {
  AuditExternalRef,
  IdempotencyClaim,
  IdempotencyStore,
  UnitOfWork,
} from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import { pruneBatchSql, pruneInBatches } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { storedJson } from "./stored-json.js";
import type { Queryable, RuntimePgConfig } from "./types.js";
import { clockOf } from "./types.js";

const DEFAULT_LEASE_SECONDS = 60;
/** `API-13`'s floor, and the default. */
const MIN_RETENTION_SECONDS = 24 * 60 * 60;
/** A claim whose row vanishes between upsert and read (a concurrent release or prune) retries. */
const CLAIM_ATTEMPTS = 3;

export interface IdempotencyConfig extends RuntimePgConfig {
  /** Before a duplicate may take the claim over. Default 60. */
  lease_seconds?: number;
  /** Replay window for a completed response, and how long an erased record's response outlasts it. At least 86400, the default; no ceiling, the app states its window (`DATA-20`). */
  retention_seconds?: number;
}

function positiveSeconds(value: number, what: string, floor = 1): number {
  if (!Number.isSafeInteger(value) || value < floor) {
    throw new Error(`runtime-pg: ${what} must be a whole number of seconds >= ${String(floor)}.`);
  }
  return value;
}

function settings(config: Pick<IdempotencyConfig, "now" | "lease_seconds" | "retention_seconds">) {
  return {
    clock: clockOf(config),
    leaseMs: positiveSeconds(config.lease_seconds ?? DEFAULT_LEASE_SECONDS, "lease_seconds") * 1000,
    retentionMs:
      positiveSeconds(
        config.retention_seconds ?? MIN_RETENTION_SECONDS,
        "retention_seconds",
        MIN_RETENTION_SECONDS,
      ) * 1000,
  };
}

/** Thrown when `complete` or `release` finds no claim carrying its token. */
export class IdempotencyClaimLost extends Error {
  constructor(operation: "complete" | "release", capability: string) {
    super(
      `runtime-pg: idempotency ${operation} for "${capability}" matched no claim held by this token; ` +
        `the lease was taken over, or the row was pruned or already completed.`,
    );
    this.name = "IdempotencyClaimLost";
  }
}

export function createPgIdempotencyStore(config: IdempotencyConfig): IdempotencyStore {
  const table = assertTableName(config.tables.idempotency_key, "tables.idempotency_key");
  const { clock, leaseMs, retentionMs } = settings(config);

  return {
    async claim(args: {
      capability: string;
      principalSub: string;
      key: string;
      intent_hash: string;
    }): Promise<IdempotencyClaim> {
      const head = [args.capability, args.principalSub, args.key];
      const db = await config.client();
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const now = clock();
        const token = randomUUID();
        // One statement: insert, or take over an expired lease or a completed
        // row past retention. ON CONFLICT locks the row and re-checks the WHERE,
        // so two concurrent claims cannot both win.
        const won = await db.query(
          `INSERT INTO ${table} AS held
             (capability, principal_sub, key, intent_hash, claim_token, status, output,
              claimed_at, lease_expires_at, completed_at)
           VALUES ($1, $2, $3, $4, $5, 'in_flight', NULL, $6::timestamptz, $7::timestamptz, NULL)
           ON CONFLICT (capability, principal_sub, key) DO UPDATE
             SET intent_hash = EXCLUDED.intent_hash, claim_token = EXCLUDED.claim_token,
                 status = 'in_flight', output = NULL, unobserved = NULL, claimed_at = EXCLUDED.claimed_at,
                 lease_expires_at = EXCLUDED.lease_expires_at, completed_at = NULL
             WHERE (held.status = 'in_flight' AND held.lease_expires_at <= $6::timestamptz)
                OR (held.status = 'completed' AND held.completed_at <= $8::timestamptz)
           RETURNING claim_token`,
          [
            ...head,
            args.intent_hash,
            token,
            now,
            new Date(now.getTime() + leaseMs),
            new Date(now.getTime() - retentionMs),
          ],
        );
        if (won.rows.length === 1) return { status: "claimed", claim_token: token };

        const held = await db.query(
          `SELECT intent_hash, status, output, unobserved FROM ${table}
           WHERE capability = $1 AND principal_sub = $2 AND key = $3`,
          head,
        );
        const row = held.rows[0];
        if (row === undefined) continue;
        if (row["status"] === "completed") {
          const unobserved = row["unobserved"] as AuditExternalRef | null | undefined;
          return {
            status: "completed",
            intent_hash: String(row["intent_hash"]),
            output: row["output"],
            ...(unobserved === null || unobserved === undefined ? {} : { unobserved }),
          };
        }
        return { status: "in_flight", intent_hash: String(row["intent_hash"]) };
      }
      throw new Error(
        `runtime-pg: idempotency claim for "${args.capability}" did not settle in ${String(CLAIM_ATTEMPTS)} attempts.`,
      );
    },

    async complete(args: {
      capability: string;
      principalSub: string;
      key: string;
      claim_token: string;
      output: unknown;
      unobserved?: AuditExternalRef;
      unit?: UnitOfWork;
    }): Promise<void> {
      // On the unit's handle when there is one, so the record commits with the
      // business write.
      const db: Queryable = args.unit === undefined ? await config.client() : config.handleOf(args.unit);
      const done = await db.query(
        `UPDATE ${table}
         SET status = 'completed', output = $5::jsonb, completed_at = $6::timestamptz,
             lease_expires_at = NULL, unobserved = $7::jsonb
         WHERE capability = $1 AND principal_sub = $2 AND key = $3 AND claim_token = $4
           AND status = 'in_flight'
         RETURNING 1 AS done`,
        [
          args.capability,
          args.principalSub,
          args.key,
          args.claim_token,
          storedJson(args.output),
          clock(),
          args.unobserved === undefined ? null : storedJson(args.unobserved),
        ],
      );
      if (done.rows.length !== 1) throw new IdempotencyClaimLost("complete", args.capability);
    },

    async release(args: {
      capability: string;
      principalSub: string;
      key: string;
      claim_token: string;
    }): Promise<void> {
      const db = await config.client();
      // Only this holder's in-flight row: a completed response is owed to a
      // later retry and is never deleted here.
      const gone = await db.query(
        `DELETE FROM ${table}
         WHERE capability = $1 AND principal_sub = $2 AND key = $3 AND claim_token = $4
           AND status = 'in_flight'
         RETURNING 1 AS gone`,
        [args.capability, args.principalSub, args.key, args.claim_token],
      );
      if (gone.rows.length !== 1) throw new IdempotencyClaimLost("release", args.capability);
    },
  };
}

/** The store's configuration, less what the prune never reads: a unit of work and the other tables. */
export type PruneIdempotencyConfig = Omit<IdempotencyConfig, "handleOf" | "tables"> &
  Partial<Pick<IdempotencyConfig, "handleOf">> & {
    tables: Pick<IdempotencyConfig["tables"], "idempotency_key">;
  };

/**
 * Deletes completed rows past retention and claims whose lease expired a
 * retention window ago; changes no answer `claim` gives. Returns the count.
 * Takes the `retention_seconds` the store was made with. It is what removes
 * the stored response of an erased record (`DATA-20`). Completed rows go
 * first, then dead claims, each oldest first in bounded batches read by
 * `idx_idempotency_key_completed` and `idx_idempotency_key_lease`. A completed
 * row is dated by its completion, so a long-running claim keeps its replay
 * record for the full window after it completes; a dead claim by its lease's
 * end, so no claim is pruned while its lease runs.
 */
export async function pruneIdempotencyKeys(config: PruneIdempotencyConfig, options?: PruneBatchOptions): Promise<number> {
  const table = assertTableName(config.tables.idempotency_key, "tables.idempotency_key");
  const { clock, retentionMs } = settings(config);
  const cutoff = new Date(clock().getTime() - retentionMs);
  const db = await config.client();
  return pruneInBatches(
    db,
    [
      pruneBatchSql(table, "status = 'completed' AND completed_at <= $1::timestamptz", "completed_at"),
      pruneBatchSql(table, "status = 'in_flight' AND lease_expires_at <= $1::timestamptz", "lease_expires_at"),
    ],
    cutoff,
    options,
  );
}

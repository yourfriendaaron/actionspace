// SECURITY: the intent rows of external effects, which hold an effect's payload and its vendor's result, and the least-privilege grants on them, `contracts/security.md` "Security-sensitive paths".
/**
 * The storage half of `EffectsPort` over PostgreSQL (`DATA-14`, `CAP-35`):
 * `stage`, `record`, `read`, `keep` and `dueReconcile` on
 * `runtime.effect_intent` (migration 0007). The app spreads it into its
 * effects port and writes `send`, and `reconcile` where its provider answers
 * one; nothing here calls a vendor.
 *
 * `stage` inserts on the unit's handle when there is one, so the intent
 * commits or rolls back with the business write; a second stage of the same
 * provider and key keeps the first row, and an `exclusive` one reads that
 * row's capability and actor and answers `"foreign"` when either differs
 * (`CAP-35`). `eraseEffectIntents` deletes an erased actor's or record's
 * rows on the erasure's unit (`DATA-20`). Every other statement runs on a
 * connection outside a transaction, so none is held across a send. `record`
 * is one compare-and-set: it writes an outcome on a row with none or with
 * `indeterminate`, so a `sent` or `failed` row is never rewritten, and it
 * ends any keep. `keep` marks an `indeterminate` row for the reconciliation
 * drain; `dueReconcile` claims kept rows whose next ask has come with `FOR
 * UPDATE SKIP LOCKED` and moves the next ask on, so two overlapping runs
 * never ask one provider twice for one key. It takes them in turns by the
 * actor each was staged for (`ARCH-22k`); a delegated caller's actor is the
 * service, so the people one service acts for share its turns.
 *
 * `payload` and `result` are the effect's content and the vendor's answer:
 * no audit row or log line carries either (`SEC-05`), and the row keeps the
 * actor's `sub` and type, never an email or a token.
 */

import type { EffectIntent, EffectsPort, KeptIntent, UnitOfWork } from "@yourfriendaaron/capability";
import { asDate } from "./columns.js";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { pruneBatchSql, pruneInBatches } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { storedJson } from "./stored-json.js";
import type { Queryable } from "./types.js";
import { clockOf, RUNTIME_PG_TABLES } from "./types.js";

/** The storage half of `EffectsPort`; the app adds `send` and `reconcile`. */
export type PgEffectIntents = Required<Pick<EffectsPort, "stage" | "record" | "read" | "keep" | "dueReconcile">>;

export interface PgEffectIntentsConfig {
  /** A connection outside a transaction, under the invocation role. Called once per statement. */
  client: () => Promise<Queryable>;
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitOfWork) => Queryable;
  /** Schema-qualified. Default `RUNTIME_PG_TABLES.effect_intent`. */
  table?: string;
  now?: () => Date;
}

export interface EffectIntentRoles {
  /** The role step 7b, a same-key replay and the effect drains run as outside a unit. */
  invocation: string;
  /** Each domain's runtime role, assumed inside a writing unit: it stages, and reads a row's key, capability and actor alone. */
  domains: readonly string[];
  /** The retention job's role: it reads only what its deletes filter on. */
  prune: string;
  /** The domain roles whose erasure capabilities run `eraseEffectIntents`: each is one of `domains`, and also deletes (`DATA-20`). */
  erasure?: readonly string[];
}

/** The columns `record`, `keep` and `dueReconcile` write. */
const WRITTEN = ["outcome", "result", "refusal", "recorded_at", "capability", "correlation_id", "kept_at", "reconcile_until", "next_ask_at"];

/**
 * The columns a domain role reads, on every row of the table, not only its
 * own domain's: an exclusive stage compares the existing row's capability and
 * actor, and an erasure's DELETE filters on the actor and key, and PostgreSQL
 * needs SELECT on the columns a WHERE reads. These are identifiers alone
 * (which capability staged which key for which `sub`); `payload`, `result`,
 * `refusal` and `target` stay unreadable to a domain role. A narrower grant
 * would need row-level security or a definer function on the table.
 */
const IDENTITY = ["provider", "idempotency_key", "capability", "actor_sub", "actor_type"];

/**
 * `DATA-05a`. The grants on the intent table, for the app's
 * `role-split.sql`: without terminators, in a fixed order, each safe to
 * repeat. A domain role inserts and reads every row's key, capability and
 * actor alone (`IDENTITY`, for the exclusive stage and the erasure), never
 * its payload or result; an erasure role, one of the domain
 * roles, also deletes; the invocation role reads rows and writes the outcome
 * and keep columns alone; the prune role reads the columns its delete
 * filters on and `ctid`. The migration owner owns the table.
 */
export function effectIntentGrants(roles: EffectIntentRoles, table: string = RUNTIME_PG_TABLES.effect_intent): string[] {
  const invocation = assertIdentifier(roles.invocation, "invocation role");
  const domains = roles.domains.map((name) => assertIdentifier(name, "domain runtime role"));
  const prune = assertIdentifier(roles.prune, "prune role");
  const erasure = (roles.erasure ?? []).map((name) => assertIdentifier(name, "erasure role"));
  const everyone = [invocation, ...domains, prune];
  if (new Set(everyone).size !== everyone.length) {
    throw new Error("runtime-pg: effect intent roles must be distinct, or one would hold another's grants.");
  }
  const stray = erasure.find((name) => !domains.includes(name));
  if (stray !== undefined) {
    throw new Error(`runtime-pg: the erasure role ${stray} is none of the domain roles; an erasure runs on its domain's unit (DATA-20).`);
  }
  const intents = assertTableName(table, "effect intent table");
  const schema = intents.split(".")[0] as string;
  return [
    ...everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`),
    `GRANT SELECT, INSERT ON TABLE ${intents} TO ${invocation}`,
    `GRANT UPDATE (${WRITTEN.join(", ")}) ON TABLE ${intents} TO ${invocation}`,
    ...domains.flatMap((to) => [
      `GRANT INSERT ON TABLE ${intents} TO ${to}`,
      `GRANT SELECT (${IDENTITY.join(", ")}) ON TABLE ${intents} TO ${to}`,
    ]),
    ...erasure.map((to) => `GRANT DELETE ON TABLE ${intents} TO ${to}`),
    `GRANT SELECT (ctid, outcome, recorded_at, staged_at, next_ask_at) ON TABLE ${intents} TO ${prune}`,
    `GRANT DELETE ON TABLE ${intents} TO ${prune}`,
  ];
}

const json = (value: unknown): string | null => storedJson(value) ?? null;
const present = (value: unknown): boolean => value !== null && value !== undefined;

function intentOf(row: Record<string, unknown>): EffectIntent {
  const outcome = row["outcome"];
  const actorSub = row["actor_sub"];
  return {
    ...(present(outcome) ? { outcome: String(outcome) as NonNullable<EffectIntent["outcome"]> } : {}),
    ...(outcome === "sent" && present(row["result"]) ? { result: row["result"] as NonNullable<EffectIntent["result"]> } : {}),
    ...(outcome === "failed" && present(row["refusal"]) ? { refusal: row["refusal"] as NonNullable<EffectIntent["refusal"]> } : {}),
    ...(present(row["payload"]) ? { payload: row["payload"] as NonNullable<EffectIntent["payload"]> } : {}),
    ...(present(actorSub) ? { actor: { sub: String(actorSub), type: String(row["actor_type"]) as NonNullable<EffectIntent["actor"]>["type"] } } : {}),
    ...(present(row["capability"]) ? { capability: String(row["capability"]) } : {}),
  };
}

const orNull = (value: unknown): unknown => (value === undefined ? null : value);

/** The intent rows of one app, as step 7b, a same-key replay and the effect drains read and write them. */
export function createPgEffectIntents(config: PgEffectIntentsConfig): PgEffectIntents {
  const table = assertTableName(config.table ?? RUNTIME_PG_TABLES.effect_intent, "effect intent table");
  const clock = clockOf(config);
  return {
    async stage({ effect, unit, actor, capability, exclusive }) {
      const db = unit === undefined ? await config.client() : config.handleOf(unit);
      const inserted = await db.query(
        `INSERT INTO ${table} (provider, idempotency_key, target, payload, actor_sub, actor_type, staged_at, capability)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::timestamptz, $8)
         ON CONFLICT DO NOTHING
         RETURNING 1 AS staged`,
        [effect.provider, effect.idempotency_key, effect.target, json(effect.payload), actor?.sub ?? null, actor?.type ?? null, clock(), capability ?? null],
      );
      if (inserted.rows.length === 1 || exclusive !== true) return undefined;
      const first = await db.query(
        `SELECT capability, actor_sub, actor_type FROM ${table} WHERE provider = $1 AND idempotency_key = $2`,
        [effect.provider, effect.idempotency_key],
      );
      const row = first.rows[0];
      const same =
        row !== undefined &&
        orNull(row["capability"]) === (capability ?? null) &&
        orNull(row["actor_sub"]) === (actor?.sub ?? null) &&
        orNull(row["actor_type"]) === (actor?.type ?? null);
      return same ? undefined : "foreign";
    },

    async record({ effect, outcome, result, refusal }) {
      const db = await config.client();
      await db.query(
        `UPDATE ${table}
            SET outcome = $3, result = $4::jsonb, refusal = $5::jsonb, recorded_at = $6::timestamptz, next_ask_at = NULL
          WHERE provider = $1 AND idempotency_key = $2 AND (outcome IS NULL OR outcome IN ('indeterminate', 'held'))`,
        [
          effect.provider,
          effect.idempotency_key,
          outcome,
          outcome === "sent" ? json(result) : null,
          outcome === "failed" ? json(refusal) : null,
          clock(),
        ],
      );
    },

    async read(effect) {
      const db = await config.client();
      const found = await db.query(
        `SELECT outcome, result, refusal, payload, actor_sub, actor_type, capability FROM ${table} WHERE provider = $1 AND idempotency_key = $2`,
        [effect.provider, effect.idempotency_key],
      );
      const row = found.rows[0];
      return row === undefined ? undefined : intentOf(row);
    },

    async keep({ effect, capability, correlation_id, at, reconcile_until }) {
      const db = await config.client();
      const kept = await db.query(
        `UPDATE ${table}
            SET capability = $3, correlation_id = $4, kept_at = $5::timestamptz, reconcile_until = $6::timestamptz, next_ask_at = $5::timestamptz
          WHERE provider = $1 AND idempotency_key = $2 AND outcome = 'indeterminate'
          RETURNING provider`,
        [effect.provider, effect.idempotency_key, capability, correlation_id, at, reconcile_until],
      );
      return kept.rows.length === 1;
    },

    async dueReconcile({ now, limit, retry_seconds }) {
      if (!Number.isInteger(retry_seconds) || retry_seconds <= 0) {
        throw new Error("runtime-pg: a reconcile retry is a positive whole number of seconds (CONN-19).");
      }
      if (!Number.isInteger(limit) || limit <= 0) return [];
      const db = await config.client();
      const claimed = await db.query(
        // `ARCH-22k`: in turns by the actor each row was staged for, oldest first within each.
        `WITH owed AS (
           SELECT provider, idempotency_key,
                  row_number() OVER (PARTITION BY actor_sub ORDER BY kept_at, provider, idempotency_key) AS turn
             FROM ${table}
            WHERE next_ask_at IS NOT NULL AND next_ask_at <= $1::timestamptz
         ), picked AS (
           SELECT i.provider, i.idempotency_key, owed.turn
             FROM ${table} AS i
             JOIN owed ON owed.provider = i.provider AND owed.idempotency_key = i.idempotency_key
            WHERE i.next_ask_at <= $1::timestamptz
            ORDER BY owed.turn, i.kept_at, i.provider, i.idempotency_key
            LIMIT $3::int
              FOR UPDATE OF i SKIP LOCKED
         )
         UPDATE ${table} AS i SET next_ask_at = $2::timestamptz
           FROM picked
          WHERE i.provider = picked.provider AND i.idempotency_key = picked.idempotency_key AND i.next_ask_at <= $1::timestamptz
         RETURNING picked.turn, i.provider, i.idempotency_key, i.target, i.capability, i.correlation_id, i.kept_at, i.reconcile_until`,
        [now, new Date(now.getTime() + retry_seconds * 1000), limit],
      );
      return claimed.rows
        .map(
          (row): { turn: number; intent: KeptIntent } => ({
            turn: Number(row["turn"]),
            intent: {
              capability: String(row["capability"]),
              effect: { provider: String(row["provider"]), target: String(row["target"]), idempotency_key: String(row["idempotency_key"]) },
              correlation_id: String(row["correlation_id"]),
              kept_at: asDate(row["kept_at"]),
              reconcile_until: asDate(row["reconcile_until"]),
            },
          }),
        )
        .sort(
          (a, b) =>
            a.turn - b.turn ||
            a.intent.kept_at.getTime() - b.intent.kept_at.getTime() ||
            a.intent.effect.provider.localeCompare(b.intent.effect.provider) ||
            a.intent.effect.idempotency_key.localeCompare(b.intent.effect.idempotency_key),
        )
        .map(({ intent }) => intent);
    },
  };
}

/**
 * Deletes intents recorded more than `olderThanSeconds` ago and kept by no
 * reconcile, then intents staged that long ago whose record never landed (a
 * stop after commit, a failed record), each oldest first in bounded batches
 * read by `idx_effect_intent_recorded` and `idx_effect_intent_unrecorded`;
 * returns the rows removed. An intent recorded `held` is never removed,
 * since the held-effect drain still sends from it. A replay of a missing row
 * answers `indeterminate`, as one of an unrecorded row does, so no answer
 * changes when the retention is at least the idempotency store's
 * (`API-13a`) and the reconcile window (`CONN-19`). An agent's held effect
 * whose `held` record failed is unrecorded too: choose a retention past the
 * longest an agent's envelope runs, or the drain abandons it unsent.
 */
export async function pruneEffectIntents(
  config: { client: () => Promise<Queryable>; table?: string; now?: () => Date },
  olderThanSeconds: number,
  options?: PruneBatchOptions,
): Promise<number> {
  if (typeof olderThanSeconds !== "number" || !Number.isFinite(olderThanSeconds) || olderThanSeconds < 0) {
    throw new Error("runtime-pg: olderThanSeconds must be a number of seconds >= 0.");
  }
  const table = assertTableName(config.table ?? RUNTIME_PG_TABLES.effect_intent, "effect intent table");
  const cutoff = new Date(clockOf(config)().getTime() - olderThanSeconds * 1000);
  const db = await config.client();
  return pruneInBatches(
    db,
    [
      pruneBatchSql(table, "recorded_at <= $1::timestamptz AND next_ask_at IS NULL AND outcome <> 'held'", "recorded_at"),
      pruneBatchSql(table, "outcome IS NULL AND staged_at <= $1::timestamptz", "staged_at"),
    ],
    cutoff,
    options,
  );
}

/** What `eraseEffectIntents` reaches: an erased actor's rows, and an erased record's by the keys its effects were sent under. */
export interface EffectIntentErasureTarget {
  actor_sub?: string;
  effects?: readonly { provider: string; idempotency_key: string }[];
}

/**
 * `DATA-20`. Hard-deletes, on the erasure capability's unit, every intent the
 * erased actor staged and every intent of the erased record's effects, named
 * by provider and the key derived from the record (`DATA-14`), so the
 * payload and result go with the record or neither does. Runs as an erasure
 * role `effectIntentGrants` names. Returns the rows removed. A replay of an
 * erased effect answers `indeterminate`, and the held-effect drain abandons,
 * unsent, a held effect whose row is gone.
 */
export async function eraseEffectIntents(
  config: { handleOf: (unit: UnitOfWork) => Queryable; table?: string },
  unit: UnitOfWork,
  target: EffectIntentErasureTarget,
): Promise<number> {
  const table = assertTableName(config.table ?? RUNTIME_PG_TABLES.effect_intent, "effect intent table");
  const sub = target.actor_sub;
  if (sub !== undefined && (typeof sub !== "string" || sub.length === 0)) throw new Error("runtime-pg: an erased actor_sub is a non-empty string.");
  const effects = target.effects ?? [];
  for (const effect of effects) {
    if (typeof effect.provider !== "string" || typeof effect.idempotency_key !== "string") {
      throw new Error("runtime-pg: an erased effect names its provider and idempotency_key as strings.");
    }
  }
  if (sub === undefined && effects.length === 0) return 0;
  const removed = await config.handleOf(unit).query(
    `WITH gone AS (
       DELETE FROM ${table}
        WHERE ($1::text IS NOT NULL AND actor_sub = $1::text)
           OR (provider, idempotency_key) IN (SELECT * FROM unnest($2::text[], $3::text[]))
        RETURNING 1
     ) SELECT count(*)::int AS n FROM gone`,
    [sub ?? null, effects.map((effect) => effect.provider), effects.map((effect) => effect.idempotency_key)],
  );
  return Number(removed.rows[0]?.["n"] ?? 0);
}

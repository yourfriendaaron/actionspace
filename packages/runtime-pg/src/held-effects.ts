// SECURITY: the held effects of a cloud agent, which the drain sends once the live check passes, and the least-privilege grants on them, `contracts/security.md` "Security-sensitive paths".
/**
 * The app's held effects over PostgreSQL (as-fsy.11, `DATA-14`, `ARCH-22`):
 * the `HeldEffectStore` of `@yourfriendaaron/capability`. Step 7b's
 * `holdEffect` inserts a row after the capability's commit, once per
 * idempotency key; the held-effect drain claims, marks and resolves rows. The
 * table is rendered into the app's schema by `renderHeldEffectsMigration`.
 *
 * Every statement runs on a connection outside a transaction, so each
 * commits on its own and none is held across a send. A claim is one
 * compare-and-set statement: it takes unresolved rows whose lease has passed
 * with `FOR UPDATE SKIP LOCKED`, in turns by requester and oldest first within
 * each (`ARCH-22k`), and moves their lease forward, so an overlapping run
 * neither waits on nor takes them (`ARCH-22g`). The inbox mark and the
 * resolution are written once, on a row not yet marked or resolved. An
 * `indeterminate` row (`CONN-19`), held so by step 7b or marked so in place
 * by the drain when its send went unobserved, carries its reconcile window and the
 * mandated act's reservation; `due` never claims it, `dueReconcile` alone
 * does, moving its next ask an hour on.
 */

import { fileURLToPath } from "node:url";
import { HELD_EFFECT_DRAIN } from "@yourfriendaaron/capability";
import type { HeldEffect, HeldEffectStore } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";
import { asDate } from "./columns.js";

export const HELD_EFFECTS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/held-effects.sql", import.meta.url),
);

/** The schema the rendered migration creates unless the app names another. */
export const HELD_EFFECTS_SCHEMA = "agents";

export interface HeldEffectsTables {
  held_effects: string;
}

/** The table name the rendered migration creates in `schema`. */
export function heldEffectsTables(schema = HELD_EFFECTS_SCHEMA): HeldEffectsTables {
  return { held_effects: `${assertIdentifier(schema, "held-effects schema")}.held_effects` };
}

export const HELD_EFFECTS_TABLES: Readonly<HeldEffectsTables> = Object.freeze(heldEffectsTables());

export interface HeldEffectsMigrationOptions {
  /** Default `"agents"`; a lowercase identifier. */
  schema?: string;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderHeldEffectsMigration(options: HeldEffectsMigrationOptions = {}): string {
  const schema = assertIdentifier(options.schema ?? HELD_EFFECTS_SCHEMA, "held-effects schema");
  return renderTemplate(HELD_EFFECTS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "held-effects");
}

export interface HeldEffectTableRoles {
  /** The role step 7b runs as outside a unit: it inserts and reads nothing. */
  holder: string;
  /** The held-effect drain's role. */
  drain: string;
}

/**
 * `DATA-05a`. Without terminators, in a fixed order, every statement safe to
 * repeat. The holder inserts rows and reads none; the drain reads them and
 * writes only the lease, the inbox mark, the indeterminate mark and the
 * resolution. The migration owner owns the table; no role holds more than
 * this.
 */
export function heldEffectsTableGrants(roles: HeldEffectTableRoles, tables: HeldEffectsTables = HELD_EFFECTS_TABLES): string[] {
  const holder = assertIdentifier(roles.holder, "held-effect holder role");
  const drain = assertIdentifier(roles.drain, "held-effect drain role");
  if (holder === drain) throw new Error("runtime-pg: the held-effect holder and drain roles must be distinct.");
  const table = assertTableName(tables.held_effects, "tables.held_effects");
  const schema = table.split(".")[0] as string;
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${holder}`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${drain}`,
    `GRANT INSERT ON TABLE ${table} TO ${holder}`,
    `GRANT SELECT, UPDATE (lease_until, inbox_posted_at, outcome, resolved_at, reason, reconcile_until) ON TABLE ${table} TO ${drain}`,
  ];
}

export interface PgHeldEffectStoreConfig {
  /** A connection outside a transaction, under the holder role for `hold` and the drain role for the rest. Called once per statement. */
  client: () => Promise<Queryable>;
  /** Default `HELD_EFFECTS_TABLES`. */
  tables?: HeldEffectsTables;
  /** How long a claimed row is kept from every other run. Default `HELD_EFFECT_DRAIN.lease_seconds`. */
  lease_seconds?: number;
}

function rowOf(row: Record<string, unknown>): HeldEffect {
  const posted = row["inbox_posted_at"];
  const reconcileUntil = row["reconcile_until"];
  const reservation = row["reservation_id"];
  return {
    held_id: String(row["held_id"]),
    app: String(row["app"]),
    capability: String(row["capability"]),
    effect: {
      provider: String(row["provider"]),
      target: String(row["target"]),
      idempotency_key: String(row["idempotency_key"]),
    },
    envelope_id: String(row["envelope_id"]),
    agent_sub: String(row["agent_sub"]),
    requester_sub: String(row["requester_sub"]),
    reason: String(row["reason"]) as HeldEffect["reason"],
    correlation_id: String(row["correlation_id"]),
    held_at: asDate(row["held_at"]),
    ...(posted === null || posted === undefined ? {} : { inbox_posted_at: asDate(posted) }),
    ...(reconcileUntil === null || reconcileUntil === undefined ? {} : { reconcile_until: asDate(reconcileUntil) }),
    ...(reservation === null || reservation === undefined ? {} : { reservation_id: String(reservation) }),
  };
}

/** The held effects of one app, as `holdEffect` and the held-effect drain read and write them. */
export function createPgHeldEffectStore(config: PgHeldEffectStoreConfig): HeldEffectStore {
  const table = assertTableName((config.tables ?? HELD_EFFECTS_TABLES).held_effects, "tables.held_effects");
  const leaseSeconds = config.lease_seconds ?? HELD_EFFECT_DRAIN.lease_seconds;
  if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0) {
    throw new Error("runtime-pg: a held-effect lease is a positive whole number of seconds (ARCH-22g).");
  }
  /** One compare-and-set claim of the due rows of one kind: held for the held-effect drain, or indeterminate for reconciliation. */
  const claim = async (now: Date, leaseUntil: Date, limit: number, indeterminate: boolean): Promise<HeldEffect[]> => {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const db = await config.client();
    const claimed = await db.query(
      `WITH owed AS (
         SELECT held_id, held_at,
                row_number() OVER (PARTITION BY requester_sub ORDER BY held_at, held_id) AS turn
           FROM ${table}
          WHERE outcome IS NULL AND lease_until <= $1::timestamptz AND (reason = 'indeterminate') = $4::boolean
       ), picked AS (
         SELECT h.held_id, owed.turn
           FROM ${table} AS h
           JOIN owed ON owed.held_id = h.held_id
          ORDER BY owed.turn, owed.held_at, owed.held_id
          LIMIT $3::int
            FOR UPDATE OF h SKIP LOCKED
       )
       UPDATE ${table} AS h SET lease_until = $2::timestamptz
         FROM picked
        WHERE h.held_id = picked.held_id AND h.outcome IS NULL AND h.lease_until <= $1::timestamptz
       RETURNING picked.turn, h.held_id, h.app, h.capability, h.provider, h.target, h.idempotency_key, h.envelope_id,
                 h.agent_sub, h.requester_sub, h.reason, h.correlation_id, h.held_at, h.inbox_posted_at,
                 h.reconcile_until, h.reservation_id`,
      [now, leaseUntil, limit, indeterminate],
    );
    return claimed.rows
      .map((row) => ({ turn: Number(row["turn"]), effect: rowOf(row) }))
      .sort(
        (a, b) =>
          a.turn - b.turn ||
          a.effect.held_at.getTime() - b.effect.held_at.getTime() ||
          a.effect.held_id.localeCompare(b.effect.held_id),
      )
      .map(({ effect }) => effect);
  };

  return {
    async hold(effect) {
      const db = await config.client();
      // The lease starts at `held_at`: the row is due at once.
      await db.query(
        `INSERT INTO ${table} (held_id, app, capability, provider, target, idempotency_key, envelope_id, agent_sub,
                               requester_sub, reason, correlation_id, held_at, lease_until, reconcile_until, reservation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $12::timestamptz, $13::timestamptz, $14)
         ON CONFLICT DO NOTHING`,
        [
          effect.held_id,
          effect.app,
          effect.capability,
          effect.effect.provider,
          effect.effect.target,
          effect.effect.idempotency_key,
          effect.envelope_id,
          effect.agent_sub,
          effect.requester_sub,
          effect.reason,
          effect.correlation_id,
          effect.held_at,
          effect.reconcile_until ?? null,
          effect.reservation_id ?? null,
        ],
      );
    },

    async due({ now, limit }) {
      return claim(now, new Date(now.getTime() + leaseSeconds * 1000), limit, false);
    },

    async dueReconcile({ now, limit, retry_seconds }) {
      if (!Number.isInteger(retry_seconds) || retry_seconds <= 0) {
        throw new Error("runtime-pg: a reconcile retry is a positive whole number of seconds (CONN-19).");
      }
      return claim(now, new Date(now.getTime() + retry_seconds * 1000), limit, true);
    },

    async markInboxPosted({ held_id, at }) {
      const db = await config.client();
      await db.query(
        `UPDATE ${table} SET inbox_posted_at = $2::timestamptz WHERE held_id = $1 AND inbox_posted_at IS NULL`,
        [held_id, at],
      );
    },

    async markIndeterminate({ held_id, at, reconcile_until }) {
      const db = await config.client();
      // `DATA-14`: one compare-and-set statement on the claimed, unresolved row.
      const marked = await db.query(
        `UPDATE ${table} SET reason = 'indeterminate', reconcile_until = $3::timestamptz, lease_until = $2::timestamptz
          WHERE held_id = $1 AND outcome IS NULL AND reason <> 'indeterminate'
          RETURNING held_id`,
        [held_id, at, reconcile_until],
      );
      return marked.rows.length === 1;
    },

    async resolve({ held_id, outcome, at }) {
      const db = await config.client();
      await db.query(
        `UPDATE ${table} SET outcome = $2, resolved_at = $3::timestamptz WHERE held_id = $1 AND outcome IS NULL`,
        [held_id, outcome, at],
      );
    },
  };
}

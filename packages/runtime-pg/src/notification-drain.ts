// SECURITY: the one role that reads a notification's parameters, and the operator's re-drive of a refused notice, `contracts/security.md` "Security-sensitive paths".
/**
 * The notification drain's store over PostgreSQL (`NTF-07`, `NTF-08`,
 * `DATA-05a`): what `createNotificationDrain` of `@yourfriendaaron/capability`
 * reads and writes, on a connection under the drain role
 * (`notificationTableGrants`), outside a transaction, so each statement
 * commits on its own and no transaction is held across a send.
 *
 * A claim is one compare-and-set statement: it takes due rows with
 * `FOR UPDATE SKIP LOCKED` and moves their `next_attempt_at` to the lease,
 * so an overlapping run neither waits on nor takes them (`ARCH-22g`). Every
 * outcome is written only on a row still owed. The limit windows are counted
 * from the rows the drain sent (`NTF-07`), read by `idx_notifications_sent`;
 * nothing is bucketed on an address, which no row holds (`NTF-01a`).
 */

import type {
  NotificationDrainBacklog,
  NotificationDrainRow,
  NotificationDrainStore,
  NotificationRowUpdate,
  NotificationSendWindow,
} from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import { NOTIFICATIONS_TABLES } from "./notifications.js";
import type { NotificationsTables } from "./notifications.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";
import { asDate } from "./columns.js";

export interface PgNotificationDrainConfig {
  /** A connection under the drain role, outside a transaction. Called once per statement. */
  client: () => Promise<Queryable>;
  /** Default `NOTIFICATIONS_TABLES`. */
  tables?: NotificationsTables;
}

const pairKey = (sub: string, kind: string): string => `${sub}\u0000${kind}`;

/** `NTF-08`. The drain role's view of the notifications table. */
export function createPgNotificationDrainStore(config: PgNotificationDrainConfig): NotificationDrainStore {
  const tables = config.tables ?? NOTIFICATIONS_TABLES;
  const rows = assertTableName(tables.notifications, "tables.notifications");
  const preferences = assertTableName(tables.preferences, "tables.preferences");
  return {
    async claimDue(now: Date, lease_until: Date, limit: number): Promise<readonly NotificationDrainRow[]> {
      const db = await config.client();
      const claimed = await db.query(
        // `ARCH-22k`: in turns by the person each row was staged for, oldest first within each.
        `WITH owed AS (
           SELECT id, next_attempt_at,
                  row_number() OVER (PARTITION BY origin_sub ORDER BY next_attempt_at, id) AS turn
             FROM ${rows}
            WHERE status IN ('pending', 'indeterminate', 'held') AND next_attempt_at <= $1::timestamptz
         ), due AS (
           SELECT c.id FROM ${rows} AS c
             JOIN owed ON owed.id = c.id
            WHERE c.status IN ('pending', 'indeterminate', 'held') AND c.next_attempt_at <= $1::timestamptz
            ORDER BY owed.turn, owed.next_attempt_at, owed.id
            LIMIT $3::int
            FOR UPDATE OF c SKIP LOCKED
         )
         UPDATE ${rows} AS n SET next_attempt_at = $2::timestamptz
           FROM due
          WHERE n.id = due.id AND n.status IN ('pending', 'indeterminate', 'held')
         RETURNING n.id, n.kind, n.recipient_sub, n.record_id, n.parameters, n.idempotency_key, n.correlation_id,
                   n.staged_at, n.expires_at, n.retry_from, n.status, n.attempt_count, n.envelope_id, n.principal_sub, n.agent_sub, n.origin_sub`,
        [now, lease_until, limit],
      );
      return claimed.rows.map((row) => ({
        id: String(row["id"]),
        kind: String(row["kind"]),
        recipient_sub: String(row["recipient_sub"]),
        record_id: String(row["record_id"]),
        parameters: row["parameters"],
        idempotency_key: String(row["idempotency_key"]),
        correlation_id: String(row["correlation_id"]),
        staged_at: asDate(row["staged_at"]),
        expires_at: asDate(row["expires_at"]),
        retry_from: asDate(row["retry_from"]),
        status: row["status"] === "indeterminate" ? "indeterminate" : row["status"] === "held" ? "held" : "pending",
        attempt_count: Number(row["attempt_count"]),
        // `NTF-08b`: an agent-staged row, checked through the envelope port before it is sent.
        ...(row["envelope_id"] === null || row["envelope_id"] === undefined
          ? {}
          : {
              envelope_id: String(row["envelope_id"]),
              // The envelope's agent; a row without `agent_sub` reads its principal.
              principal_sub: String(row["agent_sub"] ?? row["principal_sub"]),
              origin_sub: String(row["origin_sub"]),
            }),
      }));
    },

    async sendsSince(recipients: readonly string[], since: Date): Promise<readonly NotificationSendWindow[]> {
      if (recipients.length === 0) return [];
      const db = await config.client();
      const found = await db.query(
        `SELECT recipient_sub, kind, count(*)::int AS n, min(outcome_at) AS oldest
           FROM ${rows}
          WHERE status = 'sent' AND recipient_sub = ANY($1::text[]) AND outcome_at > $2::timestamptz
          GROUP BY recipient_sub, kind`,
        [[...recipients], since],
      );
      return found.rows.map((row) => ({
        recipient_sub: String(row["recipient_sub"]),
        kind: String(row["kind"]),
        count: Number(row["n"]),
        oldest: asDate(row["oldest"]),
      }));
    },

    async optedOut(pairs): Promise<ReadonlySet<string>> {
      if (pairs.length === 0) return new Set();
      const db = await config.client();
      const found = await db.query(
        `SELECT p.user_sub, p.kind
           FROM ${preferences} AS p
           JOIN unnest($1::text[], $2::text[]) AS asked(user_sub, kind)
             ON p.user_sub = asked.user_sub AND p.kind = asked.kind
          WHERE p.opted_out`,
        [pairs.map((pair) => pair.recipient_sub), pairs.map((pair) => pair.kind)],
      );
      return new Set(found.rows.map((row) => pairKey(String(row["user_sub"]), String(row["kind"]))));
    },

    async record(id: string, update: NotificationRowUpdate): Promise<void> {
      const db = await config.client();
      await db.query(
        `UPDATE ${rows}
            SET status = $2, attempt_count = $3::int, next_attempt_at = $4::timestamptz,
                outcome_at = $5::timestamptz, refusal_status = $6::int
          WHERE id = $1::bigint AND status IN ('pending', 'indeterminate', 'held')`,
        [id, update.status, update.attempt_count, update.next_attempt_at, update.outcome_at, update.refusal_status],
      );
    },

    async backlog(): Promise<NotificationDrainBacklog> {
      const db = await config.client();
      const found = await db.query(
        `SELECT
           (SELECT min(staged_at) FROM ${rows} WHERE status IN ('pending', 'indeterminate')) AS oldest,
           (SELECT count(*)::int FROM ${rows} WHERE status = 'quarantined') AS quarantined,
           (SELECT count(*)::int FROM ${rows} WHERE status = 'undeliverable') AS undeliverable`,
      );
      const row = found.rows[0] ?? {};
      return {
        oldest_owed_staged_at: row["oldest"] === null || row["oldest"] === undefined ? null : asDate(row["oldest"]),
        quarantined: Number(row["quarantined"] ?? 0),
        undeliverable: Number(row["undeliverable"] ?? 0),
      };
    },
  };
}

/** One quarantined notification as the operator sees it: ids, a code and times, never its parameters (`NTF-10`). */
export interface QuarantinedNotification {
  id: string;
  kind: string;
  recipient_sub: string;
  correlation_id: string;
  /** The provider's refusal status; `null` when the drain refused it (a render refusal or an undeclared kind). */
  refusal_status: number | null;
  attempt_count: number;
  staged_at: string;
}

export interface NotificationRedriveReport {
  /** The rows released back to the drain. */
  redriven: string[];
  /** Named ids that are not quarantined. */
  not_quarantined: string[];
}

/** `NTF-08`. The quarantined notifications, oldest first: what a re-drive would offer. */
export async function listQuarantinedNotifications(config: PgNotificationDrainConfig): Promise<QuarantinedNotification[]> {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).notifications, "tables.notifications");
  const db = await config.client();
  const found = await db.query(
    `SELECT id, kind, recipient_sub, correlation_id, refusal_status, attempt_count, staged_at
       FROM ${table} WHERE status = 'quarantined' ORDER BY staged_at, id`,
  );
  return found.rows.map((row) => ({
    id: String(row["id"]),
    kind: String(row["kind"]),
    recipient_sub: String(row["recipient_sub"]),
    correlation_id: String(row["correlation_id"]),
    refusal_status: row["refusal_status"] === null || row["refusal_status"] === undefined ? null : Number(row["refusal_status"]),
    attempt_count: Number(row["attempt_count"]),
    staged_at: asDate(row["staged_at"]).toISOString(),
  }));
}

/**
 * `NTF-08`. The operator's re-drive: releases quarantined rows to the drain,
 * owed from `now`, under their own key, with the retry horizon counted
 * from `now`. A row still refused is quarantined again; one past its expiry
 * expires. Nothing is sent here.
 */
export async function redriveQuarantinedNotifications(
  config: PgNotificationDrainConfig & { now?: () => Date },
  target: { ids: readonly string[] } | { all: true },
): Promise<NotificationRedriveReport> {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).notifications, "tables.notifications");
  const all = "all" in target;
  const ids = all ? [] : [...new Set(target.ids)];
  if (!all && ids.length === 0) return { redriven: [], not_quarantined: [] };
  if (ids.some((id) => !/^[0-9]+$/.test(id))) throw new Error("runtime-pg: a notification id is a whole number.");
  const db = await config.client();
  const released = await db.query(
    `UPDATE ${table} SET status = 'pending', refusal_status = NULL, next_attempt_at = $1::timestamptz, retry_from = $1::timestamptz
      WHERE status = 'quarantined' AND ($2::boolean OR id = ANY($3::bigint[]))
      RETURNING id`,
    [clockOf(config)(), all, ids],
  );
  const redriven = released.rows.map((row) => String(row["id"])).sort((a, b) => Number(a) - Number(b));
  const set = new Set(redriven);
  return { redriven, not_quarantined: ids.filter((id) => !set.has(id)) };
}

/**
 * The kernel-user store: one row per person, keyed on the kernel subject and
 * matched on the provider's `oid` (`idp_sub`) so an orphaned row self-heals
 * (`IDN-08`). The subject is minted on first sight and never re-keyed.
 */

import type { SqlClient } from "../../db-client.js";
import { toDate } from "../columns.js";

export interface KernelUserRow {
  subject: string;
  idpSub: string;
  email: string;
  displayName: string | undefined;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /**
   * When an administrator last ended every session of theirs
   * (`end_person_sessions`): a session, code or subject token issued at or
   * before it is refused (`sessionEndedFor`).
   */
  sessionsEndedAt?: Date | undefined;
}

export interface UpsertKernelUser {
  /** The provider's stable subject claim. The match key. */
  idpSub: string;
  email: string;
  displayName?: string | undefined;
  /** Minted by the caller (`usr_` ULID) — the store never generates an id (`IDN-08`). */
  newSubject: string;
  seenAt: Date;
}

export interface KernelUserStore {
  upsertByExternalSubject(user: UpsertKernelUser): Promise<{ row: KernelUserRow; created: boolean }>;
  findBySubject(subject: string): Promise<KernelUserRow | undefined>;
  findByExternalSubject(idpSub: string): Promise<KernelUserRow | undefined>;
  /**
   * Moves the person's session cut-off to `at`, never back: a later call
   * with an earlier clock keeps the later cut-off, and releases their live
   * identity-assertion links. Returns the cut-off now held, or undefined
   * when the kernel holds no such person.
   */
  endSessions(subject: string, at: Date): Promise<Date | undefined>;
}

function toRow(raw: Record<string, unknown>): KernelUserRow {
  const displayName = raw["display_name"];
  return {
    subject: String(raw["subject"]),
    idpSub: String(raw["idp_sub"]),
    email: String(raw["email"]),
    displayName:
      displayName === null || displayName === undefined ? undefined : String(displayName),
    firstSeenAt: toDate(raw["first_seen_at"]),
    lastSeenAt: toDate(raw["last_seen_at"]),
    ...(raw["sessions_ended_at"] === null || raw["sessions_ended_at"] === undefined
      ? {}
      : { sessionsEndedAt: toDate(raw["sessions_ended_at"]) }),
  };
}

/**
 * The people whose stored address is `email`, compared whole and ignoring
 * case, dots and plus tags kept: at most `limit` rows, so a caller that needs
 * exactly one reads two. The address is the one the provider sign-in stored.
 */
export async function findKernelUsersByEmail(client: SqlClient, email: string, limit: number): Promise<KernelUserRow[]> {
  const result = await client.query(
    `SELECT subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at
         FROM kernel.kernel_user
        WHERE lower(btrim(email)) = lower(btrim($1))
        ORDER BY subject
        LIMIT $2::int`,
    [email, limit],
  );
  return result.rows.map(toRow);
}

/**
 * The person's row created on first sight of `idpSub`, never updated: a row
 * already there is returned as it stands, `last_seen_at` included, so a
 * caller that is no provider sign-in never moves it (`IDN-10a`). Concurrent
 * calls converge on one row through the conflict clause.
 */
export async function insertKernelUserIfAbsent(client: SqlClient, user: UpsertKernelUser): Promise<{ row: KernelUserRow; created: boolean }> {
  const inserted = await client.query(
    `INSERT INTO kernel.kernel_user
       (subject, idp_sub, email, display_name, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)
     ON CONFLICT (idp_sub) DO NOTHING
     RETURNING subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at`,
    [user.newSubject, user.idpSub, user.email, user.displayName ?? null, user.seenAt.toISOString()],
  );
  if (inserted.rows[0] !== undefined) return { row: toRow(inserted.rows[0]), created: true };
  const existing = await client.query(
    `SELECT subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at
         FROM kernel.kernel_user
        WHERE idp_sub = $1`,
    [user.idpSub],
  );
  return { row: toRow(existing.rows[0]!), created: false };
}

/**
 * Stores `displayName` for the person `subject` names only while they have
 * none: a provider sign-in's name always wins, and nothing else on the row
 * moves (`last_seen_at` included, `IDN-10a`).
 */
export async function fillMissingDisplayName(client: SqlClient, subject: string, displayName: string): Promise<void> {
  await client.query(
    `UPDATE kernel.kernel_user SET display_name = $2 WHERE subject = $1 AND display_name IS NULL`,
    [subject, displayName],
  );
}

export function createKernelUserStore(client: SqlClient): KernelUserStore {
  return {
    async upsertByExternalSubject(user) {
      const existing = await client.query(
        `SELECT subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at
             FROM kernel.kernel_user
            WHERE idp_sub = $1`,
        [user.idpSub],
      );
      if (existing.rows.length > 0) {
        const updated = await client.query(
          `UPDATE kernel.kernel_user
              SET email = $2, display_name = $3, last_seen_at = $4::timestamptz
            WHERE idp_sub = $1
          RETURNING subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at`,
          [user.idpSub, user.email, user.displayName ?? null, user.seenAt.toISOString()],
        );
        return { row: toRow(updated.rows[0]!), created: false };
      }

      // The conflict clause makes concurrent first sign-ins converge on one row;
      // `created` is read off the stored `first_seen_at`, since the loser's
      // insert lands as an update.
      const inserted = await client.query(
        `INSERT INTO kernel.kernel_user
           (subject, idp_sub, email, display_name, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)
         ON CONFLICT (idp_sub) DO UPDATE
           SET email = EXCLUDED.email,
               display_name = EXCLUDED.display_name,
               last_seen_at = EXCLUDED.last_seen_at
         RETURNING subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at`,
        [user.newSubject, user.idpSub, user.email, user.displayName ?? null, user.seenAt.toISOString()],
      );
      const row = toRow(inserted.rows[0]!);
      return { row, created: row.firstSeenAt.getTime() === user.seenAt.getTime() };
    },

    async findBySubject(subject) {
      const result = await client.query(
        `SELECT subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at
             FROM kernel.kernel_user
            WHERE subject = $1`,
        [subject],
      );
      return result.rows[0] === undefined ? undefined : toRow(result.rows[0]);
    },

    async findByExternalSubject(idpSub) {
      const result = await client.query(
        `SELECT subject, idp_sub, email, display_name, first_seen_at, last_seen_at, sessions_ended_at
             FROM kernel.kernel_user
            WHERE idp_sub = $1`,
        [idpSub],
      );
      return result.rows[0] === undefined ? undefined : toRow(result.rows[0]);
    },

    async endSessions(subject, at) {
      const result = await client.query(
        `UPDATE kernel.kernel_user
            SET sessions_ended_at = greatest(sessions_ended_at, $2::timestamptz)
          WHERE subject = $1
        RETURNING sessions_ended_at`,
        [subject, at.toISOString()],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      // An identity-assertion account linked to the person is released, so a
      // new account of theirs may link; the released row keeps the old account
      // theirs alone (`identity-assertions.ts`).
      await client.query(
        `UPDATE kernel.identity_assertion_link SET released_at = $2::timestamptz
          WHERE subject = $1 AND released_at IS NULL`,
        [subject, at.toISOString()],
      );
      return toDate(raw["sessions_ended_at"]);
    },
  };
}

/**
 * The retention deletes for authorization codes, refresh tokens, refresh-family
 * revocations and their display counterparts, run by the kernel's `tick`
 * (`apps/kernel/SECURITY.md` retention table).
 *
 * The unit of deletion is the family, because reuse detection is (`JWT-16`):
 * presenting a retired refresh token, or a burned code, revokes the family it
 * belongs to, and it can only do that while its row exists. A family rotates
 * for as long as it is used, so its early rows expire long before it does.
 *
 * - A refresh row goes once EVERY row of its family expired before the cutoff,
 *   so a family goes whole and a retired row of a family still in use stays.
 * - A revocation goes once it is older than the window and its family has no
 *   refresh row left.
 * - A code goes once it was consumed, or unconsumed and expired, before the
 *   cutoff and the family it founded has no refresh row left.
 *
 * A family with no row inside the window cannot gain one: a refresh row is
 * inserted only by redeeming an unexpired row of the family or the code that
 * founds it, and a code lives five minutes (`JWT-05`).
 *
 * Displays hold their own tables (`IDN-11` for displays, RFC 8628), so they
 * carry their own deletes: an enrollment code leaves a day after it was
 * consumed or expired, because it takes unauthenticated inserts; a display
 * refresh row follows the person family's 90-day window, gone only when every
 * row of its family was revoked or expired before the cutoff; and a display
 * family revocation goes once it is past the window and its family has no
 * refresh row left.
 *
 * A spent identity-assertion id goes once its own expiry passed.
 */

import { DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS } from "@yourfriendaaron/runtime-pg";
import type { SqlClient } from "../../db-client.js";
import { CODE_FAMILY_PREFIX } from "./protocol.js";

/** How long a spent identity-assertion id outlives its own expiry: the acceptance skew again. */
export const IDENTITY_ASSERTION_RETENTION_GRACE_SECONDS = 60;

/** The window `SECURITY.md` records for the person token rows and the display refresh family. */
export const TOKEN_RETENTION_DAYS = 90;

/** How long a display enrollment code stays after it is consumed or expires. */
export const DISPLAY_CODE_RETENTION_DAYS = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One batch of the refresh-token prune, in runtime-pg's `pruneBatchSql` shape:
 * the batch is located by `ctid` from an index-ordered read of at most `$2`
 * rows, and the count comes back from the statement rather than as a list of
 * returned rows.
 *
 * The outer `expires_at < $1` boundary is what lets `idx_refresh_token_expires_at`
 * drive the candidate set instead of a scan of the table. It changes no outcome:
 * a row still inside the window is a live member of its own family, so the
 * family test already keeps it.
 */
const REFRESH_TOKEN_PRUNE_BATCH = `WITH gone AS (
  DELETE FROM kernel.refresh_token AS t
   WHERE ctid = ANY(ARRAY(
           SELECT c.ctid FROM kernel.refresh_token AS c
            WHERE c.expires_at < $1::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM kernel.refresh_token AS member
                 WHERE member.family_id = c.family_id
                   AND member.expires_at >= $1::timestamptz
              )
            ORDER BY c.expires_at LIMIT $2::int))
     AND t.expires_at < $1::timestamptz
     AND NOT EXISTS (
       SELECT 1 FROM kernel.refresh_token AS member
        WHERE member.family_id = t.family_id
          AND member.expires_at >= $1::timestamptz
     )
  RETURNING 1
) SELECT count(*)::int AS n FROM gone`;

/**
 * One batch of the display refresh prune, the person family's shape over the
 * display table. A row is a candidate once it was revoked or expired before
 * the cutoff, and every row of its family is then ended too; the expression
 * index in `0007_displays.sql` drives both the range and the order.
 */
const DISPLAY_REFRESH_TOKEN_PRUNE_BATCH = `WITH gone AS (
  DELETE FROM kernel.display_refresh_token AS t
   WHERE ctid = ANY(ARRAY(
           SELECT c.ctid FROM kernel.display_refresh_token AS c
            WHERE COALESCE(c.revoked_at, c.expires_at) < $1::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM kernel.display_refresh_token AS member
                 WHERE member.family_id = c.family_id
                   AND member.revoked_at IS NULL
                   AND member.expires_at >= $1::timestamptz
              )
            ORDER BY COALESCE(c.revoked_at, c.expires_at) LIMIT $2::int))
     AND COALESCE(t.revoked_at, t.expires_at) < $1::timestamptz
     AND NOT EXISTS (
       SELECT 1 FROM kernel.display_refresh_token AS member
        WHERE member.family_id = t.family_id
          AND member.revoked_at IS NULL
          AND member.expires_at >= $1::timestamptz
     )
  RETURNING 1
) SELECT count(*)::int AS n FROM gone`;

/**
 * One batch of the display enrollment-code prune. The table takes up to 300
 * unauthenticated inserts a minute, so the delete is bounded like the refresh
 * one; a row goes once it was consumed or expired a day before the cutoff.
 */
const DISPLAY_CODE_PRUNE_BATCH = `WITH gone AS (
  DELETE FROM kernel.display_code AS c
   WHERE ctid = ANY(ARRAY(
           SELECT d.ctid FROM kernel.display_code AS d
            WHERE COALESCE(d.consumed_at, d.expires_at) < $1::timestamptz
            ORDER BY COALESCE(d.consumed_at, d.expires_at) LIMIT $2::int))
     AND COALESCE(c.consumed_at, c.expires_at) < $1::timestamptz
  RETURNING 1
) SELECT count(*)::int AS n FROM gone`;

export interface TokenRetentionReport {
  refreshTokens: number;
  refreshFamilyRevocations: number;
  authorizationCodes: number;
  displayRefreshTokens: number;
  displayRefreshFamilyRevocations: number;
  displayCodes: number;
  identityAssertionIds: number;
}

/** Returns the rows deleted per class; `at` is the tick's instant. */
export function createTokenRetention(
  client: SqlClient,
): (at: Date) => Promise<TokenRetentionReport> {
  return async (at: Date): Promise<TokenRetentionReport> => {
    const cutoff = new Date(at.getTime() - TOKEN_RETENTION_DAYS * DAY_MS);
    const displayCodeCutoff = new Date(at.getTime() - DISPLAY_CODE_RETENTION_DAYS * DAY_MS);
    // Refresh rows first: the two deletes after it read which families are left.
    // One batch at a time, so a tick that expires a large backlog commits per
    // batch instead of holding one long transaction (`ARCH-21`).
    let refreshTokens = 0;
    for (;;) {
      const limit = Math.min(DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS - refreshTokens);
      if (limit < 1) break;
      const batch = await client.query(REFRESH_TOKEN_PRUNE_BATCH, [cutoff, limit]);
      const removed = Number((batch.rows[0] as { n: string | number } | undefined)?.n ?? 0);
      refreshTokens += removed;
      if (removed < limit) break;
    }
    const refreshFamilyRevocations = await client.query(
      // `RETURNING 1`: `SqlClient` exposes rows, not a row count.
      `DELETE FROM kernel.refresh_family_revocation AS r
        WHERE r.revoked_at < $1::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM kernel.refresh_token AS member WHERE member.family_id = r.family_id
          )
        RETURNING 1`,
      [cutoff],
    );
    const authorizationCodes = await client.query(
      `DELETE FROM kernel.authorization_code AS c
        WHERE COALESCE(c.consumed_at, c.expires_at) < $1::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM kernel.refresh_token AS member
             WHERE member.family_id = $2::text || c.code_hash
          )
        RETURNING 1`,
      [cutoff, CODE_FAMILY_PREFIX],
    );

    let displayRefreshTokens = 0;
    for (;;) {
      const limit = Math.min(
        DEFAULT_PRUNE_BATCH_SIZE,
        DEFAULT_PRUNE_MAX_ROWS - displayRefreshTokens,
      );
      if (limit < 1) break;
      const batch = await client.query(DISPLAY_REFRESH_TOKEN_PRUNE_BATCH, [cutoff, limit]);
      const removed = Number((batch.rows[0] as { n: string | number } | undefined)?.n ?? 0);
      displayRefreshTokens += removed;
      if (removed < limit) break;
    }
    const displayRefreshFamilyRevocations = await client.query(
      // The row blocks a family from gaining a refresh row; once it is past the
      // window and no member is left, nothing can present one and the record goes.
      `DELETE FROM kernel.display_refresh_family_revocation AS r
        WHERE r.revoked_at < $1::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM kernel.display_refresh_token AS member WHERE member.family_id = r.family_id
          )
        RETURNING 1`,
      [cutoff],
    );

    let displayCodes = 0;
    for (;;) {
      const limit = Math.min(DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS - displayCodes);
      if (limit < 1) break;
      const batch = await client.query(DISPLAY_CODE_PRUNE_BATCH, [displayCodeCutoff, limit]);
      const removed = Number((batch.rows[0] as { n: string | number } | undefined)?.n ?? 0);
      displayCodes += removed;
      if (removed < limit) break;
    }

    // A spent identity-assertion id is kept until its assertion's `exp` plus
    // the skew (`protocol/identity-assertion.ts`); past that the assertion is
    // refused as expired, so the row has nothing left to refuse. It stays one
    // more skew past that, so a replica whose clock trails this one's still
    // finds the spent id while it would accept the assertion.
    const identityAssertionIds = await client.query(
      `DELETE FROM kernel.identity_assertion_jti
        WHERE expires_at < $1::timestamptz - make_interval(secs => $2::int)
        RETURNING 1`,
      [at, IDENTITY_ASSERTION_RETENTION_GRACE_SECONDS],
    );

    return {
      refreshTokens,
      refreshFamilyRevocations: refreshFamilyRevocations.rows.length,
      authorizationCodes: authorizationCodes.rows.length,
      displayRefreshTokens,
      displayRefreshFamilyRevocations: displayRefreshFamilyRevocations.rows.length,
      displayCodes,
      identityAssertionIds: identityAssertionIds.rows.length,
    };
  };
}

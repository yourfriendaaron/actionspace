/**
 * What the identity-assertion grant (`protocol/identity-assertion.ts`) reads
 * and writes: the spent assertion ids, single-use across every replica, the
 * people a verified address names, and each assertion account's link to the
 * one person it signs in.
 *
 * SECURITY: `spend` is one conditional insert, so two presentations of one
 * assertion on two replicas cannot both win. A failed statement throws and
 * the grant answers `server_error`: a replay check that cannot run never
 * accepts.
 *
 * SECURITY: a link binds an account (`issuer`, assertion `sub`) to one kernel
 * subject for good; its release frees only the person's side (they may link
 * another account), never the account's, so a reassigned address cannot
 * carry an old account onto a new person.
 */

import type { SqlClient } from "../../db-client.js";
import { findKernelUsersByEmail } from "./users.js";
import type { KernelUserRow } from "./users.js";

export interface IdentityAssertionStore {
  /**
   * Records `(issuer, jtiSha256)` as spent until `expiresAt`. False when the
   * pair is already recorded: the assertion was presented before.
   */
  spend(issuer: string, jtiSha256: string, expiresAt: Date): Promise<boolean>;
  /** The people whose stored address is `email`, case ignored, at most two. */
  findUsersByEmail(email: string): Promise<KernelUserRow[]>;
  /**
   * Links the account `(issuer, assertionSub)` to `subject` when neither is
   * linked elsewhere, re-linking the pair after a release, and answers what
   * the links now hold: `linked`, the account linked to `other_person`, or the
   * person holding a live link to `other_account` of this issuer.
   */
  link(issuer: string, assertionSub: string, subject: string): Promise<LinkOutcome>;
}

export type LinkOutcome = "linked" | "other_person" | "other_account";

export function createIdentityAssertionStore(client: SqlClient): IdentityAssertionStore {
  return {
    async spend(issuer, jtiSha256, expiresAt) {
      const result = await client.query(
        `INSERT INTO kernel.identity_assertion_jti (issuer, jti_sha256, expires_at)
         VALUES ($1, $2, $3::timestamptz)
         ON CONFLICT (issuer, jti_sha256) DO NOTHING
         RETURNING 1`,
        [issuer, jtiSha256, expiresAt.toISOString()],
      );
      return result.rows.length === 1;
    },
    findUsersByEmail: (email) => findKernelUsersByEmail(client, email, 2),
    async link(issuer, assertionSub, subject) {
      // Any conflict inserts nothing: the account linked already, or the
      // person holding a live link to another account (the partial index).
      await client.query(
        `INSERT INTO kernel.identity_assertion_link (issuer, assertion_sub, subject)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [issuer, assertionSub, subject],
      );
      // The pair released earlier, re-linked when the person holds no other live link.
      await client.query(
        `UPDATE kernel.identity_assertion_link AS l
            SET released_at = NULL, linked_at = now()
          WHERE l.issuer = $1 AND l.assertion_sub = $2 AND l.subject = $3
            AND l.released_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM kernel.identity_assertion_link AS o
               WHERE o.issuer = $1 AND o.subject = $3 AND o.released_at IS NULL)`,
        [issuer, assertionSub, subject],
      );
      const held = await client.query(
        `SELECT subject, released_at IS NULL AS live
           FROM kernel.identity_assertion_link
          WHERE issuer = $1 AND assertion_sub = $2`,
        [issuer, assertionSub],
      );
      const row = held.rows[0];
      if (row === undefined) return "other_account";
      if (String(row["subject"]) !== subject) return "other_person";
      return row["live"] === true ? "linked" : "other_account";
    },
  };
}

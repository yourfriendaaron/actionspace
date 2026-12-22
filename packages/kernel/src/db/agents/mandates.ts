/**
 * The mandate table (as-8wp.3, `IDN-15`, `migrations/0012_mandates.sql`).
 *
 * A row is inserted once as a draft; every later change is one conditional
 * UPDATE returning the row it changed, so no read-then-write window exists
 * and a repeat changes nothing: signing moves a draft whose challenge is
 * unspent and live, a replacement moves an active predecessor, a revocation
 * a draft or an active mandate, and the tick an active mandate past
 * `not_after` or a draft past its challenge. The grant, its hash, the agents
 * and the window are never updated.
 *
 * A move that answers or ends a mandate's review closes its open review items
 * with it (`IDN-15c`): confirmed when the grantor confirms it, refused when
 * the mandate is revoked, lapsed when it is replaced or expires. The callers
 * run it in one transaction.
 *
 * SECURITY: nothing here logs a row or a challenge id (`SEC-05`).
 */

import type { MandateGrant } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";
import { toDate, toOptionalDate, toOptionalString, toStringArray } from "../columns.js";

export type MandateState = "draft" | "active" | "revoked" | "replaced" | "expired";

export interface MandateRow {
  id: string;
  /** The chain's first mandate's id; the agent ledger keys a mandate's buckets on it. */
  chainId: string;
  predecessorId: string | undefined;
  grantorSub: string;
  definitionName: string;
  definitionHash: string;
  /** Fixed at drafting and checked active at signing: one agent or a fleet. */
  agentIds: string[];
  grant: MandateGrant;
  /** SHA-256 over the grant's RFC 8785 bytes. */
  grantSha256: string;
  /** The grantor's roles the grant relies on, snapshotted at signing. */
  requiredRoles: string[] | undefined;
  state: MandateState;
  notBefore: Date;
  notAfter: Date;
  challengeId: string;
  challengeExpiresAt: Date;
  challengeSpentAt: Date | undefined;
  signedAt: Date | undefined;
  revokedAt: Date | undefined;
  revokedBy: string | undefined;
  lastReviewedAt: Date | undefined;
  reviewDueAt: Date | undefined;
  reviewOverdueAt: Date | undefined;
  /** The `reviewDueAt` whose review item the tick posted. */
  reviewPostedFor: Date | undefined;
  digestPostedAt: Date | undefined;
  createdBy: string;
  createdAt: Date;
}

export type NewMandate = Omit<
  MandateRow,
  | "requiredRoles"
  | "state"
  | "challengeSpentAt"
  | "signedAt"
  | "revokedAt"
  | "revokedBy"
  | "lastReviewedAt"
  | "reviewDueAt"
  | "reviewOverdueAt"
  | "reviewPostedFor"
  | "digestPostedAt"
>;

/** Who may see a mandate in a list: a person's own and their agents', or an app's agents'. */
export type MandateListScope =
  | { kind: "all" }
  | { kind: "person"; subject: string; agentIds: readonly string[] }
  | { kind: "app"; app: string };

export interface MandateStore {
  find(id: string): Promise<MandateRow | undefined>;
  /** The signed mandate that replaced `id`, if any: what a running envelope compares its own against (`CAP-31b`). */
  successorOf(id: string): Promise<MandateRow | undefined>;
  insert(row: NewMandate): Promise<void>;
  /** Draft to active, spending its challenge, while the challenge is unspent and live at `at`; closes the review items of the mandate it replaces. */
  sign(id: string, input: { challengeId: string; at: Date; requiredRoles: readonly string[]; reviewDueAt: Date }): Promise<MandateRow | undefined>;
  /** Active to replaced. */
  markReplaced(id: string): Promise<MandateRow | undefined>;
  /** Draft or active to revoked, its open review items refused. */
  revoke(id: string, by: string, at: Date): Promise<MandateRow | undefined>;
  /** Active past `not_after`, or a draft past its challenge, to expired, their open review items lapsed; at most `limit`. */
  expireDue(now: Date, limit: number): Promise<MandateRow[]>;
  list(scope: MandateListScope, filter: { states?: readonly MandateState[] }, page: { limit: number; offset: number }): Promise<{ items: MandateRow[]; total: number }>;
  /** Records the grantor's review of an active mandate, sets the next and closes the open review items as confirmed. */
  completeReview(id: string, at: Date, nextDueAt: Date): Promise<MandateRow | undefined>;
  /** Active mandates whose review is due and not yet posted. */
  reviewsDue(now: Date, limit: number): Promise<MandateRow[]>;
  markReviewPosted(id: string, dueAt: Date): Promise<boolean>;
  /** Active mandates whose review has waited `overdueSeconds` unanswered and is not yet marked overdue. */
  reviewsOverdue(now: Date, overdueSeconds: number, limit: number): Promise<MandateRow[]>;
  markReviewOverdue(id: string, at: Date): Promise<boolean>;
  /** Active daily-digest mandates in their window with no digest posted since `dayStart`. */
  digestsDue(now: Date, dayStart: Date, limit: number): Promise<MandateRow[]>;
  markDigestPosted(id: string, at: Date): Promise<boolean>;
}

function toMandate(raw: Record<string, unknown>): MandateRow {
  const grant = raw["grant"];
  return {
    id: String(raw["id"]),
    chainId: String(raw["chain_id"]),
    predecessorId: toOptionalString(raw["predecessor_id"]),
    grantorSub: String(raw["grantor_sub"]),
    definitionName: String(raw["definition_name"]),
    definitionHash: String(raw["definition_hash"]),
    agentIds: toStringArray(raw["agent_ids"]),
    grant: (typeof grant === "string" ? JSON.parse(grant) : grant) as MandateGrant,
    grantSha256: String(raw["grant_sha256"]),
    requiredRoles: raw["required_roles"] === null || raw["required_roles"] === undefined ? undefined : toStringArray(raw["required_roles"]),
    state: String(raw["state"]) as MandateState,
    notBefore: toDate(raw["not_before"]),
    notAfter: toDate(raw["not_after"]),
    challengeId: String(raw["challenge_id"]),
    challengeExpiresAt: toDate(raw["challenge_expires_at"]),
    challengeSpentAt: toOptionalDate(raw["challenge_spent_at"]),
    signedAt: toOptionalDate(raw["signed_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
    revokedBy: toOptionalString(raw["revoked_by"]),
    lastReviewedAt: toOptionalDate(raw["last_reviewed_at"]),
    reviewDueAt: toOptionalDate(raw["review_due_at"]),
    reviewOverdueAt: toOptionalDate(raw["review_overdue_at"]),
    reviewPostedFor: toOptionalDate(raw["review_posted_for"]),
    digestPostedAt: toOptionalDate(raw["digest_posted_at"]),
    createdBy: String(raw["created_by"]),
    createdAt: toDate(raw["created_at"]),
  };
}

const COLUMNS = `id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256,
  required_roles, state, not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at,
  revoked_at, revoked_by, last_reviewed_at, review_due_at, review_overdue_at, review_posted_for, digest_posted_at,
  created_by, created_at`;

/** The same columns read through the list's alias. */
const LIST_COLUMNS = COLUMNS.split(",")
  .map((column) => `m.${column.trim()}`)
  .join(", ");

export function createMandateStore(client: SqlClient): MandateStore {
  /** Each statement is a literal, so no text is ever built from input (`SEC-06`). */
  const one = async (sql: string, values: readonly unknown[]): Promise<MandateRow | undefined> => {
    const raw = (await client.query(sql, values)).rows[0];
    return raw === undefined ? undefined : toMandate(raw);
  };
  const many = async (sql: string, values: readonly unknown[]): Promise<MandateRow[]> =>
    (await client.query(sql, values)).rows.map((raw) => toMandate(raw));
  /**
   * Closes the open review items of these mandates, whoever they were posted
   * to: read by the mandate, since its agents' sponsors change after a post.
   * A statement of its own, after the one that moved the mandate: a tick that
   * posted under the mandate's row lock is then in view.
   */
  const closeReviews = async (ids: readonly string[], status: "confirmed" | "refused" | "lapsed", by: string, at: Date): Promise<void> => {
    if (ids.length === 0) return;
    await client.query(
      `UPDATE kernel.inbox_item
          SET status = $2, resolved_by = $3, resolved_at = $4::timestamptz, next_delivery_at = $4::timestamptz
        WHERE app_name = 'kernel' AND kind = 'mandate_review' AND status = 'open' AND split_part(ref_id, ':', 1) = ANY($1::text[])`,
      [[...ids], status, by, at.toISOString()],
    );
  };
  const changed = async (sql: string, values: readonly unknown[]): Promise<boolean> =>
    (await client.query(sql, values)).rows.length === 1;

  return {
    find: (id) => one(`SELECT ${COLUMNS} FROM kernel.mandate WHERE id = $1`, [id]),

    successorOf: (id) => one(`SELECT ${COLUMNS} FROM kernel.mandate WHERE predecessor_id = $1 AND signed_at IS NOT NULL`, [id]),

    async insert(row) {
      await client.query(
        `INSERT INTO kernel.mandate
           (id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256,
            not_before, not_after, challenge_id, challenge_expires_at, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9, $10::timestamptz, $11::timestamptz, $12,
                 $13::timestamptz, $14, $15::timestamptz)`,
        [
          row.id,
          row.chainId,
          row.predecessorId ?? null,
          row.grantorSub,
          row.definitionName,
          row.definitionHash,
          [...row.agentIds],
          JSON.stringify(row.grant),
          row.grantSha256,
          row.notBefore.toISOString(),
          row.notAfter.toISOString(),
          row.challengeId,
          row.challengeExpiresAt.toISOString(),
          row.createdBy,
          row.createdAt.toISOString(),
        ],
      );
    },

    async sign(id, input) {
      const row = await one(
        `UPDATE kernel.mandate
            SET state = 'active', signed_at = $3::timestamptz, challenge_spent_at = $3::timestamptz,
                required_roles = $4::text[], review_due_at = $5::timestamptz
          WHERE id = $1 AND state = 'draft' AND challenge_id = $2 AND challenge_spent_at IS NULL
            AND challenge_expires_at > $3::timestamptz
          RETURNING ${COLUMNS}`,
        [id, input.challengeId, input.at.toISOString(), [...input.requiredRoles], input.reviewDueAt.toISOString()],
      );
      if (row?.predecessorId !== undefined) await closeReviews([row.predecessorId], "lapsed", row.grantorSub, input.at);
      return row;
    },

    markReplaced: (id) =>
      one(`UPDATE kernel.mandate SET state = 'replaced' WHERE id = $1 AND state = 'active' RETURNING ${COLUMNS}`, [id]),

    async revoke(id, by, at) {
      const row = await one(
        `UPDATE kernel.mandate SET state = 'revoked', revoked_at = $3::timestamptz, revoked_by = $2
          WHERE id = $1 AND state IN ('draft', 'active') RETURNING ${COLUMNS}`,
        [id, by, at.toISOString()],
      );
      if (row !== undefined) await closeReviews([id], "refused", by, at);
      return row;
    },

    async expireDue(now, limit) {
      const rows = await many(
        `UPDATE kernel.mandate SET state = 'expired'
          WHERE id IN (
            SELECT id FROM kernel.mandate
             WHERE (state = 'active' AND not_after <= $1::timestamptz)
                OR (state = 'draft' AND challenge_expires_at <= $1::timestamptz)
             ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
          RETURNING ${COLUMNS}`,
        [now.toISOString(), limit],
      );
      // `MANDATE_NAMES.operator`, as a literal: that module imports this one.
      await closeReviews(rows.map((row) => row.id), "lapsed", "operator:mandates", now);
      return rows;
    },

    async list(scope, filter, page) {
      const states = filter.states === undefined ? null : [...filter.states];
      // The count below writes the same filter out: a direct query takes no interpolated text (`SEC-06`).
      const where = `($1::text[] IS NULL OR m.state = ANY($1::text[]))
        AND ($2::text = 'all'
          OR ($2::text = 'person' AND (m.grantor_sub = $3 OR m.agent_ids && $4::text[]))
          OR ($2::text = 'app' AND d.app = $5))`;
      const values = [
        states,
        scope.kind,
        scope.kind === "person" ? scope.subject : null,
        scope.kind === "person" ? [...scope.agentIds] : [],
        scope.kind === "app" ? scope.app : null,
      ];
      const counted = await client.query(
        `SELECT count(*)::int AS n
           FROM kernel.mandate m JOIN kernel.agent_definition d ON d.hash = m.definition_hash
          WHERE ($1::text[] IS NULL OR m.state = ANY($1::text[]))
            AND ($2::text = 'all'
              OR ($2::text = 'person' AND (m.grantor_sub = $3 OR m.agent_ids && $4::text[]))
              OR ($2::text = 'app' AND d.app = $5))`,
        values,
      );
      const items = await many(
        `SELECT ${LIST_COLUMNS}
           FROM kernel.mandate m JOIN kernel.agent_definition d ON d.hash = m.definition_hash
          WHERE ${where}
          ORDER BY m.created_at DESC, m.id DESC LIMIT $6 OFFSET $7`,
        [...values, page.limit, page.offset],
      );
      return { items, total: Number(counted.rows[0]?.["n"] ?? 0) };
    },

    async completeReview(id, at, nextDueAt) {
      const row = await one(
        `UPDATE kernel.mandate
            SET last_reviewed_at = $2::timestamptz, review_due_at = $3::timestamptz, review_overdue_at = NULL
          WHERE id = $1 AND state = 'active' RETURNING ${COLUMNS}`,
        [id, at.toISOString(), nextDueAt.toISOString()],
      );
      // Only a mandate's grantor confirms its review.
      if (row !== undefined) await closeReviews([id], "confirmed", row.grantorSub, at);
      return row;
    },

    reviewsDue: (now, limit) =>
      many(
        `SELECT ${COLUMNS} FROM kernel.mandate
          WHERE state = 'active' AND review_due_at <= $1::timestamptz
            AND review_posted_for IS DISTINCT FROM review_due_at
          ORDER BY review_due_at, id LIMIT $2`,
        [now.toISOString(), limit],
      ),

    markReviewPosted: (id, dueAt) =>
      changed(
        `UPDATE kernel.mandate SET review_posted_for = $2::timestamptz
          WHERE id = $1 AND state = 'active' AND review_due_at = $2::timestamptz
            AND review_posted_for IS DISTINCT FROM $2::timestamptz
          RETURNING id`,
        [id, dueAt.toISOString()],
      ),

    reviewsOverdue: (now, overdueSeconds, limit) =>
      many(
        `SELECT ${COLUMNS} FROM kernel.mandate
          WHERE state = 'active' AND review_overdue_at IS NULL AND review_posted_for = review_due_at
            AND review_due_at + make_interval(secs => $2) <= $1::timestamptz
          ORDER BY review_due_at, id LIMIT $3`,
        [now.toISOString(), overdueSeconds, limit],
      ),

    markReviewOverdue: (id, at) =>
      changed(
        `UPDATE kernel.mandate SET review_overdue_at = $2::timestamptz
          WHERE id = $1 AND state = 'active' AND review_overdue_at IS NULL RETURNING id`,
        [id, at.toISOString()],
      ),

    digestsDue: (now, dayStart, limit) =>
      many(
        `SELECT ${COLUMNS} FROM kernel.mandate
          WHERE state = 'active' AND "grant"->>'notification' = 'daily_digest'
            AND not_before <= $1::timestamptz AND not_after > $1::timestamptz
            AND (digest_posted_at IS NULL OR digest_posted_at < $2::timestamptz)
          ORDER BY id LIMIT $3`,
        [now.toISOString(), dayStart.toISOString(), limit],
      ),

    markDigestPosted: (id, at) =>
      changed(
        `UPDATE kernel.mandate SET digest_posted_at = $2::timestamptz
          WHERE id = $1 AND state = 'active' AND (digest_posted_at IS NULL OR digest_posted_at < $2::timestamptz) RETURNING id`,
        [id, at.toISOString()],
      ),
  };
}

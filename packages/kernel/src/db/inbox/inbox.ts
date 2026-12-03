// SECURITY: the rows a confirmation is decided on: a challenge spent twice or a payload swapped under it is a forged confirmation, `contracts/security.md` "Security-sensitive paths".
/**
 * The inbox store (as-fsy.6, `0009_inbox.sql`): inbox items as pointers,
 * their confirmation challenges, and the reads a post and a confirmation
 * check against (a person's roles on an app, a service's bound app, whether
 * a subject is a person the kernel holds). Every write that decides a
 * confirmation is one conditional statement, so two racing requests resolve
 * an item once and spend a challenge once.
 */

import type { HandoffRecord, InboxItemKind } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";
import { toDate, toOptionalDate, toOptionalString } from "../columns.js";

/**
 * The kinds a contact message posts (`0018_inbox_contact_kinds.sql`): a send
 * the app could not deliver, and an inbound message from no recorded contact.
 * Each points at the app's own row by its `ref_id` and carries no payload
 * hash or handoff record, so no contact address or message body.
 */
export const CONTACT_INBOX_KINDS = ["undelivered_message", "unmatched_inbound"] as const;

/**
 * The kinds a money effect posts (`0020_agent_ledger_money.sql`, `CONN-22`):
 * an outcome still unknown past its rail's window, for the grantor. It
 * points at the app's payment row by `ref_id`.
 */
export const MONEY_INBOX_KINDS = ["payment_outcome_overdue"] as const;

/** Every kind `ck_inbox_item_kind` admits, the contact kinds among them. */
export type KernelInboxItemKind = InboxItemKind;

export type InboxItemStatus = "open" | "confirmed" | "refused" | "lapsed";

export interface InboxItemRow {
  id: string;
  kind: KernelInboxItemKind;
  app: string;
  refId: string;
  payloadHash: string | undefined;
  rendered: string;
  recipientSub: string;
  deadline: Date;
  handoff: HandoffRecord | undefined;
  agentSub: string | undefined;
  requesterSub: string | undefined;
  capability: string | undefined;
  confirmerRole: string | undefined;
  fourEyes: boolean | undefined;
  onConfirm: string | undefined;
  status: InboxItemStatus;
  postedAt: Date;
  lapsesAt: Date | undefined;
  resolvedAt: Date | undefined;
  resolvedBy: string | undefined;
  outcomeDeliveredAt: Date | undefined;
  deliveryAttempts: number;
  nextDeliveryAt: Date | undefined;
  lapsedFrom: string | undefined;
  correlationId: string;
}

/** What a post writes; the store sets status, delivery and resolution. */
export type NewInboxItem = Omit<
  InboxItemRow,
  "status" | "resolvedAt" | "resolvedBy" | "outcomeDeliveredAt" | "deliveryAttempts" | "nextDeliveryAt"
>;

export interface ConfirmationChallengeRow {
  id: string;
  inboxItemId: string;
  payloadHash: string;
  issuedAt: Date;
  expiresAt: Date;
  spentAt: Date | undefined;
  spentBy: string | undefined;
  voidAt: Date | undefined;
}

/** A handoff's notification row (`NTF-03`): what the lapse records about its staging. */
export interface StagedKernelNotification {
  recipientSub: string;
  kind: string;
  stagingCapability: string;
  originSub: string;
  principalSub: string;
  correlationId: string;
  recordType: string;
  recordId: string;
  parameters: Record<string, string>;
  idempotencyKey: string;
  stagedAt: Date;
  expiresAt: Date;
}

export interface InboxStore {
  find(id: string): Promise<InboxItemRow | undefined>;
  findByRef(app: string, kind: KernelInboxItemKind, refId: string): Promise<InboxItemRow | undefined>;
  /** Inserts unless (app, kind, ref_id) is held; returns the held row either way, and whether this call wrote it. */
  insert(item: NewInboxItem): Promise<{ row: InboxItemRow; inserted: boolean }>;
  /** An open item's payload replaced; false when it is no longer open. */
  replacePayload(
    id: string,
    change: { payloadHash: string; rendered: string; handoff: HandoffRecord; deadline: Date; lapsesAt: Date },
  ): Promise<boolean>;
  listFor(recipientSub: string, page: { limit: number; offset: number }): Promise<{ items: InboxItemRow[]; total: number }>;
  issueChallenge(challenge: Omit<ConfirmationChallengeRow, "spentAt" | "spentBy" | "voidAt">): Promise<void>;
  /** The newest challenge of the item that is neither void nor spent. */
  liveChallenge(inboxItemId: string): Promise<ConfirmationChallengeRow | undefined>;
  findChallenge(id: string): Promise<ConfirmationChallengeRow | undefined>;
  voidChallenges(inboxItemId: string, at: Date): Promise<void>;
  /** Spends an unspent, unvoided, unexpired challenge once; false otherwise. */
  spendChallenge(id: string, subject: string, at: Date): Promise<boolean>;
  /** Resolves an open item once; false when it was already resolved. */
  resolve(id: string, status: Exclude<InboxItemStatus, "open">, by: string, at: Date): Promise<boolean>;
  /** Open staged acts whose lapse has come, soonest first. */
  dueToLapse(now: Date, limit: number): Promise<InboxItemRow[]>;
  /** Resolved staged acts whose outcome the app has not taken, due now. */
  undelivered(now: Date, limit: number): Promise<InboxItemRow[]>;
  markDelivered(id: string, at: Date): Promise<void>;
  markDeliveryFailed(id: string, next: Date): Promise<void>;
  /** The subject's role names on the app, from its live grants. */
  rolesOf(subject: string, app: string): Promise<string[]>;
  /** The app a service principal is bound to (`kernel.service_app_binding`). */
  boundAppOf(serviceId: string): Promise<string | undefined>;
  /** True when the subject is a person the kernel holds (`kernel.kernel_user`). */
  isKernelUser(subject: string): Promise<boolean>;
  /** One notification row on this unit; a repeat of (kind, idempotency key) adds none. */
  stageNotification(notification: StagedKernelNotification): Promise<void>;
}

function toItem(raw: Record<string, unknown>): InboxItemRow {
  const handoff = raw["handoff"];
  const fourEyes = raw["four_eyes"];
  return {
    id: String(raw["id"]),
    kind: String(raw["kind"]) as KernelInboxItemKind,
    app: String(raw["app_name"]),
    refId: String(raw["ref_id"]),
    payloadHash: toOptionalString(raw["payload_hash"]),
    rendered: String(raw["rendered"]),
    recipientSub: String(raw["recipient_sub"]),
    deadline: toDate(raw["deadline"]),
    handoff: handoff === null || handoff === undefined ? undefined : (handoff as HandoffRecord),
    agentSub: toOptionalString(raw["agent_sub"]),
    requesterSub: toOptionalString(raw["requester_sub"]),
    capability: toOptionalString(raw["capability"]),
    confirmerRole: toOptionalString(raw["confirmer_role"]),
    fourEyes: fourEyes === null || fourEyes === undefined ? undefined : fourEyes === true,
    onConfirm: toOptionalString(raw["on_confirm"]),
    status: String(raw["status"]) as InboxItemStatus,
    postedAt: toDate(raw["posted_at"]),
    lapsesAt: toOptionalDate(raw["lapses_at"]),
    resolvedAt: toOptionalDate(raw["resolved_at"]),
    resolvedBy: toOptionalString(raw["resolved_by"]),
    outcomeDeliveredAt: toOptionalDate(raw["outcome_delivered_at"]),
    deliveryAttempts: Number(raw["delivery_attempts"]),
    nextDeliveryAt: toOptionalDate(raw["next_delivery_at"]),
    lapsedFrom: toOptionalString(raw["lapsed_from"]),
    correlationId: String(raw["correlation_id"]),
  };
}

function toChallenge(raw: Record<string, unknown>): ConfirmationChallengeRow {
  return {
    id: String(raw["id"]),
    inboxItemId: String(raw["inbox_item_id"]),
    payloadHash: String(raw["payload_hash"]),
    issuedAt: toDate(raw["issued_at"]),
    expiresAt: toDate(raw["expires_at"]),
    spentAt: toOptionalDate(raw["spent_at"]),
    spentBy: toOptionalString(raw["spent_by"]),
    voidAt: toOptionalDate(raw["void_at"]),
  };
}

export function createInboxStore(client: SqlClient): InboxStore {
  const findByRef = async (app: string, kind: KernelInboxItemKind, refId: string): Promise<InboxItemRow | undefined> => {
    const result = await client.query(
      `SELECT * FROM kernel.inbox_item WHERE app_name = $1 AND kind = $2 AND ref_id = $3`,
      [app, kind, refId],
    );
    const raw = result.rows[0];
    return raw === undefined ? undefined : toItem(raw);
  };

  return {
    async find(id) {
      const result = await client.query(`SELECT * FROM kernel.inbox_item WHERE id = $1`, [id]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : toItem(raw);
    },
    findByRef,
    async insert(item) {
      const written = await client.query(
        `INSERT INTO kernel.inbox_item
                (id, kind, app_name, ref_id, payload_hash, rendered, recipient_sub, deadline, handoff,
                 agent_sub, requester_sub, capability, confirmer_role, four_eyes, on_confirm,
                 posted_at, lapses_at, lapsed_from, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         ON CONFLICT (app_name, kind, ref_id) DO NOTHING
      RETURNING id`,
        [
          item.id,
          item.kind,
          item.app,
          item.refId,
          item.payloadHash ?? null,
          item.rendered,
          item.recipientSub,
          item.deadline,
          item.handoff === undefined ? null : JSON.stringify(item.handoff),
          item.agentSub ?? null,
          item.requesterSub ?? null,
          item.capability ?? null,
          item.confirmerRole ?? null,
          item.fourEyes ?? null,
          item.onConfirm ?? null,
          item.postedAt,
          item.lapsesAt ?? null,
          item.lapsedFrom ?? null,
          item.correlationId,
        ],
      );
      const held = await findByRef(item.app, item.kind, item.refId);
      if (held === undefined) throw new Error("the inbox item was neither inserted nor held");
      return { row: held, inserted: written.rows.length === 1 };
    },
    async replacePayload(id, change) {
      const result = await client.query(
        `UPDATE kernel.inbox_item
            SET payload_hash = $2, rendered = $3, handoff = $4::jsonb, deadline = $5, lapses_at = $6
          WHERE id = $1 AND status = 'open'
      RETURNING id`,
        [id, change.payloadHash, change.rendered, JSON.stringify(change.handoff), change.deadline, change.lapsesAt],
      );
      return result.rows.length === 1;
    },
    async listFor(recipientSub, page) {
      // One client runs one query at a time: awaited in turn, never together.
      const rows = await client.query(
        `SELECT * FROM kernel.inbox_item
          WHERE recipient_sub = $1
          ORDER BY posted_at DESC, id DESC
          LIMIT $2 OFFSET $3`,
        [recipientSub, page.limit, page.offset],
      );
      const count = await client.query(`SELECT count(*)::int AS total FROM kernel.inbox_item WHERE recipient_sub = $1`, [recipientSub]);
      return { items: rows.rows.map(toItem), total: Number(count.rows[0]?.["total"] ?? 0) };
    },
    async issueChallenge(challenge) {
      await client.query(
        `INSERT INTO kernel.confirmation_challenge (id, inbox_item_id, payload_hash, issued_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [challenge.id, challenge.inboxItemId, challenge.payloadHash, challenge.issuedAt, challenge.expiresAt],
      );
    },
    async liveChallenge(inboxItemId) {
      const result = await client.query(
        `SELECT * FROM kernel.confirmation_challenge
          WHERE inbox_item_id = $1 AND void_at IS NULL AND spent_at IS NULL
          ORDER BY issued_at DESC, id DESC
          LIMIT 1`,
        [inboxItemId],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toChallenge(raw);
    },
    async findChallenge(id) {
      const result = await client.query(`SELECT * FROM kernel.confirmation_challenge WHERE id = $1`, [id]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : toChallenge(raw);
    },
    async voidChallenges(inboxItemId, at) {
      await client.query(
        `UPDATE kernel.confirmation_challenge SET void_at = $2
          WHERE inbox_item_id = $1 AND void_at IS NULL AND spent_at IS NULL`,
        [inboxItemId, at],
      );
    },
    async spendChallenge(id, subject, at) {
      const result = await client.query(
        `UPDATE kernel.confirmation_challenge SET spent_at = $3, spent_by = $2
          WHERE id = $1 AND spent_at IS NULL AND void_at IS NULL AND expires_at > $3
      RETURNING id`,
        [id, subject, at],
      );
      return result.rows.length === 1;
    },
    async resolve(id, status, by, at) {
      const result = await client.query(
        `UPDATE kernel.inbox_item
            SET status = $2, resolved_by = $3, resolved_at = $4, next_delivery_at = $4
          WHERE id = $1 AND status = 'open'
      RETURNING id`,
        [id, status, by, at],
      );
      return result.rows.length === 1;
    },
    async dueToLapse(now, limit) {
      const result = await client.query(
        `SELECT * FROM kernel.inbox_item
          WHERE status = 'open' AND kind = 'staged_act' AND lapses_at <= $1
          ORDER BY lapses_at ASC, id ASC
          LIMIT $2`,
        [now, limit],
      );
      return result.rows.map(toItem);
    },
    async undelivered(now, limit) {
      const result = await client.query(
        `SELECT * FROM kernel.inbox_item
          WHERE kind = 'staged_act' AND status <> 'open' AND outcome_delivered_at IS NULL AND next_delivery_at <= $1
          ORDER BY next_delivery_at ASC, id ASC
          LIMIT $2`,
        [now, limit],
      );
      return result.rows.map(toItem);
    },
    async markDelivered(id, at) {
      await client.query(
        `UPDATE kernel.inbox_item SET outcome_delivered_at = $2, next_delivery_at = NULL
          WHERE id = $1 AND outcome_delivered_at IS NULL`,
        [id, at],
      );
    },
    async markDeliveryFailed(id, next) {
      await client.query(
        `UPDATE kernel.inbox_item SET delivery_attempts = delivery_attempts + 1, next_delivery_at = $2
          WHERE id = $1 AND outcome_delivered_at IS NULL`,
        [id, next],
      );
    },
    async rolesOf(subject, app) {
      const result = await client.query(
        `SELECT DISTINCT r.name AS role_name
           FROM kernel.user_app_role g
           JOIN kernel.role r ON r.id = g.role_id
           JOIN kernel.app a ON a.id = g.app_id
          WHERE g.user_subject = $1 AND a.name = $2
          ORDER BY role_name ASC`,
        [subject, app],
      );
      return result.rows.map((raw) => String(raw["role_name"]));
    },
    async boundAppOf(serviceId) {
      const result = await client.query(`SELECT app_name FROM kernel.service_app_binding WHERE service_id = $1`, [serviceId]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : String(raw["app_name"]);
    },
    async isKernelUser(subject) {
      const result = await client.query(`SELECT 1 FROM kernel.kernel_user WHERE subject = $1`, [subject]);
      return result.rows.length === 1;
    },
    async stageNotification(n) {
      await client.query(
        `INSERT INTO kernel.notifications
                (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id,
                 record_type, record_id, parameters, idempotency_key, staged_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT DO NOTHING`,
        [
          n.recipientSub,
          n.kind,
          n.stagingCapability,
          n.originSub,
          n.principalSub,
          n.correlationId,
          n.recordType,
          n.recordId,
          JSON.stringify(n.parameters),
          n.idempotencyKey,
          n.stagedAt,
          n.expiresAt,
        ],
      );
    },
  };
}

// SECURITY: the intent rows of every contact message and the one PostgreSQL effects port that sends them behind the dispatch check, `contracts/security.md` "Security-sensitive paths".
/**
 * The contact messages over PostgreSQL (`CNT-06`, `CNT-07`, `CNT-09`,
 * `DATA-14`): their migration template, the `ContactMessageStore` of
 * `@yourfriendaaron/capability`, and `createPgContactMessages`, the first
 * PostgreSQL `EffectsPort`: that store wired to a channel provider through
 * `createContactEffects`; and `createPgContactDrainStore`, the contact
 * dispatch drain's statements (`CNT-06c`).
 *
 * `stage`, `find`, `confirm` and `eraseContact` run on a contacts
 * capability's unit, under the contacts domain's runtime role: a staging
 * reports itself (`recordContactMessageStaged`) and inserts one row with
 * `ON CONFLICT DO NOTHING` on (business operation id, channel), so a repeat
 * adds none and another payload under the key is a conflict. Every other
 * statement runs on `client`, a connection outside a transaction under the
 * same role, each committing on its own, so none is held across a send. A
 * claim is one compare-and-set on `claim_token` and `lease_until`: two
 * dispatches of one row never both hold it, so neither sends twice under
 * one key (`CNT-06c`).
 */

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { contactMessageKey, createContactEffects, recordContactMessageStaged, wellFormedAuditText } from "@yourfriendaaron/capability";
import type {
  ContactEffects,
  ContactEffectsConfig,
  ContactMessagePatch,
  ContactMessageRow,
  ContactMessageStatus,
  ContactMessageStore,
  ContactDeliveryOutcome,
  ContactDrainStore,
  ReceiptRecorded,
} from "@yourfriendaaron/capability";
import { CONTACTS_SCHEMA, renderContactsTemplate } from "./contacts.js";
import type { ContactsMigrationOptions } from "./contacts.js";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { pruneBatchSql, pruneInBatches } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { storedJson } from "./stored-json.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";
import { asDate } from "./columns.js";

export const CONTACT_MESSAGES_MIGRATION_TEMPLATE: string = fileURLToPath(new URL("../migration-templates/contact-messages.sql", import.meta.url));

export interface ContactMessagesTables {
  contact_messages: string;
}

/** The table name the rendered migration creates in `schema`. */
export function contactMessagesTables(schema = CONTACTS_SCHEMA): ContactMessagesTables {
  return { contact_messages: `${assertIdentifier(schema, "contacts schema")}.contact_messages` };
}

export const CONTACT_MESSAGES_TABLES: Readonly<ContactMessagesTables> = Object.freeze(contactMessagesTables());

/** The SQL of one migration file, applied after `renderContactsMigration`'s, in the same schema. */
export function renderContactMessagesMigration(options: ContactsMigrationOptions = {}): string {
  return renderContactsTemplate(CONTACT_MESSAGES_MIGRATION_TEMPLATE, "contact messages", options);
}

/**
 * `DATA-05a`. The contacts runtime role reads and writes the table; the
 * read-only role reads its status columns, never its parameters or preview;
 * the prune role reads the retention column and `ctid`, and deletes.
 */
export function contactMessagesTableGrants(
  roles: { contacts: string; reader: string; prune: string },
  tables: ContactMessagesTables = CONTACT_MESSAGES_TABLES,
): string[] {
  const contacts = assertIdentifier(roles.contacts, "contacts runtime role");
  const reader = assertIdentifier(roles.reader, "contacts read-only role");
  const prune = assertIdentifier(roles.prune, "contacts prune role");
  if (new Set([contacts, reader, prune]).size !== 3) {
    throw new Error("runtime-pg: contact-message roles must be distinct, or one would hold another's grants.");
  }
  const table = assertTableName(tables.contact_messages, "tables.contact_messages");
  const schema = table.split(".")[0] as string;
  return [
    ...[contacts, reader, prune].map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`),
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${table} TO ${contacts}`,
    `GRANT SELECT (id, channel, kind, contact_id, status, attempt_count, staged_at, expires_at, outcome_at, delivery_outcome, delivery_at) ON TABLE ${table} TO ${reader}`,
    `GRANT SELECT (ctid, outcome_at) ON TABLE ${table} TO ${prune}`,
    `GRANT DELETE ON TABLE ${table} TO ${prune}`,
  ];
}

export interface PgContactMessageStoreConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: { readonly handle: unknown }) => Queryable;
  /** A connection outside a transaction under the contacts runtime role. Called once per statement. */
  client: () => Promise<Queryable>;
  /** Default `CONTACT_MESSAGES_TABLES`. */
  tables?: ContactMessagesTables;
  newId?: () => string;
}

const dateOrNull = (value: unknown): Date | null => (value === null || value === undefined ? null : asDate(value));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function rowOf(row: Record<string, unknown>): ContactMessageRow {
  return {
    id: String(row["id"]),
    idempotency_key: String(row["idempotency_key"]),
    business_operation_id: String(row["business_operation_id"]),
    channel: String(row["channel"]) as ContactMessageRow["channel"],
    kind: String(row["kind"]),
    contact_id: String(row["contact_id"]),
    purpose: String(row["purpose"]),
    parameters: row["parameters"],
    payload_hash: String(row["payload_hash"]),
    staging_capability: String(row["staging_capability"]),
    origin_sub: String(row["origin_sub"]),
    principal_sub: String(row["principal_sub"]),
    agent_staged: row["agent_staged"] === true,
    envelope_id: textOrNull(row["envelope_id"]),
    agent_sub: textOrNull(row["agent_sub"]),
    drafted_by_agent: row["drafted_by_agent"] === true,
    correlation_id: String(row["correlation_id"]),
    staged_at: asDate(row["staged_at"]),
    expires_at: asDate(row["expires_at"]),
    status: String(row["status"]) as ContactMessageStatus,
    attempt_count: Number(row["attempt_count"]),
    next_attempt_at: asDate(row["next_attempt_at"]),
    attempted_at: dateOrNull(row["attempted_at"]),
    provider_message_id: textOrNull(row["provider_message_id"]),
    refusal_status: row["refusal_status"] === null || row["refusal_status"] === undefined ? null : Number(row["refusal_status"]),
    outcome_at: dateOrNull(row["outcome_at"]),
    delivery_outcome: textOrNull(row["delivery_outcome"]) as ContactDeliveryOutcome | null,
    delivery_at: dateOrNull(row["delivery_at"]),
    confirmed_by_sub: textOrNull(row["confirmed_by_sub"]),
    preview: textOrNull(row["preview"]),
  };
}

/** `CNT-06`, `CNT-07`, `CNT-09`. */
export function createPgContactMessageStore(config: PgContactMessageStoreConfig): ContactMessageStore {
  const table = assertTableName((config.tables ?? CONTACT_MESSAGES_TABLES).contact_messages, "tables.contact_messages");
  const newId = config.newId ?? (() => randomUUID());

  return {
    async stage(tx, message) {
      const origin = recordContactMessageStaged(tx, message.kind);
      const parsed = message.kind.parameters.safeParse(message.parameters);
      if (!parsed.success) {
        // The parameters are never in the message: they leave only in the rendered text.
        throw new Error(`runtime-pg: the parameters staged for contact message kind ${message.kind.name} do not match the kind (CNT-02).`);
      }
      const db = config.handleOf(tx);
      const expires = new Date(message.staged_at.getTime() + message.kind.ttl_seconds * 1000);
      const inserted = await db.query(
        `INSERT INTO ${table}
                (id, idempotency_key, business_operation_id, channel, kind, contact_id, purpose, parameters, payload_hash,
                 staging_capability, origin_sub, principal_sub, agent_staged, envelope_id, agent_sub, drafted_by_agent,
                 correlation_id, staged_at, expires_at, status, next_attempt_at, preview)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamptz,
                 $19::timestamptz, $20, $18::timestamptz, $21)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          newId(),
          await contactMessageKey(message.business_operation_id, message.channel),
          message.business_operation_id,
          message.channel,
          message.kind.name,
          message.contact_id,
          message.kind.purpose,
          storedJson(parsed.data ?? null),
          message.payload_hash,
          origin.capability,
          origin.origin_sub,
          origin.principal_sub,
          origin.agent,
          origin.envelope_id ?? null,
          origin.envelope_id === undefined ? null : (origin.agent_sub ?? null),
          message.drafted_by_agent,
          origin.correlation_id,
          message.staged_at,
          expires,
          message.status,
          message.preview === undefined ? null : wellFormedAuditText(message.preview),
        ],
      );
      const created = inserted.rows[0];
      if (created !== undefined) return { outcome: "staged", row: rowOf(created) };
      const existing = await db.query(`SELECT * FROM ${table} WHERE business_operation_id = $1 AND channel = $2`, [
        message.business_operation_id,
        message.channel,
      ]);
      const row = existing.rows[0];
      if (row === undefined) throw new Error("runtime-pg: a contact message's insert met a conflict with no row under its key.");
      return String(row["payload_hash"]) === message.payload_hash ? { outcome: "repeat", row: rowOf(row) } : { outcome: "conflict" };
    },

    async find(tx, id) {
      const found = await config.handleOf(tx).query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
      return found.rows[0] === undefined ? undefined : rowOf(found.rows[0]);
    },

    async confirm(tx, { id, status, confirmed_by_sub, at }) {
      const done = await config.handleOf(tx).query(
        `UPDATE ${table} SET status = $2, confirmed_by_sub = $3, outcome_at = CASE WHEN $2 = 'declined' THEN $4::timestamptz ELSE NULL END
          WHERE id = $1 AND status = 'awaiting_confirmation'
          RETURNING *`,
        [id, status, confirmed_by_sub, at],
      );
      return done.rows[0] === undefined ? undefined : rowOf(done.rows[0]);
    },

    async eraseContact(tx, contact_id) {
      const gone = await config.handleOf(tx).query(
        `WITH gone AS (DELETE FROM ${table} WHERE contact_id = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`,
        [contact_id],
      );
      return Number(gone.rows[0]?.["n"] ?? 0);
    },

    async load(id) {
      const found = await (await config.client()).query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
      return found.rows[0] === undefined ? undefined : rowOf(found.rows[0]);
    },

    async loadByKey(idempotency_key) {
      const found = await (await config.client()).query(`SELECT * FROM ${table} WHERE idempotency_key = $1`, [idempotency_key]);
      return found.rows[0] === undefined ? undefined : rowOf(found.rows[0]);
    },

    async claim({ id, idempotency_key, at, lease_until }) {
      const token = randomUUID();
      const claimed = await (await config.client()).query(
        `UPDATE ${table} SET claim_token = $3, lease_until = $5::timestamptz
          WHERE id = $1 AND idempotency_key = $2 AND status IN ('pending', 'held', 'indeterminate')
            AND next_attempt_at <= $4::timestamptz AND (lease_until IS NULL OR lease_until <= $4::timestamptz)
          RETURNING claim_token`,
        [id, idempotency_key, token, at, lease_until],
      );
      return claimed.rows[0] === undefined ? undefined : String(claimed.rows[0]["claim_token"]);
    },

    async settle({ id, claim_token, patch, release }) {
      const p: ContactMessagePatch = patch;
      const done = await (await config.client()).query(
        `UPDATE ${table}
            SET status = COALESCE($3, status),
                attempt_count = COALESCE($4, attempt_count),
                attempted_at = COALESCE($5::timestamptz, attempted_at),
                next_attempt_at = COALESCE($6::timestamptz, next_attempt_at),
                provider_message_id = COALESCE($7, provider_message_id),
                refusal_status = COALESCE($8, refusal_status),
                outcome_at = COALESCE($9::timestamptz, outcome_at),
                claim_token = CASE WHEN $10 THEN NULL ELSE claim_token END,
                lease_until = CASE WHEN $10 THEN NULL ELSE lease_until END
          WHERE id = $1 AND claim_token = $2
          RETURNING id`,
        [
          id,
          claim_token,
          p.status ?? null,
          p.attempt_count ?? null,
          p.attempted_at ?? null,
          p.next_attempt_at ?? null,
          p.provider_message_id ?? null,
          p.refusal_status ?? null,
          p.outcome_at ?? null,
          release,
        ],
      );
      return done.rows.length === 1;
    },

    async markHeld({ id, idempotency_key }) {
      await (await config.client()).query(`UPDATE ${table} SET status = 'held' WHERE id = $1 AND idempotency_key = $2 AND status = 'pending'`, [
        id,
        idempotency_key,
      ]);
    },

    async attemptsSince({ contact_id, since }) {
      const found = await (await config.client()).query(
        `SELECT kind, attempted_at FROM ${table}
          WHERE contact_id = $1 AND status IN ('sent', 'indeterminate') AND attempted_at >= $2::timestamptz
          ORDER BY attempted_at, id`,
        [contact_id, since],
      );
      return found.rows.map((row) => ({ kind: String(row["kind"]), at: asDate(row["attempted_at"]) }));
    },

    async recordReceipt({ provider_message_id, status, at }): Promise<ReceiptRecorded> {
      const db = await config.client();
      // `receiptChanges`'s rule, in one statement: none or unconfirmed takes either; delivered overturns undelivered.
      const changed = await db.query(
        `UPDATE ${table} SET delivery_outcome = $2, delivery_at = $3::timestamptz
          WHERE provider_message_id = $1
            AND (delivery_outcome IS NULL OR delivery_outcome = 'unconfirmed' OR ($2 = 'delivered' AND delivery_outcome = 'undelivered'))
          RETURNING id`,
        [provider_message_id, status, at],
      );
      const row = changed.rows[0];
      if (row !== undefined) return { outcome: "recorded", contact_message_id: String(row["id"]), delivery_outcome: status };
      const found = await db.query(`SELECT id FROM ${table} WHERE provider_message_id = $1`, [provider_message_id]);
      return found.rows[0] === undefined ? { outcome: "unknown" } : { outcome: "unchanged", contact_message_id: String(found.rows[0]["id"]) };
    },
  };
}

export interface PgContactDrainStoreConfig {
  /** A connection outside a transaction under the contacts runtime role. Called once per statement. */
  client: () => Promise<Queryable>;
  /** A connection under the prune role for `prune`; default `client`. */
  prune_client?: () => Promise<Queryable>;
  /** Default `CONTACT_MESSAGES_TABLES`. */
  tables?: ContactMessagesTables;
}

/**
 * `CNT-06a`, `CNT-06b`, `CNT-06c`. The contact dispatch drain's statements.
 * `due` is a read the effects adapter's claim then takes row by row, so it
 * skips a row any dispatch holds (a live `lease_until`) and never leases one
 * itself; `expire` and `closeReceiptWindows` each take their rows with
 * `FOR UPDATE SKIP LOCKED` and write them in the same statement, so two runs
 * never both write a row, and neither touches a row a dispatch holds.
 */
export function createPgContactDrainStore(config: PgContactDrainStoreConfig): ContactDrainStore {
  const table = assertTableName((config.tables ?? CONTACT_MESSAGES_TABLES).contact_messages, "tables.contact_messages");
  return {
    async due({ now, limit }) {
      // `ARCH-22k`: in turns by the person each row was staged for, oldest first within each.
      const found = await (await config.client()).query(
        `SELECT * FROM (
           SELECT *, row_number() OVER (PARTITION BY origin_sub ORDER BY next_attempt_at, id) AS turn
             FROM ${table}
            WHERE status IN ('pending', 'indeterminate') AND next_attempt_at <= $1::timestamptz
              AND expires_at > $1::timestamptz AND (lease_until IS NULL OR lease_until <= $1::timestamptz)
         ) owed
         ORDER BY turn, next_attempt_at, id
         LIMIT $2::int`,
        [now, limit],
      );
      return found.rows.map(rowOf);
    },

    async expire({ now, limit }) {
      // `CNT-06`: an `awaiting_confirmation` row whose inbox post never landed ends expired like any other past its time to live.
      const done = await (await config.client()).query(
        `UPDATE ${table} SET status = 'expired', outcome_at = $1::timestamptz, claim_token = NULL, lease_until = NULL
          WHERE id IN (
                  SELECT id FROM ${table}
                   WHERE status IN ('pending', 'held', 'indeterminate', 'awaiting_confirmation') AND expires_at <= $1::timestamptz AND (lease_until IS NULL OR lease_until <= $1::timestamptz)
                   ORDER BY expires_at, id
                   LIMIT $2::int
                   FOR UPDATE SKIP LOCKED)
            AND status IN ('pending', 'held', 'indeterminate', 'awaiting_confirmation') AND (lease_until IS NULL OR lease_until <= $1::timestamptz)
          RETURNING *`,
        [now, limit],
      );
      return done.rows.map(rowOf);
    },

    async closeReceiptWindows({ now, closed_before, limit }) {
      const done = await (await config.client()).query(
        `UPDATE ${table} SET delivery_outcome = 'unconfirmed', delivery_at = $1::timestamptz
          WHERE id IN (
                  SELECT id FROM ${table}
                   WHERE status = 'sent' AND delivery_outcome IS NULL AND outcome_at <= $2::timestamptz
                   ORDER BY outcome_at, id
                   LIMIT $3::int
                   FOR UPDATE SKIP LOCKED)
            AND delivery_outcome IS NULL
          RETURNING *`,
        [now, closed_before, limit],
      );
      return done.rows.map(rowOf);
    },

    async missed({ limit }) {
      const found = await (await config.client()).query(
        `SELECT * FROM ${table}
          WHERE inbox_posted_at IS NULL AND (status IN ('failed', 'expired') OR delivery_outcome = 'undelivered')
          ORDER BY staged_at, id
          LIMIT $1::int`,
        [limit],
      );
      return found.rows.map(rowOf);
    },

    async markInboxPosted({ id, at }) {
      await (await config.client()).query(`UPDATE ${table} SET inbox_posted_at = $2::timestamptz WHERE id = $1 AND inbox_posted_at IS NULL`, [id, at]);
    },

    async prune({ before }) {
      const db = await (config.prune_client ?? config.client)();
      return pruneInBatches(db, [pruneBatchSql(table, "outcome_at <= $1::timestamptz", "outcome_at")], before);
    },
  };
}

export interface PgContactMessagesConfig extends PgContactMessageStoreConfig, Omit<ContactEffectsConfig, "messages"> {}

/** The contact messages' store, their `EffectsPort` over one channel provider, and the drain's statements (`CNT-06`, `DATA-14`). */
export type PgContactMessages = ContactMessageStore & { readonly effects: ContactEffects; readonly drain: ContactDrainStore };

/**
 * `CNT-06`. The store over PostgreSQL and the effects adapter that sends its
 * rows: wire `effects` as the app's `EffectsPort` (with `withContactEffects`
 * beside other providers), the store as `defineContacts`'s `messages`, and
 * the store and `drain` as `createContactDispatchDrain`'s.
 */
export function createPgContactMessages(config: PgContactMessagesConfig): PgContactMessages {
  const store = createPgContactMessageStore(config);
  const effects = createContactEffects({ ...config, messages: store });
  const drain = createPgContactDrainStore(config);
  return Object.freeze({ ...store, effects, drain });
}

export interface PruneContactMessagesConfig {
  /** A connection outside a transaction, under the prune role. Called once per run. */
  client: () => Promise<Queryable>;
  tables?: ContactMessagesTables;
  now?: () => Date;
}

/** `CNT-06c`. Deletes rows whose final outcome is older than `retain_days` (default 30), oldest first, in bounded batches. */
export async function pruneContactMessages(
  config: PruneContactMessagesConfig,
  options: PruneBatchOptions & { retain_days?: number } = {},
): Promise<number> {
  const table = assertTableName((config.tables ?? CONTACT_MESSAGES_TABLES).contact_messages, "tables.contact_messages");
  const days = options.retain_days ?? 30;
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) throw new Error("runtime-pg: retain_days is a number of days >= 0.");
  const cutoff = new Date(clockOf(config)().getTime() - days * 86_400_000);
  const db = await config.client();
  return pruneInBatches(db, [pruneBatchSql(table, "outcome_at <= $1::timestamptz", "outcome_at")], cutoff, options);
}

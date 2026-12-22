// SECURITY: the contacts domain's confidential addresses, consent and inbound, and the least-privilege grants that keep every other role from reading an address, `contracts/security.md` "Security-sensitive paths".
/**
 * The contacts domain over PostgreSQL (`CNT-01`, `CNT-03a`, `CNT-04`,
 * `DATA-05`): its migration template and the `ContactsStore` of
 * `@yourfriendaaron/capability`.
 *
 * `renderContactsMigration` renders the schema for the app's migrations
 * directory, committed as a numbered file and applied by the runner
 * (`DATA-03`); `contactsTableGrants` gives the contacts domain's runtime role
 * the only read of an address, an inbound body and an unmatched sender, its
 * read-only role the contacts' other columns, and the prune role its
 * retention columns.
 *
 * The `tx` calls run on a contacts capability's unit, under the domain's
 * runtime role. `dispatchView` and `resolveAddress` run outside any unit on
 * `client`, a connection under the same role: the dispatcher's address read
 * happens there, inside the channel provider's call (`CNT-03a`). A
 * visibility predicate becomes an `EXISTS` over the relationship rows
 * (`AUTHZ-10`); a bypass reads every contact.
 */

import { fileURLToPath } from "node:url";
import { CONTACT_CHANNELS, wellFormedAuditText } from "@yourfriendaaron/capability";
import type {
  ConsentAnswer,
  ConsentRecord,
  ContactChannel,
  ContactRecordWrite,
  ContactView,
  ContactsStore,
  UnitHandle,
  VisibilityPredicate,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";
import { asDate } from "./columns.js";

export const CONTACTS_MIGRATION_TEMPLATE: string = fileURLToPath(new URL("../migration-templates/contacts.sql", import.meta.url));

/** The schema the rendered migration creates unless the app names another. */
export const CONTACTS_SCHEMA = "contacts";

/** The contacts domain's tables, schema-qualified. */
export interface ContactsTables {
  contacts: string;
  /** Confidential: the contacts runtime role alone reads it. */
  contact_addresses: string;
  contact_consent: string;
  contact_relations: string;
  contact_channels: string;
  inbound_deliveries: string;
  unmatched_inbound: string;
}

/** The table names the rendered migration creates in `schema`. */
export function contactsTables(schema = CONTACTS_SCHEMA): ContactsTables {
  const name = assertIdentifier(schema, "contacts schema");
  return {
    contacts: `${name}.contacts`,
    contact_addresses: `${name}.contact_addresses`,
    contact_consent: `${name}.contact_consent`,
    contact_relations: `${name}.contact_relations`,
    contact_channels: `${name}.contact_channels`,
    inbound_deliveries: `${name}.inbound_deliveries`,
    unmatched_inbound: `${name}.unmatched_inbound`,
  };
}

export const CONTACTS_TABLES: Readonly<ContactsTables> = Object.freeze(contactsTables());

export interface ContactsMigrationOptions {
  /** Default `"contacts"`; a lowercase identifier. */
  schema?: string;
}

/** Renders a template under `templatePath` with its `__SCHEMA__` parameter. */
export function renderContactsTemplate(templatePath: string, what: string, options: ContactsMigrationOptions): string {
  const schema = assertIdentifier(options.schema ?? CONTACTS_SCHEMA, "contacts schema");
  return renderTemplate(templatePath, { SCHEMA: schema }, what);
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderContactsMigration(options: ContactsMigrationOptions = {}): string {
  return renderContactsTemplate(CONTACTS_MIGRATION_TEMPLATE, "contacts", options);
}

export interface ContactsTableRoles {
  /** The contacts domain's runtime role: the dispatcher's address resolver and the inbound sender match run as it. */
  contacts: string;
  /** The contacts domain's read-only role (`DATA-05`): no address, body or sender. */
  reader: string;
  /** The prune role (`CNT-06c`). */
  prune: string;
}

function role(name: string, what: string): string {
  return assertIdentifier(name, `${what} role`);
}

/**
 * `DATA-05a`, `CNT-01`. Without terminators, in a fixed order, every one safe
 * to repeat. The contacts runtime role reads and writes every table; the
 * read-only role reads a contact's own columns, its consent and relationship
 * rows and the delivery ids, never an address, an inbound body or an
 * unmatched sender; the prune role reads the retention columns and `ctid` and
 * deletes. No other role holds anything here.
 */
export function contactsTableGrants(roles: ContactsTableRoles, tables: ContactsTables = CONTACTS_TABLES): string[] {
  const contacts = role(roles.contacts, "contacts runtime");
  const reader = role(roles.reader, "contacts read-only");
  const prune = role(roles.prune, "contacts prune");
  const everyone = [contacts, reader, prune];
  if (new Set(everyone).size !== everyone.length) {
    throw new Error("runtime-pg: contacts-table roles must be distinct, or one would hold another's grants.");
  }
  const t = Object.fromEntries(Object.entries(tables).map(([key, value]) => [key, assertTableName(value, `tables.${key}`)])) as unknown as ContactsTables;
  const schemas = [...new Set(Object.values(t).map((table) => table.split(".")[0] as string))];
  return [
    ...schemas.flatMap((schema) => everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`)),
    ...Object.values(t).map((table) => `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${table} TO ${contacts}`),
    `GRANT SELECT (contact_id, display_name, locale, time_zone, do_not_contact, version, created_at, updated_at) ON TABLE ${t.contacts} TO ${reader}`,
    `GRANT SELECT ON TABLE ${t.contact_consent} TO ${reader}`,
    `GRANT SELECT ON TABLE ${t.contact_relations} TO ${reader}`,
    `GRANT SELECT (contact_id, channel) ON TABLE ${t.contact_addresses} TO ${reader}`,
    `GRANT SELECT (id, provider, delivery_id, kind, provider_message_id, channel, contact_id, received_at) ON TABLE ${t.inbound_deliveries} TO ${reader}`,
    `GRANT SELECT (ctid, received_at) ON TABLE ${t.inbound_deliveries} TO ${prune}`,
    `GRANT DELETE ON TABLE ${t.inbound_deliveries} TO ${prune}`,
    `GRANT SELECT (ctid, received_at) ON TABLE ${t.unmatched_inbound} TO ${prune}`,
    `GRANT DELETE ON TABLE ${t.unmatched_inbound} TO ${prune}`,
  ];
}

export interface PgContactsConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** A connection outside a transaction, under the contacts runtime role, for the dispatch reads. Called once per read. */
  client: () => Promise<Queryable>;
  /** Default `CONTACTS_TABLES`. */
  tables?: ContactsTables;
}

/** The advisory lock class an inbound delivery's dedupe holds, apart from any other lock the app takes. */
const INBOUND_LOCK_CLASS = 0x636e7408;

function channelOf(value: unknown): ContactChannel {
  if (typeof value !== "string" || !(CONTACT_CHANNELS as readonly string[]).includes(value)) {
    throw new Error(`runtime-pg: "${String(value)}" is not a contact channel.`);
  }
  return value as ContactChannel;
}

/** The visibility clause's values: the bypass, the relations and the subject. Without a predicate, every row. */
function visibleValues(visible: VisibilityPredicate | undefined): unknown[] {
  if (visible === undefined) return [true, [], ""];
  return [visible.bypass, [...visible.relations], visible.subject];
}

/** `CNT-01`, `CNT-04`, `AUTHZ-10`. */
export function createPgContacts(config: PgContactsConfig): ContactsStore {
  const t = config.tables ?? CONTACTS_TABLES;
  const contacts = assertTableName(t.contacts, "tables.contacts");
  const addresses = assertTableName(t.contact_addresses, "tables.contact_addresses");
  const consent = assertTableName(t.contact_consent, "tables.contact_consent");
  const relations = assertTableName(t.contact_relations, "tables.contact_relations");
  const channels = assertTableName(t.contact_channels, "tables.contact_channels");
  const inbound = assertTableName(t.inbound_deliveries, "tables.inbound_deliveries");
  const unmatched = assertTableName(t.unmatched_inbound, "tables.unmatched_inbound");

  const view = async (db: Queryable, row: Record<string, unknown>): Promise<ContactView> => {
    const held = await db.query(`SELECT channel FROM ${addresses} WHERE contact_id = $1 ORDER BY channel`, [row["contact_id"]]);
    return {
      contact_id: String(row["contact_id"]),
      display_name: String(row["display_name"]),
      locale: String(row["locale"]),
      time_zone: String(row["time_zone"]),
      do_not_contact: row["do_not_contact"] === true,
      channels: held.rows.map((found) => channelOf(found["channel"])),
      version: Number(row["version"]),
    };
  };

  const writeAddresses = async (db: Queryable, contact_id: string, write: ContactRecordWrite): Promise<void> => {
    for (const [channel, address] of Object.entries(write.addresses) as [ContactChannel, string | null][]) {
      channelOf(channel);
      if (address === null) {
        await db.query(`DELETE FROM ${addresses} WHERE contact_id = $1 AND channel = $2`, [contact_id, channel]);
      } else {
        await db.query(
          `INSERT INTO ${addresses} (contact_id, channel, address) VALUES ($1, $2, $3)
           ON CONFLICT (contact_id, channel) DO UPDATE SET address = EXCLUDED.address`,
          [contact_id, channel, address],
        );
      }
    }
  };

  const consentOf = async (db: Queryable, contact_id: string, channel: ContactChannel, purpose: string): Promise<ConsentAnswer | undefined> => {
    const found = await db.query(
      `SELECT c.do_not_contact,
              (SELECT state FROM ${consent} WHERE contact_id = c.contact_id AND channel = $2 AND purpose = $3 ORDER BY id DESC LIMIT 1) AS state
         FROM ${contacts} c WHERE c.contact_id = $1`,
      [contact_id, channelOf(channel), purpose],
    );
    const row = found.rows[0];
    if (row === undefined) return undefined;
    if (row["do_not_contact"] === true) return "do_not_contact";
    const state = row["state"];
    return state === "opted_in" || state === "opted_out" ? state : "absent";
  };

  const findRow = async (db: Queryable, visible: VisibilityPredicate | undefined, contact_id: string, lock = false): Promise<Record<string, unknown> | undefined> => {
    const found = lock
      ? await db.query(
          `SELECT c.contact_id, c.display_name, c.locale, c.time_zone, c.do_not_contact, c.version
             FROM ${contacts} c
            WHERE c.contact_id = $1
              AND ($2::boolean OR EXISTS (SELECT 1 FROM ${relations} r WHERE r.contact_id = c.contact_id AND r.relation = ANY($3::text[]) AND r.subject_sub = $4))
              FOR KEY SHARE OF c`,
          [contact_id, ...visibleValues(visible)],
        )
      : await db.query(
          `SELECT c.contact_id, c.display_name, c.locale, c.time_zone, c.do_not_contact, c.version
             FROM ${contacts} c
            WHERE c.contact_id = $1
              AND ($2::boolean OR EXISTS (SELECT 1 FROM ${relations} r WHERE r.contact_id = c.contact_id AND r.relation = ANY($3::text[]) AND r.subject_sub = $4))`,
          [contact_id, ...visibleValues(visible)],
        );
    return found.rows[0];
  };

  return {
    async create(tx, { contact_id, write, relation }) {
      const db = config.handleOf(tx);
      const created = await db.query(
        `INSERT INTO ${contacts} (contact_id, display_name, locale, time_zone, do_not_contact) VALUES ($1, $2, $3, $4, $5)
         RETURNING contact_id, display_name, locale, time_zone, do_not_contact, version`,
        [contact_id, write.display_name, write.locale, write.time_zone, write.do_not_contact],
      );
      await db.query(`INSERT INTO ${relations} (contact_id, relation, subject_sub) VALUES ($1, $2, $3)`, [contact_id, relation.relation, relation.subject_sub]);
      await writeAddresses(db, contact_id, write);
      return view(db, created.rows[0]!);
    },

    async update(tx, visible, { contact_id, expected_version, write }) {
      const db = config.handleOf(tx);
      const found = await findRow(db, visible, contact_id);
      if (found === undefined) return "not_found";
      const updated = await db.query(
        `UPDATE ${contacts} SET display_name = $3, locale = $4, time_zone = $5, do_not_contact = $6, version = version + 1
          WHERE contact_id = $1 AND version = $2
          RETURNING contact_id, display_name, locale, time_zone, do_not_contact, version`,
        [contact_id, expected_version, write.display_name, write.locale, write.time_zone, write.do_not_contact],
      );
      const row = updated.rows[0];
      if (row === undefined) return "stale";
      await writeAddresses(db, contact_id, write);
      return view(db, row);
    },

    async find(tx, visible, contact_id) {
      const db = config.handleOf(tx);
      // `CNT-01a`: a read on a unit holds the contact's key until the unit ends, so a staging racing an erasure waits it out.
      const row = await findRow(db, visible, contact_id, true);
      return row === undefined ? undefined : view(db, row);
    },

    async recordConsent(tx, record: ConsentRecord) {
      await config.handleOf(tx).query(
        `INSERT INTO ${consent} (contact_id, channel, purpose, state, evidence_source, evidence_at, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7)`,
        [record.contact_id, channelOf(record.channel), record.purpose, record.state, record.evidence.source, record.evidence.at, record.evidence.recorded_by],
      );
      return record;
    },

    async consent(tx, { contact_id, channel, purpose }) {
      return (await consentOf(config.handleOf(tx), contact_id, channel, purpose)) ?? "absent";
    },

    async erase(tx, visible, { contact_id, expected_version }) {
      const db = config.handleOf(tx);
      const found = await findRow(db, visible, contact_id);
      if (found === undefined) return "not_found";
      // `CNT-01a`: the version lock first, so a concurrent change refuses the erasure rather than racing it.
      const locked = await db.query(`SELECT version FROM ${contacts} WHERE contact_id = $1 FOR UPDATE`, [contact_id]);
      if (Number(locked.rows[0]?.["version"]) !== expected_version) return "stale";
      const count = async (sql: string): Promise<number> => Number((await db.query(sql, [contact_id])).rows[0]?.["n"] ?? 0);
      const removedAddresses = await count(`WITH gone AS (DELETE FROM ${addresses} WHERE contact_id = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`);
      const removedConsent = await count(`WITH gone AS (DELETE FROM ${consent} WHERE contact_id = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`);
      await db.query(`UPDATE ${inbound} SET body = NULL WHERE contact_id = $1`, [contact_id]);
      // Relationship and channel rows go with the contact (`ON DELETE CASCADE`).
      await db.query(`DELETE FROM ${contacts} WHERE contact_id = $1`, [contact_id]);
      return { addresses: removedAddresses, consent: removedConsent };
    },

    async noteInbound(tx, { contact_id, channel, at }) {
      await config.handleOf(tx).query(
        `INSERT INTO ${channels} AS cc (contact_id, channel, last_inbound_at) VALUES ($1, $2, $3::timestamptz)
         ON CONFLICT (contact_id, channel) DO UPDATE SET last_inbound_at = GREATEST(cc.last_inbound_at, EXCLUDED.last_inbound_at)`,
        [contact_id, channelOf(channel), at],
      );
    },

    async dispatchView({ contact_id, channel, purpose }) {
      const db = await config.client();
      const found = await db.query(
        `SELECT c.locale, c.time_zone,
                (SELECT last_inbound_at FROM ${channels} WHERE contact_id = c.contact_id AND channel = $2) AS last_inbound_at
           FROM ${contacts} c WHERE c.contact_id = $1`,
        [contact_id, channelOf(channel)],
      );
      const row = found.rows[0];
      if (row === undefined) return undefined;
      const answer = (await consentOf(db, contact_id, channel, purpose)) ?? "absent";
      const last = row["last_inbound_at"];
      return {
        locale: String(row["locale"]),
        time_zone: String(row["time_zone"]),
        consent: answer,
        last_inbound_at: last === null || last === undefined ? null : asDate(last),
      };
    },

    async resolveAddress(contact_id, channel) {
      const db = await config.client();
      const found = await db.query(`SELECT address FROM ${addresses} WHERE contact_id = $1 AND channel = $2`, [contact_id, channelOf(channel)]);
      const address = found.rows[0]?.["address"];
      return typeof address === "string" ? address : undefined;
    },

    async inboundRecorded(tx, { provider, delivery_id }) {
      const db = config.handleOf(tx);
      // `CNT-08`: the pair is held to the unit's end, so a concurrent request with the same delivery waits, then sees it.
      await db.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text || ':' || $3::text))`, [INBOUND_LOCK_CLASS, provider, delivery_id]);
      const found = await db.query(`SELECT 1 FROM ${inbound} WHERE provider = $1 AND delivery_id = $2`, [provider, delivery_id]);
      return found.rows.length > 0;
    },

    async matchSender(tx, { channel, address }) {
      // `CNT-01a`: the key share holds every matched contact until the unit ends, so a delivery waits out a concurrent
      // erasure and, once it commits, matches no one instead of recording a body against the erased contact.
      const found = await config.handleOf(tx).query(
        `SELECT a.contact_id FROM ${addresses} a JOIN ${contacts} c ON c.contact_id = a.contact_id
          WHERE a.channel = $1 AND (a.address = $2 OR ($1 = 'email' AND lower(a.address) = lower($2))) ORDER BY a.contact_id
          FOR KEY SHARE OF c`,
        [channelOf(channel), wellFormedAuditText(address)],
      );
      return found.rows.map((row) => String(row["contact_id"]));
    },

    async recordOptOut(tx, { contact_id, channel, purposes, evidence }) {
      const found = await config.handleOf(tx).query(
        `WITH every_purpose AS (
           SELECT unnest($3::text[]) AS purpose
           UNION SELECT purpose FROM ${consent} WHERE contact_id = $1 AND channel = $2)
         INSERT INTO ${consent} (contact_id, channel, purpose, state, evidence_source, evidence_at, recorded_by)
         SELECT $1, $2, purpose, 'opted_out', $4, $5::timestamptz, $6 FROM every_purpose ORDER BY purpose
         RETURNING purpose`,
        [contact_id, channelOf(channel), [...purposes], evidence.source, evidence.at, evidence.recorded_by],
      );
      return found.rows.map((row) => String(row["purpose"])).sort();
    },

    async recordInbound(tx, write) {
      const found = await config.handleOf(tx).query(
        `INSERT INTO ${inbound} (provider, delivery_id, kind, provider_message_id, channel, contact_id, body, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz) RETURNING id`,
        [
          write.provider,
          write.delivery_id,
          write.kind,
          write.provider_message_id,
          write.channel === null ? null : channelOf(write.channel),
          write.contact_id,
          // `text` refuses U+0000, and one such message would lose its whole delivery, an opt-out beside it included.
          write.body === null ? null : wellFormedAuditText(write.body),
          write.received_at,
        ],
      );
      return `ind_${String(found.rows[0]!["id"])}`;
    },

    async recordUnmatched(tx, write) {
      const found = await config.handleOf(tx).query(
        `INSERT INTO ${unmatched} (provider, delivery_id, channel, sender, body, received_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz) RETURNING id`,
        [write.provider, write.delivery_id, channelOf(write.channel), wellFormedAuditText(write.sender), wellFormedAuditText(write.body), write.received_at],
      );
      return `unm_${String(found.rows[0]!["id"])}`;
    },

    async inboundByRef(ref) {
      const match = /^(ind|unm)_(\d{1,19})$/.exec(ref);
      if (match === null) return undefined;
      const db = await config.client();
      const found =
        match[1] === "ind"
          ? await db.query(`SELECT channel, received_at FROM ${inbound} WHERE id = $1::bigint AND contact_id IS NOT NULL AND channel IS NOT NULL`, [match[2]])
          : await db.query(`SELECT channel, received_at FROM ${unmatched} WHERE id = $1::bigint`, [match[2]]);
      const row = found.rows[0];
      if (row === undefined) return undefined;
      return { ref, channel: channelOf(row["channel"]), received_at: asDate(row["received_at"]), matched: match[1] === "ind" };
    },

    async inboundMessage(tx, { contact_id, message_ref }) {
      // On the capability's unit, as the contacts runtime role: the read-only role holds no body (`DATA-05`).
      const found = await config.handleOf(tx).query(
        `SELECT channel, body, received_at FROM ${inbound}
          WHERE contact_id = $1 AND provider_message_id = $2 AND kind = 'message' AND channel IS NOT NULL AND body IS NOT NULL
          ORDER BY received_at DESC, id DESC LIMIT 1`,
        [contact_id, message_ref],
      );
      const row = found.rows[0];
      if (row === undefined) return undefined;
      return { channel: channelOf(row["channel"]), body: String(row["body"]), received_at: asDate(row["received_at"]) };
    },
  };
}

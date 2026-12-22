/**
 * The SQL behind the admin pages' audit reads:
 * the newest-first feed in one of three views, narrowed by the audit log
 * page's filters; today's per-action counts of service-principal traffic; and
 * the choices those filters offer. Each reads `kernel.audit_log`, which the
 * runtime role may SELECT, the two identity tables that name a subject, and
 * the role table that names a grant's role.
 *
 * SECURITY: every statement is one literal string with every value bound as a
 * parameter, absent filters as `NULL` (`SEC-06`). Nothing writes.
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";

export type FeedView = "people" | "everything" | "problems";

/** What the store resolved a subject to; the page turns it into words. */
export interface FeedSubject {
  sub: string;
  /** `user` and `service` from the identity tables; `null` when the kernel holds neither. */
  found: "user" | "service" | null;
  /** A person's display name or email, or a service principal's name. */
  label: string | null;
}

/** A role grant's two halves, read from its `<subject>:<app_id>:<role_id>` id (`src/domain/grants.ts`). */
export interface FeedGrant {
  person: FeedSubject;
  /** The role's name (`kernel.admin`), or `null` when the kernel no longer holds the role. */
  role: string | null;
}

export interface FeedStoreRow {
  id: string;
  seq: number;
  prev_hash: string;
  hash: string;
  envelope: AuditEnvelope;
  principal: FeedSubject;
  acting_for: FeedSubject;
  /** Set on a record whose item is a role grant with its id. */
  grant: FeedGrant | null;
}

export interface FeedStoreQuery {
  view: FeedView;
  /** Only rows older than this sequence number (the next page down). */
  before_seq?: number | undefined;
  /** Only rows newer than this sequence number (what arrived since a read). */
  after_seq?: number | undefined;
  /**
   * Only rows by or for this subject (`principal` or `acting_for`), or by any
   * reserved operator identity (`operators`) or refused outsider (`outsiders`).
   */
  who?: string | undefined;
  /** Only rows this app recorded. */
  app?: string | undefined;
  /** Only rows whose action contains this text, or whose record, request or correlation id is exactly it. */
  find?: string | undefined;
  /** Only rows recorded before this instant (the end of the day a reader picked). */
  before_ts?: string | undefined;
  limit: number;
  /** Actions that are administrative changes: in the people view whoever made them. */
  change_actions: readonly string[];
  /** Actions the people view leaves out even for a person: the feed's own reads. */
  quiet_actions: readonly string[];
}

export interface BackgroundCountRow {
  app: string;
  action: string;
  total: number;
  failed: number;
}

/** What the audit log page's filters offer. */
export interface FeedFilterChoices {
  people: { subject: string; label: string }[];
  services: { id: string; label: string }[];
  apps: string[];
}

export interface FeedStore {
  list(query: FeedStoreQuery): Promise<FeedStoreRow[]>;
  filterChoices(): Promise<FeedFilterChoices>;
  backgroundCounts(input: {
    from_ts: string;
    to_ts: string;
    change_actions: readonly string[];
  }): Promise<BackgroundCountRow[]>;
}

/**
 * People and changes: a person's or an operator's record (the feed's own
 * reads aside), any record that did not succeed, and any administrative change.
 * Problems: every record that did not succeed. Everything: every record.
 */
const FEED_SQL = `WITH page AS (
  SELECT id, seq, prev_hash, hash, envelope
    FROM kernel.audit_log
   WHERE ($1::bigint IS NULL OR seq < $1)
     AND ($2::bigint IS NULL OR seq > $2)
     AND ($7::text IS NULL
       OR ($7::text = 'operators' AND envelope -> 'principal' ->> 'sub' LIKE 'operator:%')
       OR ($7::text = 'outsiders' AND envelope -> 'principal' ->> 'sub' LIKE 'idp:%')
       OR envelope -> 'principal' ->> 'sub' = $7::text
       OR envelope -> 'acting_for' ->> 'sub' = $7::text)
     AND ($8::text IS NULL OR app = $8::text)
     AND ($9::text IS NULL
       OR strpos(lower(action), lower($9::text)) > 0
       OR id = $9::text
       OR envelope -> 'request' ->> 'id' = $9::text
       OR envelope -> 'request' ->> 'correlation_id' = $9::text)
     AND ($10::timestamptz IS NULL OR ts < $10::timestamptz)
     -- The feed's own successful reads never show in it: the live feed reads every few seconds, and its rows
     -- would bury the rest. They stay in the chain, and a refused read shows as every refusal does.
     AND NOT (action = 'kernel.read_audit_feed' AND envelope ->> 'result' = 'success')
     AND ($3::text = 'everything'
       OR ($3::text = 'problems' AND envelope ->> 'result' <> 'success')
       OR ($3::text = 'people' AND (
            envelope ->> 'result' <> 'success'
         OR action = ANY($4::text[])
         OR ((envelope -> 'principal' ->> 'type' = 'user'
              OR envelope -> 'principal' ->> 'sub' LIKE 'operator:%')
             AND NOT (action = ANY($5::text[]))))))
   ORDER BY seq DESC
   LIMIT $6
)
SELECT page.id, page.seq, page.prev_hash, page.hash, page.envelope,
       CASE WHEN pu.subject IS NOT NULL THEN 'user'
            WHEN ps.id IS NOT NULL THEN 'service' END AS principal_found,
       COALESCE(pu.display_name, pu.email, ps.name) AS principal_label,
       CASE WHEN au.subject IS NOT NULL THEN 'user'
            WHEN asp.id IS NOT NULL THEN 'service' END AS acting_for_found,
       COALESCE(au.display_name, au.email, asp.name) AS acting_for_label,
       CASE WHEN gu.subject IS NOT NULL THEN 'user' END AS grant_person_found,
       COALESCE(gu.display_name, gu.email) AS grant_person_label,
       gr.name AS grant_role
  FROM page
  LEFT JOIN kernel.kernel_user pu ON pu.subject = page.envelope -> 'principal' ->> 'sub'
  LEFT JOIN kernel.service_principal ps ON ps.id = page.envelope -> 'principal' ->> 'sub'
  LEFT JOIN kernel.kernel_user au ON au.subject = page.envelope -> 'acting_for' ->> 'sub'
  LEFT JOIN kernel.service_principal asp ON asp.id = page.envelope -> 'acting_for' ->> 'sub'
  LEFT JOIN kernel.kernel_user gu
    ON page.envelope -> 'resource' ->> 'type' = 'kernel.grant'
   AND gu.subject = split_part(page.envelope -> 'resource' ->> 'id', ':', 1)
  LEFT JOIN kernel.role gr
    ON page.envelope -> 'resource' ->> 'type' = 'kernel.grant'
   AND gr.id = split_part(page.envelope -> 'resource' ->> 'id', ':', 3)
 ORDER BY page.seq DESC`;

/**
 * Service and cloud-agent traffic in a window, per app and action: the job,
 * hand-off and agent records the people view folds away. Operators and administrative
 * changes are not background work and are left out.
 */
const BACKGROUND_SQL = `SELECT app, action,
       count(*)::int AS total,
       (count(*) FILTER (WHERE envelope ->> 'result' <> 'success'))::int AS failed
  FROM kernel.audit_log
 WHERE ts >= $1::timestamptz
   AND ts < $2::timestamptz
   AND envelope -> 'principal' ->> 'type' IN ('service', 'agent')
   AND envelope -> 'principal' ->> 'sub' NOT LIKE 'operator:%'
   AND NOT (action = ANY($3::text[]))
 GROUP BY app, action
 ORDER BY app ASC, action ASC`;

/** Everyone the kernel can name, people by display name or email. */
const PEOPLE_SQL = `SELECT subject, COALESCE(display_name, email) AS label
  FROM kernel.kernel_user
 ORDER BY lower(COALESCE(display_name, email)) ASC, subject ASC`;

const SERVICES_SQL = `SELECT id, name AS label
  FROM kernel.service_principal
 ORDER BY lower(name) ASC, id ASC`;

/**
 * The apps the log holds, one index probe per app: a loose scan of
 * `idx_audit_log_app_action` rather than a scan of two years of rows.
 */
const APPS_SQL = `WITH RECURSIVE apps AS (
  SELECT min(app) AS app FROM kernel.audit_log
  UNION ALL
  SELECT (SELECT min(app) FROM kernel.audit_log WHERE app > apps.app) FROM apps WHERE apps.app IS NOT NULL
)
SELECT app FROM apps WHERE app IS NOT NULL ORDER BY app ASC`;

function subjectOf(sub: unknown, found: unknown, label: unknown): FeedSubject {
  return {
    sub: typeof sub === "string" ? sub : "",
    found: found === "user" || found === "service" ? found : null,
    label: typeof label === "string" ? label : null,
  };
}

/** A grant id is three non-empty parts; anything else names no grant. */
function grantOf(envelope: AuditEnvelope, found: unknown, label: unknown, role: unknown): FeedGrant | null {
  if (envelope.resource.type !== "kernel.grant" || envelope.resource.id === undefined) return null;
  const parts = envelope.resource.id.split(":");
  if (parts.length !== 3 || parts.some((part) => part === "")) return null;
  return {
    person: subjectOf(parts[0], found === "user" ? "user" : null, label),
    role: typeof role === "string" ? role : null,
  };
}

function envelopeOf(raw: unknown): AuditEnvelope {
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as AuditEnvelope;
}

export function createFeedStore(client: SqlClient): FeedStore {
  return {
    async list(query) {
      const result = await client.query(FEED_SQL, [
        query.before_seq ?? null,
        query.after_seq ?? null,
        query.view,
        [...query.change_actions],
        [...query.quiet_actions],
        query.limit,
        query.who ?? null,
        query.app ?? null,
        query.find ?? null,
        query.before_ts ?? null,
      ]);
      return result.rows.map((row) => {
        const envelope = envelopeOf(row["envelope"]);
        return {
          id: String(row["id"]),
          seq: Number(row["seq"]),
          prev_hash: String(row["prev_hash"]),
          hash: String(row["hash"]),
          envelope,
          principal: subjectOf(envelope.principal.sub, row["principal_found"], row["principal_label"]),
          acting_for: subjectOf(envelope.acting_for.sub, row["acting_for_found"], row["acting_for_label"]),
          grant: grantOf(envelope, row["grant_person_found"], row["grant_person_label"], row["grant_role"]),
        };
      });
    },

    async filterChoices() {
      const people = await client.query(PEOPLE_SQL, []);
      const services = await client.query(SERVICES_SQL, []);
      const apps = await client.query(APPS_SQL, []);
      return {
        people: people.rows.map((row) => ({ subject: String(row["subject"]), label: String(row["label"]) })),
        services: services.rows.map((row) => ({ id: String(row["id"]), label: String(row["label"]) })),
        apps: apps.rows.map((row) => String(row["app"])),
      };
    },

    async backgroundCounts(input) {
      const result = await client.query(BACKGROUND_SQL, [input.from_ts, input.to_ts, [...input.change_actions]]);
      return result.rows.map((row) => ({
        app: String(row["app"]),
        action: String(row["action"]),
        total: Number(row["total"]),
        failed: Number(row["failed"]),
      }));
    },
  };
}

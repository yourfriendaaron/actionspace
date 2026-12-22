/**
 * The admin pages' reading of the audit log:
 * which records the default *people and changes* view holds, how the audit
 * log page's filters narrow a view, what a feed row carries, and today's
 * background counts. The classification lives here, in
 * the kernel, so the page renders what it is given and decides nothing
 * (`DSN-10`).
 *
 * - People and changes: every record whose principal is a person or an
 *   operator, every refused or failed record, and every administrative change.
 *   The admin pages' own successful reads are left out of it (each page view
 *   would otherwise add its own rows to the view it shows); *Everything*
 *   holds them.
 * - Problems: every record whose result is not `success`.
 * - Filters narrow any view: who acted (a person or service, or every operator
 *   or outsider), the app, a find text over the action and the record,
 *   request and correlation ids, and a last day for reading earlier records.
 * - Background: service-principal records (job and hand-off traffic), counted
 *   per app and action for one UTC day, with how many did not succeed.
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import type { FeedFilterChoices, FeedStore, FeedStoreRow, FeedSubject, FeedView } from "../db/audit/feed.js";

export type { FeedFilterChoices, FeedView } from "../db/audit/feed.js";
export { createFeedStore } from "../db/audit/feed.js";

export const FEED_VIEWS: readonly FeedView[] = ["people", "everything", "problems"];

/** The newest rows a page shows when the caller names no limit. */
export const FEED_DEFAULT_LIMIT = 50;
/** The most rows one read returns: the audit log page's latest 200 matches. */
export const FEED_MAX_LIMIT = 200;

/**
 * Administrative changes: roles, invites, clients, service principals,
 * displays, the kill switch, the signing key, the spend policy and the model
 * provider credentials. Listed by audit action, so a new
 * administrative capability joins the people view by an edit here.
 */
export const ADMIN_CHANGE_ACTIONS: readonly string[] = [
  "kernel.grant_role",
  "kernel.revoke_role",
  "kernel.grant_first_role",
  "kernel.invite_user",
  "kernel.cancel_invite",
  "kernel.dismiss_access_request",
  "kernel.set_app_role",
  "kernel.remove_all_access",
  "kernel.end_person_sessions",
  "kernel.enroll_display",
  "kernel.rename_display",
  "kernel.suspend_display",
  "kernel.resume_display",
  "kernel.revoke_display",
  "kernel.grant_display_role",
  "kernel.revoke_display_role",
  "kernel.register_web_client",
  "kernel.create_service_principal",
  "kernel.revoke_service_principal",
  "kernel.suspend_service_principal",
  "kernel.resume_service_principal",
  "kernel.suspend_agent_clients",
  "kernel.pause_all_cloud_agents",
  "kernel.retire_agent_client",
  "kernel.bind_service_app",
  "kernel.freeze_capability",
  "kernel.unfreeze_capability",
  "kernel.rotate_signing_key",
  "kernel.set_spend_policy_default",
  "kernel.set_spend_policy_override",
  "kernel.clear_spend_policy_override",
  "kernel.erase_spend_policy",
  "kernel.rotate_model_credential",
];

/**
 * The admin pages' own reads, which the people view leaves out: Home makes
 * five on every view, the audit log two, the kill switch three, the model credentials one, the displays,
 * Authorization, a person's Authorization page and cloud agents pages one each, the invite field's people directory one per pause in typing, and the live feed one every few seconds, so the
 * view would otherwise fill with its own visits. A refused one still shows,
 * as every refusal does. A kernel whose own admin pages add reads passes its
 * full list as `FeedConfig.quiet_actions`.
 */
export const FEED_QUIET_ACTIONS: readonly string[] = [
  "kernel.read_audit_feed",
  "kernel.read_audit_filters",
  "kernel.read_background_counts",
  "kernel.read_spend_policy",
  "kernel.read_budget_spend",
  "kernel.list_displays",
  "kernel.list_cloud_agents",
  "kernel.list_authorization",
  "kernel.read_person_authorization",
  "kernel.search_people_directory",
  "kernel.list_frozen_capabilities",
  "kernel.list_service_principals",
  "kernel.list_signing_keys",
  "kernel.list_model_credentials",
];

export interface FeedConfig {
  /** The admin pages' own reads the people view leaves out. Default `FEED_QUIET_ACTIONS`. */
  quiet_actions?: readonly string[];
}

/** Who acted, as the page names them; the kind decides the words, the label fills them. */
export type FeedActorKind = "person" | "operator" | "service" | "outsider" | "unknown";

export interface FeedActor {
  kind: FeedActorKind;
  /** A person's display name or email, or a service principal's name; `null` when the kernel holds none. */
  label: string | null;
}

/** A role grant's person and role, for a record whose item is a grant. */
export interface FeedGrantView {
  person: FeedActor;
  /** The role's name (`kernel.admin`); `null` when the kernel no longer holds the role. */
  role: string | null;
}

export interface FeedRow {
  id: string;
  seq: number;
  ts: string;
  app: string;
  action: string;
  surface: string;
  result: AuditEnvelope["result"];
  denied_reason: string | null;
  error_code: string | null;
  /** An administrative change (`ADMIN_CHANGE_ACTIONS`). */
  change: boolean;
  principal: FeedActor;
  /** Whom the principal acted for, when that is someone else. */
  acting_for: FeedActor | null;
  request_id: string;
  correlation_id: string;
  source_ip: string | null;
  client: string | null;
  build_stamp: string;
  resource_type: string;
  /** As recorded: content is never stored, so an item's id is its hash where the app hashes it. */
  resource_id: string | null;
  /** Whose role and which, when the item is a role grant with its id. */
  grant: FeedGrantView | null;
  prev_hash: string;
  hash: string;
}

export interface FeedPage {
  rows: FeedRow[];
  /** Pass as `cursor` for the next older page; absent when none is older. */
  next_cursor?: string;
}

/** The `who` filter's two classes; any other value is one subject. */
export const FEED_WHO_CLASSES = ["operators", "outsiders"] as const;

export interface FeedQuery {
  view: FeedView;
  cursor?: string | undefined;
  since?: string | undefined;
  who?: string | undefined;
  app?: string | undefined;
  find?: string | undefined;
  /** The last UTC day to read, `YYYY-MM-DD`: records up to that day's end. */
  until_day?: string | undefined;
  limit?: number | undefined;
}

/** The instant after the last moment of a UTC day. */
function dayEnd(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60 * 1000).toISOString();
}

/** A reserved operator identity (`AUD-06d`) or a refused sign-in's provider id (`kernel.refuse_sign_in`). */
const OPERATOR_PREFIX = "operator:";
const OUTSIDER_PREFIX = "idp:";

function actorOf(subject: FeedSubject): FeedActor {
  if (subject.sub.startsWith(OPERATOR_PREFIX)) return { kind: "operator", label: null };
  if (subject.sub.startsWith(OUTSIDER_PREFIX)) return { kind: "outsider", label: null };
  if (subject.found === "user") return { kind: "person", label: subject.label };
  if (subject.found === "service") return { kind: "service", label: subject.label };
  return { kind: "unknown", label: null };
}

function rowOf(row: FeedStoreRow): FeedRow {
  const envelope = row.envelope;
  return {
    id: row.id,
    seq: row.seq,
    ts: envelope.ts,
    app: envelope.app,
    action: envelope.action,
    surface: envelope.surface,
    result: envelope.result,
    denied_reason: envelope.denied_reason ?? null,
    error_code: envelope.error_code ?? null,
    change: ADMIN_CHANGE_ACTIONS.includes(envelope.action),
    principal: actorOf(row.principal),
    acting_for: envelope.acting_for.sub === envelope.principal.sub ? null : actorOf(row.acting_for),
    request_id: envelope.request.id,
    correlation_id: envelope.request.correlation_id,
    source_ip: envelope.request.ip ?? null,
    client: envelope.request.user_agent ?? null,
    build_stamp: envelope.build_stamp,
    resource_type: envelope.resource.type,
    resource_id: envelope.resource.id ?? null,
    grant: row.grant === null ? null : { person: actorOf(row.grant.person), role: row.grant.role },
    prev_hash: row.prev_hash,
    hash: row.hash,
  };
}

/** Newest first; fetch `limit + 1` so the cursor appears only when an older row waits. */
export async function readFeed(store: FeedStore, query: FeedQuery, config: FeedConfig = {}): Promise<FeedPage> {
  const limit = query.limit ?? FEED_DEFAULT_LIMIT;
  const rows = await store.list({
    view: query.view,
    before_seq: query.cursor === undefined ? undefined : Number(query.cursor),
    after_seq: query.since === undefined ? undefined : Number(query.since),
    who: query.who,
    app: query.app,
    find: query.find,
    before_ts: query.until_day === undefined ? undefined : dayEnd(query.until_day),
    limit: limit + 1,
    change_actions: ADMIN_CHANGE_ACTIONS,
    quiet_actions: config.quiet_actions ?? FEED_QUIET_ACTIONS,
  });
  const page = rows.slice(0, limit).map(rowOf);
  const last = page.at(-1);
  return {
    rows: page,
    ...(rows.length > limit && last !== undefined ? { next_cursor: String(last.seq) } : {}),
  };
}

/** The people, services and apps the audit log page's filters offer. */
export async function readFilterChoices(store: FeedStore): Promise<FeedFilterChoices> {
  return store.filterChoices();
}

export interface BackgroundCounts {
  /** The UTC day counted, `YYYY-MM-DD`. */
  day: string;
  jobs: { app: string; action: string; total: number; failed: number }[];
}

/** One UTC day's service and cloud-agent records per app and action. */
export async function readBackgroundCounts(store: FeedStore, day: string): Promise<BackgroundCounts> {
  const from = new Date(`${day}T00:00:00.000Z`);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  const jobs = await store.backgroundCounts({
    from_ts: from.toISOString(),
    to_ts: to.toISOString(),
    change_actions: ADMIN_CHANGE_ACTIONS,
  });
  return { day, jobs };
}

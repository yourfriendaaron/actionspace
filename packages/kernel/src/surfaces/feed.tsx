/**
 * The activity feed both Home and the audit log page show:
 * one row per audit record, read as a
 * sentence and opening to its full record with `details`, and the live
 * control the pages' one script drives.
 *
 * - A row's words are decided once, here, by `feedRowDisplay`: the server
 *   renders that display as React, and the live feed read returns the same
 *   display as JSON for the script to write as text. Nothing here decides what
 *   a record means; that is the kernel's (`DSN-10`).
 * - No machine identifier is human-facing text (`DSN-07`): actions, apps,
 *   surfaces and results go through `admin-labels.ts`; ids, hashes and the
 *   build show through `DiagnosticIdentifier`, the diagnostic form.
 * - The live control and the stopped notice render `hidden`: without the
 *   script the page is the server-rendered feed and nothing claims to be live.
 *
 * SECURITY (`SEC-07`): every value — a client string or source address
 * included — is a React child or attribute, so React escapes it and markup in
 * a record renders as text; no `dangerouslySetInnerHTML`, inline `<style>` or
 * `<script>`.
 */

import { Button, InlineNotification, Link, Tag } from "@carbon/react";
import { DiagnosticIdentifier } from "@yourfriendaaron/design-system";
import { Fragment } from "react";
import type { JSX } from "react";
import { actionDone, actionToDo, appLabel, resultLabel, roleLabel, surfaceLabel } from "./admin-labels.js";

export type FeedViewName = "people" | "everything" | "problems";

export const FEED_VIEW_NAMES: readonly FeedViewName[] = ["people", "everything", "problems"];

export const VIEW_LABELS: Readonly<Record<FeedViewName, string>> = {
  people: "People and changes",
  everything: "Everything",
  problems: "Problems",
};

/** The live feed read: the same rows as JSON, for the pages' script. */
export const FEED_LIVE_PATH = "/admin/audit/feed";
/** The pages' one script, served by the kernel from its own origin. */
export const LIVE_SCRIPT_PATH = "/admin/live.js";
/** How often the script reads the feed while live. */
export const LIVE_POLL_SECONDS = 3;

/** `read_audit_feed`'s actor, as the page reads it. */
export interface FeedActorView {
  kind: "person" | "operator" | "service" | "outsider" | "unknown";
  label: string | null;
}

/** One row of `read_audit_feed`'s output. */
export interface FeedRowView {
  id: string;
  seq: number;
  ts: string;
  app: string;
  action: string;
  surface: string;
  result: "success" | "denied" | "error" | "indeterminate";
  denied_reason: string | null;
  error_code: string | null;
  change: boolean;
  principal: FeedActorView;
  acting_for: FeedActorView | null;
  request_id: string;
  correlation_id: string;
  source_ip: string | null;
  client: string | null;
  build_stamp: string;
  resource_type: string;
  resource_id: string | null;
  grant: { person: FeedActorView; role: string | null } | null;
  prev_hash: string;
  hash: string;
}

export interface FeedView {
  rows: FeedRowView[];
  next_cursor?: string | undefined;
}

export type FeedTagTone = "red" | "warm-gray" | "blue" | "gray";

export interface FeedTagDisplay {
  label: string;
  tone: FeedTagTone;
}

/** Part of a record field: words, or a machine identifier in its diagnostic form. */
export type FeedPartDisplay = { text: string } | { id: string; label: string; shown: string };

export interface FeedFieldDisplay {
  label: string;
  parts: FeedPartDisplay[];
}

/** One row as a reader sees it; the live feed read returns exactly this. */
export interface FeedRowDisplay {
  id: string;
  seq: number;
  ts: string;
  time: string;
  who: string;
  sentence: string;
  tags: FeedTagDisplay[];
  fields: FeedFieldDisplay[];
}

function actorName(actor: FeedActorView): string {
  switch (actor.kind) {
    case "person":
      return actor.label ?? "Someone the kernel no longer holds";
    case "service":
      return actor.label ?? "An unnamed service";
    case "operator":
      return "An operator";
    case "outsider":
      return "Someone outside the organisation";
    case "unknown":
      return "An unknown principal";
  }
}

/** Who acted, and for whom when that is someone else. */
function whoOf(row: FeedRowView): string {
  const who = actorName(row.principal);
  return row.acting_for === null ? who : `${who} for ${actorName(row.acting_for)}`;
}

/**
 * A role grant or removal names the role and the person
 * (`granted kernel administrator to Ada Lovelace`); a record with no grant id
 * keeps its action's own words.
 */
function grantSentence(row: FeedRowView): string | undefined {
  if (row.grant === null) return undefined;
  const role = roleLabel(row.grant.role);
  const person = personName(row.grant.person);
  if (row.action === "kernel.grant_role") return `granted ${role} to ${person}`;
  if (row.action === "kernel.revoke_role") return `removed ${role} from ${person}`;
  // `AUTHZ-14`: the person signing in is the row's principal, and no administrator acted.
  if (row.action === "kernel.automatic_grant") return `received ${role} automatically`;
  return undefined;
}

/** A person named mid-sentence: the kernel's label, else the lower-case fallback. */
function personName(actor: FeedActorView): string {
  if (actor.kind === "person" && actor.label !== null) return actor.label;
  return "someone the kernel no longer holds";
}

/** The rest of the row's sentence after who acted. */
function sentenceOf(row: FeedRowView): string {
  switch (row.result) {
    case "success":
      return grantSentence(row) ?? actionDone(row.action, row.app);
    case "denied":
      return `was refused when trying to ${actionToDo(row.action, row.app)}`;
    case "error":
      return `could not ${actionToDo(row.action, row.app)}`;
    case "indeterminate":
      return `tried to ${actionToDo(row.action, row.app)}, and the outcome is unknown`;
  }
}

/** `HH:MM:SS` for today, else the date as well; UTC, as the server recorded it. */
function timeOf(ts: string, today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(ts)) return ts;
  const time = ts.slice(11, 19);
  return ts.slice(0, 10) === today ? time : `${ts.slice(0, 10)} ${time}`;
}

function tagsOf(row: FeedRowView): FeedTagDisplay[] {
  const tags: FeedTagDisplay[] = [];
  if (row.result === "denied") tags.push({ label: "Refused", tone: "red" });
  if (row.result === "error") tags.push({ label: "Failed", tone: "red" });
  if (row.result === "indeterminate") tags.push({ label: "Outcome unknown", tone: "warm-gray" });
  if (row.change) tags.push({ label: "Change", tone: "blue" });
  tags.push({ label: appLabel(row.app), tone: "gray" });
  return tags;
}

/** The longest identifier shown whole; a longer one keeps both ends (`DSN-07`). */
const ID_FULL_LENGTH = 32;
const ID_EDGE = 12;

function id(value: string, label: string): FeedPartDisplay {
  const shown = value.length <= ID_FULL_LENGTH ? value : `${value.slice(0, ID_EDGE)}…${value.slice(-ID_EDGE)}`;
  return { id: value, label, shown };
}

/** The full audit record behind a row, in reading order. */
function fieldsOf(row: FeedRowView): FeedFieldDisplay[] {
  const result: FeedPartDisplay[] = [{ text: resultLabel(row.result) }];
  if (row.denied_reason !== null) result.push(id(row.denied_reason, "refusal reason"));
  if (row.error_code !== null) result.push(id(row.error_code, "error code"));
  return [
    { label: "Record", parts: [id(row.id, "record id"), { text: `Number ${String(row.seq)} in the log` }] },
    { label: "Who", parts: [{ text: whoOf(row) }] },
    {
      label: "Action",
      parts: [id(row.action, "action"), { text: `${appLabel(row.app)}, through ${surfaceLabel(row.surface)}` }],
    },
    { label: "Result", parts: result },
    {
      label: "Item",
      parts: [
        id(row.resource_type, "item type"),
        row.resource_id === null ? { text: "No item recorded" } : id(row.resource_id, "item id"),
      ],
    },
    { label: "Request", parts: [id(row.request_id, "request id")] },
    { label: "Correlation", parts: [id(row.correlation_id, "correlation id")] },
    {
      label: "From",
      parts: [{ text: `${row.source_ip ?? "No address recorded"} · ${row.client ?? "No client recorded"}` }],
    },
    { label: "Build", parts: [id(row.build_stamp, "build")] },
    {
      label: "Chain",
      parts: [
        { text: "Follows" },
        id(row.prev_hash, "previous record's hash"),
        { text: "Hash" },
        id(row.hash, "record hash"),
      ],
    },
  ];
}

/** A row's words and record, decided once for the page and the live feed read alike. */
export function feedRowDisplay(row: FeedRowView, today: string): FeedRowDisplay {
  return {
    id: row.id,
    seq: row.seq,
    ts: row.ts,
    time: timeOf(row.ts, today),
    who: whoOf(row),
    sentence: sentenceOf(row),
    tags: tagsOf(row),
    fields: fieldsOf(row),
  };
}

function Part({ part }: { part: FeedPartDisplay }) {
  if ("text" in part) return <span>{part.text}</span>;
  return (
    <DiagnosticIdentifier
      value={part.id}
      config={{
        label: part.label,
        behaviour: part.id.length <= ID_FULL_LENGTH ? { mode: "full" } : { mode: "elided", edge: ID_EDGE },
      }}
    />
  );
}

export function FeedRow({ row }: { row: FeedRowDisplay }): JSX.Element {
  return (
    <li className="admin-feed__row" data-seq={row.seq}>
      <details>
        <summary className="admin-feed__summary">
          <time className="admin-feed__time" dateTime={row.ts}>
            {row.time}
          </time>
          <span className="admin-feed__sentence">
            <span className="admin-feed__who">{row.who}</span> {row.sentence}
          </span>
          <span className="admin-feed__tags">
            {row.tags.map((tag) => (
              <Tag key={tag.label} type={tag.tone} size="sm">
                {tag.label}
              </Tag>
            ))}
          </span>
        </summary>
        <dl className="admin-record">
          {row.fields.map((field) => (
            <Fragment key={field.label}>
              <dt className="admin-record__label">{field.label}</dt>
              <dd className="admin-record__value">
                {field.parts.map((part, index) => (
                  <Part key={index} part={part} />
                ))}
              </dd>
            </Fragment>
          ))}
        </dl>
      </details>
    </li>
  );
}

/** Where the live feed reads from; the script adds `since`. */
export interface FeedLive {
  /** The live feed read's URL, carrying the page's view and filters. */
  src: string;
  /** The most rows the page keeps; older ones leave as new ones arrive. */
  max: number;
}

/**
 * The feed's list. It renders even when empty so live rows have a place to
 * arrive; `live` marks it for the script.
 */
export function FeedList({
  rows,
  label,
  live,
}: {
  rows: FeedRowDisplay[];
  label: string;
  live?: FeedLive | undefined;
}): JSX.Element {
  return (
    <ul
      className="admin-feed"
      aria-label={label}
      data-live-src={live?.src}
      data-live-max={live === undefined ? undefined : String(live.max)}
      data-live-since={live === undefined ? undefined : String(rows[0]?.seq ?? 0)}
      data-live-poll={live === undefined ? undefined : String(LIVE_POLL_SECONDS * 1000)}
    >
      {rows.map((row) => (
        <FeedRow key={row.id} row={row} />
      ))}
    </ul>
  );
}

/**
 * Live, Paused or stopped, with the Pause toggle, and the notice when the feed
 * read fails. Hidden until the script shows it; `refresh` is the page's own URL.
 */
export function LiveControl(): JSX.Element {
  return (
    <div className="admin-live" data-live-control hidden>
      <span className="admin-live__status" role="status" data-live-status>
        Live
      </span>
      <Button kind="ghost" size="sm" type="button" data-live-toggle aria-pressed="false">
        Pause
      </Button>
    </div>
  );
}

/**
 * Show older: the page of records older than the oldest one shown. On a live
 * page it is marked for the script, which keeps its cursor on the oldest row
 * still listed as new rows push older ones out, and shows it once they do, so
 * no record falls between the list and the older page. `cursor` unset: no
 * older record waits yet, and the link stays hidden until one does.
 */
export function OlderLink({ href, cursor, live }: { href: (cursor: string) => string; cursor?: string | undefined; live: boolean }): JSX.Element | null {
  if (cursor === undefined && !live) return null;
  return (
    <Link href={href(cursor ?? "0")} data-live-older={live ? "" : undefined} hidden={cursor === undefined}>
      Show older
    </Link>
  );
}

export function LiveStopped({ refresh }: { refresh: string }): JSX.Element {
  return (
    <div data-live-stopped hidden>
      <InlineNotification
        kind="warning"
        lowContrast
        hideCloseButton
        title="Live updates stopped"
        subtitle="The page keeps the records it has. Refresh to see new ones."
      />
      <Link href={refresh}>Refresh</Link>
    </div>
  );
}

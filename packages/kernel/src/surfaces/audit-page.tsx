/**
 * The audit log page (`/admin/audit`): Home's
 * feed with filters for who, app and view, a find box over the action and the
 * record, request and correlation ids, newest first, the latest 200 matches,
 * and earlier days by date. Server-rendered inside the admin shell; the
 * filters are a GET form, so the page works without its script, and the
 * script only adds new rows, leaving the form and its typed text alone.
 *
 * - It renders what `read_audit_filters` and `read_audit_feed` returned and
 *   decides nothing: which records match is the kernel's (`DSN-10`).
 * - Rows are `feed.tsx`'s, the same as Home's.
 * - A picked day or an older page is not live: new records belong at the
 *   newest end, which that page does not show.
 *
 * SECURITY (`SEC-07`): every value — a person's name, a filter's typed text, a
 * record's client string — is a React child or attribute, so React escapes it;
 * no `dangerouslySetInnerHTML`, inline `<style>` or inline `<script>`.
 */

import { Button, Heading, Link, Select, SelectItem, Stack, TextInput } from "@carbon/react";
import { ScreenState } from "@yourfriendaaron/design-system";
import { ADMIN_AUDIT_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { appLabel } from "./admin-labels.js";
import { SectionTile } from "./admin-section.js";
import {
  FEED_LIVE_PATH,
  FEED_VIEW_NAMES,
  FeedList,
  LiveControl,
  LiveStopped,
  OlderLink,
  VIEW_LABELS,
  feedRowDisplay,
} from "./feed.js";
import type { FeedView, FeedViewName } from "./feed.js";
import { AdminColumn } from "./home-page.js";
import type { HomePageRefusal, Panel } from "./home-page.js";

/** The most rows one read returns, and the most the page keeps as live ones arrive. */
export const AUDIT_PAGE_ROWS = 200;

/** The page's filters as the address carries them; an absent filter is unset. */
export interface AuditFilters {
  view: FeedViewName;
  who?: string | undefined;
  app?: string | undefined;
  find?: string | undefined;
  /** The last UTC day shown, `YYYY-MM-DD`. */
  until_day?: string | undefined;
}

/** `read_audit_filters`'s output. */
export interface AuditFilterChoicesView {
  people: { subject: string; label: string }[];
  services: { id: string; label: string }[];
  apps: string[];
}

export interface AuditPageInput {
  /** The current UTC day, `YYYY-MM-DD`. */
  today: string;
  filters: AuditFilters;
  /** The older page shown, if any. */
  cursor?: string | undefined;
  choices: Panel<AuditFilterChoicesView>;
  feed: Panel<FeedView>;
}

/** The query string a set of filters (and an older page) lives at. */
export function auditQuery(filters: AuditFilters, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams();
  if (filters.view !== "people") query.set("view", filters.view);
  for (const name of ["who", "app", "find", "until_day"] as const) {
    const value = filters[name];
    if (value !== undefined) query.set(name, value);
  }
  for (const [name, value] of Object.entries(extra)) query.set(name, value);
  const search = query.toString();
  return search === "" ? "" : `?${search}`;
}

const WHO_CLASSES: readonly { value: string; label: string }[] = [
  { value: "operators", label: "Operators" },
  { value: "outsiders", label: "Sign-ins from outside the organisation" },
];

function whoOptions(choices: Panel<AuditFilterChoicesView>, selected: string | undefined) {
  const options: { value: string; label: string }[] = [{ value: "", label: "Anyone" }];
  if ("data" in choices) {
    for (const person of choices.data.people) options.push({ value: person.subject, label: person.label });
    for (const service of choices.data.services) options.push({ value: service.id, label: `${service.label} (service)` });
  }
  options.push(...WHO_CLASSES);
  if (selected !== undefined && !options.some((option) => option.value === selected)) {
    options.push({ value: selected, label: "The person or service picked" });
  }
  return options;
}

function appOptions(choices: Panel<AuditFilterChoicesView>, selected: string | undefined) {
  const options: { value: string; label: string }[] = [{ value: "", label: "All apps" }];
  const apps = "data" in choices ? choices.data.apps : [];
  for (const app of apps) options.push({ value: app, label: appLabel(app) });
  if (selected !== undefined && !apps.includes(selected)) options.push({ value: selected, label: appLabel(selected) });
  return options;
}

/** How many filters the address sets: a view other than the default counts as one. */
function filtersSet(filters: AuditFilters): number {
  return (
    (filters.view === "people" ? 0 : 1) +
    [filters.who, filters.app, filters.find, filters.until_day].filter((value) => value !== undefined && value !== "").length
  );
}

/**
 * The filters, inside a disclosure that is shut on a phone until a filter is
 * set, so the records start on the first screen; from `md` up the fields
 * always show and the summary does not (`admin-filters-disclosure`). The
 * form submits without script either way.
 */
function Filters({ input }: { input: AuditPageInput }) {
  const set = filtersSet(input.filters);
  return (
    <details className="admin-filters-disclosure" open={set > 0}>
      <summary className="admin-filters-disclosure__summary">{set === 0 ? "Filters" : `Filters (${String(set)} set)`}</summary>
      <FilterForm input={input} />
    </details>
  );
}

function FilterForm({ input }: { input: AuditPageInput }) {
  const { filters, choices } = input;
  return (
    <form className="admin-filters" method="get" action={ADMIN_AUDIT_PATH} aria-label="Filter the audit log">
      <Select id="audit-view" name="view" labelText="Show" defaultValue={filters.view}>
        {FEED_VIEW_NAMES.map((name) => (
          <SelectItem key={name} value={name} text={VIEW_LABELS[name]} />
        ))}
      </Select>
      <Select id="audit-who" name="who" labelText="Who" defaultValue={filters.who ?? ""}>
        {whoOptions(choices, filters.who).map((option) => (
          <SelectItem key={option.value} value={option.value} text={option.label} />
        ))}
      </Select>
      <Select id="audit-app" name="app" labelText="App" defaultValue={filters.app ?? ""}>
        {appOptions(choices, filters.app).map((option) => (
          <SelectItem key={option.value} value={option.value} text={option.label} />
        ))}
      </Select>
      <TextInput
        id="audit-find"
        name="find"
        labelText="Find"
        placeholder="Action, record, request or correlation id"
        defaultValue={filters.find ?? ""}
        autoComplete="off"
        maxLength={200}
      />
      <TextInput
        id="audit-until"
        name="until_day"
        type="date"
        labelText="Up to and including (UTC)"
        defaultValue={filters.until_day ?? ""}
        max={input.today}
      />
      <div className="admin-filters__actions">
        <Button type="submit" size="md">
          Apply
        </Button>
        <Link href={ADMIN_AUDIT_PATH}>Clear filters</Link>
      </div>
    </form>
  );
}

function PageHead() {
  return (
    <Stack gap={3}>
      <Heading className="cds--type-heading-04">Audit log</Heading>
      <p className="cds--type-body-01">
        Every record the kernel holds, newest first, kept two years. Open a row for its full record. Times are UTC.
      </p>
    </Stack>
  );
}

function Results({ input }: { input: AuditPageInput }) {
  const { feed, filters } = input;
  const live = "data" in feed && input.cursor === undefined && filters.until_day === undefined;
  return (
    <SectionTile title="Records" {...(live ? { aside: <LiveControl /> } : {})}>
      {live ? <LiveStopped refresh={`${ADMIN_AUDIT_PATH}${auditQuery(filters)}`} /> : null}
      {"state" in feed ? (
        <ScreenState state={feed.state} />
      ) : (
        <>
          {feed.data.rows.length === 0 ? (
            <div data-live-empty>
              <ScreenState
                state={{
                  kind: "empty",
                  of: "matching records",
                  firstStep: "Nothing matches these filters. Clear them, or pick Everything.",
                }}
              />
            </div>
          ) : null}
          <FeedList
            rows={feed.data.rows.map((row) => feedRowDisplay(row, input.today))}
            label="Matching records"
            live={live ? { src: `${FEED_LIVE_PATH}${auditQuery(filters)}`, max: AUDIT_PAGE_ROWS } : undefined}
          />
        </>
      )}
      <div className="admin-panel-head">
        <p className="cds--type-helper-text-01">
          {`The latest ${String(AUDIT_PAGE_ROWS)} matching records. For earlier records, pick a day.`}
        </p>
        {"data" in feed ? (
          <OlderLink
            href={(cursor) => `${ADMIN_AUDIT_PATH}${auditQuery(filters, { cursor })}`}
            cursor={feed.data.next_cursor}
            live={live}
          />
        ) : null}
      </div>
    </SectionTile>
  );
}

/** The audit log page as one HTML document. */
export function auditPage(input: AuditPageInput, nav?: readonly AdminNavItem[]): string {
  return adminDocument({
    nav,
    title: "Audit log",
    active: "audit",
    live: true,
    children: (
      <AdminColumn>
        <Stack gap={6}>
          <PageHead />
          {"state" in input.choices ? <ScreenState state={input.choices.state} /> : null}
          <Filters input={input} />
          <Results input={input} />
        </Stack>
      </AdminColumn>
    ),
  });
}

/** The page when the person may not see it, or their session ended. */
export function auditRefusalPage(refusal: HomePageRefusal, nav?: readonly AdminNavItem[]): string {
  return adminDocument({
    nav,
    title: "Audit log",
    active: "audit",
    children: (
      <AdminColumn>
        <Stack gap={6}>
          <PageHead />
          {refusal.kind === "denied" ? (
            <ScreenState
              state={{
                kind: "denied",
                detail: "The admin pages are for kernel administrators. An administrator can grant access.",
              }}
            />
          ) : (
            <ScreenState
              state={{
                kind: "error",
                correlationId: refusal.correlationId,
                detail:
                  refusal.kind === "signedOut"
                    ? "Sign in to continue: your session has ended. Sign in again, then retry."
                    : "The page could not be loaded. Try again.",
              }}
            />
          )}
        </Stack>
      </AdminColumn>
    ),
  });
}

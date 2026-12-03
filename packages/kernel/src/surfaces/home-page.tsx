/**
 * The kernel admin home (prototype layout A):
 * the activity feed beside a rail holding today's spend against each limit,
 * Authorization's waiting sign-ins with a grant each, and today's background
 * work, inside the admin shell, server-rendered. The pages' one
 * script (`LIVE_SCRIPT_PATH`) adds new records to the feed without a reload;
 * without it the page is whole.
 *
 * - It renders what five capabilities returned — `read_audit_feed`,
 *   `read_background_counts`, `read_spend_policy`, `read_budget_spend` and
 *   `list_authorization` —
 *   and computes nothing: which records a view holds, who acted and whether a
 *   record is a change come from the kernel (`DSN-10`). The only joins here
 *   are display lookups (a person's spend beside their limit).
 * - The feed's rows are `feed.tsx`'s: each reads as a sentence and opens to
 *   its full record with `details`. The view switch and older pages are
 *   links; an older page is not live.
 * - Each panel shows its own refusal or failure through `ScreenState`
 *   (`DSN-09`), so one failed read never blanks the others. The error state's
 *   full id is also the response's `x-correlation-id` header.
 *
 * SECURITY (`SEC-07`): every value — a client string or source address
 * included — is a React child or attribute, so React escapes it and markup in
 * a record renders as text; no `dangerouslySetInnerHTML`, inline `<style>` or
 * inline `<script>`.
 */

import { Button, Column, Grid, Heading, Link, Stack, Tag } from "@carbon/react";
import { ScreenState } from "@yourfriendaaron/design-system";
import type { ScreenStateDescriptor } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { ADMIN_HOME_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { appLabel, appsNoun, jobLabel } from "./admin-labels.js";
import { kernelIdentity } from "../identity/policy.js";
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
import { SPEND_PAGE_PATH, formatUsd, isZeroUsd, spendBuckets } from "./spend-page.js";
import { SectionTile } from "./admin-section.js";
import type { SpendPolicyView, SpendUsageView } from "./spend-page.js";
import { AUTHORIZATION_PAGE_PATH, GrantForm } from "./authorization-page.js";
import type { AuthorizationView } from "./authorization-page.js";

export type { FeedActorView, FeedRowView, FeedView, FeedViewName } from "./feed.js";
export { FEED_VIEW_NAMES } from "./feed.js";

/** The rows Home shows, and keeps as live ones arrive. */
const HOME_FEED_ROWS = 50;

/** `read_background_counts`'s output. */
export interface BackgroundCountsView {
  day: string;
  jobs: { app: string; action: string; total: number; failed: number }[];
}

/** A panel's content: what its read returned, or the state its refusal or failure maps to. */
export type Panel<T> = { data: T } | { state: ScreenStateDescriptor };

export interface HomePageInput {
  /** The UTC day the rail covers, `YYYY-MM-DD`. */
  today: string;
  view: FeedViewName;
  /** The signed-in administrator. */
  viewer?: string | undefined;
  /** The older page shown, if any; only the newest page is live. */
  cursor?: string | undefined;
  feed: Panel<FeedView>;
  background: Panel<BackgroundCountsView>;
  spend: Panel<{ policy: SpendPolicyView; usage: SpendUsageView }>;
  /** Authorization's listing, whose waiting sign-ins the rail shows. */
  authorization: Panel<AuthorizationView>;
}

/** The whole page's refusal: a person without the admin grant, a session that ended, or a failed sign-in check. */
export type HomePageRefusal =
  | { kind: "denied" }
  | { kind: "signedOut"; correlationId: string }
  | { kind: "error"; correlationId: string };

/** Where a view's feed lives; Home keeps the root path. */
export function feedHref(view: FeedViewName, cursor?: string): string {
  const query = new URLSearchParams();
  if (view !== "people") query.set("view", view);
  if (cursor !== undefined) query.set("cursor", cursor);
  const search = query.toString();
  return search === "" ? ADMIN_HOME_PATH : `${ADMIN_HOME_PATH}?${search}`;
}

/** Read per render: the people view names the composition's apps. */
const emptyFeed = (): Readonly<Record<FeedViewName, { of: string; firstStep: string }>> => ({
  people: {
    of: "activity by people or changes",
    firstStep: `A record appears here when someone signs in, uses ${appsNoun()} or changes access or limits.`,
  },
  everything: {
    of: "audit records",
    firstStep: "A record appears here when any app does anything.",
  },
  problems: {
    of: "refused or failed records",
    firstStep: "A refused or failed record appears here; there are none to show.",
  },
});

function ActivityPanel({ input }: { input: HomePageInput }) {
  const { feed, view } = input;
  const live = "data" in feed && input.cursor === undefined;
  return (
    <SectionTile
      title="Activity"
      aside={
        <>
          {live ? <LiveControl /> : null}
          <nav className="admin-equal-buttons" aria-label="What to show">
            {FEED_VIEW_NAMES.map((name) => (
              <Button
                key={name}
                href={feedHref(name)}
                kind={name === view ? "primary" : "tertiary"}
                size="sm"
                aria-current={name === view ? "page" : undefined}
              >
                {VIEW_LABELS[name]}
              </Button>
            ))}
          </nav>
        </>
      }
    >
      {live ? <LiveStopped refresh={feedHref(view)} /> : null}
      {"state" in feed ? (
        <ScreenState state={feed.state} />
      ) : (
        <>
          {feed.data.rows.length === 0 ? (
            <div data-live-empty>
              <ScreenState state={{ kind: "empty", ...emptyFeed()[view] }} />
            </div>
          ) : null}
          <FeedList
            rows={feed.data.rows.map((row) => feedRowDisplay(row, input.today))}
            label={VIEW_LABELS[view]}
            live={live ? { src: `${FEED_LIVE_PATH}?view=${view}`, max: HOME_FEED_ROWS } : undefined}
          />
        </>
      )}
      <div className="admin-panel-head">
        <Link href="/admin/audit">Open the full audit log</Link>
        {"data" in feed ? (
          <OlderLink href={(cursor) => feedHref(view, cursor)} cursor={feed.data.next_cursor} live={live} />
        ) : null}
      </div>
    </SectionTile>
  );
}

/** A rail panel's link to the page that manages it, beside its heading. */
function Manage({ href }: { href: string }) {
  return <Link href={href}>Manage</Link>;
}

const BUCKET_HEADERS: Readonly<Record<string, string>> = { background: "Background", chat: "Chat" };

/**
 * One figure: the app it is for where a bucket's spend is split, what was
 * spent, then the limit it counts against where its column does not name it,
 * wrapping onto a second line where the rail is narrow.
 */
function Figure({ app, spent, limit, detail }: { app?: string; spent?: string; limit?: string; detail?: string }) {
  return (
    <span className="admin-rail-table__figure">
      {app === undefined ? null : <span className="admin-rail-list__detail">{app}</span>}
      {spent === undefined ? null : <span>{spent}</span>}
      {limit === undefined ? null : <span>{limit}</span>}
      {detail === undefined ? null : <span className="admin-rail-list__detail">{detail}</span>}
    </span>
  );
}

/** A limit as the rail words it: "of $150.00", or "paused" for a limit of nothing. */
function limitWords(amount: string): string {
  return isZeroUsd(amount) ? "paused" : `of ${formatUsd(amount)}`;
}

/**
 * The limit a bucket's column names: the one every listed person holds, else
 * the bucket's platform default; a cell shows its own limit only where it
 * differs from this one.
 */
function columnLimit(policy: SpendPolicyView, bucket: string): string | undefined {
  const caps = policy.users.flatMap((user) => user.effective.filter((cap) => cap.bucket === bucket));
  const first = caps[0];
  if (first !== undefined && caps.length === policy.users.length && caps.every((cap) => formatUsd(cap.amount) === formatUsd(first.amount))) {
    return first.amount;
  }
  return policy.defaults.find((row) => row.bucket === bucket)?.amount;
}

/**
 * Today's spend: one row per person, one money column per bucket. A column's
 * header names the limit its people share; a cell shows what was spent, its
 * own limit where that differs, and each app's share where more than one app
 * reports for the bucket. Spend no one owns follows, then each app's total.
 */
function SpendPanel({ spend }: { spend: HomePageInput["spend"] }) {
  const aside = <Manage href={SPEND_PAGE_PATH} />;
  if ("state" in spend) {
    return (
      <SectionTile title="Spend today" aside={aside}>
        <ScreenState state={spend.state} />
      </SectionTile>
    );
  }
  const { policy, usage } = spend.data;
  const buckets = spendBuckets(policy);
  const shared = new Map(buckets.map((bucket) => [bucket, columnLimit(policy, bucket)]));
  const unallocated = usage.by_owner_bucket.filter((candidate) => !candidate.allocated);
  const cell = (user: SpendPolicyView["users"][number], bucket: string): ReactNode => {
    const cap = user.effective.find((row) => row.bucket === bucket);
    if (cap === undefined) return "—";
    const spent = usage.by_owner_bucket.filter(
      (row) => row.allocated && row.budget_subject === user.subject && row.bucket === bucket,
    );
    const column = shared.get(bucket);
    const limit = column !== undefined && formatUsd(column) === formatUsd(cap.amount) ? {} : { limit: limitWords(cap.amount) };
    const own = cap.source === "override" ? { detail: "Own limit" } : {};
    if (spent.length <= 1) return <Figure spent={formatUsd(spent[0]?.amount ?? "0")} {...limit} {...own} />;
    return (
      <>
        {spent.map((row) => (
          <Figure key={row.app} app={appLabel(row.app)} spent={formatUsd(row.amount)} />
        ))}
        {"limit" in limit || "detail" in own ? <Figure {...limit} {...own} /> : null}
      </>
    );
  };
  const byApp =
    usage.by_app.length === 0 ? (
      <p className="admin-section__description">No app has reported spend today.</p>
    ) : (
      <ul className="admin-rail-list" aria-label="Spend today by app">
        {usage.by_app.map((row) => (
          <li key={`${row.app}|${row.currency}`} className="admin-rail-list__item">
            <span className="admin-rail-list__name">{`${appLabel(row.app)} today`}</span>
            <span className="admin-rail-list__figure">{formatUsd(row.amount)}</span>
          </li>
        ))}
      </ul>
    );
  if (policy.users.length === 0 && unallocated.length === 0) {
    return (
      <SectionTile
        title="Spend today"
        aside={aside}
        description={`No spend limits yet: a person appears here once they have access to ${appsNoun(kernelIdentity().apps.filter((app) => app.spendPolicy === true))}, at the platform default.`}
      >
        {usage.by_app.length === 0 ? null : byApp}
      </SectionTile>
    );
  }
  return (
    <SectionTile title="Spend today" aside={aside}>
      <table className="admin-rail-table">
        <caption className="cds--visually-hidden">Spend today by person</caption>
        <thead>
          <tr>
            <th scope="col">Person</th>
            {buckets.map((bucket) => {
              const column = shared.get(bucket);
              return (
                <th key={bucket} scope="col" className="as-ds-numeric">
                  {BUCKET_HEADERS[bucket] ?? "Other work"}
                  {column === undefined ? null : (
                    <>
                      {" "}
                      <span className="admin-rail-table__limit">{`· ${limitWords(column)}`}</span>
                    </>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {policy.users.map((user) => (
            <tr key={user.subject}>
              <th scope="row">{user.display_name ?? user.email}</th>
              {buckets.map((bucket) => (
                <td key={bucket} className="as-ds-numeric">
                  {cell(user, bucket)}
                </td>
              ))}
            </tr>
          ))}
          {unallocated.map((row) => (
            <tr key={`unallocated|${row.app}|${row.budget_subject}|${row.bucket}`}>
              <th scope="row">{`Not assigned to anyone · ${appLabel(row.app)}`}</th>
              <td colSpan={buckets.length} className="as-ds-numeric">
                <Figure spent={formatUsd(row.amount)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {byApp}
    </SectionTile>
  );
}

/**
 * Who signed in to an app they hold no role in, each with a grant of one of
 * that app's roles. The grant posts to Authorization's set route with the
 * cell's revision, as on that page, and returns here.
 */
function AuthorizationPanel({ authorization }: { authorization: HomePageInput["authorization"] }) {
  const title = "Authorization";
  const aside = <Manage href={AUTHORIZATION_PAGE_PATH} />;
  if ("state" in authorization) {
    return (
      <SectionTile title={title} aside={aside}>
        <ScreenState state={authorization.state} />
      </SectionTile>
    );
  }
  const listing = authorization.data;
  if (listing.waiting.length === 0) {
    return (
      <SectionTile
        title={title}
        aside={aside}
        description="No one is waiting for access: anyone who signs in to an app they hold no role in appears here to grant."
      />
    );
  }
  return (
    <SectionTile title={title} aside={aside}>
      <ul className="admin-rail-list" aria-label="Waiting for access">
        {listing.waiting.map((row) => {
          const name = row.display_name ?? row.email;
          return (
            <li key={`${row.subject}:${row.app}`} className="admin-rail-list__item">
              <span className="admin-rail-list__name">
                {name}
                <span className="admin-rail-list__detail">{` · ${appLabel(row.app)}`}</span>
              </span>
              <GrantForm apps={listing.apps} state={listing} subject={row.subject} app={row.app} name={name} label="Grant" back="home" />
            </li>
          );
        })}
      </ul>
    </SectionTile>
  );
}

function BackgroundPanel({ background }: { background: HomePageInput["background"] }) {
  const title = "Background work today";
  if ("state" in background) {
    return (
      <SectionTile title={title}>
        <ScreenState state={background.state} />
      </SectionTile>
    );
  }
  const counts = background.data;
  if (counts.jobs.length === 0) {
    return (
      <SectionTile
        title={title}
        description={`No background work today yet: counts appear here as ${appsNoun()}'s jobs and audit hand-offs run.`}
      />
    );
  }
  return (
    <SectionTile title={title}>
      <ul className="admin-rail-list" aria-label="Background work today">
        {counts.jobs.map((job) => (
          <li key={`${job.app}|${job.action}`} className="admin-rail-list__item">
            <span className="admin-rail-list__name">
              {jobLabel(job.action, job.app)}
              <span className="admin-rail-list__detail">{` · ${appLabel(job.app)}`}</span>
            </span>
            <span className="admin-rail-list__figure">
              <strong>{job.total.toLocaleString("en-US")}</strong>
              {job.failed > 0 ? (
                <Tag type="red" size="sm">{`${job.failed.toLocaleString("en-US")} failed`}</Tag>
              ) : (
                <Tag type="green" size="sm">
                  All succeeded
                </Tag>
              )}
            </span>
          </li>
        ))}
      </ul>
    </SectionTile>
  );
}

function PageHead() {
  return (
    <Stack gap={3}>
      <Heading className="cds--type-heading-04">Home</Heading>
      <p className="cds--type-body-01">
        What people did and what changed, newest first, with today&apos;s spend and background work beside it. Times
        are UTC.
      </p>
    </Stack>
  );
}

/** The home page as one HTML document. */
export function homePage(input: HomePageInput, nav?: readonly AdminNavItem[]): string {
  const { spend, background, authorization } = input;
  return adminDocument({
    nav,
    title: "Home",
    active: "home",
    waiting: "data" in authorization ? authorization.data.waiting.length : undefined,
    live: true,
    children: (
      /*
       * The title, the feed and the rail are columns of one Carbon grid, so
       * every admin page shares its margin and the feed and rail its gutter.
       */
      <Grid className="cds--css-grid--with-row-gap">
        <Column sm={4} md={8} lg={16}>
          <PageHead />
        </Column>
        <Column sm={4} md={8} lg={11}>
          <ActivityPanel input={input} />
        </Column>
        <Column sm={4} md={8} lg={5}>
          <Stack gap={6}>
            <SpendPanel spend={spend} />
            <AuthorizationPanel authorization={authorization} />
            <BackgroundPanel background={background} />
          </Stack>
        </Column>
      </Grid>
    ),
  });
}

/**
 * An admin page's content in one full-width column of Carbon's grid, so its
 * edge is the page margin every admin page shares: the grid's margin and the
 * column's half-gutter inside the main padding.
 */
export function AdminColumn({ children }: { children: ReactNode }): ReactNode {
  return (
    <Grid>
      <Column sm={4} md={8} lg={16}>
        {children}
      </Column>
    </Grid>
  );
}

/** An admin page's refusal of the person, or its failure to load: Home's, and the settings page's. */
export function AdminPageRefusal({ refusal }: { refusal: HomePageRefusal }): ReactNode {
  return refusal.kind === "denied" ? (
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
  );
}

/** The page when the person may not see it, or their session ended. */
export function homeRefusalPage(refusal: HomePageRefusal, nav?: readonly AdminNavItem[]): string {
  return adminDocument({
    nav,
    title: "Home",
    active: "home",
    children: (
      <AdminColumn>
        <Stack gap={6}>
          <PageHead />
          <AdminPageRefusal refusal={refusal} />
        </Stack>
      </AdminColumn>
    ),
  });
}

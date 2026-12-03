/**
 * The kernel admin home's routes: `GET /` and
 * `GET /admin/`, one page. A projection of the capability registry on the `ui`
 * surface: the feed, the background counts and today's spend are each `invoke`
 * through the one pipeline, which decides scope, audit and refusal (`CAP-01`,
 * `DSN-10`); nothing here decides what a record means. The rail's
 * Authorization panel reads `list_authorization`; its grant posts to
 * Authorization's own set route (`authorization-admin.ts`), which returns here.
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, through the spend page's `authenticate`; the `Authorization`
 *   header is never read here, so a bearer token is no fallback. A visit
 *   without a session starts sign-in returning to the same fixed path.
 * - A person without the admin grant mints a token with none of the pages'
 *   scopes; the first read is refused (`403`) and the page is the bare
 *   "You do not have access" page and nothing else (`admin-page.ts`).
 * - Read-only: Home changes nothing itself. The Authorization panel's grant
 *   forms post to Authorization's route, which carries that route's CSRF check.
 * - Sent with the live-page policy (`admin-headers.ts`): the `consent`
 *   profile plus `script-src 'self'` and `connect-src 'self'` for the feed's
 *   same-origin script and the copy script.
 * - The page makes no provider call; it reads the kernel's own data.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { RateLimited, codeFor, errorLogFields, statusFor } from "@yourfriendaaron/capability";
import type { ScreenStateDescriptor } from "@yourfriendaaron/design-system";
import { livePageHeaders } from "./admin-headers.js";
import { ADMIN_HOME_ALIAS_PATH, ADMIN_HOME_PATH, adminNav } from "./admin-shell.js";
import type { AdminReturnPath } from "./admin-shell.js";
import { FEED_VIEW_NAMES, homePage, homeRefusalPage } from "./home-page.js";
import type {
  BackgroundCountsView,
  FeedView,
  FeedViewName,
  HomePageRefusal,
  Panel,
} from "./home-page.js";
import type { SpendAdminDeps } from "./spend-admin.js";
import type { SpendPolicyView, SpendUsageView } from "./spend-page.js";
import type { AuthorizationView } from "./authorization-page.js";
import { adminPageHelpers, htmlResponse } from "./admin-page.js";

/** The spend page's dependencies; `signIn` returns to the path it is given. */
export type AdminHomeDeps = Omit<SpendAdminDeps, "signIn"> & {
  signIn?: (c: Context, returnTo: AdminReturnPath) => Response | undefined;
};

const CURSOR = /^\d{1,18}$/;

function viewOf(raw: string | undefined): FeedViewName {
  return (FEED_VIEW_NAMES as readonly string[]).includes(raw ?? "") ? (raw as FeedViewName) : "people";
}

/** The whole page stops at a refusal of the person; any other failure stays in its panel. */
class PageRefused extends Error {
  constructor(readonly refusal: HomePageRefusal) {
    super("the admin home refused the person");
    this.name = "PageRefused";
  }
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountAdminHome(app: Hono, deps: AdminHomeDeps): void {
  const nav = adminNav(deps.unservedPages);
  const { capability, meta, logFailure, authenticated, bareAuthFailure, scopeFirst } = adminPageHelpers("home", "the admin home", deps);

  /** A panel that failed inside a page answered below 500: the response was not a 5xx, so it is no `surface_error`. */
  function logPanelFailure(stage: string, err: unknown, correlationId: string): void {
    if (err === undefined || statusFor(err) < 500) return;
    deps.logger.internal("admin_page_failed", {
      page: "home",
      stage,
      code: codeFor(err),
      correlation_id: correlationId,
      ...errorLogFields(err),
    });
  }

  /**
   * One panel's read. A refusal of the person (`403`, or a token the verifier
   * no longer accepts) stops the page; anything else is the panel's own state
   * (`DSN-09`), returned with its failure for `render` to log against the
   * status the page answers.
   */
  async function panel<T>(
    read: () => Promise<T>,
    correlationId: string,
  ): Promise<{ panel: Panel<T>; err?: unknown }> {
    try {
      return { panel: { data: await read() } };
    } catch (err) {
      const code = codeFor(err);
      if (code === "forbidden") throw new PageRefused({ kind: "denied" });
      if (code === "invalid_token") throw new PageRefused({ kind: "signedOut", correlationId });
      let state: ScreenStateDescriptor;
      if (code === "locked") state = { kind: "frozen" };
      else if (code === "rate_limited") {
        state = { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
      } else state = { kind: "error", correlationId, detail: "This part of the page could not be loaded. Reload to try again." };
      return { panel: { state }, err };
    }
  }

  async function render(c: Context, path: AdminReturnPath): Promise<Response> {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, path);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, path, correlationId, livePageHeaders());
    const { ctx } = auth;
    const noAccess = await scopeFirst(c, ctx, ["read_audit_feed"], correlationId, livePageHeaders());
    if (noAccess !== undefined) return noAccess;

    const view = viewOf(c.req.query("view"));
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor !== undefined && CURSOR.test(rawCursor) ? rawCursor : undefined;
    const today = deps.today();
    try {
      const feed = await panel<FeedView>(
        async () =>
          (await deps.invoke(
            capability("read_audit_feed"),
            { view, ...(cursor === undefined ? {} : { cursor }) },
            ctx,
            meta(c, correlationId),
          )) as FeedView,
        correlationId,
      );
      const background = await panel<BackgroundCountsView>(
        async () =>
          (await deps.invoke(capability("read_background_counts"), { day: today }, ctx, meta(c, correlationId))) as BackgroundCountsView,
        correlationId,
      );
      const spend = await panel<{ policy: SpendPolicyView; usage: SpendUsageView }>(
        async () => ({
          policy: (await deps.invoke(capability("read_spend_policy"), {}, ctx, meta(c, correlationId))) as SpendPolicyView,
          usage: (await deps.invoke(
            capability("read_budget_spend"),
            { from_day: today, to_day: today, currency: "USD" },
            ctx,
            meta(c, correlationId),
          )) as SpendUsageView,
        }),
        correlationId,
      );
      const authorization = await panel<AuthorizationView>(
        async () => (await deps.invoke(capability("list_authorization"), {}, ctx, meta(c, correlationId))) as AuthorizationView,
        correlationId,
      );
      const html = homePage({
        today,
        view,
        cursor,
        viewer: ctx.principal.sub,
        feed: feed.panel,
        background: background.panel,
        spend: spend.panel,
        authorization: authorization.panel,
      }, nav);
      if (feed.err !== undefined) logFailure(feed.err, correlationId);
      logPanelFailure("background", background.err, correlationId);
      logPanelFailure("spend", spend.err, correlationId);
      logPanelFailure("authorization", authorization.err, correlationId);
      return htmlResponse(c, html, feed.err === undefined ? 200 : statusFor(feed.err), correlationId, livePageHeaders());
    } catch (err) {
      if (!(err instanceof PageRefused)) throw err;
      const status = err.refusal.kind === "denied" ? 403 : err.refusal.kind === "signedOut" ? 401 : 500;
      return htmlResponse(c, homeRefusalPage(err.refusal, nav), status, correlationId, livePageHeaders());
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(ADMIN_HOME_PATH, (c) => render(c, ADMIN_HOME_PATH));
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(ADMIN_HOME_ALIAS_PATH, (c) => render(c, ADMIN_HOME_ALIAS_PATH));
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function adminHomeApp(deps: AdminHomeDeps): Hono {
  const app = new Hono();
  mountAdminHome(app, deps);
  return app;
}

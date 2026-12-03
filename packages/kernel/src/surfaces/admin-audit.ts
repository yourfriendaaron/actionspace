/**
 * The audit log page and the live feed:
 *
 * - `GET /admin/audit`: the audit log page, its filters in the address.
 * - `GET /admin/audit/feed`: the live feed read Home and the audit log poll,
 *   JSON of the rows newer than `since` in the page's view and filters, each
 *   in the display `feed.tsx` decides.
 * - `GET /admin/live.js`: the live feed's script, a committed file
 *   (the composition's `assets.liveScript`).
 * - `GET /admin/diagnostic-copy.js`: every admin page's copy script, the
 *   design system's `diagnostic-copy` export, read from the installed package
 *   so no composition writes or commits it (`DSN-07`).
 *
 * A projection of the capability registry on the `ui` surface: the filter
 * choices and the feed are each `invoke`d through the one pipeline, which
 * decides scope, audit and refusal (`CAP-01`, `DSN-10`).
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, never the `Authorization` header. The page starts sign-in
 *   without a session; the feed read and the script answer `401`.
 * - A person without the admin grant mints a token with none of the pages'
 *   scopes: the page is the bare "You do not have access" page (`403`,
 *   `admin-page.ts` `scopeFirst`), and the feed read is `403`.
 * - The feed read answers only the page itself (`Sec-Fetch-Site:
 *   same-origin`, or `Origin` exactly the kernel's; `sameOriginRefusal`):
 *   it writes an audit row, so another site may not cause one. It returns
 *   JSON under the `json` header profile (`nosniff`, `default-src 'none'`),
 *   `private, no-store` (`API-18`).
 * - The page is sent with the live-page policy (`admin-headers.ts`).
 * - Both scripts answer only a signed-in session, as `nosniff` JavaScript.
 * - Read-only: the filter form is a GET, so there is no CSRF surface.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  Forbidden,
  InvalidToken,
  RateLimited,
  codeFor,
  errorLogFields,
  problemDetails,
  securityHeaders,
  statusFor,
} from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import type { ScreenStateDescriptor } from "@yourfriendaaron/design-system";
import { livePageHeaders } from "./admin-headers.js";
import { ADMIN_AUDIT_PATH, DIAGNOSTIC_COPY_SCRIPT_PATH, adminNav } from "./admin-shell.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { AUDIT_PAGE_ROWS, auditPage, auditRefusalPage } from "./audit-page.js";
import type { AuditFilterChoicesView, AuditFilters } from "./audit-page.js";
import { kernelSurfaces } from "./config.js";
import { FEED_LIVE_PATH, FEED_VIEW_NAMES, LIVE_SCRIPT_PATH, feedRowDisplay } from "./feed.js";
import type { FeedView, FeedViewName } from "./feed.js";
import type { HomePageRefusal, Panel } from "./home-page.js";
import { sameOriginRefusal } from "./same-origin.js";
import { adminPageHelpers, htmlResponse, jsonResponse } from "./admin-page.js";

const CURSOR = /^\d{1,18}$/;

/** The design system's copy script, as the installed package ships it, without its source-map line. */
let copyScript: Promise<string> | undefined;
function diagnosticCopyScript(): Promise<string> {
  copyScript ??= readFile(createRequire(import.meta.url).resolve("@yourfriendaaron/design-system/diagnostic-copy"), "utf8")
    .then((source) => source.replace(/\n\/\/# sourceMappingURL=\S*\s*$/, "\n"))
    .catch((err: unknown) => {
      copyScript = undefined;
      throw err;
    });
  return copyScript;
}

function viewOf(raw: string | undefined): FeedViewName {
  return (FEED_VIEW_NAMES as readonly string[]).includes(raw ?? "") ? (raw as FeedViewName) : "people";
}

/** A filter as typed: trimmed, and unset when blank. The capability validates the rest. */
function filterOf(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** The filters the address carries. */
export function auditFiltersOf(c: Context): AuditFilters {
  return {
    view: viewOf(c.req.query("view")),
    who: filterOf(c.req.query("who")),
    app: filterOf(c.req.query("app")),
    find: filterOf(c.req.query("find")),
    until_day: filterOf(c.req.query("until_day")),
  };
}

/** `read_audit_feed`'s input for a set of filters; unset ones are left out. */
function feedInput(filters: AuditFilters, extra: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = { view: filters.view, ...extra };
  for (const name of ["who", "app", "find", "until_day"] as const) {
    const value = filters[name];
    if (value !== undefined) input[name] = value;
  }
  return input;
}

/** The whole page stops at a refusal of the person; any other failure stays in its part. */
class PageRefused extends Error {
  constructor(readonly refusal: HomePageRefusal) {
    super("the audit log page refused the person");
    this.name = "PageRefused";
  }
}

/** The refusal's problem document (`ERR-01`, `ERR-06`) under the request's correlation id. */
function respondProblem(c: Context, err: unknown, correlationId: string, typeBaseUri: string): Response {
  return jsonResponse(
    c,
    problemDetails({ err, correlation_id: correlationId, typeBaseUri }),
    statusFor(err),
    correlationId,
    "application/problem+json",
  );
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountAdminAudit(app: Hono, deps: AdminHomeDeps): void {
  const nav = adminNav(deps.unservedPages);
  const { capability, meta, logFailure, authenticated, bareAuthFailure, scopeFirst } = adminPageHelpers("audit", "the audit log page", deps);

  function logRefused(page: string, stage: string, reason: string, correlationId: string): void {
    deps.logger.internal("admin_page_refused", { page, stage, reason, correlation_id: correlationId });
  }

  /** One part's read: a refusal of the person stops the page; anything else is that part's state (`DSN-09`), returned with its failure for the page to log. */
  async function part<T>(read: () => Promise<T>, correlationId: string): Promise<{ panel: Panel<T>; err?: unknown }> {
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
      } else if (code === "invalid_input" || code === "bad_request") {
        state = {
          kind: "error",
          correlationId,
          detail: "A filter is not one this page can use. Check the day and the find text, or clear the filters.",
        };
      } else state = { kind: "error", correlationId, detail: "This part of the page could not be loaded. Reload to try again." };
      return { panel: { state }, err };
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(ADMIN_AUDIT_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, ADMIN_AUDIT_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, ADMIN_AUDIT_PATH, correlationId, livePageHeaders());
    const { ctx } = auth;
    const noAccess = await scopeFirst(c, ctx, ["read_audit_feed"], correlationId, livePageHeaders());
    if (noAccess !== undefined) return noAccess;

    const filters = auditFiltersOf(c);
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor !== undefined && CURSOR.test(rawCursor) ? rawCursor : undefined;
    try {
      const choices = await part<AuditFilterChoicesView>(
        async () => (await deps.invoke(capability("read_audit_filters"), {}, ctx, meta(c, correlationId))) as AuditFilterChoicesView,
        correlationId,
      );
      const feed = await part<FeedView>(
        async () =>
          (await deps.invoke(
            capability("read_audit_feed"),
            feedInput(filters, { limit: AUDIT_PAGE_ROWS, ...(cursor === undefined ? {} : { cursor }) }),
            ctx,
            meta(c, correlationId),
          )) as FeedView,
        correlationId,
      );
      const html = auditPage({ today: deps.today(), filters, cursor, choices: choices.panel, feed: feed.panel }, nav);
      if (feed.err !== undefined) logFailure(feed.err, correlationId);
      if (choices.err !== undefined && statusFor(choices.err) >= 500) {
        deps.logger.internal("admin_page_failed", {
          page: "audit",
          stage: "filters",
          code: codeFor(choices.err),
          correlation_id: correlationId,
          ...errorLogFields(choices.err),
        });
      }
      return htmlResponse(c, html, feed.err === undefined ? 200 : statusFor(feed.err), correlationId, livePageHeaders());
    } catch (err) {
      if (!(err instanceof PageRefused)) throw err;
      const status = err.refusal.kind === "denied" ? 403 : err.refusal.kind === "signedOut" ? 401 : 500;
      return htmlResponse(c, auditRefusalPage(err.refusal, nav), status, correlationId, livePageHeaders());
    }
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(FEED_LIVE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const problem = (err: unknown) => respondProblem(c, err, correlationId, deps.typeBaseUri);
    // Before authentication and before any capability: another site never causes the audited read.
    const refusal = sameOriginRefusal(c, deps.origin);
    if (refusal !== undefined) {
      logRefused("feed", "origin", refusal, correlationId);
      return problem(new Forbidden("other", "The live feed answers only the admin pages themselves."));
    }
    let ctx: AuthzContext;
    try {
      ctx = await deps.authenticate(c, correlationId);
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logRefused logs no session as admin_page_refused and logFailure a 5xx as surface_error before the answer
    } catch (err) {
      if (err instanceof InvalidToken) logRefused("feed", "authenticate", "no_session", correlationId);
      else logFailure(err, correlationId);
      return problem(err);
    }
    const rawSince = c.req.query("since");
    const since = rawSince !== undefined && CURSOR.test(rawSince) ? rawSince : undefined;
    try {
      const feed = (await deps.invoke(
        capability("read_audit_feed"),
        feedInput(auditFiltersOf(c), { limit: AUDIT_PAGE_ROWS, ...(since === undefined ? {} : { since }) }),
        ctx,
        meta(c, correlationId),
      )) as FeedView;
      const today = deps.today();
      return jsonResponse(c, { rows: feed.rows.map((row) => feedRowDisplay(row, today)) }, 200, correlationId);
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, answered as its problem document
    } catch (err) {
      logFailure(err, correlationId);
      return problem(err);
    }
  });

  /** One same-origin script, answered only to a signed-in session. */
  function serveScript(path: string, page: string, read: () => Promise<string>): void {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- serves one static script, the composition's assets.liveScript or the design system's copy script; it invokes no capability and reads no request value but the session
    app.get(path, async (c) => {
      const correlationId = deps.newCorrelationId();
      try {
        await deps.authenticate(c, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logRefused logs no session as admin_page_refused and logFailure a 5xx as surface_error before the answer
      } catch (err) {
        if (err instanceof InvalidToken) logRefused(page, "authenticate", "no_session", correlationId);
        else logFailure(err, correlationId);
        return respondProblem(c, err, correlationId, deps.typeBaseUri);
      }
      return c.body(await read(), 200, {
        ...securityHeaders("json"),
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "private, no-store",
        "x-correlation-id": correlationId,
      });
    });
  }

  serveScript(LIVE_SCRIPT_PATH, "live_script", () => readFile(kernelSurfaces().assets.liveScript, "utf8"));
  serveScript(DIAGNOSTIC_COPY_SCRIPT_PATH, "copy_script", diagnosticCopyScript);
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function adminAuditApp(deps: AdminHomeDeps): Hono {
  const app = new Hono();
  mountAdminAudit(app, deps);
  return app;
}

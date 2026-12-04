/**
 * The kernel admin's settings route, `GET /admin/settings` (`settings-page.tsx`).
 * An admin page: before it renders it reads the capability admin home reads
 * first, `read_audit_feed`, one row, through the one pipeline, and refuses as
 * admin home refuses, so a person without the admin grant sees the same bare
 * refusal on both (`CAP-01`, `DSN-10`). The read's rows are not shown.
 *
 * SECURITY:
 * - Authenticated (`SEC-01`) by the kernel's signed session cookie only,
 *   through the admin pages' `authenticate`; the `Authorization` header is
 *   never read here. A visit without a session starts sign-in returning here.
 * - A person without the admin grant is refused (`403`) with the bare
 *   "You do not have access" page and nothing else (`admin-page.ts`).
 * - Read-only. The theme choice posts to `POST /admin/theme`
 *   (`admin-theme.ts`), which carries that route's CSRF check.
 * - Sent with the admin pages' policy (`admin-headers.ts`).
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { codeFor, statusFor } from "@yourfriendaaron/capability";
import type { AdminHomeDeps } from "./admin-home.js";
import { ADMIN_SETTINGS_PATH, adminNav } from "./admin-shell.js";
import type { HomePageRefusal } from "./home-page.js";
import { settingsPage, settingsRefusalPage } from "./settings-page.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import { adminPageHelpers, htmlResponse } from "./admin-page.js";

/** Mounted before `mountRest`, beside the other admin pages. */
export function mountSettingsAdmin(app: Hono, deps: AdminHomeDeps): void {
  const nav = adminNav(deps.unservedPages);
  const { capability, meta, logFailure, authenticated, bareAuthFailure, scopeFirst } = adminPageHelpers("settings", "the settings page", deps);

  function refusedPage(c: Context, refusal: HomePageRefusal, status: number, correlationId: string): Response {
    return htmlResponse(c, settingsRefusalPage(refusal, nav), status, correlationId);
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(ADMIN_SETTINGS_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, ADMIN_SETTINGS_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, ADMIN_SETTINGS_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, ["read_audit_feed"], correlationId);
    if (noAccess !== undefined) return noAccess;

    const read = capability("read_audit_feed");
    try {
      await deps.invoke(read, { view: "people", limit: 1 }, auth.ctx, meta(c, correlationId));
    } catch (err) {
      const code = codeFor(err);
      if (code === "forbidden" || code === "invalid_token") {
        deps.logger.internal("admin_page_refused", { page: "settings", stage: "authorize", reason: code, correlation_id: correlationId });
        return code === "forbidden"
          ? refusedPage(c, { kind: "denied" }, 403, correlationId)
          : refusedPage(c, { kind: "signedOut", correlationId }, 401, correlationId);
      }
      logFailure(err, correlationId);
      return refusedPage(c, { kind: "error", correlationId }, statusFor(err), correlationId);
    }
    // The link only where the page is served and the person may open it: they hold the read scope the page's own GET requires. The write scope alone rotates over REST but opens no page, so it shows no link.
    const modelCredentials =
      deps.unservedPages?.has("modelCredentials") !== true && auth.ctx.scopes.includes(KERNEL_SCOPES.MODEL_CREDENTIAL_READ);
    return htmlResponse(c, settingsPage(nav, modelCredentials), 200, correlationId);
  });
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function settingsAdminApp(deps: AdminHomeDeps): Hono {
  const app = new Hono();
  mountSettingsAdmin(app, deps);
  return app;
}

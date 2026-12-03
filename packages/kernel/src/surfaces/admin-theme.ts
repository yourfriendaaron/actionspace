/**
 * The kernel pages' theme choice (`page-theme.ts`), from the header's Theme
 * control on every kernel page and from the settings page: `POST /admin/theme`
 * takes `theme` (System, Light or Dark) and `return`, sets the theme cookie
 * (System clears it) and answers `303` to `return`, a path on the kernel's own
 * origin (`isPageThemeReturn`), never another origin (no open redirect). A
 * plain form POST, so it works with no script on pages React never hydrates.
 *
 * SECURITY:
 * - Authenticated (`SEC-01`) by the kernel's signed session cookie
 *   (`readKernelSession`); without one nothing is set, and the browser goes back to
 *   the page, which starts sign-in.
 * - CSRF (`SEC-17`): same-origin only (`sameOriginRefusal`), checked before
 *   the body and the session; a refusal is `403`.
 * - The cookie holds one of two fixed words and is `HttpOnly`, `Secure` and
 *   `SameSite=Lax`.
 * - A `theme` outside its list, or a `return` that is not a path on this
 *   origin, is `422 invalid_input` naming the field, never the value
 *   (`ERR-04`, `ERR-07`).
 * - Logs fixed reasons and the correlation id only (`SEC-05`).
 */

import type { Context, Hono } from "hono";
import { Forbidden, InvalidInput, problemDetails, securityHeaders } from "@yourfriendaaron/capability";
import type { Logger, ProblemIssue } from "@yourfriendaaron/capability";
import { ADMIN_HOME_PATH } from "./admin-shell.js";
import { kernelSurfaces } from "./config.js";
import { formBodyLimit } from "./form-body.js";
import { PAGE_THEME_COOKIE, PAGE_THEME_PATH, PAGE_THEMES, isPageTheme, isPageThemeReturn } from "./page-theme.js";
import { clearCookie, readKernelSession, setCookie } from "./protocol-shared.js";
import type { ProtocolSurfaceDeps } from "./protocol-shared.js";
import { sameOriginRefusal } from "./same-origin.js";
import { seeOther } from "./admin-page.js";

/** A choice outlives a session: a year, renewed by each choice. */
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export interface AdminThemeDeps {
  protocol: ProtocolSurfaceDeps;
  /** The kernel's own origin, the only one the form may come from. */
  origin: string;
  newCorrelationId: () => string;
  logger: Logger;
}

function problem(c: Context, err: unknown, correlationId: string): Response {
  const body = problemDetails({ err, correlation_id: correlationId, typeBaseUri: kernelSurfaces().errorTypeBaseUri() });
  return c.body(JSON.stringify(body), body.status as 403, {
    ...securityHeaders("consent"),
    "content-type": "application/problem+json",
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  });
}

export function mountAdminTheme(app: Hono, deps: AdminThemeDeps): void {
  const log = deps.logger;
  const refused = (stage: "origin" | "authenticate" | "input", reason: string, correlationId: string): void =>
    log.internal("admin_page_refused", { page: "theme", stage, reason, correlation_id: correlationId });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the theme choice sets a browser cookie, which no capability may (CAP-13); authenticated by the session cookie (SEC-01) and same-origin only (SEC-17)
  app.post(PAGE_THEME_PATH, formBodyLimit, async (c) => {
    const correlationId = deps.newCorrelationId();
    const origin = sameOriginRefusal(c, deps.origin);
    if (origin !== undefined) {
      refused("origin", origin, correlationId);
      return problem(c, new Forbidden("other", "A theme is chosen only on the kernel's own pages."), correlationId);
    }
    const form = await c.req.parseBody();
    const theme = form["theme"];
    const back = form["return"];
    if (await readKernelSession(deps.protocol, c, log, correlationId) === undefined) {
      refused("authenticate", "no_session", correlationId);
      return seeOther(c, isPageThemeReturn(back) ? back : ADMIN_HOME_PATH, correlationId);
    }
    const issues: ProblemIssue[] = [];
    if (!isPageTheme(theme)) issues.push({ path: "theme", code: "invalid_enum", message: `Must be one of ${PAGE_THEMES.join(", ")}.` });
    if (!isPageThemeReturn(back)) issues.push({ path: "return", code: "invalid_format", message: "Must be a path on this kernel." });
    if (!isPageTheme(theme) || !isPageThemeReturn(back)) {
      refused("input", "invalid_input", correlationId);
      return problem(c, new InvalidInput(issues), correlationId);
    }
    if (theme === "system") clearCookie(c, PAGE_THEME_COOKIE);
    else setCookie(c, PAGE_THEME_COOKIE, theme, COOKIE_MAX_AGE_SECONDS);
    return seeOther(c, back, correlationId);
  });
}

/**
 * Single sign-out: ending the kernel's session
 * and, through each registered app's own sign-out, every app's session on this
 * browser, then landing on one signed-out page.
 *
 * The chain (`@yourfriendaaron/kernel/protocol/sign-out`): each registered app reached at
 * `<origin>/auth/sign-out`, each returning to `GET /sign-out?after=<its name>`.
 *
 * - `GET /sign-out`: with a session, the confirm form. Without one, the hop
 *   to the next app after `after`, or the signed-out page when none is left.
 *   The hop follows itself only on an arrival from our own site
 *   (`Sec-Fetch-Site` `same-origin` or `same-site`: the kernel's own POST, or
 *   an app's hop back); any other arrival shows the link alone.
 * - `POST /sign-out`: same-origin only (`sameOriginRefusal`), checked before
 *   anything else. With a session, writes one `kernel.end_session` audit row.
 *   Clears the session cookie and every flow cookie a sign-in leaves behind, so
 *   no flow outlives the session; then `303` to `GET /sign-out`, so the chain
 *   starts at its first app whatever app the person began in (an app already
 *   signed out hands straight back). Never a cross-origin redirect: the form's
 *   `form-action 'self'` covers its redirects, so the cross-origin hop is the
 *   GET page's.
 *
 * SECURITY:
 * - Authenticated by the session cookie it ends, like an app's own sign-out route;
 *   without one there is nothing to end and the pages convey nothing.
 * - Every redirect target is a fixed kernel path or a registered app origin,
 *   never a request value (no open redirect).
 * - A failed audit write still signs the person out, and is logged by code.
 * - Logs fixed reasons, codes and the correlation id only (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { codeFor, errorLogFields, isErrorCode, securityHeaders } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { afterOf, nextInChain, signOutChain } from "../protocol/sign-out.js";
import { appLabel } from "./admin-labels.js";
import { flowCookieName, heldFlowCookies } from "./protocol-shared.js";
import { clearCookie, readKernelSession, sessionCookieName } from "./protocol-surface.js";
import type { ProtocolSurfaceDeps } from "./protocol-surface.js";
import { SIGN_OUT_PATH, signOutPage } from "./sign-out-page.js";
import type { SignOutApp, SignOutPageInput } from "./sign-out-page.js";
import { sameOriginRefusal } from "./same-origin.js";

/** Each app's own sign-out, at its origin: the web-session kit's `GET /auth/sign-out`, which ends the app's session and returns here. */
export const APP_SIGN_OUT_PATH = "/auth/sign-out";

export interface SignOutDeps {
  protocol: ProtocolSurfaceDeps;
  /** The kernel's own origin, the only one a sign-out form may come from. */
  origin: string;
  newCorrelationId: () => string;
  logger: Logger;
}

/** The chain's apps, with the words the pages name them by. */
async function chainApps(deps: SignOutDeps): Promise<SignOutApp[]> {
  return (await signOutChain(deps.protocol.authorize.clients)).map((app) => ({ ...app, label: appLabel(app.name) }));
}

function page(c: Context, input: SignOutPageInput, status: 200 | 403, correlationId: string): Response {
  return c.html(signOutPage(input), status, {
    ...securityHeaders("consent"),
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  });
}

export function mountSignOut(app: Hono, deps: SignOutDeps): void {
  const log = deps.logger;

  async function landing(c: Context, after: string | undefined, correlationId: string): Promise<Response> {
    const apps = await chainApps(deps);
    const next = nextInChain(apps, after);
    if (next !== undefined) {
      const site = c.req.header("sec-fetch-site");
      const refresh = site === "same-origin" || site === "same-site";
      return page(c, { kind: "continuing", next, href: `${next.origin}${APP_SIGN_OUT_PATH}`, refresh }, 200, correlationId);
    }
    return page(c, { kind: "signedOut", apps }, 200, correlationId);
  }

  async function confirm(
    c: Context,
    after: string | undefined,
    correlationId: string,
    refused: boolean,
  ): Promise<Response> {
    const from = after === undefined ? undefined : (await chainApps(deps)).find((one) => one.name === after);
    return page(
      c,
      { kind: "confirm", from, refused },
      refused ? 403 : 200,
      correlationId,
    );
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the sign-out confirmation page: it reads the session cookie and renders, invoking no capability; no Non-capability paths row names it
  app.get(SIGN_OUT_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const after = afterOf(c.req.query("after"));
    const session = await readKernelSession(deps.protocol, c, log, correlationId);
    if (session !== undefined) return confirm(c, after, correlationId, false);
    return landing(c, after, correlationId);
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's sign-out, which ends the session server-side as SEC-22 requires and invokes no capability; no Non-capability paths row names it
  app.post(SIGN_OUT_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const refusal = sameOriginRefusal(c, deps.origin);
    if (refusal !== undefined) {
      log.internal("admin_page_refused", { page: "sign_out", stage: "origin", reason: refusal, correlation_id: correlationId });
      return confirm(c, undefined, correlationId, true);
    }
    // The session read now asks the person's cut-off of the database; a failed
    // read still signs the person out, as the cookies are cleared below.
    let session: Awaited<ReturnType<typeof readKernelSession>>;
    try {
      session = await readKernelSession(deps.protocol, c, log, correlationId);
    } catch (err) {
      const code = codeFor(err);
      log.internal("admin_page_failed", {
        page: "sign_out",
        stage: "session",
        code: isErrorCode(code) ? code : "internal_error",
        correlation_id: correlationId,
        ...errorLogFields(err),
      });
    }
    if (session !== undefined) {
      try {
        await deps.protocol.onSessionEnded?.(session.subject, correlationId);
      } catch (err) {
        // The person is still signed out; the missing row is the alert (`OBS-07`).
        const code = codeFor(err);
        log.internal("admin_page_failed", {
          page: "sign_out",
          stage: "audit",
          code: isErrorCode(code) ? code : "internal_error",
          correlation_id: correlationId,
          ...errorLogFields(err),
        });
      }
    }
    clearCookie(c, sessionCookieName());
    for (const name of new Set([flowCookieName(), ...heldFlowCookies(c)])) clearCookie(c, name);
    c.header("cache-control", "private, no-store");
    c.header("x-correlation-id", correlationId);
    for (const [name, value] of Object.entries(securityHeaders("consent"))) c.header(name, value);
    return c.redirect(SIGN_OUT_PATH, 303);
  });
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function signOutApp(deps: SignOutDeps): Hono {
  const app = new Hono();
  mountSignOut(app, deps);
  return app;
}

/**
 * What every kernel admin page builds the same way, its name aside: the
 * capability lookup, the call metadata, the refusal and failure lines, the
 * session read and the answers it sends. Each page keeps its own fields,
 * notices and any refusal event of its own.
 *
 * - The refusal line is `admin_page_refused` with the page's name, a fixed
 *   stage and reason and the correlation id; a failure line is `surface_error`
 *   for a 5xx only, with the error's code and redacted fields (`SEC-05`,
 *   `OBS-05a`).
 * - A page answers with the admin pages' policy (`admin-headers.ts`), or the
 *   policy it names, and never caches.
 * - Post/redirect/get sends the `consent` profile with the `303`: the browser
 *   re-reads the page; nothing is shown optimistically.
 * - Nothing of the admin pages is shown before the person is proven to hold
 *   the scopes the route acts with: `scopeFirst` runs right after the session
 *   read, before the route reads its form, and every answer before it is a
 *   bare page (`admin-refusal-page.tsx`). Every answer in the admin shell
 *   needs the page's read, so a change names it beside its own capability. A
 *   session without one of those scopes is still refused by the pipeline, which audits the refusal (`AUTHZ` "The
 *   procedure", step 1); the page then answers "You do not have access" and
 *   Sign out, `403`.
 */

import type { Context } from "hono";
import { InternalError, InvalidToken, codeFor, errorLogFields, securityHeaders, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext, Invoke, Logger, RegisteredCapability, Registry } from "@yourfriendaaron/capability";
import { clientIp } from "@yourfriendaaron/capability/rest";
import { adminPageHeaders } from "./admin-headers.js";
import { adminRefusalPage } from "./admin-refusal-page.js";
import type { AdminRefusal } from "./admin-refusal-page.js";

/** What the shared helpers read from a page's deps. */
export interface AdminPageDeps {
  registry: Pick<Registry, "get">;
  invoke: Invoke;
  /** The session cookie's person as a verified context; throws `InvalidToken` when signed out. */
  authenticate: (c: Context, correlationId: string) => Promise<AuthzContext>;
  newRequestId: () => string;
  /** The proxies in front of the kernel, read as REST reads them (`clientIp`); 0, so no forwarded address, when absent. */
  trustedProxyHops?: number | undefined;
  logger: Logger;
}

export interface AdminPageHelpers {
  /** Resolved per request, so a registry without a capability fails that request, not the mount. */
  capability(name: string): RegisteredCapability;
  /**
   * One call's metadata: the request's correlation id, a fresh request id, the
   * `ui` surface, and the client address and user agent as REST takes them.
   * Both are caller-written; the invocation record fits them to `AUD-06`'s
   * bounds (`AUD-10`).
   */
  meta(c: Context, correlationId: string): { correlation_id: string; request_id: string; surface: "ui"; ip?: string; user_agent?: string };
  /** One `admin_page_refused` line for this page. */
  refused(stage: string, reason: string, correlationId: string): void;
  /** A 5xx the page answered: one `surface_error` naming the answered status. */
  logFailure(err: unknown, correlationId: string): void;
  /** The verified context, `signedOut` for no usable session, or the failure to render. */
  authenticated(c: Context, correlationId: string): Promise<{ ctx: AuthzContext } | { signedOut: true } | { err: unknown }>;
  /** A bare answer that shows nothing of the admin pages, under the admin pages' policy unless `policy` names another. */
  bare(c: Context, refusal: AdminRefusal, status: number, correlationId: string, policy?: Record<string, string>): Response;
  /**
   * The bare answer for a failed session read: signed out (`401`, with a link
   * to `signInPath`, which starts sign-in) or the failure's own status.
   */
  bareAuthFailure(c: Context, auth: { signedOut: true } | { err: unknown }, signInPath: string, correlationId: string, policy?: Record<string, string>): Response;
  /**
   * `undefined` when `ctx` holds the scope each named capability requires: a
   * route names its page's read, which every answer in the admin shell needs,
   * and a change names its own capability too. Otherwise the first capability
   * whose scope is missing is invoked anyway, so the pipeline refuses and
   * audits the call before the route reads its form, and the answer is the
   * bare "You do not have access" page, `403`.
   */
  scopeFirst(c: Context, ctx: AuthzContext, names: readonly string[], correlationId: string, policy?: Record<string, string>): Promise<Response | undefined>;
}

/** `page` names the page in its log lines; `label` names it in a missing capability's error. */
export function adminPageHelpers(page: string, label: string, deps: AdminPageDeps): AdminPageHelpers {
  function logFailure(err: unknown, correlationId: string): void {
    if (statusFor(err) < 500) return;
    deps.logger.internal("surface_error", {
      surface: "ui",
      correlation_id: correlationId,
      status: statusFor(err),
      error_code: codeFor(err),
      ...errorLogFields(err),
    });
  }

  function refused(stage: string, reason: string, correlationId: string): void {
    deps.logger.internal("admin_page_refused", { page, stage, reason, correlation_id: correlationId });
  }

  function capability(name: string): RegisteredCapability {
    const found = deps.registry.get(name);
    if (found === undefined) throw new InternalError(`${label} needs ${name} in the registry`);
    return found;
  }

  function meta(c: Context, correlationId: string) {
    const ip = clientIp(c.req.header("x-forwarded-for"), undefined, deps.trustedProxyHops ?? 0);
    const userAgent = c.req.header("user-agent");
    return {
      correlation_id: correlationId,
      request_id: deps.newRequestId(),
      surface: "ui" as const,
      ...(ip === undefined ? {} : { ip }),
      ...(userAgent === undefined ? {} : { user_agent: userAgent }),
    };
  }

  function bare(c: Context, refusal: AdminRefusal, status: number, correlationId: string, policy?: Record<string, string>): Response {
    return htmlResponse(c, adminRefusalPage(refusal), status, correlationId, policy);
  }

  return {
    capability,
    bare,
    bareAuthFailure(c, auth, signInPath, correlationId, policy) {
      return "signedOut" in auth
        ? bare(c, { kind: "signedOut", signInHref: signInPath }, 401, correlationId, policy)
        : bare(c, { kind: "error", correlationId }, statusFor(auth.err), correlationId, policy);
    },
    async scopeFirst(c, ctx, names, correlationId, policy) {
      let found: RegisteredCapability | undefined;
      try {
        found = names.map(capability).find((one) => {
          const scope = one.required_scope;
          return scope !== null && scope !== undefined && !ctx.scopes.includes(scope);
        });
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs the missing capability as surface_error before the bare error answer
      } catch (err) {
        logFailure(err, correlationId);
        return bare(c, { kind: "error", correlationId }, statusFor(err), correlationId, policy);
      }
      if (found === undefined) return undefined;
      try {
        await deps.invoke(found, {}, ctx, meta(c, correlationId));
      } catch (err) {
        if (codeFor(err) !== "forbidden") logFailure(err, correlationId);
      }
      refused("authorize", "missing_scope", correlationId);
      return bare(c, { kind: "noAccess" }, 403, correlationId, policy);
    },
    meta,
    refused,
    logFailure,
    async authenticated(c, correlationId) {
      try {
        return { ctx: await deps.authenticate(c, correlationId) };
      } catch (err) {
        if (err instanceof InvalidToken) {
          deps.logger.internal("admin_page_refused", { page, stage: "authenticate", reason: "no_session", correlation_id: correlationId });
          return { signedOut: true };
        }
        logFailure(err, correlationId);
        return { err };
      }
    },
  };
}

/** A page's HTML under `policy`, the admin pages' unless it names another. */
export function htmlResponse(c: Context, html: string, status: number, correlationId: string, policy: Record<string, string> = adminPageHeaders()): Response {
  return c.body(html, status as 200, {
    ...policy,
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  });
}

/** A route's JSON body under the `json` profile. */
export function jsonResponse(c: Context, body: unknown, status: number, correlationId: string, type = "application/json"): Response {
  return c.body(JSON.stringify(body), status as 200, {
    ...securityHeaders("json"),
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  });
}

/** Post/redirect/get to `location`: the page re-reads; nothing is shown optimistically. */
export function seeOther(c: Context, location: string, correlationId: string): Response {
  c.header("cache-control", "private, no-store");
  c.header("x-correlation-id", correlationId);
  for (const [name, value] of Object.entries(securityHeaders("consent"))) c.header(name, value);
  return c.redirect(location, 303);
}

/**
 * The invite form's people directory routes, beside Authorization's
 * (`authorization-admin.ts`):
 *
 * - `GET DIRECTORY_SEARCH_PATH?q=`: the people the directory matches, as
 *   JSON, through `search_people_directory` and the one pipeline, which
 *   decides scope, rate limit and audit (`CAP-01`).
 * - `GET DIRECTORY_SCRIPT_PATH`: the form's script (`people-directory-script.ts`).
 *
 * SECURITY:
 * - Authenticated on both by the kernel's signed session cookie only
 *   (`SEC-01`). The search answers only the admin pages themselves
 *   (`Sec-Fetch-Site: same-origin`, or `Origin` exactly the kernel's), before
 *   authentication and before any capability, so another site never causes
 *   the audited read.
 * - A session without the invite's scope gets `404`, as a kernel with no
 *   directory does: whether one is configured is not theirs to learn
 *   (`AUTHZ-04`). The pipeline still audits the refusal as `missing_scope`.
 * - The query is never logged; a failed directory is the capability's one
 *   `connector_call_failed` line (`OBS-05f`) and answers `degraded`, never
 *   `5xx`. Logs carry fixed reasons, codes and the correlation id (`SEC-05`).
 */

import type { Context, Hono } from "hono";
import { InternalError, InvalidToken, NotFound, codeFor, problemDetails, securityHeaders, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { DIRECTORY_SCRIPT_PATH, DIRECTORY_SEARCH_PATH } from "./authorization-page.js";
import { PEOPLE_DIRECTORY_SCRIPT } from "./people-directory-script.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminPageHelpers, jsonResponse } from "./admin-page.js";

/** The longest query read; the capability refuses one past 100 characters. */
const MAX_QUERY = 200;

/** Mounted by `mountAuthorizationAdmin`, so the routes sit beside the page they serve. */
export function mountPeopleDirectory(app: Hono, deps: AdminHomeDeps): void {
  const problem = (c: Context, err: unknown, correlationId: string): Response =>
    jsonResponse(c, problemDetails({ err, correlation_id: correlationId, typeBaseUri: deps.typeBaseUri }), statusFor(err), correlationId, "application/problem+json");

  const { meta, refused, logFailure } = adminPageHelpers("people_directory", "the people directory route", deps);

  async function authenticate(c: Context, stage: string, correlationId: string): Promise<{ ctx: AuthzContext } | { err: unknown }> {
    try {
      return { ctx: await deps.authenticate(c, correlationId) };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a missing session is logged as admin_page_refused, a 5xx as surface_error by logFailure; the caller answers the problem document
    } catch (err) {
      if (err instanceof InvalidToken) refused(stage, "no_session", correlationId);
      else logFailure(err, correlationId);
      return { err };
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page's read, which reaches search_people_directory through invoke and the one pipeline (CAP-13a)
  app.get(DIRECTORY_SEARCH_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const refusal = sameOriginRefusal(c, deps.origin);
    if (refusal !== undefined) {
      refused("search", refusal, correlationId);
      return problem(c, new NotFound("kernel.people_directory"), correlationId);
    }
    const auth = await authenticate(c, "search", correlationId);
    if ("err" in auth) return problem(c, auth.err, correlationId);
    const q = c.req.query("q") ?? "";
    const capability = deps.registry.get("search_people_directory");
    try {
      if (capability === undefined) throw new InternalError("the people directory route needs search_people_directory in the registry");
      const found = await deps.invoke(capability, { q: q.slice(0, MAX_QUERY) }, auth.ctx, meta(c, correlationId));
      return jsonResponse(c, found, 200, correlationId);
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, answered as its problem document
    } catch (err) {
      logFailure(err, correlationId);
      // A session that may not invite learns nothing of the directory (`AUTHZ-04`).
      return problem(c, codeFor(err) === "forbidden" ? new NotFound("kernel.people_directory") : err, correlationId);
    }
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- serves one static script, the invite form's people directory script; it invokes no capability and reads no request value but the session
  app.get(DIRECTORY_SCRIPT_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticate(c, "script", correlationId);
    if ("err" in auth) return problem(c, auth.err, correlationId);
    return c.body(PEOPLE_DIRECTORY_SCRIPT, 200, {
      ...securityHeaders("json"),
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "private, no-store",
      "x-correlation-id": correlationId,
    });
  });
}

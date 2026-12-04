// SECURITY: the form POST that carries a live model provider credential; a value echoed, logged or kept here is a stolen key, `contracts/security.md` `SEC-05`.
/**
 * The model credentials page's routes: one GET that renders each credential,
 * its rotation and each app's last read, and one form POST that rotates one.
 * A projection of the capability registry on the `ui` surface: the listing is
 * `list_model_credentials` and a rotation is `rotate_model_credential`, both
 * through the one pipeline, which decides scope, audit and refusal (`CAP-01`,
 * `DSN-10`).
 *
 * - A rotation needs the form's confirmation box ticked; without it nothing is
 *   invoked and the page says so (`confirmed_by: "app"`).
 * - The pasted value goes to the capability and nowhere else: no answer, a
 *   refusal's included, and no log line holds it. The capability is
 *   `restricted`, so the pipeline keeps it out of the audit row (`SEC-05`).
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, through the spend page's `authenticate`; the `Authorization`
 *   header is never read here, so a bearer token is no fallback.
 * - A person without the admin grant mints a token with neither of the page's
 *   scopes; the pipeline refuses the listing, or the rotation, before the form
 *   is read, and the answer is the bare "You do not have access" page (`403`,
 *   `admin-page.ts` `scopeFirst`).
 * - CSRF (`SEC-17`): the POST must come from the page (`sameOriginRefusal`),
 *   and anything else is refused before authentication and before any
 *   capability.
 * - After a rotation the browser is sent to this page's fixed path, never a
 *   value from the request.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { RateLimited, codeFor, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import {
  MODEL_CREDENTIALS_PAGE_ACTIONS,
  MODEL_CREDENTIALS_PAGE_OUTCOMES,
  MODEL_CREDENTIALS_PAGE_PATH,
  MODEL_CREDENTIAL_CONFIRMED,
  MODEL_CREDENTIAL_FIELDS,
  modelCredentialsPage,
} from "./model-credentials-page.js";
import type {
  ModelCredentialsPageInput,
  ModelCredentialsPageNotice,
  ModelCredentialsPageOutcome,
  ModelCredentialsView,
} from "./model-credentials-page.js";
import { adminNav } from "./admin-shell.js";
import { formBodyLimit } from "./form-body.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

/** The admin pages' dependencies. */
export type ModelCredentialsAdminDeps = AdminHomeDeps;

/** The page's read: every answer in the admin shell, a rotation's included, needs its scope. */
const PAGE_READ = "list_model_credentials";
const ROTATE = "rotate_model_credential";

/** A name is at most 64; a value is cut by the capability's own bound, so a longer one is refused there, never trimmed here. */
const MAX_NAME = 64;

function isOutcome(value: string | undefined): value is ModelCredentialsPageOutcome {
  return value !== undefined && (MODEL_CREDENTIALS_PAGE_OUTCOMES as readonly string[]).includes(value);
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`). */
function noticeFor(err: unknown): ModelCredentialsPageNotice {
  switch (codeFor(err)) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "not_found":
      return { kind: "unknownCredential" };
    case "bad_request":
    case "invalid_input":
      return { kind: "badValue" };
    case "service_unavailable":
      return { kind: "unwritten" };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error" };
  }
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountModelCredentialsAdmin(app: Hono, deps: ModelCredentialsAdminDeps): void {
  const { capability, meta, refused, logFailure, authenticated, bare, bareAuthFailure, scopeFirst } = adminPageHelpers(
    "model_credentials",
    "the model credentials page",
    deps,
  );

  function respond(c: Context, input: Omit<ModelCredentialsPageInput, "correlationId">, status: number, correlationId: string): Response {
    return htmlResponse(c, modelCredentialsPage({ ...input, correlationId }, adminNav(deps.unservedPages)), status, correlationId);
  }

  async function load(c: Context, ctx: AuthzContext, correlationId: string): Promise<{ listing: ModelCredentialsView } | { err: unknown }> {
    try {
      return { listing: (await deps.invoke(capability(PAGE_READ), {}, ctx, meta(c, correlationId))) as ModelCredentialsView };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
    } catch (err) {
      logFailure(err, correlationId);
      return { err };
    }
  }

  /** A refusal over the list as it now stands; never the posted value. */
  async function refusedOver(c: Context, ctx: AuthzContext, notice: ModelCredentialsPageNotice, status: number, correlationId: string) {
    const reloaded = await load(c, ctx, correlationId);
    return respond(c, { notice, ...("err" in reloaded ? {} : { listing: reloaded.listing }) }, status, correlationId);
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(MODEL_CREDENTIALS_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, MODEL_CREDENTIALS_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, MODEL_CREDENTIALS_PAGE_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, [PAGE_READ], correlationId);
    if (noAccess !== undefined) return noAccess;
    const loaded = await load(c, auth.ctx, correlationId);
    if ("err" in loaded) return respond(c, { notice: noticeFor(loaded.err) }, statusFor(loaded.err), correlationId);
    const done = c.req.query("done");
    return respond(c, { listing: loaded.listing, ...(isOutcome(done) ? { notice: { kind: "done", outcome: done } } : {}) }, 200, correlationId);
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.post(MODEL_CREDENTIALS_PAGE_ACTIONS.rotate, formBodyLimit, async (c) => {
    const correlationId = deps.newCorrelationId();
    // Before authentication and before any capability: a cross-site form never reaches the pipeline.
    const refusal = sameOriginRefusal(c, deps.origin);
    if (refusal !== undefined) {
      refused("origin", refusal, correlationId);
      return bare(c, { kind: "crossOrigin" }, 403, correlationId);
    }
    const auth = await authenticated(c, correlationId);
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, MODEL_CREDENTIALS_PAGE_PATH, correlationId);
    const ctx = auth.ctx;
    const noAccess = await scopeFirst(c, ctx, [PAGE_READ, ROTATE], correlationId);
    if (noAccess !== undefined) return noAccess;
    // A body the parser refuses is an incomplete form, answered as one.
    const form = await c.req.parseBody().catch(() => undefined);
    const text = (name: string): string => {
      const value = form?.[name];
      return typeof value === "string" ? value : "";
    };
    const name = text(MODEL_CREDENTIAL_FIELDS.name).trim();
    if (form === undefined || name === "" || name.length > MAX_NAME) {
      return refusedOver(c, ctx, { kind: "unknownCredential" }, 400, correlationId);
    }
    if (text(MODEL_CREDENTIAL_FIELDS.confirm) !== MODEL_CREDENTIAL_CONFIRMED) {
      refused("confirm", "not_confirmed", correlationId);
      return refusedOver(c, ctx, { kind: "notConfirmed" }, 400, correlationId);
    }
    try {
      await deps.invoke(capability(ROTATE), { name, value: text(MODEL_CREDENTIAL_FIELDS.value) }, ctx, meta(c, correlationId));
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
    } catch (err) {
      logFailure(err, correlationId);
      return refusedOver(c, ctx, noticeFor(err), statusFor(err), correlationId);
    }
    // Post/redirect/get to a fixed path: the page re-reads the list; nothing is shown optimistically.
    return seeOther(c, `${MODEL_CREDENTIALS_PAGE_PATH}?done=rotate`, correlationId);
  });
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function modelCredentialsAdminApp(deps: ModelCredentialsAdminDeps): Hono {
  const app = new Hono();
  mountModelCredentialsAdmin(app, deps);
  return app;
}

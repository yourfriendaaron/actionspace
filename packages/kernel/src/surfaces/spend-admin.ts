/**
 * The kernel spend page's routes: one GET that
 * renders usage and limits together and three form POSTs, one per policy write.
 * A projection of the capability registry on the `ui` surface: every read and
 * write is `invoke` through the one pipeline, which decides scope, audit and
 * refusal (`CAP-01`, `DSN-10`); nothing here computes a limit.
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only; the `Authorization` header is never read here, so a bearer
 *   token is no fallback for the page. `authenticate` turns the session into a
 *   kernel token checked by the one verifier (`SEC-02`).
 * - A person without the admin grant learns nothing of the page: the pipeline
 *   refuses the route's read, or its change, before the form is read, and the
 *   answer is the bare "You do not have access" page (`403`, `admin-page.ts`
 *   `scopeFirst`).
 * - CSRF (`SEC-17`): the session cookie is `SameSite=Lax` because the identity
 *   provider's redirect needs it, so every POST must prove it came from the
 *   page: `Sec-Fetch-Site: same-origin`, or `Origin` exactly the kernel's
 *   (`sameOriginRefusal`). Anything else is refused before authentication and
 *   before any capability runs.
 * - The page makes no provider call; it reads and writes the kernel's own data.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { InvalidToken, RateLimited, codeFor, problemDetails, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext, Invoke, Logger, Registry } from "@yourfriendaaron/capability";
import { SPEND_PAGE_ACTIONS, SPEND_PAGE_PATH, spendPage } from "./spend-page.js";
import { adminNav } from "./admin-shell.js";
import type { AdminNavItem, AdminPage } from "./admin-shell.js";
import { logSessionRefused, readKernelSession } from "./protocol-surface.js";
import { formBodyLimit } from "./form-body.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { ProtocolSurfaceDeps } from "./protocol-surface.js";
import { PageSessionUnknownUser, mintPageToken } from "../protocol/page-token.js";
import { ADMIN_PAGE_SCOPES } from "./admin-scopes.js";
import type {
  SpendPageAction,
  SpendPageInput,
  SpendPageNotice,
  SpendPolicyView,
  SpendUsageView,
} from "./spend-page.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

export interface SpendAdminDeps {
  registry: Registry;
  invoke: Invoke;
  /** The session cookie's person as a verified context; throws `InvalidToken` when signed out. */
  authenticate: (c: Context, correlationId: string) => Promise<AuthzContext>;
  /** Start sign-in returning to the page; `undefined` when no provider is configured. */
  signIn?: (c: Context, returnTo: typeof SPEND_PAGE_PATH) => Response | undefined;
  /** The kernel's own origin (scheme, host, port); a state change from any other is refused. */
  origin: string;
  /** The current UTC day, `YYYY-MM-DD`; the page's default window. */
  today: () => string;
  typeBaseUri: string;
  newCorrelationId: () => string;
  newRequestId: () => string;
  /** The proxies in front of the kernel; an act's audit row takes the client address from `X-Forwarded-For` through them. */
  trustedProxyHops?: number | undefined;
  logger: Logger;
  /** The optional admin pages this kernel does not serve; they leave the navigation. None when absent. */
  unservedPages?: ReadonlySet<AdminPage> | undefined;
}

const DAY = z.iso.date();

/** The write each form POST invokes. */
const WRITE_CAPABILITY: Readonly<Record<SpendPageAction, string>> = {
  default: "set_spend_policy_default",
  override: "set_spend_policy_override",
  clear: "clear_spend_policy_override",
};

/** The form fields each write forwards to its capability; no other body field is passed on. */
const WRITE_FIELDS: Readonly<Record<SpendPageAction, readonly string[]>> = {
  default: ["bucket", "amount"],
  override: ["subject", "bucket", "amount"],
  clear: ["subject", "bucket"],
};

const ACTIONS = Object.keys(SPEND_PAGE_ACTIONS) as SpendPageAction[];

function isAction(value: string | undefined): value is SpendPageAction {
  return value !== undefined && (ACTIONS as string[]).includes(value);
}

function dayOf(raw: string | undefined, deps: SpendAdminDeps): string {
  return raw !== undefined && DAY.safeParse(raw).success ? raw : deps.today();
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`). */
function noticeFor(err: unknown, correlationId: string, typeBaseUri: string): SpendPageNotice {
  const code = codeFor(err);
  const problem = problemDetails({ err, correlation_id: correlationId, typeBaseUri });
  switch (code) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "forbidden":
      return { kind: "denied" };
    case "conflict":
      return { kind: "stale", correlationId };
    case "bad_request":
    case "invalid_input":
      return {
        kind: "invalid",
        detail: problem.detail,
        // Only a refusal of the amount field earns the amount guidance.
        aboutAmount: (problem.errors ?? []).some((issue) => /(^|[./])amount$/.test(issue.path)),
        correlationId,
      };
    case "not_found":
      return { kind: "unknownPerson", correlationId };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error", correlationId };
  }
}

function respondWith(
  nav: readonly AdminNavItem[],
  c: Context,
  input: Omit<SpendPageInput, "correlationId">,
  status: number,
  correlationId: string,
): Response {
  return htmlResponse(c, spendPage({ ...input, correlationId }, nav), status, correlationId);
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountSpendAdmin(app: Hono, deps: SpendAdminDeps): void {
  const nav = adminNav(deps.unservedPages);
  const respond = (c: Context, input: Omit<SpendPageInput, "correlationId">, status: number, correlationId: string) =>
    respondWith(nav, c, input, status, correlationId);
  const { capability, meta, logFailure, authenticated, bare, bareAuthFailure, scopeFirst } = adminPageHelpers("spend", "the spend page", deps);

  /** Both reads; a refusal or failure becomes the page's state, never a partial page. */
  async function load(
    c: Context,
    ctx: AuthzContext,
    day: string,
    correlationId: string,
  ): Promise<{ policy: SpendPolicyView; usage: SpendUsageView } | { err: unknown }> {
    try {
      const policy = (await deps.invoke(
        capability("read_spend_policy"),
        {},
        ctx,
        meta(c, correlationId),
      )) as SpendPolicyView;
      const usage = (await deps.invoke(
        capability("read_budget_spend"),
        { from_day: day, to_day: day, currency: "USD" },
        ctx,
        meta(c, correlationId),
      )) as SpendUsageView;
      return { policy, usage };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- the caller logs a 5xx as surface_error and renders the refusal; the pipeline audited it
    } catch (err) {
      return { err };
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(SPEND_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const day = dayOf(c.req.query("day"), deps);
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, SPEND_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, SPEND_PAGE_PATH, correlationId);
    const ctx = auth.ctx;
    const noAccess = await scopeFirst(c, ctx, ["read_spend_policy"], correlationId);
    if (noAccess !== undefined) return noAccess;
    const loaded = await load(c, ctx, day, correlationId);
    if ("err" in loaded) {
      logFailure(loaded.err, correlationId);
      return respond(
        c,
        { day, notice: noticeFor(loaded.err, correlationId, deps.typeBaseUri) },
        statusFor(loaded.err),
        correlationId,
      );
    }
    const saved = c.req.query("saved");
    return respond(
      c,
      { day, ...loaded, ...(isAction(saved) ? { notice: { kind: "saved", action: saved } } : {}) },
      200,
      correlationId,
    );
  });

  for (const action of ACTIONS) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
    app.post(SPEND_PAGE_ACTIONS[action], formBodyLimit, async (c) => {
      const correlationId = deps.newCorrelationId();
      // Before authentication and before any capability: a cross-site form never reaches the pipeline.
      const refusal = sameOriginRefusal(c, deps.origin);
      if (refusal !== undefined) {
        deps.logger.internal("admin_page_refused", { page: "spend", stage: "origin", reason: refusal, correlation_id: correlationId });
        return bare(c, { kind: "crossOrigin" }, 403, correlationId);
      }
      const auth = await authenticated(c, correlationId);
      if (!("ctx" in auth)) return bareAuthFailure(c, auth, SPEND_PAGE_PATH, correlationId);
      const ctx = auth.ctx;
      const noAccess = await scopeFirst(c, ctx, ["read_spend_policy", WRITE_CAPABILITY[action]], correlationId);
      if (noAccess !== undefined) return noAccess;
      // A body the parser refuses is an incomplete form, answered as one.
      const form = await c.req.parseBody().catch(() => undefined);
      if (form === undefined) {
        return respond(c, { day: deps.today(), notice: { kind: "incomplete" } }, 400, correlationId);
      }
      const field = (name: string): string | undefined => {
        const value = form[name];
        return typeof value === "string" ? value : undefined;
      };
      const day = dayOf(field("day"), deps);

      const input: Record<string, unknown> = {};
      for (const name of WRITE_FIELDS[action]) {
        const value = field(name);
        if (value !== undefined) input[name] = value.trim();
      }
      // Every form the page renders carries the revision it was read at; a write
      // without one could overwrite a change this reader never saw.
      const revision = field("expected_revision");
      if (revision === undefined || !/^\d{1,15}$/.test(revision)) {
        return respond(c, { day, notice: { kind: "incomplete" } }, 400, correlationId);
      }
      input["expected_revision"] = Number(revision);

      try {
        await deps.invoke(capability(WRITE_CAPABILITY[action]), input, ctx, meta(c, correlationId));
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
      } catch (err) {
        logFailure(err, correlationId);
        const notice = noticeFor(err, correlationId, deps.typeBaseUri);
        const reloaded = await load(c, ctx, day, correlationId);
        return respond(
          c,
          { day, notice, ...("err" in reloaded ? {} : reloaded) },
          statusFor(err),
          correlationId,
        );
      }
      // Post/redirect/get: the page re-reads the persisted policy; nothing is shown optimistically.
      const target = new URL(SPEND_PAGE_PATH, deps.origin);
      target.searchParams.set("day", day);
      target.searchParams.set("saved", action);
      return seeOther(c, `${target.pathname}${target.search}`, correlationId);
    });
  }
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function spendAdminApp(deps: SpendAdminDeps): Hono {
  const app = new Hono();
  mountSpendAdmin(app, deps);
  return app;
}

/**
 * The page's `authenticate`: the signed session cookie's subject, minted into
 * a sixty-second kernel token carrying only the page's scopes the person's
 * live grant allows, then the one verifier (`SEC-02`). No session, or a
 * subject the kernel no longer holds, is `InvalidToken`.
 */
export function createSessionAuthenticate(deps: {
  protocol: ProtocolSurfaceDeps;
  audience: string;
  verifyToken: (token: string) => Promise<AuthzContext>;
  logger: Logger;
}): (c: Context, correlationId: string) => Promise<AuthzContext> {
  return async (c, correlationId) => {
    const session = await readKernelSession(deps.protocol, c, deps.logger, correlationId);
    if (session === undefined) throw new InvalidToken();
    let token: string;
    try {
      token = await mintPageToken(deps.protocol.token, {
        subject: session.subject,
        sessionIssuedAt: session.issuedAt,
        audience: deps.audience,
        requested: ADMIN_PAGE_SCOPES,
      });
    } catch (err) {
      if (err instanceof PageSessionUnknownUser) {
        const refused = InvalidToken.signIn("session_invalid", "session_unknown");
        logSessionRefused(c, deps.logger, correlationId, refused);
        throw refused;
      }
      throw err;
    }
    try {
      return await deps.verifyToken(token);
    } catch (err) {
      if (err instanceof InvalidToken) logSessionRefused(c, deps.logger, correlationId, err);
      throw err;
    }
  };
}

/**
 * The kill switch page's routes: one GET that renders the freezes in force,
 * the freeze control and the agent clients, and one form POST per change. A
 * projection of the capability registry on the `ui` surface: the listing is
 * `list_frozen_capabilities`, a freeze is `freeze_capability` and a release
 * is `unfreeze_capability`; the agent clients are `list_service_principals`'s
 * registered agent clients, every one suspended at once by
 * `suspend_agent_clients`, one by `suspend_service_principal`, and one
 * resumed by `resume_service_principal` (`IDN-11`); the signing keys are
 * `list_signing_keys`, rotated by `rotate_signing_key` with the key id the
 * form was read at. All `invoke` through the one pipeline, which decides scope,
 * audit and refusal (`CAP-01`, `DSN-10`).
 *
 * - A release forwards the capability and the `frozen_at` its form was read
 *   at, and `unfreeze_capability` refuses a freeze thrown at any other
 *   instant (`409`); nothing here compares them.
 * - A refused freeze of a name no app registers is `404` and of one of the
 *   switch's own capabilities `409`; a refused release of a freeze no longer
 *   in force is `404`. Each reads as the page's state over the list as it now
 *   stands (`DSN-09`).
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, through the spend page's `authenticate`; the `Authorization`
 *   header is never read here, so a bearer token is no fallback.
 * - A person without the admin grant mints a token with none of the page's
 *   scopes; the pipeline refuses the listing, or the change, before the form
 *   is read, and the answer is the bare "You do not have access" page
 *   (`403`, `admin-page.ts` `scopeFirst`).
 * - CSRF (`SEC-17`): every POST must come from the page — `Sec-Fetch-Site:
 *   same-origin`, or `Origin` exactly the kernel's (`sameOriginRefusal`) — and
 *   anything else is refused before authentication and before any capability.
 * - After a change the browser is sent to this page's fixed path, never a
 *   value from the request.
 * - The page makes no provider call; it reads and writes the kernel's own data.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { RateLimited, codeFor, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_OUTCOMES, FREEZE_PAGE_PATH, ROTATE_CONFIRMS, freezePage } from "./freeze-page.js";
import { adminNav } from "./admin-shell.js";
import type {
  AgentClientView,
  FreezeListView,
  FreezePageAction,
  FreezePageInput,
  FreezePageNotice,
  FreezePageOutcome,
  RotateConfirm,
  SigningKeysView,
} from "./freeze-page.js";
import { formBodyLimit } from "./form-body.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

/** The admin pages' dependencies. */
export type FreezeAdminDeps = AdminHomeDeps;

const ACTIONS = Object.keys(FREEZE_PAGE_ACTIONS) as FreezePageAction[];

/** The page's read: every answer in the admin shell, a change's included, needs its scope. */
const PAGE_READ = "list_frozen_capabilities";

/** The capability each change invokes; the route refuses a session without its scope, or the page's read, before reading the form. */
const ACTION_CAPABILITY: Record<FreezePageAction, string> = {
  freeze: "freeze_capability",
  release: "unfreeze_capability",
  suspendAll: "suspend_agent_clients",
  suspend: "suspend_service_principal",
  resume: "resume_service_principal",
  rotate: "rotate_signing_key",
};

/** A field's longest accepted value: a capability name is at most 128, an instant far shorter. */
const MAX_FIELD = 128;

function isOutcome(value: string | undefined): value is FreezePageOutcome {
  return value !== undefined && (FREEZE_PAGE_OUTCOMES as readonly string[]).includes(value);
}

function isRotateConfirm(value: string | undefined): value is RotateConfirm {
  return value !== undefined && (ROTATE_CONFIRMS as readonly string[]).includes(value);
}

/** The agent-client changes, whose refusals name a principal rather than a capability. */
function isAgentAction(action: FreezePageAction | "load"): boolean {
  return action === "suspendAll" || action === "suspend" || action === "resume";
}

/** `list_service_principals`'s output, as this page reads it. */
interface PrincipalListing {
  principals: { id: string; name: string; agent_client: boolean; suspended_at: string | null; revoked_at: string | null }[];
}

/** The registered agent clients that are not revoked: the ones a suspend or a resume can reach. */
function agentClientsOf(listing: PrincipalListing): AgentClientView[] {
  return listing.principals
    .filter((principal) => principal.agent_client && principal.revoked_at === null)
    .map((principal) => ({ id: principal.id, name: principal.name, suspended_at: principal.suspended_at }));
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`); `during` names the change refused. */
function noticeFor(err: unknown, during: FreezePageAction | "load"): FreezePageNotice {
  switch (codeFor(err)) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "forbidden":
      return { kind: "denied" };
    case "conflict":
      if (during === "rotate") return { kind: "keyChanged" };
      if (isAgentAction(during)) return { kind: "principalRevoked" };
      return during === "freeze" ? { kind: "protected" } : during === "release" ? { kind: "changed" } : { kind: "error" };
    case "not_found":
      if (isAgentAction(during)) return { kind: "principalGone" };
      return during === "freeze"
        ? { kind: "unknownCapability" }
        : during === "release"
          ? { kind: "notFrozen" }
          : { kind: "denied" };
    case "bad_request":
    case "invalid_input":
      return { kind: "incomplete" };
    // Step 3 refusing a release blind: the switch unreadable, or claims that could not be re-resolved.
    case "service_unavailable":
      return during === "rotate" ? { kind: "rotateUnreadable" } : { kind: "unreadable" };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error" };
  }
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountFreezeAdmin(app: Hono, deps: FreezeAdminDeps): void {
  const { capability, meta, refused, logFailure, authenticated, bare, bareAuthFailure, scopeFirst } = adminPageHelpers("freeze", "the kill switch page", deps);

  function respond(
    c: Context,
    input: Omit<FreezePageInput, "correlationId">,
    status: number,
    correlationId: string,
  ): Response {
    return htmlResponse(c, freezePage({ ...input, correlationId }, adminNav(deps.unservedPages)), status, correlationId);
  }

  async function load(c: Context, ctx: AuthzContext, correlationId: string): Promise<{ listing: FreezeListView } | { err: unknown }> {
    try {
      return {
        listing: (await deps.invoke(capability("list_frozen_capabilities"), {}, ctx, meta(c, correlationId))) as FreezeListView,
      };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
    } catch (err) {
      logFailure(err, correlationId);
      return { err };
    }
  }

  /** The agent clients, or `undefined` when they could not be read: the section says so and the rest of the page stands. */
  async function loadAgents(c: Context, ctx: AuthzContext, correlationId: string): Promise<AgentClientView[] | undefined> {
    try {
      const listing = (await deps.invoke(capability("list_service_principals"), {}, ctx, meta(c, correlationId))) as PrincipalListing;
      return agentClientsOf(listing);
    } catch (err) {
      logFailure(err, correlationId);
      if (statusFor(err) < 500) {
        // A 4xx is the pipeline's audited refusal; the line says which panel it cost.
        deps.logger.internal("admin_page_failed", {
          page: "freeze",
          stage: "agent_clients",
          code: codeFor(err),
          correlation_id: correlationId,
        });
      }
      return undefined;
    }
  }

  /** The signing keys, or `undefined` when they could not be read: the section says so and the rest of the page stands. */
  async function loadKeys(c: Context, ctx: AuthzContext, correlationId: string): Promise<SigningKeysView | undefined> {
    try {
      const listing = (await deps.invoke(capability("list_signing_keys"), {}, ctx, meta(c, correlationId))) as {
        active?: SigningKeysView["active"];
      };
      return { active: listing.active, read_at: new Date().toISOString() };
    } catch (err) {
      logFailure(err, correlationId);
      if (statusFor(err) < 500) {
        // A 4xx is the pipeline's audited refusal; the line says which panel it cost.
        deps.logger.internal("admin_page_failed", {
          page: "freeze",
          stage: "signing_keys",
          code: codeFor(err),
          correlation_id: correlationId,
        });
      }
      return undefined;
    }
  }

  /** Each change's capability call; the outcome the page then confirms. */
  async function change(
    c: Context,
    action: FreezePageAction,
    posted: (name: string) => string,
    field: (name: string) => string,
    ctx: AuthzContext,
    correlationId: string,
  ): Promise<FreezePageOutcome> {
    switch (action) {
      case "freeze": {
        const thrown = (await deps.invoke(
          capability(ACTION_CAPABILITY.freeze),
          { capability: field("capability") },
          ctx,
          meta(c, correlationId),
        )) as { outcome: "frozen" | "already_frozen" };
        return thrown.outcome === "frozen" ? "freeze" : "already";
      }
      case "release":
        await deps.invoke(
          capability(ACTION_CAPABILITY.release),
          // The row's name exactly as listed: one written by SQL may carry whitespace.
          { capability: posted("capability"), frozen_at: field("frozen_at") },
          ctx,
          meta(c, correlationId),
        );
        return "release";
      case "suspend":
        await deps.invoke(capability(ACTION_CAPABILITY.suspend), { id: field("id") }, ctx, meta(c, correlationId));
        return "suspend";
      case "resume":
        await deps.invoke(capability(ACTION_CAPABILITY.resume), { id: field("id") }, ctx, meta(c, correlationId));
        return "resume";
      case "suspendAll":
        // One capability, one unit: every agent client as the kernel holds them now, not as the form was read.
        await deps.invoke(capability(ACTION_CAPABILITY.suspendAll), {}, ctx, meta(c, correlationId));
        return "suspendAll";
      case "rotate": {
        // The key id the form was read at: `rotate_signing_key` refuses one that has moved (`409`).
        const compromised = field("compromised") === "true";
        await deps.invoke(
          capability(ACTION_CAPABILITY.rotate),
          { expected_kid: field("expected_kid"), compromised },
          ctx,
          meta(c, correlationId),
        );
        return compromised ? "rotateCompromised" : "rotate";
      }
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(FREEZE_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, FREEZE_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, FREEZE_PAGE_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, [PAGE_READ], correlationId);
    if (noAccess !== undefined) return noAccess;
    const loaded = await load(c, auth.ctx, correlationId);
    if ("err" in loaded) return respond(c, { notice: noticeFor(loaded.err, "load") }, statusFor(loaded.err), correlationId);
    const agents = await loadAgents(c, auth.ctx, correlationId);
    const keys = await loadKeys(c, auth.ctx, correlationId);
    const done = c.req.query("done");
    const confirm = c.req.query("confirm");
    const confirmResume = c.req.query("confirm_resume");
    const confirmRotate = c.req.query("confirm_rotate");
    return respond(
      c,
      {
        listing: loaded.listing,
        ...(agents === undefined ? {} : { agents }),
        ...(keys === undefined ? {} : { keys }),
        ...(confirm === undefined ? {} : { confirm }),
        ...(confirmResume === undefined ? {} : { confirmResume }),
        ...(isRotateConfirm(confirmRotate) ? { confirmRotate } : {}),
        ...(isOutcome(done) ? { notice: { kind: "done", outcome: done } } : {}),
      },
      200,
      correlationId,
    );
  });

  for (const action of ACTIONS) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
    app.post(FREEZE_PAGE_ACTIONS[action], formBodyLimit, async (c) => {
      const correlationId = deps.newCorrelationId();
      // Before authentication and before any capability: a cross-site form never reaches the pipeline.
      const refusal = sameOriginRefusal(c, deps.origin);
      if (refusal !== undefined) {
        refused("origin", refusal, correlationId);
        return bare(c, { kind: "crossOrigin" }, 403, correlationId);
      }
      const auth = await authenticated(c, correlationId);
      if (!("ctx" in auth)) return bareAuthFailure(c, auth, FREEZE_PAGE_PATH, correlationId);
      const ctx = auth.ctx;
      const noAccess = await scopeFirst(c, ctx, [PAGE_READ, ACTION_CAPABILITY[action]], correlationId);
      if (noAccess !== undefined) return noAccess;
      // A body the parser refuses is an incomplete form, answered as one.
      const form = await c.req.parseBody().catch(() => undefined);
      if (form === undefined) {
        return respond(c, { notice: { kind: "incomplete" } }, 400, correlationId);
      }
      const posted = (name: string): string => {
        const value = form[name];
        return typeof value === "string" && value.length <= MAX_FIELD ? value : "";
      };
      const field = (name: string): string => posted(name).trim();

      let outcome: FreezePageOutcome;
      try {
        outcome = await change(c, action, posted, field, ctx, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
      } catch (err) {
        logFailure(err, correlationId);
        // The refusal, over the lists as they now stand.
        const reloaded = await load(c, ctx, correlationId);
        const agents = "err" in reloaded ? undefined : await loadAgents(c, ctx, correlationId);
        const keys = "err" in reloaded ? undefined : await loadKeys(c, ctx, correlationId);
        return respond(
          c,
          {
            notice: noticeFor(err, action),
            ...("err" in reloaded ? {} : { listing: reloaded.listing }),
            ...(agents === undefined ? {} : { agents }),
            ...(keys === undefined ? {} : { keys }),
          },
          statusFor(err),
          correlationId,
        );
      }
      // Post/redirect/get to a fixed path: the page re-reads the list; nothing is shown optimistically.
      return seeOther(c, `${FREEZE_PAGE_PATH}?done=${outcome}`, correlationId);
    });
  }
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function freezeAdminApp(deps: FreezeAdminDeps): Hono {
  const app = new Hono();
  mountFreezeAdmin(app, deps);
  return app;
}

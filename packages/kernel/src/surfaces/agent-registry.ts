/**
 * The cloud agents page's routes: one GET that renders the agent registry
 * and one form POST per change. A projection of the capability registry on
 * the `ui` surface: the listing is `list_cloud_agents`, pausing every agent is
 * `pause_all_cloud_agents` and a resume is `resume_cloud_agent`, all `invoke`
 * through the one pipeline, which decides scope, audit and refusal
 * (`CAP-01`, `DSN-10`).
 *
 * - Pause-all forwards only the reason the confirmation asked for; which
 *   agents it stops is the kernel's, as they stand when it runs, never the
 *   list the form was read with.
 * - A refused resume of an agent the kernel does not hold is `404`, and of
 *   one paused for its sponsor's departure `409`; each reads as the page's
 *   state over the list as it now stands (`DSN-09`).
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
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`);
 *   the reason typed reaches the audit rows through the capability alone.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { RateLimited, codeFor, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import {
  AGENT_REGISTRY_PAGE_ACTIONS,
  AGENT_REGISTRY_PAGE_OUTCOMES,
  AGENT_REGISTRY_PAGE_PATH,
  PAUSE_ALL_CONFIRM,
  PAUSE_REASON_MAX,
  agentRegistryPage,
} from "./agent-registry-page.js";
import type {
  AgentRegistryPageAction,
  AgentRegistryPageInput,
  AgentRegistryPageNotice,
  AgentRegistryPageOutcome,
  AgentRegistryView,
} from "./agent-registry-page.js";
import { formBodyLimit } from "./form-body.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminNav } from "./admin-shell.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

/** The admin pages' dependencies. */
export type AgentRegistryDeps = AdminHomeDeps;

const ACTIONS = Object.keys(AGENT_REGISTRY_PAGE_ACTIONS) as AgentRegistryPageAction[];

/** The page's read: every answer in the admin shell, a change's included, needs its scope. */
const PAGE_READ = "list_cloud_agents";

/** The capability each change invokes; the route refuses a session without its scope, or the page's read, before reading the form. */
const ACTION_CAPABILITY: Record<AgentRegistryPageAction, string> = {
  pauseAll: "pause_all_cloud_agents",
  resume: "resume_cloud_agent",
};

/** A field's longest accepted value: an agent id is 30 characters, a reason at most `PAUSE_REASON_MAX`. */
const MAX_FIELD = PAUSE_REASON_MAX;

function isOutcome(value: string | undefined): value is AgentRegistryPageOutcome {
  return value !== undefined && (AGENT_REGISTRY_PAGE_OUTCOMES as readonly string[]).includes(value);
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`). */
function noticeFor(err: unknown, during: AgentRegistryPageAction | "load"): AgentRegistryPageNotice {
  switch (codeFor(err)) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "forbidden":
      return { kind: "denied" };
    case "not_found":
      return during === "resume" ? { kind: "agentGone" } : { kind: "denied" };
    case "conflict":
      return during === "resume" ? { kind: "unsponsored" } : { kind: "error" };
    case "bad_request":
    case "invalid_input":
      return { kind: "incomplete", during: during === "resume" ? "resume" : "pauseAll" };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error" };
  }
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountAgentRegistry(app: Hono, deps: AgentRegistryDeps): void {
  const { capability, meta, refused, logFailure, authenticated, bare, bareAuthFailure, scopeFirst } = adminPageHelpers("agents", "the cloud agents page", deps);

  function respond(c: Context, input: Omit<AgentRegistryPageInput, "correlationId">, status: number, correlationId: string): Response {
    return htmlResponse(c, agentRegistryPage({ ...input, correlationId }, adminNav(deps.unservedPages)), status, correlationId);
  }

  async function load(c: Context, ctx: AuthzContext, correlationId: string): Promise<{ registry: AgentRegistryView } | { err: unknown }> {
    try {
      return { registry: (await deps.invoke(capability("list_cloud_agents"), {}, ctx, meta(c, correlationId))) as AgentRegistryView };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
    } catch (err) {
      logFailure(err, correlationId);
      return { err };
    }
  }

  /** Each change's capability call; the outcome the page then confirms. */
  async function change(c: Context, action: AgentRegistryPageAction, field: (name: string) => string, ctx: AuthzContext, correlationId: string): Promise<AgentRegistryPageOutcome> {
    switch (action) {
      case "pauseAll":
        // One capability, one unit: every active agent as the kernel holds them now, not as the form was read.
        await deps.invoke(capability(ACTION_CAPABILITY.pauseAll), { reason: field("reason") }, ctx, meta(c, correlationId));
        return "pauseAll";
      case "resume":
        await deps.invoke(capability(ACTION_CAPABILITY.resume), { id: field("id") }, ctx, meta(c, correlationId));
        return "resume";
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(AGENT_REGISTRY_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, AGENT_REGISTRY_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, AGENT_REGISTRY_PAGE_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, [PAGE_READ], correlationId);
    if (noAccess !== undefined) return noAccess;
    const loaded = await load(c, auth.ctx, correlationId);
    if ("err" in loaded) return respond(c, { notice: noticeFor(loaded.err, "load") }, statusFor(loaded.err), correlationId);
    const done = c.req.query("done");
    const confirm = c.req.query("confirm");
    const confirmResume = c.req.query("confirm_resume");
    return respond(
      c,
      {
        registry: loaded.registry,
        ...(confirm === undefined ? {} : { confirm }),
        ...(confirmResume === undefined ? {} : { confirmResume }),
        ...(isOutcome(done) ? { notice: { kind: "done", outcome: done } } : {}),
      },
      200,
      correlationId,
    );
  });

  for (const action of ACTIONS) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
    app.post(AGENT_REGISTRY_PAGE_ACTIONS[action], formBodyLimit, async (c) => {
      const correlationId = deps.newCorrelationId();
      // Before authentication and before any capability: a cross-site form never reaches the pipeline.
      const refusal = sameOriginRefusal(c, deps.origin);
      if (refusal !== undefined) {
        refused("origin", refusal, correlationId);
        return bare(c, { kind: "crossOrigin" }, 403, correlationId);
      }
      const auth = await authenticated(c, correlationId);
      if (!("ctx" in auth)) return bareAuthFailure(c, auth, AGENT_REGISTRY_PAGE_PATH, correlationId);
      const ctx = auth.ctx;
      const noAccess = await scopeFirst(c, ctx, [PAGE_READ, ACTION_CAPABILITY[action]], correlationId);
      if (noAccess !== undefined) return noAccess;
      // A body the parser refuses is an incomplete form, answered as one.
      const form = await c.req.parseBody().catch(() => undefined);
      if (form === undefined) return respond(c, { notice: { kind: "incomplete", during: action } }, 400, correlationId);
      const field = (name: string): string => {
        const value = form[name];
        return typeof value === "string" && value.length <= MAX_FIELD ? value.trim() : "";
      };

      let outcome: AgentRegistryPageOutcome;
      try {
        outcome = await change(c, action, field, ctx, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
      } catch (err) {
        logFailure(err, correlationId);
        // The refusal, over the list as it now stands; a refused pause-all asks again.
        const reloaded = await load(c, ctx, correlationId);
        return respond(
          c,
          {
            notice: noticeFor(err, action),
            ...("err" in reloaded ? {} : { registry: reloaded.registry }),
            ...(action === "pauseAll" ? { confirm: PAUSE_ALL_CONFIRM } : {}),
          },
          statusFor(err),
          correlationId,
        );
      }
      // Post/redirect/get to a fixed path: the page re-reads the list; nothing is shown optimistically.
      return seeOther(c, `${AGENT_REGISTRY_PAGE_PATH}?done=${outcome}`, correlationId);
    });
  }
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function agentRegistryApp(deps: AgentRegistryDeps): Hono {
  const app = new Hono();
  mountAgentRegistry(app, deps);
  return app;
}

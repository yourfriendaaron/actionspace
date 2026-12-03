/**
 * The displays page's routes: one GET that renders every enrolled screen and
 * the enrollment form, and one form POST per act. A projection of the
 * capability registry on the `ui` surface: the listing is `list_displays`,
 * enrolling is `enroll_display`, and each screen's row renames through
 * `rename_display`, suspends through `suspend_display`, resumes through
 * `resume_display` and revokes through `revoke_display` (`IDN-11` for
 * displays). All `invoke` through the one pipeline, which decides scope, audit
 * and refusal (`CAP-01`, `DSN-10`).
 *
 * - Only a caller holding one of the display scopes sees the page: anyone else
 *   gets `404`, so a non-operator cannot learn the page or its forms exist
 *   (`AUTHZ-04`). The capabilities still decide every act, and a caller holding
 *   the read but not the write gets their refusal as the page's state.
 * - A revoked display is terminal; the capabilities refuse one as `404`, which
 *   this page reads as no longer held (`unknownDisplay`).
 * - A refused enrollment of an unknown, expired or already-bound user code is
 *   `404` from the capability and reads as one plain sentence about a code's
 *   ten minutes and single use. The code itself is never echoed or logged
 *   (`SEC-05`).
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, through the spend page's `authenticate`; the `Authorization`
 *   header is never read here, so a bearer token is no fallback.
 * - CSRF (`SEC-17`): every POST must come from the page, by `Sec-Fetch-Site:
 *   same-origin` or an `Origin` exactly the kernel's (`sameOriginRefusal`),
 *   and anything else is refused before authentication and before any
 *   capability.
 * - After a change the browser is sent to this page's fixed path, never a
 *   value from the request.
 * - The page makes no provider call; it reads and writes the kernel's own data.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import {
  BadRequest,
  Conflict,
  InvalidInput,
  NotFound,
  RateLimited,
  codeFor,
  problemDetails,
  securityHeaders,
  statusFor,
} from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { kernelSurfaces } from "./config.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import {
  DISPLAYS_PAGE_ACTIONS,
  DISPLAYS_PAGE_OUTCOMES,
  DISPLAYS_PAGE_PATH,
  displaysPage,
} from "./displays-page.js";
import type { DisplayView, DisplaysPageAction, DisplaysPageInput, DisplaysPageNotice, DisplaysPageOutcome } from "./displays-page.js";
import { formBodyLimit } from "./form-body.js";
import { sameOriginRefusal } from "./same-origin.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminNav } from "./admin-shell.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

/** The admin pages' dependencies. */
export type DisplaysAdminDeps = AdminHomeDeps;

const ACTIONS = Object.keys(DISPLAYS_PAGE_ACTIONS) as DisplaysPageAction[];

/** The scopes that let a caller know the page exists; anyone else gets `404` (`AUTHZ-04`). */
const PAGE_SCOPES: readonly string[] = [
  KERNEL_SCOPES.DISPLAY_READ,
  KERNEL_SCOPES.DISPLAY_WRITE,
  KERNEL_SCOPES.DISPLAY_GRANT,
];

/** A field's longest accepted value: a name is 80, a code 32, a display id 128. */
const MAX_FIELD = 160;

/** `list_displays`'s page, as this page reads it. */
interface DisplayListing {
  items: DisplayView[];
  total_items: number;
}

function isOutcome(value: string | undefined): value is DisplaysPageOutcome {
  return value !== undefined && (DISPLAYS_PAGE_OUTCOMES as readonly string[]).includes(value);
}

/** The domain's suspended notice marks the conflict whose fix is to resume the screen first. */
const SUSPENDED_CONFLICT = "kernel.display_suspended:";

function isSuspendedConflict(err: unknown): boolean {
  return err instanceof Conflict && err.detail.startsWith(SUSPENDED_CONFLICT);
}

/**
 * The domain checks the code before the screen, so only a not-found naming the
 * display itself means the chosen screen cannot take a code; a bad code with a
 * screen chosen is still a bad code.
 */
const DISPLAY_NOT_FOUND = "No kernel.display with id ";

function isChosenDisplayMissing(err: unknown): boolean {
  return err instanceof NotFound && err.detail.startsWith(DISPLAY_NOT_FOUND);
}

/** The new screen's name is what failed: the domain's own refusal, or a validation issue on `name`. */
function isMissingName(err: unknown): boolean {
  if (err instanceof BadRequest) return true;
  return err instanceof InvalidInput && (err.issues ?? []).some((issue) => issue.path.replace(/^\//, "") === "name");
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`); `during` names the change refused, and `choseDisplay` says whether enroll named an existing screen. */
function noticeFor(err: unknown, during: DisplaysPageAction | "load", choseDisplay = false): DisplaysPageNotice {
  switch (codeFor(err)) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "forbidden":
      return { kind: "denied" };
    case "not_found":
      if (during === "enroll") return choseDisplay && isChosenDisplayMissing(err) ? { kind: "cannotRebind" } : { kind: "unknownCode" };
      return { kind: "unknownDisplay" };
    case "conflict":
      if (during === "enroll" && isSuspendedConflict(err)) return { kind: "suspendedDisplay" };
      return { kind: "changed" };
    case "bad_request":
    case "invalid_input":
      if (during === "enroll" && !choseDisplay && isMissingName(err)) return { kind: "missingName" };
      return { kind: "incomplete" };
    // The pipeline refusing a restricted write blind while the freeze is unreadable.
    case "service_unavailable":
      return { kind: "unreadable" };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error" };
  }
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountDisplaysAdmin(app: Hono, deps: DisplaysAdminDeps): void {
  const { capability, meta, refused, logFailure, authenticated, bare, bareAuthFailure } = adminPageHelpers("displays", "the displays page", deps);

  function respond(
    c: Context,
    input: Omit<DisplaysPageInput, "correlationId">,
    status: number,
    correlationId: string,
  ): Response {
    return htmlResponse(c, displaysPage({ ...input, correlationId }, adminNav(deps.unservedPages)), status, correlationId);
  }

  /** The page does not exist for this caller (`AUTHZ-04`): the not_found problem document (`ERR-06`), with no shell or navigation. */
  function notFound(c: Context, correlationId: string): Response {
    const body = problemDetails({
      err: new NotFound("page"),
      correlation_id: correlationId,
      typeBaseUri: kernelSurfaces().errorTypeBaseUri(),
    });
    return c.body(JSON.stringify(body), 404, {
      ...securityHeaders("consent"),
      "content-type": "application/problem+json",
      "cache-control": "private, no-store",
      "x-correlation-id": correlationId,
    });
  }

  /** A caller holding none of the page's scopes is not told it exists (`AUTHZ-04`). */
  function visibleTo(ctx: AuthzContext): boolean {
    return PAGE_SCOPES.some((scope) => ctx.scopes.includes(scope));
  }

  /** Every display, page by page, so the list is every screen rather than the first page of them. */
  async function load(c: Context, ctx: AuthzContext, correlationId: string): Promise<{ displays: DisplayView[] } | { err: unknown }> {
    try {
      const displays: DisplayView[] = [];
      let page = 1;
      for (;;) {
        const listing = (await deps.invoke(
          capability("list_displays"),
          { page, page_size: 50, sort: "name" },
          ctx,
          meta(c, correlationId),
        )) as DisplayListing;
        displays.push(...listing.items);
        if (listing.items.length === 0 || displays.length >= listing.total_items) break;
        page += 1;
      }
      return { displays };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
    } catch (err) {
      logFailure(err, correlationId);
      return { err };
    }
  }

  /** Each change's capability call; the outcome the page then confirms. */
  async function change(
    c: Context,
    action: DisplaysPageAction,
    field: (name: string) => string,
    ctx: AuthzContext,
    correlationId: string,
  ): Promise<DisplaysPageOutcome> {
    switch (action) {
      case "enroll": {
        const displayId = field("display_id");
        const name = field("name");
        // A chosen screen binds the fresh code to itself, keeping its id, name and roles.
        const input =
          displayId === ""
            ? { user_code: field("user_code"), ...(name === "" ? {} : { name }) }
            : { user_code: field("user_code"), display_id: displayId };
        await deps.invoke(capability("enroll_display"), input, ctx, meta(c, correlationId));
        return "enroll";
      }
      case "rename":
        await deps.invoke(
          capability("rename_display"),
          { display_id: field("display_id"), name: field("name") },
          ctx,
          meta(c, correlationId),
        );
        return "rename";
      case "suspend":
        await deps.invoke(capability("suspend_display"), { display_id: field("display_id") }, ctx, meta(c, correlationId));
        return "suspend";
      case "resume":
        await deps.invoke(capability("resume_display"), { display_id: field("display_id") }, ctx, meta(c, correlationId));
        return "resume";
      case "revoke":
        await deps.invoke(capability("revoke_display"), { display_id: field("display_id") }, ctx, meta(c, correlationId));
        return "revoke";
    }
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(DISPLAYS_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, DISPLAYS_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, DISPLAYS_PAGE_PATH, correlationId);
    if (!visibleTo(auth.ctx)) {
      refused("scope", "not_an_operator", correlationId);
      return notFound(c, correlationId);
    }
    const loaded = await load(c, auth.ctx, correlationId);
    if ("err" in loaded) return respond(c, { notice: noticeFor(loaded.err, "load") }, statusFor(loaded.err), correlationId);
    const done = c.req.query("done");
    const confirm = c.req.query("confirm");
    return respond(
      c,
      {
        displays: loaded.displays,
        ...(confirm === undefined ? {} : { confirm }),
        ...(isOutcome(done) ? { notice: { kind: "done", outcome: done } } : {}),
      },
      200,
      correlationId,
    );
  });

  for (const action of ACTIONS) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
    app.post(DISPLAYS_PAGE_ACTIONS[action], formBodyLimit, async (c) => {
      const correlationId = deps.newCorrelationId();
      // Before authentication and before any capability: a cross-site form never reaches the pipeline.
      const refusal = sameOriginRefusal(c, deps.origin);
      if (refusal !== undefined) {
        refused("origin", refusal, correlationId);
        return bare(c, { kind: "crossOrigin" }, 403, correlationId);
      }
      const auth = await authenticated(c, correlationId);
      if (!("ctx" in auth)) return bareAuthFailure(c, auth, DISPLAYS_PAGE_PATH, correlationId);
      if (!visibleTo(auth.ctx)) {
        refused("scope", "not_an_operator", correlationId);
        return notFound(c, correlationId);
      }
      const ctx = auth.ctx;
      // A body the parser refuses is an incomplete form, answered as one.
      const form = await c.req.parseBody().catch(() => undefined);
      if (form === undefined) {
        return respond(c, { notice: { kind: "incomplete" } }, 400, correlationId);
      }
      const field = (name: string): string => {
        const value = form[name];
        return typeof value === "string" && value.length <= MAX_FIELD ? value.trim() : "";
      };

      let outcome: DisplaysPageOutcome;
      try {
        outcome = await change(c, action, field, ctx, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
      } catch (err) {
        logFailure(err, correlationId);
        // The refusal, over the list as it now stands.
        const reloaded = await load(c, ctx, correlationId);
        return respond(
          c,
          {
            notice: noticeFor(err, action, field("display_id") !== ""),
            ...("err" in reloaded ? {} : { displays: reloaded.displays }),
          },
          statusFor(err),
          correlationId,
        );
      }
      // Post/redirect/get to a fixed path: the page re-reads the list; nothing is shown optimistically.
      return seeOther(c, `${DISPLAYS_PAGE_PATH}?done=${outcome}`, correlationId);
    });
  }
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function displaysAdminApp(deps: DisplaysAdminDeps): Hono {
  const app = new Hono();
  mountDisplaysAdmin(app, deps);
  return app;
}

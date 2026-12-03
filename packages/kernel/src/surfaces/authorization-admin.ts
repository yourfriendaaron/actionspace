/**
 * Authorization's routes: one GET that renders every app's people, invites,
 * waiting sign-ins, removals, roles and screens; one GET per person; and one
 * form POST per change. A projection of the capability registry on the `ui`
 * surface: the reads are `list_authorization`, `read_person_authorization`,
 * `list_displays` and `read_audit_feed`; each change is `invite_user`,
 * `set_app_role`, `dismiss_access_request`, `cancel_invite`,
 * `remove_all_access`, `end_person_sessions`, `grant_display_role` or
 * `revoke_display_role`; all
 * `invoke` through the one
 * pipeline, which decides scope, audit and refusal (`CAP-01`, `DSN-10`). The
 * invite form's people directory routes are mounted beside them
 * (`people-directory-admin.ts`); with a directory configured the page admits
 * its script's same-origin read (`connect-src 'self'`).
 *
 * - A form carries the revision of the cell or row it was read at
 *   (`authorization-page.tsx`). Before a change the route reads the listing
 *   and refuses `409` when that cell or row has moved; the change itself then
 *   refuses a state that moved inside its own unit (`409`), and a change that
 *   changed nothing is the same stale form, `409`.
 * - The person, app and role a change names are checked against the listing
 *   read here, never taken from the form alone: a kernel administrator's roles
 *   are refused (`403`), as the page offers no change for one, and a screen's
 *   role must be one of its own app's roles.
 * - `set` takes one person's row: a role and a revision per cell. Every cell
 *   is checked before any change, then each changed cell is its own
 *   `set_app_role`, through the pipeline, which authorizes and audits it as a
 *   single change; the first refusal stops the rest and the page shows what
 *   holds. A row with "No access" chosen for a held role, unconfirmed,
 *   answers with the page holding the confirmation (`303` to `?confirm=` with
 *   the row's `change`s), so a removal always asks first without a script. "Remove all access" asks the same way, and
 *   carries the person's access version as its revision.
 *
 * SECURITY:
 * - Authenticated on every route (`SEC-01`) by the kernel's signed session
 *   cookie only, through the spend page's `authenticate`; the `Authorization`
 *   header is never read here, so a bearer token is no fallback.
 * - A person without the admin grant learns nothing of the page: the pipeline
 *   refuses the route's read, or its change, before the form is read, and the
 *   answer is the bare "You do not have access" page (`403`, `admin-page.ts`
 *   `scopeFirst`).
 * - CSRF (`SEC-17`): every POST must come from the page — `Sec-Fetch-Site:
 *   same-origin`, or `Origin` exactly the kernel's (`sameOriginRefusal`) — and
 *   anything else is refused before authentication and before any capability.
 *   Each body is capped (`formBodyLimit`) and each field at `MAX_FIELD`.
 * - After a change the browser is sent to a fixed path: this page, Home, or
 *   the page of a person the listing holds, built from their subject encoded
 *   as one path segment. Never a URL from the request.
 * - The page makes no provider call; it reads and writes the kernel's own data.
 *   Only the people directory search reaches outside, through its capability.
 * - Logs only fixed reasons, error codes and the correlation id (`SEC-05`).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { RateLimited, codeFor, problemDetails, statusFor } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { ADMIN_HOME_PATH, adminNav } from "./admin-shell.js";
import {
  AUTHORIZATION_ACTIONS,
  AUTHORIZATION_PAGE_PATH,
  AUTHORIZATION_PEOPLE_PATH,
  AUTHORIZATION_RETURNS,
  CELL_ROLE_FIELD,
  authorizationPage,
  cellRevision,
  cellRevisionField,
  cellRoleField,
  changeParam,
  changesConfirm,
  heldRole,
  isAuthorizationDone,
  personAuthorizationPage,
  personPath,
  removeAllConfirm,
  endSessionsConfirm,
  screenRevision,
} from "./authorization-page.js";
import type {
  AuthorizationAction,
  AuthorizationDone,
  AuthorizationNotice,
  AuthorizationPageInput,
  AuthorizationReturn,
  AuthorizationView,
  PersonAuthorizationView,
  PersonPageInput,
  ScreenView,
} from "./authorization-page.js";
import { feedRowDisplay } from "./feed.js";
import type { FeedView } from "./feed.js";
import { adminPageHeaders, livePageHeaders } from "./admin-headers.js";
import { formBodyLimit } from "./form-body.js";
import { mountPeopleDirectory } from "./people-directory-admin.js";
import { sameOriginRefusal } from "./same-origin.js";
import { kernelIdentity } from "../identity/policy.js";
import { KERNEL_APP } from "../identity/scopes.js";
import type { AdminHomeDeps } from "./admin-home.js";
import { adminPageHelpers, htmlResponse, seeOther } from "./admin-page.js";

/**
 * The admin pages' dependencies, the sign-in domain an invite must be on
 * (absent, the page offers no invite), and whether a people directory is
 * configured (absent or false, the invite's field is a plain address field).
 */
export type AuthorizationAdminDeps = AdminHomeDeps & {
  inviteEmailDomain?: () => string | undefined;
  peopleDirectory?: () => boolean;
  /** Whether the identity provider's verifier proves a fresh login after a cut-off (`IDN-10a`), which the sign-out words say. */
  freshLogin?: () => boolean;
};

const ACTIONS = Object.keys(AUTHORIZATION_ACTIONS) as AuthorizationAction[];

/** The apps the plane manages: every app the kernel serves but its own. */
function managedApps(): readonly { name: string; roles: readonly { name: string }[] }[] {
  return kernelIdentity().apps.filter((app) => app.name !== KERNEL_APP);
}

/** `list_displays`'s one item, as this page reads it. */
interface DisplayItem {
  display_id: string;
  name: string;
  app: string;
  suspended_at: string | null;
  revoked_at: string | null;
  roles: string[];
}

/** A field's longest accepted value: a subject or revision is far shorter, an address at most 254. */
const MAX_FIELD = 320;

/** The most changes a row confirmation's query carries: one per app, never more than this. */
const MAX_CHANGES = 64;

/** How many audited acts a person's page shows. */
const PERSON_ACTIVITY = 20;

/** Where a change returns, and whose page that is when it is a person's. */
interface Target {
  back: AuthorizationReturn;
  subject?: string | undefined;
}

/** An invite's field message: the domain's own words, or the address guidance. */
function inviteMessage(err: unknown, domain: string | undefined, correlationId: string, typeBaseUri: string): string {
  const problem = problemDetails({ err, correlation_id: correlationId, typeBaseUri });
  const issue = (problem.errors ?? []).find(
    (candidate) => candidate.code === "email_domain" || candidate.code === "invalid_email",
  );
  return issue?.message ?? `Enter an email address, such as name@${domain ?? "example.com"}.`;
}

/** The error envelope's `code` as one of the page's states (`DSN-09`, `ERR-03`). */
function noticeFor(err: unknown, correlationId: string, typeBaseUri: string): AuthorizationNotice {
  const code = codeFor(err);
  switch (code) {
    case "invalid_token":
      return { kind: "signedOut" };
    case "forbidden":
      return { kind: "denied" };
    case "conflict":
      return {
        kind: "stale",
        detail: problemDetails({ err, correlation_id: correlationId, typeBaseUri }).detail,
      };
    case "bad_request":
    case "invalid_input":
      return { kind: "incomplete" };
    case "not_found":
      return { kind: "unknownPerson" };
    case "locked":
      return { kind: "frozen" };
    case "rate_limited":
      return { kind: "overLimit", retryAfterSeconds: err instanceof RateLimited ? err.retry_after_seconds : 60 };
    default:
      return { kind: "error" };
  }
}

const SET_DONE: Readonly<Record<"granted" | "changed" | "removed", AuthorizationDone>> = {
  granted: "granted",
  changed: "changed",
  removed: "removed",
};

const INVITE_DONE: Readonly<Record<"invited" | "renewed" | "granted", AuthorizationDone>> = {
  invited: "invited",
  renewed: "renewed",
  granted: "invitedGranted",
};

/** A row confirmation's `change` query: one per app at most, each within `MAX_FIELD`; the page drops any it does not list. */
function changeQuery(c: Context): string[] {
  return (c.req.queries("change") ?? []).filter((value) => value.length <= MAX_FIELD).slice(0, MAX_CHANGES);
}

/** Mounted before `mountRest`, beside the protocol surface. */
export function mountAuthorizationAdmin(app: Hono, deps: AuthorizationAdminDeps): void {
  const { capability, meta, refused, logFailure, authenticated, bare, bareAuthFailure, scopeFirst } = adminPageHelpers("authorization", "Authorization", deps);
  /** Screens are displays: without `list_displays` the composition serves none (`SCOPE-03`). */
  const screensServed = () => deps.registry.get("list_displays") !== undefined;
  const nav = adminNav(deps.unservedPages);
  const emailDomain = () => deps.inviteEmailDomain?.();
  const directoryOn = () => deps.peopleDirectory?.() === true;
  const freshLoginOn = () => deps.freshLogin?.() === true;
  mountPeopleDirectory(app, deps);

  /** `connect` admits the people directory script's same-origin read (`connect-src 'self'`). */
  function send(c: Context, html: string, status: number, correlationId: string, connect = false): Response {
    return htmlResponse(c, html, status, correlationId, connect ? livePageHeaders() : adminPageHeaders());
  }

  function respond(
    c: Context,
    input: Omit<AuthorizationPageInput, "correlationId" | "emailDomain" | "peopleDirectory">,
    status: number,
    correlationId: string,
  ): Response {
    const peopleDirectory = directoryOn();
    return send(c, authorizationPage({ ...input, correlationId, emailDomain: emailDomain(), peopleDirectory, freshLogin: freshLoginOn() }, nav), status, correlationId, peopleDirectory);
  }

  function respondPerson(c: Context, input: Omit<PersonPageInput, "correlationId">, status: number, correlationId: string): Response {
    return send(c, personAuthorizationPage({ ...input, correlationId, freshLogin: freshLoginOn() }, nav), status, correlationId);
  }

  /**
   * A read that failed inside the page (`OBS-06`): a 4xx is the pipeline's
   * audited refusal and logs nothing; a 5xx is `admin_page_failed` while the
   * page answers below 500 and `surface_error` when it answers 5xx.
   */
  function logReadFailure(stage: string, err: unknown, answeredStatus: number, correlationId: string): void {
    if (err === undefined || statusFor(err) < 500) return;
    if (answeredStatus < 500) {
      deps.logger.internal("admin_page_failed", {
        page: "authorization",
        stage,
        code: codeFor(err),
        correlation_id: correlationId,
      });
      return;
    }
    logFailure(err, correlationId);
  }

  /** One capability's output, or its error for the caller to log against the status it answers. */
  async function read<T>(c: Context, name: string, input: Record<string, unknown>, ctx: AuthzContext, correlationId: string): Promise<{ value: T } | { err: unknown }> {
    try {
      return { value: (await deps.invoke(capability(name), input, ctx, meta(c, correlationId))) as T };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- the caller logs a 5xx against the status the page answers; a 4xx is the pipeline's audited refusal
    } catch (err) {
      return { err };
    }
  }

  /** Every enrolled display, page by page. */
  async function loadDisplays(c: Context, ctx: AuthzContext, correlationId: string): Promise<{ value: DisplayItem[] } | { err: unknown }> {
    const items: DisplayItem[] = [];
    for (let page = 1; ; page += 1) {
      const listed = await read<{ items: DisplayItem[]; total_items: number }>(
        c,
        "list_displays",
        { page, page_size: 50, sort: "name" },
        ctx,
        correlationId,
      );
      if ("err" in listed) return listed;
      items.push(...listed.value.items);
      if (listed.value.items.length === 0 || items.length >= listed.value.total_items) return { value: items };
    }
  }

  /** The page's two lists, and the failure that kept either off it. */
  interface PageState {
    listing?: AuthorizationView;
    screens?: ScreenView[];
    listingErr?: unknown;
    screensErr?: unknown;
    /** False when the screens read is not made, because the composition serves no screens. */
    screensServed: boolean;
  }

  /**
   * Both lists for one page body, read together, so a response never carries
   * one list's failure for a read it did not make (`DSN-09`). The screens are
   * the displays of the apps the listing manages.
   */
  async function pageState(c: Context, ctx: AuthzContext, correlationId: string, q?: string): Promise<PageState> {
    const served = screensServed();
    const [listed, displays] = await Promise.all([
      read<AuthorizationView>(c, "list_authorization", q === undefined ? {} : { q }, ctx, correlationId),
      served ? loadDisplays(c, ctx, correlationId) : undefined,
    ]);
    const state: PageState =
      "value" in listed ? { listing: listed.value, screensServed: served } : { listingErr: listed.err, screensServed: served };
    if (displays === undefined) return state;
    if ("err" in displays) return { ...state, screensErr: displays.err };
    const managed = new Set((state.listing?.apps ?? managedApps()).map((candidate) => candidate.name));
    return {
      ...state,
      screens: displays.value
        .filter((display) => managed.has(display.app))
        .map((display) => ({
          display_id: display.display_id,
          name: display.name,
          app: display.app,
          suspended_at: display.suspended_at,
          revoked_at: display.revoked_at,
          roles: display.roles,
        })),
    };
  }

  function logPageState(state: PageState, answeredStatus: number, correlationId: string): void {
    logReadFailure("people", state.listingErr, answeredStatus, correlationId);
    logReadFailure("screens", state.screensErr, answeredStatus, correlationId);
  }

  /** The page over a state already read, with a notice, answered with `status`. */
  function pageWith(
    c: Context,
    ctx: AuthzContext,
    state: PageState,
    notice: AuthorizationNotice,
    status: number,
    correlationId: string,
    extra: Partial<AuthorizationPageInput> = {},
  ): Response {
    logPageState(state, status, correlationId);
    return respond(
      c,
      { viewer: ctx.principal.sub, notice, ...extra, listing: state.listing, screens: state.screens, listsRead: true, screensServed: state.screensServed },
      status,
      correlationId,
    );
  }

  /**
   * A person's page: their slice, then their recent audited acts. An unknown
   * subject is the page's own `404`; a refused or failed slice answers its
   * status; a failed activity read stays in its section.
   */
  async function personResponse(
    c: Context,
    ctx: AuthzContext,
    subject: string,
    correlationId: string,
    options: { notice?: AuthorizationNotice; status?: number; confirm?: string; changes?: string[] } = {},
  ): Promise<Response> {
    const slice = await read<PersonAuthorizationView>(c, "read_person_authorization", { subject }, ctx, correlationId);
    if ("err" in slice) {
      const status = statusFor(slice.err);
      logReadFailure("person", slice.err, status, correlationId);
      const notice: AuthorizationNotice =
        codeFor(slice.err) === "not_found" ? { kind: "personNotFound" } : noticeFor(slice.err, correlationId, deps.typeBaseUri);
      return respondPerson(c, { viewer: ctx.principal.sub, notice }, status, correlationId);
    }
    const status = options.status ?? 200;
    const feed = await read<FeedView>(
      c,
      "read_audit_feed",
      { view: "everything", who: subject, limit: PERSON_ACTIVITY },
      ctx,
      correlationId,
    );
    if ("err" in feed) logReadFailure("activity", feed.err, status, correlationId);
    const today = deps.today();
    return respondPerson(
      c,
      {
        viewer: ctx.principal.sub,
        person: slice.value,
        ...("value" in feed ? { activity: feed.value.rows.map((row) => feedRowDisplay(row, today)) } : {}),
        ...(options.notice === undefined ? {} : { notice: options.notice }),
        ...(options.confirm === undefined ? {} : { confirm: options.confirm, changes: options.changes }),
      },
      status,
      correlationId,
    );
  }

  /** A refused or failed change: the notice, over the page it came from as it now stands. */
  async function failed(
    c: Context,
    ctx: AuthzContext,
    target: Target,
    notice: AuthorizationNotice,
    status: number,
    correlationId: string,
    extra: Partial<AuthorizationPageInput> = {},
  ): Promise<Response> {
    if (target.back === "person" && target.subject !== undefined) {
      return personResponse(c, ctx, target.subject, correlationId, { notice, status });
    }
    return pageWith(c, ctx, await pageState(c, ctx, correlationId), notice, status, correlationId, extra);
  }

  /** The base path a target returns to; a person's page only for a person the listing holds. */
  function targetPath(target: Target, listing: AuthorizationView | undefined): string {
    if (target.back === "home") return ADMIN_HOME_PATH;
    if (
      target.back === "person" &&
      target.subject !== undefined &&
      listing?.people.some((person) => person.subject === target.subject) === true
    ) {
      return personPath(target.subject);
    }
    return AUTHORIZATION_PAGE_PATH;
  }

  function redirectAfter(c: Context, done: AuthorizationDone, path: string, correlationId: string): Response {
    return seeOther(c, path === ADMIN_HOME_PATH ? path : `${path}?done=${done}`, correlationId);
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(AUTHORIZATION_PAGE_PATH, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      const started = deps.signIn?.(c, AUTHORIZATION_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, AUTHORIZATION_PAGE_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, ["list_authorization"], correlationId);
    if (noAccess !== undefined) return noAccess;
    const rawQ = c.req.query("q")?.trim();
    const q = rawQ === undefined || rawQ === "" || rawQ.length > MAX_FIELD ? undefined : rawQ;
    const state = await pageState(c, auth.ctx, correlationId, q);
    const status = state.listing === undefined ? statusFor(state.listingErr) : 200;
    logPageState(state, status, correlationId);
    const done = c.req.query("done");
    const confirm = c.req.query("confirm");
    const changes = changeQuery(c);
    const confirmScreen = c.req.query("confirm_screen");
    return respond(
      c,
      {
        viewer: auth.ctx.principal.sub,
        listing: state.listing,
        screens: state.screens,
        listsRead: true,
        screensServed: state.screensServed,
        ...(q === undefined ? {} : { q }),
        ...(state.listing === undefined
          ? { notice: noticeFor(state.listingErr, correlationId, deps.typeBaseUri) }
          : {
              ...(confirm === undefined ? {} : { confirm, changes }),
              ...(confirmScreen === undefined ? {} : { confirmScreen }),
              ...(isAuthorizationDone(done) ? { notice: { kind: "done", done } } : {}),
            }),
      },
      status,
      correlationId,
    );
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
  app.get(`${AUTHORIZATION_PEOPLE_PATH}/:subject`, async (c) => {
    const correlationId = deps.newCorrelationId();
    const auth = await authenticated(c, correlationId);
    if ("signedOut" in auth) {
      // Sign-in returns only to a fixed path: Authorization itself.
      const started = deps.signIn?.(c, AUTHORIZATION_PAGE_PATH);
      if (started !== undefined) return started;
    }
    if (!("ctx" in auth)) return bareAuthFailure(c, auth, AUTHORIZATION_PAGE_PATH, correlationId);
    const noAccess = await scopeFirst(c, auth.ctx, ["read_person_authorization"], correlationId);
    if (noAccess !== undefined) return noAccess;
    const subject = c.req.param("subject");
    if (subject.length === 0 || subject.length > MAX_FIELD) {
      return respondPerson(c, { viewer: auth.ctx.principal.sub, notice: { kind: "personNotFound" } }, 404, correlationId);
    }
    const done = c.req.query("done");
    const confirm = c.req.query("confirm");
    return personResponse(c, auth.ctx, subject, correlationId, {
      ...(isAuthorizationDone(done) ? { notice: { kind: "done", done } } : {}),
      ...(confirm === undefined ? {} : { confirm, changes: changeQuery(c) }),
    });
  });

  for (const action of ACTIONS) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's server-rendered admin page, which reaches every capability through invoke and the one pipeline (CAP-13a)
    app.post(AUTHORIZATION_ACTIONS[action], formBodyLimit, async (c) => {
      // A screen change with no screens served answers as an unmounted path does.
      if ((action === "grantScreen" || action === "removeScreen") && !screensServed()) return c.notFound();
      const correlationId = deps.newCorrelationId();
      // Before authentication and before any capability: a cross-site form never reaches the pipeline.
      const refusal = sameOriginRefusal(c, deps.origin);
      if (refusal !== undefined) {
        refused("origin", refusal, correlationId);
        return bare(c, { kind: "crossOrigin" }, 403, correlationId);
      }
      const auth = await authenticated(c, correlationId);
      if (!("ctx" in auth)) return bareAuthFailure(c, auth, AUTHORIZATION_PAGE_PATH, correlationId);
      const ctx = auth.ctx;
      // Every change answers the page, so needs its read; an invite needs its own scope too.
      const noAccess = await scopeFirst(c, ctx, action === "invite" ? ["list_authorization", "invite_user"] : ["list_authorization"], correlationId);
      if (noAccess !== undefined) return noAccess;
      // A body the parser refuses is an incomplete form, answered as one.
      const form = await c.req.parseBody().catch(() => undefined);
      if (form === undefined) {
        return respond(c, { notice: { kind: "incomplete" } }, 400, correlationId);
      }
      const field = (name: string): string | undefined => {
        const value = form[name];
        return typeof value === "string" && value.length <= MAX_FIELD ? value.trim() : undefined;
      };
      const rawBack = field("return");
      const target: Target = {
        back: AUTHORIZATION_RETURNS.find((candidate) => candidate === rawBack) ?? "page",
        subject: field("subject"),
      };

      if (action === "invite") {
        const email = field("email") ?? "";
        // The name the directory gave for a picked address; absent for a typed one.
        const displayName = field("display_name") || undefined;
        const kept = { inviteEmail: email, ...(displayName === undefined ? {} : { inviteName: displayName }) };
        const role = field("role") ?? "";
        // The role names its app: role names are `<app>.<tier>`, unique across apps.
        const roleApp = managedApps().find((candidate) =>
          candidate.roles.some((candidateRole) => candidateRole.name === role),
        );
        if (roleApp === undefined) {
          const notice: AuthorizationNotice = role === "" ? { kind: "incomplete" } : { kind: "unknownPerson" };
          return failed(c, ctx, { back: "page" }, notice, role === "" ? 400 : 404, correlationId, kept);
        }
        let outcome: "invited" | "renewed" | "granted";
        try {
          ({ outcome } = (await deps.invoke(
            capability("invite_user"),
            { email, app: roleApp.name, role, ...(displayName === undefined ? {} : { display_name: displayName }) },
            ctx,
            meta(c, correlationId),
          )) as { outcome: "invited" | "renewed" | "granted" });
        // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
        } catch (err) {
          logFailure(err, correlationId);
          const notice: AuthorizationNotice =
            codeFor(err) === "invalid_input"
              ? { kind: "invalidEmail", message: inviteMessage(err, emailDomain(), correlationId, deps.typeBaseUri) }
              : noticeFor(err, correlationId, deps.typeBaseUri);
          return failed(c, ctx, { back: "page" }, notice, statusFor(err), correlationId, kept);
        }
        return redirectAfter(c, INVITE_DONE[outcome], AUTHORIZATION_PAGE_PATH, correlationId);
      }

      // Every other change reads both lists first, so a person the pipeline
      // refuses is refused (`403`) whatever the form holds; then the form names
      // the cell or row and the revision it was read at.
      const state = await pageState(c, ctx, correlationId);
      if (state.listing === undefined) {
        return pageWith(c, ctx, state, noticeFor(state.listingErr, correlationId, deps.typeBaseUri), statusFor(state.listingErr), correlationId);
      }
      const listing = state.listing;
      const revision = field("revision");
      const stale = (): Promise<Response> | Response => {
        refused("revision", "stale_form", correlationId);
        if (target.back === "person" && target.subject !== undefined) {
          logPageState(state, 409, correlationId);
          return personResponse(c, ctx, target.subject, correlationId, { notice: { kind: "stale", detail: undefined }, status: 409 });
        }
        return pageWith(c, ctx, state, { kind: "stale", detail: undefined }, 409, correlationId);
      };
      const incomplete = () => pageWith(c, ctx, state, { kind: "incomplete" }, 400, correlationId);

      if (action === "endSessions") {
        // One person, every session; nothing is removed, so the form holds no version and a kernel administrator is offered it too.
        const person = listing.people.find((row) => row.subject === target.subject);
        if (target.subject === undefined || target.subject === "") return incomplete();
        if (person === undefined) return pageWith(c, ctx, state, { kind: "unknownPerson" }, 404, correlationId);
        const home: Target = { back: "person", subject: person.subject };
        if (field("confirmed") !== "1") {
          return seeOther(c, `${targetPath(home, listing)}?confirm=${encodeURIComponent(endSessionsConfirm(person.subject))}`, correlationId);
        }
        try {
          await deps.invoke(capability("end_person_sessions"), { user_subject: person.subject }, ctx, meta(c, correlationId));
        // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
        } catch (err) {
          logFailure(err, correlationId);
          return failed(c, ctx, home, noticeFor(err, correlationId, deps.typeBaseUri), statusFor(err), correlationId);
        }
        return redirectAfter(c, "sessionsEnded", targetPath(home, listing), correlationId);
      }

      if (action === "set") {
        // One person's row: a role field per cell (`role:<app>`, "" for no
        // access) and the revision its cell was read at. Every cell is checked
        // before any change; then each cell whose role differs from the one
        // held is its own `set_app_role`, in the apps' order, and the first
        // refusal stops the rest.
        const subject = field("subject");
        const apps = Object.keys(form)
          .filter((name) => name.startsWith(CELL_ROLE_FIELD))
          .map((name) => name.slice(CELL_ROLE_FIELD.length));
        if (subject === undefined || subject === "" || apps.length === 0) return incomplete();
        if (apps.some((appName) => !listing.apps.some((candidate) => candidate.name === appName))) {
          return pageWith(c, ctx, state, { kind: "unknownPerson" }, 404, correlationId);
        }
        const cells = listing.apps
          .filter((candidate) => apps.includes(candidate.name))
          .map((candidate) => ({
            app: candidate.name,
            role: field(cellRoleField(candidate.name)),
            revision: field(cellRevisionField(candidate.name)),
          }));
        if (cells.some((cell) => cell.role === undefined || cell.revision === undefined || cell.revision === "")) return incomplete();
        const person = listing.people.find((row) => row.subject === subject);
        if (person === undefined || cells.some((cell) => cell.revision !== cellRevision(listing, subject, cell.app))) return stale();
        if (person.kernel_admin) {
          refused("target", "kernel_admin", correlationId);
          return pageWith(c, ctx, state, { kind: "notManaged" }, 403, correlationId);
        }
        const changes = cells
          .map((cell) => ({ app: cell.app, role: cell.role ?? "" }))
          .filter((cell) => cell.role !== heldRole(person, cell.app));
        // A row saved as it was loaded changes nothing and says nothing.
        if (changes.length === 0) return seeOther(c, targetPath(target, listing), correlationId);
        if (changes.some((change) => change.role === "") && field("confirmed") !== "1") {
          const base = target.back === "person" ? targetPath(target, listing) : AUTHORIZATION_PAGE_PATH;
          const query = [
            `confirm=${encodeURIComponent(changesConfirm(subject))}`,
            ...changes.map((change) => `change=${encodeURIComponent(changeParam(change))}`),
          ].join("&");
          return seeOther(c, `${base}?${query}`, correlationId);
        }
        let outcome: "granted" | "changed" | "removed" | "unchanged" = "unchanged";
        for (const change of changes) {
          try {
            ({ outcome } = (await deps.invoke(
              capability("set_app_role"),
              { user_subject: subject, app: change.app, role: change.role === "" ? null : change.role },
              ctx,
              meta(c, correlationId),
            )) as { outcome: "granted" | "changed" | "removed" | "unchanged" });
          // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
          } catch (err) {
            logFailure(err, correlationId);
            return failed(c, ctx, target, noticeFor(err, correlationId, deps.typeBaseUri), statusFor(err), correlationId);
          }
          if (outcome === "unchanged") return failed(c, ctx, target, { kind: "stale", detail: undefined }, 409, correlationId);
        }
        return redirectAfter(c, changes.length === 1 && outcome !== "unchanged" ? SET_DONE[outcome] : "saved", targetPath(target, listing), correlationId);
      }

      if (revision === undefined || revision === "") return incomplete();

      if (action === "grantScreen" || action === "removeScreen") {
        const displayId = field("display_id");
        const role = field("role");
        if (displayId === undefined || displayId === "" || role === undefined || role === "") return incomplete();
        if (state.screens === undefined) {
          // A refused read answers as the listing's does; only a failure is a 503.
          const status = statusFor(state.screensErr) < 500 ? statusFor(state.screensErr) : 503;
          const notice: AuthorizationNotice =
            status === 503 ? { kind: "error" } : noticeFor(state.screensErr, correlationId, deps.typeBaseUri);
          return pageWith(c, ctx, state, notice, status, correlationId);
        }
        const screen = state.screens.find((candidate) => candidate.display_id === displayId);
        const screenApp = listing.apps.find((candidate) => candidate.name === screen?.app);
        if (screen === undefined || screen.revoked_at !== null || screenApp === undefined) {
          return pageWith(c, ctx, state, { kind: "unknownScreen" }, 404, correlationId);
        }
        // The role is one of the screen's own app's, never any role the form names.
        if (!screenApp.roles.some((candidate) => candidate.name === role)) {
          return pageWith(c, ctx, state, { kind: "unknownPerson" }, 404, correlationId);
        }
        const holds = screen.roles.includes(role);
        if (holds !== (action === "removeScreen") || revision !== screenRevision(screen.roles)) return stale();
        try {
          if (action === "grantScreen") {
            const out = (await deps.invoke(
              capability("grant_display_role"),
              { display_id: displayId, role },
              ctx,
              meta(c, correlationId),
            )) as { outcome: "granted" | "already_granted" };
            if (out.outcome !== "granted") return await failed(c, ctx, { back: "page" }, { kind: "stale", detail: undefined }, 409, correlationId);
          } else {
            const out = (await deps.invoke(
              capability("revoke_display_role"),
              { display_id: displayId, role },
              ctx,
              meta(c, correlationId),
            )) as { outcome: "revoked" | "not_granted" };
            if (out.outcome !== "revoked") return await failed(c, ctx, { back: "page" }, { kind: "stale", detail: undefined }, 409, correlationId);
          }
        // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
        } catch (err) {
          logFailure(err, correlationId);
          const notice: AuthorizationNotice =
            codeFor(err) === "not_found" ? { kind: "unknownScreen" } : noticeFor(err, correlationId, deps.typeBaseUri);
          return failed(c, ctx, { back: "page" }, notice, statusFor(err), correlationId);
        }
        return redirectAfter(c, action === "grantScreen" ? "screenGranted" : "screenRemoved", AUTHORIZATION_PAGE_PATH, correlationId);
      }

      if (action === "cancel") {
        const email = field("email")?.toLowerCase();
        const appName = field("app");
        if (email === undefined || email === "" || appName === undefined || appName === "") return incomplete();
        const invite = listing.invited.find((row) => row.email === email && row.app === appName);
        if (invite === undefined || invite.invited_at !== revision) return stale();
        let done: AuthorizationDone = "cancelled";
        try {
          const out = (await deps.invoke(capability("cancel_invite"), { email, app: appName }, ctx, meta(c, correlationId))) as {
            outcome: "cancelled" | "not_invited";
          };
          if (out.outcome !== "cancelled") return await failed(c, ctx, target, { kind: "stale", detail: undefined }, 409, correlationId);
          done = "cancelled";
        // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
        } catch (err) {
          logFailure(err, correlationId);
          return failed(c, ctx, target, noticeFor(err, correlationId, deps.typeBaseUri), statusFor(err), correlationId);
        }
        return redirectAfter(c, done, targetPath(target, listing), correlationId);
      }

      if (action === "removeAll") {
        // One person, every app: the form carries the access version their page was read at.
        const person = listing.people.find((row) => row.subject === target.subject);
        if (target.subject === undefined || target.subject === "") return incomplete();
        if (person === undefined || person.access_version !== revision) return stale();
        if (person.kernel_admin) {
          refused("target", "kernel_admin", correlationId);
          return pageWith(c, ctx, state, { kind: "notManaged" }, 403, correlationId);
        }
        const home: Target = { back: "person", subject: person.subject };
        if (field("confirmed") !== "1") {
          return seeOther(c, `${targetPath(home, listing)}?confirm=${encodeURIComponent(removeAllConfirm(person.subject))}`, correlationId);
        }
        try {
          await deps.invoke(
            capability("remove_all_access"),
            { user_subject: person.subject, expected_version: revision },
            ctx,
            meta(c, correlationId),
          );
        // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
        } catch (err) {
          logFailure(err, correlationId);
          return failed(c, ctx, home, noticeFor(err, correlationId, deps.typeBaseUri), statusFor(err), correlationId);
        }
        return redirectAfter(c, "allRemoved", targetPath(home, listing), correlationId);
      }

      // `dismiss` names one person's cell on one app.
      const subject = field("subject");
      const appName = field("app");
      if (subject === undefined || subject === "" || appName === undefined || appName === "") return incomplete();
      if (!listing.apps.some((candidate) => candidate.name === appName)) {
        return pageWith(c, ctx, state, { kind: "unknownPerson" }, 404, correlationId);
      }
      const person = listing.people.find((row) => row.subject === subject);
      if (person === undefined || revision !== cellRevision(listing, subject, appName)) return stale();
      if (person.kernel_admin) {
        refused("target", "kernel_admin", correlationId);
        return pageWith(c, ctx, state, { kind: "notManaged" }, 403, correlationId);
      }

      if (!listing.waiting.some((row) => row.subject === subject && row.app === appName)) return stale();
      try {
        await deps.invoke(capability("dismiss_access_request"), { subject, app: appName }, ctx, meta(c, correlationId));
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logFailure logs a 5xx as surface_error; a 4xx is the pipeline's audited refusal, rendered as the page's state
      } catch (err) {
        logFailure(err, correlationId);
        return failed(c, ctx, target, noticeFor(err, correlationId, deps.typeBaseUri), statusFor(err), correlationId);
      }
      return redirectAfter(c, "dismissed", targetPath(target, listing), correlationId);
    });
  }
}

/** For tests that must not import the framework (`no-framework-import-below-surfaces`). */
export function authorizationAdminApp(deps: AuthorizationAdminDeps): Hono {
  const app = new Hono();
  mountAuthorizationAdmin(app, deps);
  return app;
}

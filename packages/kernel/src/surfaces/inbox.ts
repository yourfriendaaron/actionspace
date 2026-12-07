// SECURITY: the one route a staged act is confirmed by: session, same-origin form, step-up and single-use challenge, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's inbox pages (as-fsy.6):
 *
 * - `GET /inbox`: the signed-in person's items, through `list_inbox_items`
 *   under a sixty-second token minted for that person with the inbox read
 *   scope alone; without a session, the sign-in leg, returning here.
 * - `GET /inbox/<id>`: one item; an open staged act with its challenge, the
 *   change as the app rendered it, and the Confirm and Decline forms.
 * - `POST /inbox/<id>/confirm`: same-origin, under the session; starts the
 *   step-up (`beginStepUp`: `max_age=0`, `acr_values`, a fresh `nonce`),
 *   carrying the item, the challenge, the payload hash the page showed and
 *   the session subject in the signed flow cookie. The provider returns to
 *   `/authorize/callback`, which hands the ID token here (`onStepUp`): it is
 *   checked by hand (`stepUpRefusal`), then the challenge is spent and the act
 *   confirmed (`decideStagedAct`), then the outcome is delivered to the
 *   app's `on_confirm`.
 * - `POST /inbox/<id>/decline`: same-origin, under the session; spends the
 *   challenge and refuses the act. Declining moves nothing, so it takes no
 *   step-up.
 *
 * SECURITY: the bearer header is never read here (`SEC-17`): a call with an
 * agent's or any MCP client's token reaches no confirmation. Every refusal
 * logs a fixed reason and the item id only (`SEC-05`); every redirect target
 * is a fixed kernel path or the provider's configured endpoint.
 */

import type { Context, Hono } from "hono";
import { InvalidToken, codeFor, errorLogFields, isErrorCode, securityHeaders } from "@yourfriendaaron/capability";
import type { AuthzContext, Invoke, Logger, Registry } from "@yourfriendaaron/capability";
import { mintToken } from "../identity/claims.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import { isPrefixedId } from "../id/ulid.js";
import { PAGE_TOKEN_LIFETIME_SECONDS, PageSessionUnknownUser, requirePageAccount } from "../protocol/page-token.js";
import type { ConfirmationRefusal, InboxConfirmation } from "../protocol/inbox-confirmation.js";
import { INBOX_PATH, inboxPage } from "./inbox-page.js";
import type { InboxPageInput, InboxPageItem } from "./inbox-page.js";
import { beginProviderSignIn, finishStepUpFlow, logSessionRefused, readLiveSession, readKernelSession, startStepUpFlow, stepUpRefusalCopy } from "./protocol-surface.js";
import type { ProtocolSurfaceDeps, StepUpFlowSurface, StepUpReturn } from "./protocol-surface.js";
import { sameOriginRefusal } from "./same-origin.js";
import { formBodyLimit } from "./form-body.js";

export interface InboxSurfaceDeps {
  protocol: ProtocolSurfaceDeps;
  /** The kernel's own origin, the only one a form may come from. */
  origin: string;
  /** The page's decisions (`protocol/inbox-confirmation.ts`). */
  confirmation: InboxConfirmation;
  /** The list capability's name (`INBOX_NAMES.list_capability`). */
  listCapability: string;
  /** The list page's caller: the session's person, minted the inbox read scope alone. */
  authenticate: (c: Context, correlationId: string) => Promise<AuthzContext>;
  registry: Registry;
  invoke: Invoke;
  newCorrelationId: () => string;
  newRequestId: () => string;
  logger: Logger;
}

export interface InboxSurface {
  mount(app: Hono): void;
  /** `ProtocolSurfaceDeps.onStepUp`: the callback's hand-off of a step-up. */
  onStepUp(c: Context, returned: StepUpReturn): Promise<Response>;
}

/** What a refused confirmation tells the person: what happened, and what they can do (`DSN-15`). */
const REFUSAL_COPY: Record<Exclude<ConfirmationRefusal, "not_found">, { status: 403 | 409 | 503; message: string; action: string }> = {
  not_open: { status: 409, message: "This change was already decided or has lapsed.", action: "Open your inbox to see where it stands." },
  challenge_replayed: { status: 409, message: "This confirmation was already used.", action: "Open the change again from your inbox." },
  challenge_expired: { status: 409, message: "The time to confirm this change has passed.", action: "The task comes back to a person with what it found." },
  payload_changed: { status: 409, message: "The change was updated after you opened it.", action: "Open it again from your inbox to see what it does now." },
  confirmer_is_agent: { status: 403, message: "You cannot confirm this change.", action: "A person who holds the confirming role must confirm it." },
  confirmer_not_a_person: { status: 403, message: "You cannot confirm this change.", action: "A person who holds the confirming role must confirm it." },
  confirmer_lacks_role: { status: 403, message: "You no longer hold the role that confirms this change.", action: "Ask someone who holds it to confirm." },
  requester_under_four_eyes: { status: 403, message: "This change needs someone other than the person who asked for it.", action: "Ask another person who holds the confirming role." },
  ...stepUpRefusalCopy({
    act: "Confirm",
    acting: "Confirming",
    thing: "confirmation",
    done: "confirmed",
    staleMessage: "Your sign-in was not a fresh one.",
    nonceAction: "Confirm again from the change itself.",
  }),
};

/** The form's two fields, or `undefined` when either is missing or not a single string. */
async function decisionFields(c: Context): Promise<{ challenge: string; payloadHash: string } | undefined> {
  let form: Record<string, unknown>;
  try {
    form = await c.req.parseBody();
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- the caller logs the refusal it answers
  } catch {
    return undefined;
  }
  const challenge = form["challenge"];
  const payloadHash = form["payload_hash"];
  if (typeof challenge !== "string" || typeof payloadHash !== "string" || challenge === "" || payloadHash === "") return undefined;
  return { challenge, payloadHash };
}

/**
 * The list page's caller: the session subject, minted a sixty-second kernel
 * token carrying the inbox read scope alone, then the one verifier
 * (`SEC-02`). Every person reads their own inbox, so the scope is the
 * person's by being signed in, never by a grant; the capability lists only
 * the token subject's items.
 */
export function createInboxAuthenticate(deps: {
  protocol: ProtocolSurfaceDeps;
  audience: string;
  verifyToken: (token: string) => Promise<AuthzContext>;
  logger: Logger;
}): (c: Context, correlationId: string) => Promise<AuthzContext> {
  return async (c, correlationId) => {
    const session = await readKernelSession(deps.protocol, c, deps.logger, correlationId);
    if (session === undefined) throw new PageSessionUnknownUser();
    // `OBS-05b`: a session whose person the kernel no longer admits writes its one `auth_failed`.
    const unknown = (): PageSessionUnknownUser => {
      logSessionRefused(c, deps.logger, correlationId, InvalidToken.signIn("session_invalid", "session_unknown"));
      return new PageSessionUnknownUser();
    };
    const token = deps.protocol.token;
    const user = await token.users.findBySubject(session.subject);
    if (user === undefined) throw unknown();
    const now = (token.now ?? (() => new Date()))();
    // A refused person is PageSessionUnknownUser, kept apart from the
    // verifier's own InvalidToken: only the person signs in again.
    try {
      await requirePageAccount(token, user, now);
    } catch (error) {
      if (error instanceof PageSessionUnknownUser) throw unknown();
      throw error;
    }
    const minted = await mintToken({
      signingKey: await token.activeSigningKey(now),
      audience: deps.audience,
      subject: session.subject,
      principalType: "user",
      email: user.email,
      scopes: [KERNEL_SCOPES.INBOX_READ],
      issuanceCeiling: [KERNEL_SCOPES.INBOX_READ],
      lifetimeSeconds: PAGE_TOKEN_LIFETIME_SECONDS,
      now,
      ...(token.issuer === undefined ? {} : { issuer: token.issuer }),
    });
    try {
      return await deps.verifyToken(minted.token);
    } catch (error) {
      if (error instanceof InvalidToken) logSessionRefused(c, deps.logger, correlationId, error);
      throw error;
    }
  };
}

export function createInboxSurface(deps: InboxSurfaceDeps): InboxSurface {
  const log = deps.logger;

  function page(c: Context, input: InboxPageInput, status: 200 | 403 | 404 | 409 | 503, correlationId: string): Response {
    return c.html(inboxPage(input), status, {
      ...securityHeaders("consent"),
      "cache-control": "private, no-store",
      "x-correlation-id": correlationId,
    });
  }

  /** An id a log line may carry: the item's own shape, or a fixed text (`SEC-05`). */
  function loggedItemId(itemId: string): string {
    return isPrefixedId(itemId, "ibx") ? itemId : "malformed";
  }

  function refused(c: Context, itemId: string, reason: ConfirmationRefusal, correlationId: string): Response {
    log.internal("inbox_confirmation_refused", { inbox_item_id: loggedItemId(itemId), reason, correlation_id: correlationId });
    if (reason === "not_found") return page(c, { kind: "notFound" }, 404, correlationId);
    const copy = REFUSAL_COPY[reason];
    return page(c, { kind: "refused", message: copy.message, action: copy.action }, copy.status, correlationId);
  }

  /** Decide; the outcome is delivered after commit. A refusal is answered on the page. */
  async function decide(
    c: Context,
    input: { itemId: string; challengeId: string; payloadHash: string; subject: string; decision: "confirmed" | "refused" },
    correlationId: string,
  ): Promise<Response> {
    const result = await deps.confirmation.decide({ ...input, correlationId });
    if (!result.ok) return refused(c, input.itemId, result.reason, correlationId);
    return page(
      c,
      { kind: "result", result: input.decision === "confirmed" ? "confirmed" : "declined", appLabel: result.appLabel },
      200,
      correlationId,
    );
  }

  function failed(c: Context, stage: string, error: unknown, correlationId: string): Response {
    const code = codeFor(error);
    log.internal("admin_page_failed", {
      page: "inbox",
      stage,
      code: isErrorCode(code) ? code : "internal_error",
      correlation_id: correlationId,
      ...errorLogFields(error),
    });
    const copy = REFUSAL_COPY.identity_provider_unavailable;
    return page(c, { kind: "refused", message: "Something went wrong.", action: copy.action }, 503, correlationId);
  }

  function mount(app: Hono): void {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the inbox page: it reads the session cookie and invokes list_inbox_items through the pipeline, like the admin pages
    app.get(INBOX_PATH, async (c) => {
      const correlationId = deps.newCorrelationId();
      if (await readKernelSession(deps.protocol, c, log, correlationId) === undefined) {
        const started = beginProviderSignIn(c, deps.protocol, INBOX_PATH);
        if (started !== undefined) return started;
        return page(c, { kind: "notFound" }, 404, correlationId);
      }
      try {
        let ctx: AuthzContext;
        try {
          ctx = await deps.authenticate(c, correlationId);
        } catch (error) {
          // A person the kernel no longer holds, or the provider reports
          // disabled, signs in again rather than meeting an error page; a
          // verifier fault is the page's 503, never a sign-in loop.
          if (!(error instanceof PageSessionUnknownUser)) throw error;
          const started = beginProviderSignIn(c, deps.protocol, INBOX_PATH);
          if (started !== undefined) return started;
          return page(c, { kind: "notFound" }, 404, correlationId);
        }
        const cap = deps.registry.get(deps.listCapability);
        if (cap === undefined) throw new Error("the kernel registry has no inbox list");
        const listed = (await deps.invoke(cap, {}, ctx, {
          correlation_id: correlationId,
          request_id: deps.newRequestId(),
          surface: "ui",
        })) as { items: { inbox_item_id: string; kind: InboxPageItem["kind"]; app_label: string; rendered: string; status: InboxPageItem["status"]; deadline: string; lapses_at: string | null; posted_at: string; handoff: InboxPageItem["handoff"] | null }[] };
        const items = listed.items.map((item) => ({
          id: item.inbox_item_id,
          kind: item.kind,
          appLabel: item.app_label,
          rendered: item.rendered,
          status: item.status,
          deadline: new Date(item.deadline),
          lapsesAt: item.lapses_at === null ? undefined : new Date(item.lapses_at),
          postedAt: new Date(item.posted_at),
          handoff: item.handoff ?? undefined,
        }));
        return page(c, { kind: "list", items }, 200, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "list", error, correlationId);
      }
    });

    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the confirmation page: the item its recipient decides, read under the session cookie (as-fsy.6)
    app.get(`${INBOX_PATH}/:id`, async (c) => {
      const correlationId = deps.newCorrelationId();
      let session: { subject: string } | undefined;
      try {
        session = await readLiveSession(deps.protocol, c, log, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "session", error, correlationId);
      }
      if (session === undefined) {
        const started = beginProviderSignIn(c, deps.protocol, INBOX_PATH);
        if (started !== undefined) return started;
        return page(c, { kind: "notFound" }, 404, correlationId);
      }
      try {
        const view = await deps.confirmation.view(session.subject, c.req.param("id"));
        if (view === undefined) return page(c, { kind: "notFound" }, 404, correlationId);
        return page(c, { kind: "item", item: view.item, ...(view.decide === undefined ? {} : { decide: view.decide }) }, 200, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "view", error, correlationId);
      }
    });

    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the confirmation's start: a same-origin form that begins the step-up sign-in (as-fsy.6)
    app.post(`${INBOX_PATH}/:id/confirm`, formBodyLimit, (c) => {
      const itemId = c.req.param("id");
      return startStepUpFlow(c, flowSurface, {
        id: itemId,
        correlationId: deps.newCorrelationId(),
        origin: deps.origin,
        pageName: "inbox",
        readFields: async () => {
          const fields = await decisionFields(c);
          return fields === undefined ? undefined : { challenge_id: fields.challenge, payload_hash: fields.payloadHash };
        },
        loadAndCheck: async (subject) => {
          const view = await deps.confirmation.view(subject, itemId);
          if (view === undefined) return "not_found";
          return view.item.status !== "open" ? "not_open" : undefined;
        },
      });
    });

    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the decline: a same-origin form that refuses a staged act under the session (as-fsy.6)
    app.post(`${INBOX_PATH}/:id/decline`, formBodyLimit, async (c) => {
      const correlationId = deps.newCorrelationId();
      const itemId = c.req.param("id");
      const origin = sameOriginRefusal(c, deps.origin);
      if (origin !== undefined) {
        log.internal("admin_page_refused", { page: "inbox", stage: "origin", reason: origin, correlation_id: correlationId });
        return refused(c, itemId, "not_found", correlationId);
      }
      let session: { subject: string } | undefined;
      try {
        session = await readLiveSession(deps.protocol, c, log, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "session", error, correlationId);
      }
      const fields = await decisionFields(c);
      if (session === undefined || fields === undefined) return refused(c, itemId, "not_found", correlationId);
      try {
        return await decide(
          c,
          { itemId, challengeId: fields.challenge, payloadHash: fields.payloadHash, subject: session.subject, decision: "refused" },
          correlationId,
        );
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "decline", error, correlationId);
      }
    });
  }

  const flowSurface: StepUpFlowSurface = { protocol: deps.protocol, log, refuse: refused, fail: failed, idField: "inbox_item_id" };

  function onStepUp(c: Context, returned: StepUpReturn): Promise<Response> {
    return finishStepUpFlow(c, flowSurface, returned, {
      stepUp: (idToken, expected) => deps.confirmation.stepUp(idToken, expected),
      finalStage: "confirm",
      finalAction: ({ id, subject, text }) =>
        decide(c, { itemId: id, challengeId: text("challenge_id"), payloadHash: text("payload_hash"), subject, decision: "confirmed" }, returned.correlationId),
    });
  }

  return { mount, onStepUp };
}

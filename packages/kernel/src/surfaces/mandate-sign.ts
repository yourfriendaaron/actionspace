// SECURITY: the one route a mandate is signed by: session, same-origin form, step-up and single-use challenge bound to the grant's JCS hash, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's mandate signing page `sign_mandate` (as-8wp.3, `IDN-15a`),
 * a page and no capability:
 *
 * - `GET /mandates/<id>/sign`: the signed-in grantor's own draft, rendered
 *   from the grant's RFC 8785 bytes, with the Sign form carrying its
 *   challenge and the SHA-256 of those bytes; without a session, the
 *   sign-in leg, returning here.
 * - `POST /mandates/<id>/sign`: same-origin, under the session; starts the
 *   step-up (`beginStepUp`: `max_age=0`, `acr_values`, a fresh `nonce`),
 *   carrying the mandate, the challenge, the hash the page showed and the
 *   session subject in the signed flow cookie. The provider returns to
 *   `/authorize/callback`, which hands the ID token here (`onStepUp`): it is
 *   checked by hand (`stepUpRefusal`), then the draft is signed
 *   (`signMandate`), which spends the challenge.
 *
 * SECURITY: the bearer header is never read here (`SEC-17`): a cloud agent's
 * or any MCP client's token reaches no signature. Every refusal logs a fixed
 * reason and the mandate id only (`SEC-05`); every redirect target is a
 * fixed kernel path or the provider's configured endpoint.
 */

import type { Context, Hono } from "hono";
import { codeFor, errorLogFields, isErrorCode, securityHeaders } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { isPrefixedId } from "../id/ulid.js";
import { signPathOf } from "../protocol/mandate-signing.js";
import type { ConfirmationRefusal, MandateSigning, MandateSigningRefusal } from "../protocol/mandate-signing.js";
import { mandateSignPage } from "./mandate-sign-page.js";
import type { MandateSignPageInput } from "./mandate-sign-page.js";
import { beginProviderSignIn, finishStepUpFlow, readLiveSession, startStepUpFlow, stepUpRefusalCopy } from "./protocol-surface.js";
import type { ProtocolSurfaceDeps, StepUpFlowSurface, StepUpReturn } from "./protocol-surface.js";
import { isMandateSignPath } from "./protocol-shared.js";
import { formBodyLimit } from "./form-body.js";

/** The step-up's flow field naming the mandate: the callback hands a flow carrying it here, any other to the inbox. */
export const MANDATE_FLOW_FIELD = "mandate_id";

export interface MandateSignSurfaceDeps {
  protocol: ProtocolSurfaceDeps;
  /** The kernel's own origin, the only one a form may come from. */
  origin: string;
  /** The view, the step-up check and the signature (`protocol/mandate-signing.ts`). */
  signing: MandateSigning;
  logger: Logger;
  newCorrelationId: () => string;
}

export interface MandateSignSurface {
  mount(app: Hono): void;
  /** `ProtocolSurfaceDeps.onStepUp` for a flow carrying `MANDATE_FLOW_FIELD`. */
  onStepUp(c: Context, returned: StepUpReturn): Promise<Response>;
}

type Refusal = MandateSigningRefusal | ConfirmationRefusal;
type Status = 403 | 409 | 422 | 503;

const SIGN_AGAIN = "Open the mandate again from the link you were sent.";

const STEP_UP_COPY = stepUpRefusalCopy({
  act: "Sign",
  acting: "Signing",
  thing: "signature",
  done: "signed",
  staleMessage: "Your sign-in could not be checked.",
  nonceAction: SIGN_AGAIN,
});

/** What a refused signature tells the person: what happened, and what they can do (`DSN-15`). */
function refusalCopy(reason: Exclude<Refusal, "not_found">): { status: Status; message: string; action: string } {
  switch (reason) {
    case "not_draft":
    case "not_open":
      return { status: 409, message: "This mandate was already signed, revoked or has ended.", action: "Nothing changed. Ask for a new draft if it is still needed." };
    case "challenge_replayed":
      return { status: 409, message: "This signature was already used.", action: SIGN_AGAIN };
    case "challenge_expired":
      return { status: 409, message: "The time to sign this mandate has passed.", action: "Nothing was signed. Ask for a new draft if it is still needed." };
    case "grant_changed":
    case "payload_changed":
      return { status: 409, message: "The mandate changed after you opened it.", action: "Nothing was signed. Ask for a new draft and read it again." };
    case "predecessor_not_active":
      return { status: 409, message: "The mandate this one replaces has already ended or been replaced.", action: "Nothing was signed. Ask for a new draft." };
    case "grant_invalid":
      return { status: 422, message: "This mandate no longer fits the agents or the definition it names.", action: "Nothing was signed. Ask for a new draft." };
    case "grantor_lacks_authority":
    case "confirmer_lacks_role":
      return { status: 403, message: "You no longer hold the access this mandate hands on.", action: "Ask an administrator for the role, then ask for a new draft." };
    case "signer_is_agent":
    case "confirmer_is_agent":
    case "confirmer_not_a_person":
    case "requester_under_four_eyes":
      return { status: 403, message: "You cannot sign this mandate.", action: "Only the person granting it signs it." };
    default:
      return STEP_UP_COPY[reason];
  }
}

/** The form's two fields, or `undefined` when either is missing or not a single string. */
async function signFields(c: Context): Promise<{ challenge: string; grantSha256: string } | undefined> {
  let form: Record<string, unknown>;
  try {
    form = await c.req.parseBody();
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- the caller logs the refusal it answers
  } catch {
    return undefined;
  }
  const challenge = form["challenge"];
  const grantSha256 = form["grant_sha256"];
  if (typeof challenge !== "string" || typeof grantSha256 !== "string" || challenge === "" || grantSha256 === "") return undefined;
  return { challenge, grantSha256 };
}

export function createMandateSignSurface(deps: MandateSignSurfaceDeps): MandateSignSurface {
  const log = deps.logger;

  function page(c: Context, input: MandateSignPageInput, status: 200 | 404 | Status, correlationId: string): Response {
    return c.html(mandateSignPage(input), status, {
      ...securityHeaders("consent"),
      "cache-control": "private, no-store",
      "x-correlation-id": correlationId,
    });
  }

  /** An id a log line may carry: the mandate's own shape, or a fixed text (`SEC-05`). */
  function loggedId(mandateId: string): string {
    return isPrefixedId(mandateId, "mdt") ? mandateId : "malformed";
  }

  function refused(c: Context, mandateId: string, reason: Refusal, correlationId: string): Response {
    log.internal("mandate_signature_refused", { mandate_id: loggedId(mandateId), reason, correlation_id: correlationId });
    if (reason === "not_found") return page(c, { kind: "notFound" }, 404, correlationId);
    const copy = refusalCopy(reason);
    return page(c, { kind: "refused", message: copy.message, action: copy.action }, copy.status, correlationId);
  }

  function failed(c: Context, stage: string, error: unknown, correlationId: string): Response {
    const code = codeFor(error);
    log.internal("admin_page_failed", {
      page: "mandate_sign",
      stage,
      code: isErrorCode(code) ? code : "internal_error",
      correlation_id: correlationId,
      ...errorLogFields(error),
    });
    const copy = refusalCopy("identity_provider_unavailable");
    return page(c, { kind: "refused", message: "Something went wrong.", action: copy.action }, 503, correlationId);
  }

  const view = (subject: string, mandateId: string) => deps.signing.view(subject, mandateId);

  function mount(app: Hono): void {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the signing page: the grantor's draft, read under the session cookie (as-8wp.3, IDN-15a)
    app.get("/mandates/:id/sign", async (c) => {
      const correlationId = deps.newCorrelationId();
      const mandateId = c.req.param("id");
      let session: { subject: string } | undefined;
      try {
        session = await readLiveSession(deps.protocol, c, log, correlationId);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "session", error, correlationId);
      }
      if (session === undefined) {
        // Only a well-formed signing path is a return target; anything else is answered as not found.
        const path = signPathOf(mandateId);
        const started = isMandateSignPath(path) ? beginProviderSignIn(c, deps.protocol, path) : undefined;
        if (started !== undefined) return started;
        return page(c, { kind: "notFound" }, 404, correlationId);
      }
      try {
        const shown = await view(session.subject, mandateId);
        if (shown === undefined) return page(c, { kind: "notFound" }, 404, correlationId);
        const { mandate } = shown;
        return page(
          c,
          {
            kind: "draft",
            mandateId: mandate.id,
            jcs: shown.jcs,
            state: mandate.state,
            ...(shown.challengeId === undefined
              ? {}
              : { sign: { challengeId: shown.challengeId, grantSha256: mandate.grantSha256, expiresAt: mandate.challengeExpiresAt } }),
          },
          200,
          correlationId,
        );
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs admin_page_failed with the error's fields
      } catch (error) {
        return failed(c, "view", error, correlationId);
      }
    });

    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the signature's start: a same-origin form that begins the step-up sign-in (as-8wp.3, IDN-15a)
    app.post("/mandates/:id/sign", formBodyLimit, (c) => {
      const mandateId = c.req.param("id");
      return startStepUpFlow(c, flowSurface, {
        id: mandateId,
        correlationId: deps.newCorrelationId(),
        origin: deps.origin,
        pageName: "mandate_sign",
        readFields: async () => {
          const fields = await signFields(c);
          return fields === undefined ? undefined : { challenge_id: fields.challenge, grant_sha256: fields.grantSha256 };
        },
        loadAndCheck: async (subject) => {
          const shown = await view(subject, mandateId);
          if (shown === undefined) return "not_found";
          return shown.mandate.state !== "draft" ? "not_draft" : undefined;
        },
      });
    });
  }

  const flowSurface: StepUpFlowSurface<Refusal> = { protocol: deps.protocol, log, refuse: refused, fail: failed, idField: MANDATE_FLOW_FIELD };

  function onStepUp(c: Context, returned: StepUpReturn): Promise<Response> {
    const { correlationId } = returned;
    return finishStepUpFlow(c, flowSurface, returned, {
      stepUp: (idToken, expected) => deps.signing.stepUp(idToken, expected),
      finalStage: "sign",
      finalAction: async ({ id, subject, text }) => {
        const result = await deps.signing.sign({ mandateId: id, challengeId: text("challenge_id"), displayedHash: text("grant_sha256"), subject, correlationId });
        if (!result.ok) return refused(c, id, result.reason, correlationId);
        const signed = result.mandate;
        log.internal("mandate_signed", { mandate_id: signed.id, correlation_id: correlationId });
        return page(c, { kind: "signed", definitionName: signed.definitionName, notAfter: signed.notAfter }, 200, correlationId);
      },
    });
  }

  return { mount, onStepUp };
}

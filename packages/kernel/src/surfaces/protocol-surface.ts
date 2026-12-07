/**
 * The kernel's protocol surface: `/jwks.json`, the authorization-server
 * metadata, `/authorize` (GET + POST), the provider callback and `/token`. Not capabilities: they run before a platform
 * token exists, so `ERR-01` exempts their error shape and the pipeline cannot
 * wrap them. The decisions live in the transport-free
 * `@yourfriendaaron/kernel/protocol/*`.
 *
 * This module is the entry a composition calls: it mounts `GET /jwks.json`
 * and the metadata document, then hands the four route groups to their own
 * modules in the order they are listed here (`protocol-assets.ts`,
 * `protocol-device.ts`, `protocol-authorize.ts`, `protocol-token.ts`), and
 * re-exports the names a composition imports. The shared request helpers live
 * in `protocol-shared.ts`.
 *
 * Unauthenticated routes and their protection (`SEC-01`, `SECURITY.md`):
 *   * `GET /jwks.json`: public verification material only.
 *   * `GET /.well-known/oauth-authorization-server`: static public metadata
 *     built from the issuer; no input is read.
 *   * `POST /device_authorization` (RFC 8628 §3.1): a screen with no token
 *     asks for a device/user code pair; it grants nothing until an
 *     administrator's audited `enroll_display` binds the user code. Its window
 *     is ten a minute per source address; the device-code grant's is twenty a
 *     minute for a live code the authenticated client owns and ten a minute per
 *     source address otherwise, and both keep a 300-a-minute total
 *     (`protocol-device.ts`, `CAP-17`).
 *   * `/authorize`, `/token`: PKCE `S256` (`JWT-16`), exact redirect matching,
 *     client validation, and a signed expiring flow cookie. `GET /authorize`
 *     proves the client and its redirect URI before the provider sign-in leg,
 *     so an unregistered request never reaches the provider. A request with
 *     no session is limited per caller address before that registry read, and
 *     a valid signed-in one per person and client
 *     (`@yourfriendaaron/kernel/protocol/authorize-limit`, `DP-50`); a spent window is answered
 *     `429` with `Retry-After`, as a body. `POST /authorize`
 *     is same-origin only (`sameOriginRefusal`), checked before anything else,
 *     and returns to the client through `consent-return-page.tsx`. `/token` takes the
 *     client secret in the form or the `Basic` header, never both, and a
 *     client id whose failed-secret window is spent is answered `429` with
 *     `Retry-After` before the scrypt compare (`@yourfriendaaron/kernel/protocol/client-secret`).
 *   * `GET /authorize/callback`: the URL carries only an opaque nonce, checked
 *     against the signed flow cookie before the code is redeemed.
 *   * `GET /consent.css`, `GET /admin.css`, `GET /fonts/:name`: fixed files
 *     behind an exact allowlist.
 *   * `GET`/`HEAD /favicon.svg`, `/favicon.ico`: one committed file per exact
 *     path; a query string is a 404, and no cookie or header is read.
 *   * `GET`/`HEAD /logo-<first 12 hex of its sha256>.svg`: the configured
 *     logo on the favicons' terms; `/logo.svg` and any other hash are a 404.
 *
 * SECURITY: nothing here logs a token, header, body or secret (`SEC-05`,
 * `JWT-08`). Refusals log only a fixed stage, a fixed reason and the request's
 * correlation id (`ERR-02`), which is returned in a header, never the OAuth body.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import type { Logger } from "@yourfriendaaron/capability";
import type { ConfirmationRefusal } from "../protocol/mandate-signing.js";
import { createSignIn } from "../identity/sign-in.js";
import type { SignInDeps } from "../identity/sign-in.js";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  authorizationServerMetadata,
} from "../protocol/metadata.js";
import { kernelSurfaces } from "./config.js";
import { mountProtocolAssets } from "./protocol-assets.js";
import { mountAuthorizeSurface } from "./protocol-authorize.js";
import { DEVICE_CODE_GRANT } from "../protocol/device.js";
import { mountDeviceSurface } from "./protocol-device.js";
import { pageThemeScope } from "./page-theme.js";
import { beginStepUp, kernelIssuer, nowOf, readKernelSession, setSecurityHeaders } from "./protocol-shared.js";
import type { EstablishSession, ProtocolSurfaceDeps, StepUpReturn } from "./protocol-shared.js";
import { sameOriginRefusal } from "./same-origin.js";
import { mountTokenSurface } from "./protocol-token.js";

export {
  DEVICE_AUTHORIZATION_PATH,
  DEVICE_CALLER_LIMIT,
  DEVICE_TOTAL_LIMIT,
  DeviceRouteThrottled,
  admitDeviceRoute,
  deviceThrottledResponse,
} from "./protocol-device.js";
export {
  CLIENT_METADATA_FINGERPRINT_FIELD,
  CORRELATION_HEADER,
  PROVIDER_EXCHANGE_DEADLINE_MS,
  SESSION_TTL_SECONDS,
  beginProviderSignIn,
  beginStepUp,
  clearCookie,
  logSessionRefused,
  readLiveSession,
  readKernelSession,
  sessionCookieName,
  setCookie,
} from "./protocol-shared.js";
export type {
  AuthorizeLimitDeps,
  CallbackRefusalStage,
  EstablishSession,
  JwksSource,
  ProtocolRefusalReason,
  ProtocolRefusalStage,
  ProtocolSurfaceDeps,
  ProviderConfig,
  SignInReturn,
  StepUpReturn,
} from "./protocol-shared.js";

export function mountProtocolSurface(app: Hono, deps: ProtocolSurfaceDeps): void {
  // First, so every page mounted after it renders in the request's theme.
  app.use(pageThemeScope);

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.get("/jwks.json", async (c) => {
    const document = await deps.signingKeys.jwks(nowOf(deps));
    setSecurityHeaders(c);
    // Revalidated on every use: an app trusts its copy five minutes from arrival
    // (`JWT-06` step 2), so a cache in front of the kernel must add no age to it.
    c.header("Cache-Control", "no-cache");
    return c.json(document);
  });

  // RFC 8414, unauthenticated (`SEC-01`, `SECURITY.md`): one document fixed at
  // mount from the issuer; the request's path, query, headers and body are not read.
  const served = authorizationServerMetadata(kernelIssuer(), deps.authorize.clientMetadata?.resolver.config, {
    identityAssertion: deps.token.identityAssertion !== undefined,
  });
  // Without displays the document names no device flow (`deviceFlow`).
  const { device_authorization_endpoint: _device, ...withoutDevice } = served;
  const metadata = JSON.stringify(
    deps.deviceFlow === false
      ? { ...withoutDevice, grant_types_supported: served.grant_types_supported.filter((grant) => grant !== DEVICE_CODE_GRANT) }
      : served,
  );
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.get(AUTHORIZATION_SERVER_METADATA_PATH, (c) => {
    setSecurityHeaders(c);
    c.header("Cache-Control", "public, max-age=300");
    return c.body(metadata, 200, { "content-type": "application/json" });
  });

  mountProtocolAssets(app, deps);
  mountDeviceSurface(app, deps);
  mountAuthorizeSurface(app, deps);
  mountTokenSurface(app, deps);
}

/**
 * The default sign-in wiring. `onRefused` (`ADR-0019` decision 5, `AUD-03`) and
 * `onSignedIn` (invite redemption) come from the composition's runtime. Omitted, the
 * gate still refuses and no grant is made: fail-closed.
 */
export function defaultEstablishSession(deps: Omit<SignInDeps, "verify">): EstablishSession {
  return createSignIn({ ...deps, provider: kernelSurfaces().identityProvider() });
}

export function createProtocolSurface(deps: ProtocolSurfaceDeps): Hono {
  const app = new Hono();
  mountProtocolSurface(app, deps);
  return app;
}

/** A surface's words for the step-up refusals: what the person is doing and what stays undone (`DSN-15`). */
export interface StepUpWording {
  /** "Confirm" or "Sign": the verb the person is asked to repeat. */
  act: string;
  /** "Confirming" or "Signing". */
  acting: string;
  /** "confirmation" or "signature". */
  thing: string;
  /** "confirmed" or "signed": what did not happen. */
  done: string;
  /** The message for a sign-in that was not fresh. */
  staleMessage: string;
  /** The action for a sign-in whose nonce did not match. */
  nonceAction: string;
}

export interface StepUpCopy {
  status: 403 | 503;
  message: string;
  action: string;
}

/** The refusals a step-up check can return, as the surface's wording words them: what happened, and what the person can do (`DSN-15`). */
export type StepUpRefusalReason = Extract<
  ConfirmationRefusal,
  | "step_up_failed"
  | "step_up_claim_missing"
  | "acr_missing"
  | "acr_not_accepted"
  | "auth_time_missing"
  | "auth_time_stale"
  | "nonce_mismatch"
  | "step_up_subject_mismatch"
  | "step_up_unconfigured"
  | "identity_provider_unavailable"
>;

/** The one copy table every confirming surface words its step-up refusals from. */
export function stepUpRefusalCopy(w: StepUpWording): Record<StepUpRefusalReason, StepUpCopy> {
  const again = `${w.act} again and sign in when asked.`;
  const noClaim: StepUpCopy = {
    status: 403,
    message: "Your sign-in did not show how you signed in.",
    action: `Ask your administrator to turn on the sign-in method ${w.acting.toLowerCase()} needs.`,
  };
  const stale: StepUpCopy = { status: 403, message: w.staleMessage, action: again };
  return {
    step_up_failed: { status: 403, message: "Your sign-in could not be checked.", action: again },
    step_up_claim_missing: noClaim,
    acr_missing: noClaim,
    acr_not_accepted: {
      status: 403,
      message: `${w.acting} needs a stronger sign-in than the one you used.`,
      action: `${w.act} again and sign in with your security key or authenticator.`,
    },
    auth_time_missing: stale,
    auth_time_stale: stale,
    nonce_mismatch: { status: 403, message: `Your sign-in did not match this ${w.thing}.`, action: w.nonceAction },
    step_up_subject_mismatch: { status: 403, message: "You signed in as someone else.", action: `${w.act} again and sign in as yourself.` },
    step_up_unconfigured: { status: 503, message: `${w.acting} is not available here yet.`, action: `Nothing was ${w.done}. Ask your administrator.` },
    identity_provider_unavailable: {
      status: 503,
      message: "Your organisation's sign-in cannot be reached right now.",
      action: `Nothing was ${w.done}. Try again in a few minutes.`,
    },
  };
}

/** What a surface hands both halves of its step-up: how it refuses and fails, in its own pages and log lines. */
export interface StepUpFlowSurface<R extends string = ConfirmationRefusal> {
  protocol: ProtocolSurfaceDeps;
  log: Logger;
  /** Answer a refusal for the id the flow named (`""` when it named none). */
  refuse: (c: Context, id: string, reason: R | ConfirmationRefusal, correlationId: string) => Response;
  /** Answer an unexpected throw at a named stage, logging the error's fields. */
  fail: (c: Context, stage: string, error: unknown, correlationId: string) => Response;
  /** The flow field naming the item the step-up is for (`inbox_item_id`, `mandate_id`). */
  idField: string;
}

/**
 * Start a step-up for one item: same-origin form (`SEC-30a`), the session
 * (never the bearer header, `SEC-17`), the form's fields, the item loaded and
 * checked for the session's person, then `beginStepUp` with the item, the
 * form's fields and the session subject in the signed flow. Every refusal
 * before the redirect is `not_found` for a missing session, field or item
 * (nothing tells a caller which), the item's own refusal otherwise, or
 * `step_up_unconfigured` when the deployment has no step-up.
 */
export async function startStepUpFlow<R extends string = ConfirmationRefusal>(
  c: Context,
  surface: StepUpFlowSurface<R>,
  input: {
    id: string;
    correlationId: string;
    /** The kernel's own origin, the only one the form may come from. */
    origin: string;
    /** The `page` field of the origin refusal's log line. */
    pageName: string;
    /** The form's fields, or `undefined` when one is missing or malformed. */
    readFields: () => Promise<Record<string, string> | undefined>;
    /** The item for this person, refused with its own reason when it is not one they may act on. Throws are answered as a failure at stage `view`. */
    loadAndCheck: (subject: string) => Promise<R | undefined>;
  },
): Promise<Response> {
  const { id, correlationId } = input;
  const origin = sameOriginRefusal(c, input.origin);
  if (origin !== undefined) {
    surface.log.internal("admin_page_refused", { page: input.pageName, stage: "origin", reason: origin, correlation_id: correlationId });
    return surface.refuse(c, id, "not_found", correlationId);
  }
  const session = await readKernelSession(surface.protocol, c, surface.log, correlationId);
  const fields = await input.readFields();
  if (session === undefined || fields === undefined) return surface.refuse(c, id, "not_found", correlationId);
  let refusal: R | undefined;
  try {
    refusal = await input.loadAndCheck(session.subject);
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- surface.fail logs admin_page_failed with the error's fields
  } catch (error) {
    return surface.fail(c, "view", error, correlationId);
  }
  if (refusal !== undefined) return surface.refuse(c, id, refusal, correlationId);
  const started = beginStepUp(c, surface.protocol, { [surface.idField]: id, ...fields, subject: session.subject });
  return started ?? surface.refuse(c, id, "step_up_unconfigured", correlationId);
}

/**
 * Finish a step-up the provider returned: the flow is the kernel's own signed
 * envelope, and the session must still be the person who started it (a
 * missing id, subject or start time, or another person, is `not_found`). A
 * cancelled sign-in is `step_up_failed`, a missing ID token
 * `identity_provider_unavailable`; `stepUp` checks the token by hand and its
 * refusal is the answer; only then `finalAction` runs, once, with the flow's
 * values. A throw from `stepUp` or `finalAction` is answered as a failure at
 * stage `step_up` or `finalStage`.
 */
export async function finishStepUpFlow<R extends string = ConfirmationRefusal>(
  c: Context,
  surface: StepUpFlowSurface<R>,
  returned: StepUpReturn,
  input: {
    stepUp: (idToken: string, expected: { nonce: string; startedAt: Date; subject: string }) => Promise<ConfirmationRefusal | undefined>;
    /** The act the step-up authorises, given the item id, the session subject and the flow's string fields. */
    finalAction: (args: { id: string; subject: string; text: (name: string) => string }) => Promise<Response>;
    /** The stage name a throw from `finalAction` is logged at. */
    finalStage: string;
  },
): Promise<Response> {
  const { flow, correlationId } = returned;
  const text = (name: string): string => (typeof flow[name] === "string" ? (flow[name] as string) : "");
  const id = text(surface.idField);
  const subject = text("subject");
  const startedAt = new Date(text("startedAt"));
  const session = await readKernelSession(surface.protocol, c, surface.log, correlationId);
  if (id === "" || subject === "" || Number.isNaN(startedAt.getTime()) || session?.subject !== subject) {
    return surface.refuse(c, id, "not_found", correlationId);
  }
  if (returned.cancelled === true) return surface.refuse(c, id, "step_up_failed", correlationId);
  if (returned.idToken === undefined) return surface.refuse(c, id, "identity_provider_unavailable", correlationId);
  let refusal: ConfirmationRefusal | undefined;
  try {
    refusal = await input.stepUp(returned.idToken, { nonce: text("oidcNonce"), startedAt, subject });
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- surface.fail logs admin_page_failed with the error's fields
  } catch (error) {
    return surface.fail(c, "step_up", error, correlationId);
  }
  if (refusal !== undefined) return surface.refuse(c, id, refusal, correlationId);
  try {
    return await input.finalAction({ id, subject, text });
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- surface.fail logs admin_page_failed with the error's fields
  } catch (error) {
    return surface.fail(c, input.finalStage, error, correlationId);
  }
}

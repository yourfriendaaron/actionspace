/**
 * The authorization surface: `GET /authorize`, `GET /authorize/callback` and
 * `POST /authorize`. Not capabilities: they run before a platform token
 * exists, so `ERR-01` exempts their error shape and the pipeline cannot wrap
 * them. The decisions live in the transport-free
 * `@yourfriendaaron/kernel/protocol/*`.
 *
 * Unauthenticated routes and their protection (`SEC-01`, `SECURITY.md`):
 *   * `/authorize`: PKCE `S256` (`JWT-16`), exact redirect matching, client
 *     validation, and a signed expiring flow cookie. `GET /authorize` proves
 *     the client and its redirect URI before the provider sign-in leg, so an
 *     unregistered request never reaches the provider. A request with no
 *     session is limited per caller address before that registry read, and a
 *     valid signed-in one per person and client
 *     (`@yourfriendaaron/kernel/protocol/authorize-limit`, `DP-50`); a spent
 *     window is answered `429` with `Retry-After`, as a body. `POST
 *     /authorize` is same-origin only (`sameOriginRefusal`), checked before
 *     anything else, and returns to the client through
 *     `consent-return-page.tsx`.
 *   * `GET /authorize/callback`: the URL carries only an opaque nonce, checked
 *     against the signed flow cookie before the code is redeemed.
 *
 * SECURITY: nothing here logs a token, header, body or secret (`SEC-05`,
 * `JWT-08`). Refusals log only a fixed stage, a fixed reason and the request's
 * correlation id (`ERR-02`), which is returned in a header, never the OAuth
 * body.
 */

import type { Context } from "hono";
import type { Hono } from "hono";
import { clientIp } from "@yourfriendaaron/capability/rest";
import { InvalidToken, OutboundResponseTooLarge, codeFor, errorLogFields, fetchWithDeadline, isErrorCode } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import {
  SignInRefused,
  SignInSessionFailed,
  SignInVerificationFailed,
} from "../identity/provider.js";
import type { SignInFailureReason } from "../identity/provider.js";
import type { SignInResult } from "../identity/sign-in.js";
import {
  OAuthError,
  oauthErrorBody,
  oauthErrorStatus,
  signState,
  stateNonceMatches,
  verifyState,
} from "../protocol/oauth.js";
import {
  checkClientBeforeSignIn,
  codeRedirectUrl,
  errorRedirectUrl,
  issueAuthorizationCode,
  maySkipConsent,
  refusesForNoGrant,
  resolveRegisteredClient,
  validateAuthorizationRequest,
} from "../protocol/authorize.js";
import type {
  AuthorizationRequest,
  AuthorizeDeps,
  ResolvedAuthorization,
} from "../protocol/authorize.js";
import { AuthorizeThrottled, createAuthorizeLimits } from "../protocol/authorize-limit.js";
import { ClientMetadataRefused, ClientMetadataThrottled } from "../protocol/client-metadata.js";
import { isLoopbackRedirect } from "../protocol/redirect-uri.js";
import { consentPage } from "./consent-page.js";
import { noAccessPage } from "./no-access-page.js";
import type { ConsentPageInput } from "./consent-page.js";
import { consentReturnPage } from "./consent-return-page.js";
import { kernelSurfaces } from "./config.js";
import { kernelIdentity } from "../identity/policy.js";
import { sameOriginRefusal } from "./same-origin.js";
import {
  CLIENT_METADATA_FINGERPRINT_FIELD,
  PROVIDER_EXCHANGE_DEADLINE_MS,
  SESSION_TTL_SECONDS,
  asOAuthError,
  logUnexpected,
  beginProtocolRequest,
  beginProviderSignIn,
  clearCookie,
  isSignInReturn,
  flowCookieFor,
  flowCookieName,
  heldFlowCookies,
  kernelIssuer,
  logRefusal,
  nowOf,
  parseFormBody,
  readCookie,
  readKernelSession,
  sessionCookieName,
  setCookie,
  setSecurityHeaders,
} from "./protocol-shared.js";
import type {
  CallbackRefusalStage,
  ProtocolRefusalReason,
  ProviderConfig,
  ProtocolSurfaceDeps,
} from "./protocol-shared.js";
import { formBodyLimit } from "./form-body.js";

/** `JWT-16`: the audience the token request names is carried through the flow. */
const AUTHORIZE_PARAMETERS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "prompt",
] as const;

/**
 * The most the request values signed into the flow cookie may hold, each and
 * as the JSON the cookie seals: the cookie rides in a browser's 4 KB budget,
 * and an oversized `Set-Cookie` is dropped, failing the sign-in at the
 * callback. Measured as JSON, so escaping counts; the sealed envelope's base64
 * and its other fields keep the cookie under 4 KB.
 */
const MAX_FLOW_PARAMETER_LENGTH = 1024;
const MAX_FLOW_PARAMETERS_JSON_BYTES = 2048;

function authorizationRequest(params: Record<string, string | undefined>): AuthorizationRequest {
  for (const name of AUTHORIZE_PARAMETERS) {
    if ((params[name]?.length ?? 0) > MAX_FLOW_PARAMETER_LENGTH) {
      throw new OAuthError("invalid_request", `The ${name} parameter is too long.`);
    }
  }
  const sealed = Object.fromEntries(AUTHORIZE_PARAMETERS.map((name) => [name, params[name]]));
  if (Buffer.byteLength(JSON.stringify(sealed), "utf8") > MAX_FLOW_PARAMETERS_JSON_BYTES) {
    throw new OAuthError("invalid_request", "The authorization request is too long.");
  }
  return {
    responseType: params["response_type"] ?? "",
    clientId: params["client_id"] ?? "",
    redirectUri: params["redirect_uri"] ?? "",
    scope: params["scope"],
    state: params["state"],
    codeChallenge: params["code_challenge"],
    codeChallengeMethod: params["code_challenge_method"],
    resource: params["resource"],
    prompt: params["prompt"],
  };
}

/**
 * How `/authorize` hands the browser back to a client: a `302` on `GET`, a
 * plain navigation; the return page on `POST`, because the consent form's
 * `form-action 'self'` blocks its own cross-origin redirect.
 */
type ClientReturn = "redirect" | "page";

/** Send the browser to a proven client redirect URI the way `how` names. */
function returnToClient(c: Context, href: string, how: ClientReturn): Response {
  setSecurityHeaders(c);
  if (how === "redirect") return c.redirect(href, 302);
  return c.html(consentReturnPage(href), 200);
}

function protocolError(
  c: Context,
  error: OAuthError,
  redirectUri: string | undefined,
  state: string | undefined,
  correlationId: string,
  log: Logger,
  how: ClientReturn = "redirect",
) {
  logRefusal("authorize", error.code, correlationId, log, error);
  setSecurityHeaders(c);
  if (redirectUri !== undefined && redirectUri !== "") {
    return returnToClient(c, errorRedirectUrl(redirectUri, error, state), how);
  }
  return c.json(oauthErrorBody(error), oauthErrorStatus(error.code) as 400);
}

/**
 * A spent `/authorize` window: `429` with the limiter's wait (RFC 6585 §4,
 * `API-17`) and the RFC body, to the user agent. Never a redirect, proven
 * redirect URI or not: the answer is about the request rate, not the client's
 * request, and a redirect would spend the client's own endpoint on it.
 */
function authorizeThrottled(
  c: Context,
  error: AuthorizeThrottled | ClientMetadataThrottled,
  correlationId: string,
  log: Logger,
): Response {
  logRefusal(
    "authorize",
    error instanceof AuthorizeThrottled ? `authorize_${error.bound}_throttled` : "client_metadata_throttled",
    correlationId,
    log,
  );
  setSecurityHeaders(c);
  c.header("Retry-After", String(error.retryAfterSeconds));
  return c.json(oauthErrorBody(error), 429);
}

/** Refuse a callback stage: log, then the fixed RFC body (`ERR-01`, `JWT-07`). */
function callbackRefusal(
  c: Context,
  error: OAuthError,
  stage: CallbackRefusalStage,
  reason: ProtocolRefusalReason,
  correlationId: string,
  log: Logger,
) {
  logRefusal(stage, reason, correlationId, log);
  return c.json(oauthErrorBody(error), oauthErrorStatus(error.code) as 400);
}

/** The allowlisted reason for a throw from `establishSession`; never reads the error's message (`SEC-05`). */
function sessionFailureReason(error: unknown): SignInFailureReason {
  if (error instanceof SignInVerificationFailed) return error.signInReason;
  if (error instanceof SignInSessionFailed) return error.reason;
  if (error instanceof SignInRefused) {
    // Exhaustive: a new reason is a compile error. A forged value gets `unknown`,
    // not a throw, because this runs inside the callback's catch.
    switch (error.refusal.reason) {
      case "guest_marker":
        return "refused_guest";
      case "foreign_domain":
        return "refused_foreign_domain";
      default:
        return unreachableRefusalReason(error.refusal.reason);
    }
  }
  return "unknown";
}

/**
 * The operator's line for a sign-in the kernel itself failed, beside the
 * refusal's fixed reason: the failure's class alone, because its message can
 * quote the person's address (`OBS-09`). A sign-in the kernel refused writes none.
 */
function logSignInFailure(error: unknown, correlationId: string, log: Logger): void {
  if (error instanceof SignInRefused || error instanceof InvalidToken) return;
  const cause = error instanceof SignInSessionFailed ? error.cause : error;
  if (cause === undefined) return;
  const code = codeFor(cause);
  log.internal("admin_page_failed", {
    page: "sign_in",
    stage: sessionFailureReason(error),
    code: isErrorCode(code) ? code : "internal_error",
    correlation_id: correlationId,
    error_name: errorLogFields(cause).error_name,
  });
}

function unreachableRefusalReason(value: never): SignInFailureReason {
  void value;
  return "unknown";
}

/** Distinct from the transport-failure message, and never the provider's own error (`JWT-07`). */
const PROVIDER_EXCHANGE_FAILED =
  "The sign-in exchange with the identity provider did not complete.";

class ProviderExchangeError extends Error {
  constructor() {
    super(PROVIDER_EXCHANGE_FAILED);
    this.name = "ProviderExchangeError";
  }
}

/**
 * The provider code-to-token exchange. The confidential client sends both PKCE
 * (`JWT-16`) and `client_secret`. Only `id_token` is read from the response, so
 * nothing else the provider sent can reach a log or a response.
 */
async function exchangeProviderCode(
  provider: ProviderConfig,
  code: string,
  verifier: string,
  logger: Logger,
  correlationId: string,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: provider.clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: provider.redirectUri,
    code_verifier: verifier,
    client_secret: provider.clientSecret,
  });
  // The one deadline also bounds the body read, which stops at the cap; redirects
  // are refused so the client secret is never carried to another origin. No
  // retry: the code is single-use, so a resent POST the provider already
  // redeemed is refused, and nothing deduplicates it (`ARCH-21b`).
  let response: Response;
  try {
    response = await fetchWithDeadline(provider.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "error",
      deadlineMs: provider.timeoutMs ?? PROVIDER_EXCHANGE_DEADLINE_MS,
      maxBytes: PROVIDER_BODY_MAX_BYTES,
      retry: false,
      logger,
      target: "provider_token",
      correlationId,
    });
  } catch (error) {
    if (error instanceof OutboundResponseTooLarge) throw new ProviderExchangeError();
    throw error;
  }
  if (!response.ok) throw new ProviderExchangeError();
  const payload = parseJsonObject(await response.text());
  const idToken = payload["id_token"];
  if (typeof idToken !== "string" || idToken === "") throw new ProviderExchangeError();
  return idToken;
}

/** The most a provider's token answer may be: its `id_token` is the only field read. */
const PROVIDER_BODY_MAX_BYTES = 64 * 1024;

/** The provider's answer as a JSON object; anything else is a refused exchange. */
function parseJsonObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProviderExchangeError();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ProviderExchangeError();
  return parsed as Record<string, unknown>;
}

export function mountAuthorizeSurface(app: Hono, deps: ProtocolSurfaceDeps): void {
  const log = deps.logger ?? kernelSurfaces().logger();

  /**
   * The redirect target for an error with no signed-in person, only once the
   * URI is proven registered for a registered client (RFC 6749 §4.1.2.1);
   * otherwise this is an open redirect. A client_id URL's document is never
   * fetched for a caller with no session, so its redirect is never proven here.
   */
  async function provenRedirect(
    deps: AuthorizeDeps,
    request: AuthorizationRequest,
  ): Promise<string | undefined> {
    if (request.redirectUri === "" || request.clientId === "") return undefined;
    try {
      return (await checkClientBeforeSignIn(deps, request)).provenRedirectUri;
    } catch (error) {
      if (error instanceof OAuthError) return undefined;
      throw error;
    }
  }

  /**
   * The consent page for a resolved request. A metadata client is named by its
   * document and shown with where it is published and where the code goes,
   * and the form carries the document's fingerprint, so a POST that resolves
   * another document asks again rather than recording it.
   */
  function consentResponse(
    c: Context,
    request: AuthorizationRequest,
    resolved: ResolvedAuthorization,
    params: Record<string, string | undefined>,
  ): Response {
    setSecurityHeaders(c);
    const metadata = resolved.metadata;
    const page: ConsentPageInput = {
      clientName: metadata?.clientName ?? resolved.client.name,
      ...(metadata === undefined
        ? {}
        : {
            clientHost: metadata.host,
            redirectHost: new URL(request.redirectUri).host,
            loopbackRedirect: isLoopbackRedirect(request.redirectUri),
          }),
      requested: resolved.requestedScopes,
      granted: resolved.grantedScopes,
      hasConsent: resolved.hasConsent,
      fields: {
        ...Object.fromEntries(
          AUTHORIZE_PARAMETERS.map((name) => [name, params[name] ?? ""]).filter((entry) => entry[1] !== ""),
        ),
        ...(metadata === undefined ? {} : { [CLIENT_METADATA_FINGERPRINT_FIELD]: metadata.fingerprint }),
      },
    };
    return c.html(consentPage(page));
  }

  /**
   * The no-access page for a person who holds no scope on the app an agent
   * client asks for (`refusesForNoGrant`): `403`, naming the app, the client
   * with the host its document is published at, and who can grant access.
   */
  async function noAccessResponse(c: Context, resolved: ResolvedAuthorization, correlationId: string): Promise<Response> {
    logRefusal("authorize", "no_access", correlationId, log);
    setSecurityHeaders(c);
    const app = resolved.resourceApp.name;
    const granters = (await deps.authorize.granters?.()) ?? [];
    return c.html(
      noAccessPage({
        appLabel: kernelIdentity().apps.find((definition) => definition.name === app)?.label ?? app,
        clientName: resolved.metadata?.clientName ?? resolved.client.name,
        ...(resolved.metadata === undefined ? {} : { clientHost: resolved.metadata.host }),
        granters: granters.map((granter) => ({ name: granter.displayName, email: granter.email })),
      }),
      403,
    );
  }

  const limits = createAuthorizeLimits(deps.authorizeLimit.limiter, deps.stateSecret, kernelSurfaces().authorizeLimits);
  const trustedProxyHops = deps.authorizeLimit.trustedProxyHops;

  /**
   * The caller's address for the per-caller limit: the entry the trusted hop
   * wrote, by the derivation the audit address uses. The kernel's listener
   * passes no socket peer, so a request without that entry has no address and
   * shares one bucket.
   */
  function callerAddress(c: Context): string | undefined {
    return clientIp(c.req.header("x-forwarded-for"), undefined, trustedProxyHops);
  }

  /**
   * `proven` is the redirect URI `resolveRegisteredClient` proved on this
   * request, if it got that far: the client is never resolved a second time to
   * answer its own failure, and a refused or throttled metadata client has none.
   */
  function authorizeFailure(
    c: Context,
    error: unknown,
    request: AuthorizationRequest,
    proven: string | undefined,
    correlationId: string,
    refusalLog: Logger,
    how: ClientReturn,
  ): Response {
    if (error instanceof AuthorizeThrottled || error instanceof ClientMetadataThrottled) {
      return authorizeThrottled(c, error, correlationId, refusalLog);
    }
    logUnexpected(c, error, correlationId, refusalLog);
    return protocolError(
      c,
      asOAuthError(error),
      error instanceof ClientMetadataRefused ? undefined : proven,
      request.state,
      correlationId,
      refusalLog,
      how,
    );
  }

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.get("/authorize", async (c) => {
    const correlationId = beginProtocolRequest(c);
    const params = c.req.query();
    let request: AuthorizationRequest;
    try {
      request = authorizationRequest(params);
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      return protocolError(c, error, undefined, undefined, correlationId, log);
    }

    const session = await readKernelSession(deps, c, log, correlationId);
    if (session === undefined) {
      // No session: the client and its redirect URI are proven before the
      // provider leg, so an unregistered request never reaches the provider.
      // A refusal from this check has no proven redirect URI by definition,
      // so it is answered as a body without a second registry read. The
      // caller's window is taken first, so a request past it reads no registry
      // row. It is the only window this leg takes: one keyed on the client
      // would be spent by callers with no session, for every person.
      try {
        await limits.admitCaller(callerAddress(c));
        // Nothing is fetched and no row written for a caller with no session.
        await checkClientBeforeSignIn(deps.authorize, request);
      } catch (error) {
        if (error instanceof AuthorizeThrottled || error instanceof ClientMetadataThrottled) {
          return authorizeThrottled(c, error, correlationId, log);
        }
        if (!(error instanceof OAuthError)) throw error;
        return protocolError(c, error, undefined, request.state, correlationId, log);
      }
      // The request rides the signed flow cookie.
      const started = beginProviderSignIn(
        c,
        deps,
        "/authorize",
        Object.fromEntries(
          AUTHORIZE_PARAMETERS.map((name) => [name, params[name]]).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      );
      if (started !== undefined) return started;
      return protocolError(
        c,
        new OAuthError("access_denied", "Sign-in is not configured for this deployment."),
        undefined,
        request.state,
        correlationId,
        log,
      );
    }

    let proven: string | undefined;
    try {
      const client = await resolveRegisteredClient(deps.authorize, request, correlationId);
      proven = request.redirectUri;
      const resolved = await validateAuthorizationRequest(deps.authorize, request, session.subject, correlationId, client);
      await limits.admitPerson(resolved.client.id, resolved.subject);
      if (refusesForNoGrant(resolved)) return await noAccessResponse(c, resolved, correlationId);
      if (deps.onConsentRenewed !== undefined && maySkipConsent(request, resolved)) {
        // The stored approval covers every resolved scope: renew it and issue.
        const { code } = await issueAuthorizationCode(deps.authorize, request, resolved, session);
        await deps.onConsentRenewed(resolved.subject, resolved.client.id, correlationId);
        return returnToClient(c, codeRedirectUrl(request.redirectUri, code, request.state), "redirect");
      }
      return consentResponse(c, request, resolved, params);
    } catch (error) {
      return authorizeFailure(c, error, request, proven, correlationId, log, "redirect");
    }
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.get("/authorize/callback", async (c) => {
    const correlationId = beginProtocolRequest(c);
    const params = c.req.query();
    setSecurityHeaders(c);
    if (deps.provider === undefined || deps.establishSession === undefined) {
      return callbackRefusal(
        c,
        new OAuthError("access_denied", "Sign-in is not configured."),
        "unconfigured",
        "not_configured",
        correlationId,
        log,
      );
    }
    const state = params["state"];
    // The cookie of the sign-in `state` names, else the one under the bare name.
    const named = state === undefined ? undefined : flowCookieFor(state);
    const own = named !== undefined && readCookie(c, named) !== undefined ? named : undefined;
    const flow = readCookie(c, own ?? flowCookieName());
    // Only this sign-in's own callback can name its cookie, so it is spent here whatever the answer.
    if (own !== undefined) clearCookie(c, own);
    const bare = !params["code"] && !state && params["error"] === undefined;
    if (flow === undefined || state === undefined || bare) {
      return callbackRefusal(
        c,
        new OAuthError("invalid_request", "The sign-in state did not verify."),
        "flow_state",
        bare ? "no_params" : state === undefined && heldFlowCookies(c).length > 0 ? "missing_state" : "missing_flow_cookie",
        correlationId,
        log,
      );
    }
    let payload: Record<string, unknown>;
    try {
      payload = verifyState(deps.stateSecret, flow, { now: nowOf(deps) });
    } catch (error) {
      return callbackRefusal(c, asOAuthError(error), "state_verify", "state_invalid", correlationId, log);
    }
    // The flow cookie's envelope is `kind: "provider"`, or `kind: "step_up"`
    // where a confirmation surface is mounted; a session envelope in its
    // place is a confused cookie, not this flow's state.
    const stepUp = payload["kind"] === "step_up" && deps.onStepUp !== undefined;
    if (payload["kind"] !== "provider" && !stepUp) {
      return callbackRefusal(
        c,
        new OAuthError("invalid_request", "The sign-in state did not verify."),
        "state_verify",
        "state_wrong_kind",
        correlationId,
        log,
      );
    }
    if (!stateNonceMatches(payload["stateNonce"], state)) {
      // Covers a tampered or replayed nonce; refused before the bare cookie is
      // cleared or the code redeemed.
      return callbackRefusal(
        c,
        new OAuthError("invalid_request", "The sign-in state did not verify."),
        "state_nonce",
        "nonce_mismatch",
        correlationId,
        log,
      );
    }
    if (own === undefined) clearCookie(c, flowCookieName());

    const code = params["code"];
    if (code === undefined && stepUp && deps.onStepUp !== undefined) {
      // A step-up the person cancelled at the provider goes back to the confirmation page, which refuses it.
      logRefusal("code_missing", "missing_code", correlationId, log);
      return deps.onStepUp(c, { idToken: undefined, cancelled: true, flow: payload, correlationId });
    }
    if (code === undefined) {
      return callbackRefusal(
        c,
        new OAuthError("access_denied", "Sign-in was not completed."),
        "code_missing",
        "missing_code",
        correlationId,
        log,
      );
    }
    let idToken: string;
    try {
      idToken = await exchangeProviderCode(deps.provider, code, String(payload["verifier"] ?? ""), log, correlationId);
    } catch (error) {
      if (stepUp && deps.onStepUp !== undefined) {
        // A provider that is down refuses the confirmation; the page says so (as-fsy.6).
        logRefusal(
          "exchange",
          error instanceof ProviderExchangeError ? "provider_exchange_failed" : "provider_exchange_transport_failed",
          correlationId,
          log,
        );
        return deps.onStepUp(c, { idToken: undefined, flow: payload, correlationId });
      }
      // A provider rejection and a transport failure log different classes;
      // nothing from the provider is logged or echoed (`JWT-07`, `SEC-05`).
      logRefusal(
        "exchange",
        error instanceof ProviderExchangeError
          ? "provider_exchange_failed"
          : "provider_exchange_transport_failed",
        correlationId,
        log,
      );
      return c.json(
        oauthErrorBody(
          new OAuthError(
            "access_denied",
            error instanceof ProviderExchangeError
              ? PROVIDER_EXCHANGE_FAILED
              : "Sign-in could not be completed.",
          ),
        ),
        400,
      );
    }
    // A step-up proves a fresh login for one confirmation; it starts no session.
    if (stepUp && deps.onStepUp !== undefined) {
      return deps.onStepUp(c, { idToken, flow: payload, correlationId });
    }
    // The session dates from before the person is read, so one that
    // `end_person_sessions` races is older than its cut-off and ends with it.
    const sessionFrom = nowOf(deps);
    let established: SignInResult;
    try {
      established = await deps.establishSession(idToken, correlationId);
    } catch (error) {
      // After `end_person_sessions` the provider's own sign-in proves nothing:
      // ask it once for a fresh login, to the same return target; a fresh leg
      // that still brings none is refused, never asked again.
      if (
        error instanceof SignInSessionFailed &&
        (error.reason === "fresh_login_auth_time_missing" || error.reason === "fresh_login_auth_time_stale")
      ) {
        if (payload["freshLogin"] === true) {
          return callbackRefusal(
            c,
            new OAuthError("access_denied", "Sign in again at your identity provider."),
            "session",
            error.reason,
            correlationId,
            log,
          );
        }
        // Not a refusal: the person is on their way to a fresh login (`IDN-10a`).
        log.internal("kernel.protocol.fresh_login_asked", { reason: error.reason, correlation_id: correlationId });
        const returnTo = payload["returnTo"];
        const restarted = beginProviderSignIn(
          c,
          deps,
          isSignInReturn(returnTo, deps) ? returnTo : "/authorize",
          (payload["params"] ?? {}) as Record<string, string>,
          true,
        );
        if (restarted !== undefined) return restarted;
      }
      logSignInFailure(error, correlationId, log);
      // Fixed `access_denied`; the reason goes only to the log (`JWT-07`, `SEC-05`).
      return callbackRefusal(
        c,
        new OAuthError("access_denied", "Sign-in could not be completed."),
        "session",
        sessionFailureReason(error),
        correlationId,
        log,
      );
    }
    // One constant for the envelope `exp` and the cookie `Max-Age`.
    setCookie(
      c,
      sessionCookieName(),
      signState(
        deps.stateSecret,
        { kind: "session", sub: established.subject },
        { now: sessionFrom, ttlSeconds: SESSION_TTL_SECONDS },
      ),
      SESSION_TTL_SECONDS,
    );

    // An admin page, the inbox, a signing page or an app's open page returns to its own path; every other flow resumes `/authorize`.
    const returnTo = payload["returnTo"];
    if (isSignInReturn(returnTo, deps) && returnTo !== "/authorize") {
      return c.redirect(`${kernelIssuer()}${returnTo}`, 302);
    }
    const original = (payload["params"] ?? {}) as Record<string, string>;
    const target = new URL(`${kernelIssuer()}/authorize`);
    for (const [name, value] of Object.entries(original)) target.searchParams.set(name, value);
    return c.redirect(target.toString(), 302);
  });

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.post("/authorize", formBodyLimit, async (c) => {
    const correlationId = beginProtocolRequest(c);
    // Only the consent page's own form may record a consent (`SEC-17`). Answered
    // here, never at the client, because no parameter is proven yet.
    const refusal = sameOriginRefusal(c, new URL(kernelIssuer()).origin);
    if (refusal !== undefined) {
      logRefusal("authorize", refusal, correlationId, log);
      setSecurityHeaders(c);
      return c.json(
        oauthErrorBody(new OAuthError("access_denied", "The request did not come from the consent page.")),
        403,
      );
    }
    let params: Record<string, string>;
    let request: AuthorizationRequest;
    try {
      params = await parseFormBody(c);
      request = authorizationRequest(params);
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      return protocolError(c, error, undefined, undefined, correlationId, log, "page");
    }
    const session = await readKernelSession(deps, c, log, correlationId);
    if (session === undefined) {
      // The caller's window first, exactly as the GET's sessionless leg: a
      // request past it reads no registry row and fetches no document.
      try {
        await limits.admitCaller(callerAddress(c));
      } catch (error) {
        if (error instanceof AuthorizeThrottled || error instanceof ClientMetadataThrottled) {
          return authorizeThrottled(c, error, correlationId, log);
        }
        throw error;
      }
      return protocolError(
        c,
        new OAuthError("invalid_request", "The session has expired; sign in again."),
        await provenRedirect(deps.authorize, request),
        request.state,
        correlationId,
        log,
        "page",
      );
    }
    let proven: string | undefined;
    try {
      const client = await resolveRegisteredClient(deps.authorize, request, correlationId);
      proven = request.redirectUri;
      const resolved = await validateAuthorizationRequest(deps.authorize, request, session.subject, correlationId, client);
      await limits.admitPerson(resolved.client.id, resolved.subject);
      if (refusesForNoGrant(resolved)) return await noAccessResponse(c, resolved, correlationId);
      if (params["decision"] === "deny") {
        return protocolError(
          c,
          new OAuthError("access_denied", "The resource owner denied the request."),
          request.redirectUri,
          request.state,
          correlationId,
          log,
          "page",
        );
      }
      // Only the page's own Approve button records a consent; a missing or
      // unrecognized decision asks again rather than recording anything.
      if (params["decision"] !== "approve") {
        return consentResponse(c, request, resolved, params);
      }
      // The person approved the document the page showed; another one now
      // stands behind the client_id, so they are asked again, never recorded.
      if (
        resolved.metadata !== undefined &&
        params[CLIENT_METADATA_FINGERPRINT_FIELD] !== resolved.metadata.fingerprint
      ) {
        return consentResponse(c, request, resolved, params);
      }
      // Consent is persisted and the single-use code issued here only.
      const { code } = await issueAuthorizationCode(deps.authorize, request, resolved, session);
      if (deps.onConsentSubmitted !== undefined) {
        await deps.onConsentSubmitted(
          resolved.subject,
          resolved.client.id,
          resolved.grantedScopes.length,
          correlationId,
        );
      }
      return returnToClient(c, codeRedirectUrl(request.redirectUri, code, request.state), "page");
    } catch (error) {
      return authorizeFailure(c, error, request, proven, correlationId, log, "page");
    }
  });
}

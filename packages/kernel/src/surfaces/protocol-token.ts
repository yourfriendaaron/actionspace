/**
 * The token surface: `POST /token` and `POST /revoke`. Not capabilities: they
 * run before a platform token exists, so `ERR-01` exempts their error shape
 * and the pipeline cannot wrap them. The decisions live in the
 * transport-free `@yourfriendaaron/kernel/protocol/*`.
 *
 * Unauthenticated routes and their protection (`SEC-01`, `SECURITY.md`):
 *   * `/token`: takes the client secret in the form or the `Basic` header,
 *     never both, and a client id whose failed-secret window is spent is
 *     answered `429` with `Retry-After` before the scrypt compare
 *     (`@yourfriendaaron/kernel/protocol/client-secret`). Its device-code
 *     grant (RFC 8628 §3.4) also takes the device route's two windows, after
 *     the client authenticates: twenty a minute for the digest of a stored,
 *     unexpired, unconsumed code issued to that client, ten a minute on the
 *     source address for every other presentation (an unauthenticated client
 *     included), and three hundred in total (`protocol-device.ts`).
 *   * `/revoke`: RFC 7009, the server half of sign-out (`SEC-22`). The client
 *     authenticates as at `/token` and presents a token under the RFC's
 *     parameter name; the kernel revokes the family it was issued to that
 *     client for, answers `200` either way, and audits a person family's
 *     subject as `acting_for` once, when this call ended the family. A
 *     display's family ends the same way and records `logout` on its rows; a
 *     display is no person, so no `end_session` row is written.
 *   * A metadata client whose fetch window is spent has no fresh document to
 *     authenticate against: both answer `503` `temporarily_unavailable` with
 *     `Retry-After` (`protocol/client-metadata.ts`).
 *   * A mint whose person's account the identity provider could not confirm
 *     past the gate's grace answers `503` `temporarily_unavailable` with
 *     `Retry-After` (`identity/account-standing.ts`); an app keeps its
 *     session (`IDN-09b`).
 *
 * SECURITY: nothing here logs a token, header, body or secret (`SEC-05`,
 * `JWT-08`). Refusals log only a fixed stage, a fixed reason and the request's
 * correlation id (`ERR-02`), which is returned in a header, never the OAuth
 * body.
 */

import type { Context, Hono } from "hono";
import { InvalidToken, codeFor, errorLogFields, isErrorCode } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import {
  ClientAuthThrottled,
  oauthErrorBody,
  oauthErrorStatus,
  OAuthError,
} from "../protocol/oauth.js";
import { ClientMetadataThrottled } from "../protocol/client-metadata.js";
import { tokenClientCredentials } from "../protocol/client-auth.js";
import { DEVICE_CODE_GRANT } from "../protocol/device.js";
import { AccountStandingUnavailable } from "../protocol/token-issue.js";
import { handleTokenRequest, revokeRefreshToken } from "../protocol/token.js";
import type { DeviceGrantAdmission, TokenRequest } from "../protocol/token.js";
import { kernelSurfaces } from "./config.js";
import { DeviceRouteThrottled, admitDeviceRoute, deviceThrottledResponse } from "./protocol-device.js";
import {
  asOAuthError,
  logUnexpected,
  beginProtocolRequest,
  logRefusal,
  parseFormBody,
  setSecurityHeaders,
} from "./protocol-shared.js";
import type { ProtocolRefusalStage, ProtocolSurfaceDeps } from "./protocol-shared.js";
import { formBodyLimit } from "./form-body.js";

function tokenRequest(params: Record<string, string | undefined>): TokenRequest {
  return {
    grantType: params["grant_type"],
    clientId: params["client_id"],
    clientSecret: params["client_secret"],
    code: params["code"],
    codeVerifier: params["code_verifier"],
    redirectUri: params["redirect_uri"],
    refreshToken: params["refresh_token"],
    deviceCode: params["device_code"],
    scope: params["scope"],
    resource: params["resource"],
    subjectToken: params["subject_token"],
    subjectTokenType: params["subject_token_type"],
    actSub: params["act_sub"],
    requestId: params["request_id"],
    mandateId: params["mandate_id"],
    envelopeId: params["envelope_id"],
    clientAssertion: params["client_assertion"],
    clientAssertionType: params["client_assertion_type"],
    assertion: params["assertion"],
  };
}

/** A form field, `undefined` when absent or empty, so an empty field never shadows another. */
function presentField(params: Record<string, string>, name: string): string | undefined {
  const value = params[name];
  return value === undefined || value === "" ? undefined : value;
}

/**
 * A refusal at `/token` or `/revoke`, logged under the endpoint's own stage and
 * answered in RFC 6749 §5.2's shape. A spent client-secret window is the
 * caller's own limit, `429`; a spent metadata fetch window is the kernel's
 * wait, `503`. Both carry the wait as `Retry-After` (RFC 9110 §10.2.3).
 */
function refusal(
  c: Context,
  stage: Extract<ProtocolRefusalStage, "token" | "revoke">,
  error: unknown,
  authorization: string | undefined,
  correlationId: string,
  log: Logger,
): Response {
  // A token the verifier refused (a `subject_token`) is the grant's refusal, never a server error. An
  // unreachable key set is the kernel's failure, not the token's: never `invalid_grant`, which ends the
  // app's session (`IDN-09b`).
  const oauth =
    error instanceof InvalidToken && error.reason !== "key_set_unavailable"
      ? new OAuthError("invalid_grant", "The presented token could not be verified.")
      : asOAuthError(error);
  if (oauth instanceof DeviceRouteThrottled) {
    return deviceThrottledResponse(c, oauth, correlationId, log);
  }
  if (oauth instanceof AccountStandingUnavailable) {
    logRefusal(stage, "account_standing_unavailable", correlationId, log);
    c.header("Retry-After", String(oauth.retryAfterSeconds));
    return c.json(oauthErrorBody(oauth), 503);
  }
  if (oauth instanceof ClientAuthThrottled || oauth instanceof ClientMetadataThrottled) {
    const auth = oauth instanceof ClientAuthThrottled;
    logRefusal(stage, auth ? "client_auth_throttled" : "client_metadata_throttled", correlationId, log);
    c.header("Retry-After", String(oauth.retryAfterSeconds));
    return c.json(oauthErrorBody(oauth), auth ? 429 : 503);
  }
  // `authorization_pending` is RFC 8628's "ask again", which a screen waiting
  // at its code hears every poll interval for as long as it waits: an answer,
  // not a refusal, so it logs nothing (`OBS-04`). `slow_down` still logs.
  // `OBS-05b`: a refused token also writes its one `auth_failed`, with the verifier's reason.
  logUnexpected(c, error, correlationId, log);
  if (oauth.code !== "authorization_pending") logRefusal(stage, oauth.code, correlationId, log, oauth, error);
  // RFC 6749 §5.2: a client that tried the header is answered with its challenge.
  if (oauth.code === "invalid_client" && authorization !== undefined) {
    c.header("WWW-Authenticate", 'Basic realm="kernel"');
  }
  return c.json(oauthErrorBody(oauth), oauthErrorStatus(oauth.code) as 400);
}

export function mountTokenSurface(app: Hono, deps: ProtocolSurfaceDeps): void {
  const log = deps.logger ?? kernelSurfaces().logger();

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.post("/token", formBodyLimit, async (c) => {
    const correlationId = beginProtocolRequest(c);
    setSecurityHeaders(c);
    // `client_secret_basic` (RFC 6749 §2.3.1): read here, never logged (`SEC-05`).
    const authorization = c.req.header("authorization");
    try {
      const params = await parseFormBody(c);
      const request = tokenRequest(params);
      // Without displays the device-code grant is answered as any grant the kernel does not support.
      if (deps.deviceFlow === false && request.grantType === DEVICE_CODE_GRANT) {
        throw new OAuthError("unsupported_grant_type", "The grant_type is not one the kernel supports.");
      }
      // RFC 8628 §3.4: the device-code grant takes the device route's two
      // windows once its client authenticates, so a code's own bucket belongs
      // to the app's backend and a caller without the secret stays on its
      // address (`CAP-17`).
      const admission: DeviceGrantAdmission | undefined =
        request.grantType === DEVICE_CODE_GRANT
          ? (client, deviceCode) => admitDeviceRoute(c, deps, "device_token", deviceCode, client)
          : undefined;
      let credentials: ReturnType<typeof tokenClientCredentials>;
      try {
        credentials = tokenClientCredentials(authorization, {
          clientId: request.clientId,
          clientSecret: request.clientSecret,
        });
      } catch (error) {
        // A refused authentication method is still an unauthenticated caller.
        if (admission !== undefined) await admission(undefined, request.deviceCode);
        throw error;
      }
      const response = await handleTokenRequest(
        deps.token,
        { ...request, ...credentials, correlationId },
        admission,
      );
      return c.json(response);
    } catch (error) {
      return refusal(c, "token", error, authorization, correlationId, log);
    }
  });

  /**
   * RFC 7009, the server half of sign-out (`SEC-22`): the client authenticates
   * as at `/token`, the family it holds the token for is revoked, and the
   * answer is `200` either way; a request with no token is `400`
   * `invalid_request`. A person family gets one `kernel.end_session` row for
   * its subject, the same row a browser sign-out writes, written only by the
   * call that ended the family; a display family records `logout` on its own
   * rows and writes no such row. `revocation_reason=renewed`, sent by the web
   * session kit for a family a scope renewal ended, is recorded as
   * `kernel.renew_session` instead: the person did not sign out. It is believed
   * only from a client that authenticated with a secret; from any other, and
   * with any other value, the call is a sign-out, so no family ends unrecorded.
   */
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.post("/revoke", formBodyLimit, async (c) => {
    const correlationId = beginProtocolRequest(c);
    setSecurityHeaders(c);
    const authorization = c.req.header("authorization");
    try {
      const params = await parseFormBody(c);
      // RFC 7009 §2.1 names the presented token `token`, and it wins; a form
      // with no `token`, or an empty one, falls back to `refresh_token`, so a
      // client that shares /token's form still works.
      const request = {
        ...tokenRequest(params),
        refreshToken: presentField(params, "token") ?? presentField(params, "refresh_token"),
      };
      const credentials = tokenClientCredentials(authorization, {
        clientId: request.clientId,
        clientSecret: request.clientSecret,
      });
      const renewed = params["revocation_reason"] === "renewed";
      const revoked = await revokeRefreshToken(deps.token, { ...request, ...credentials, correlationId }, renewed);
      if (revoked !== undefined && deps.onSessionEnded !== undefined) {
        try {
          await deps.onSessionEnded(revoked.subject, correlationId, revoked.renewed ? "renewed" : "signed_out");
        } catch (err) {
          // The family is still revoked; the missing row is the alert (`OBS-07`).
          const code = codeFor(err);
          log.internal("admin_page_failed", {
            page: "revoke",
            stage: "audit",
            code: isErrorCode(code) ? code : "internal_error",
            correlation_id: correlationId,
            ...errorLogFields(err),
          });
        }
      }
      return c.body(null, 200);
    } catch (error) {
      return refusal(c, "revoke", error, authorization, correlationId, log);
    }
  });
}

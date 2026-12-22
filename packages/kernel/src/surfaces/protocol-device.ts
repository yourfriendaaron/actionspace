/**
 * The device-authorization route: `POST /device_authorization` (RFC 8628
 * §3.1). Not a capability: it runs before a platform token exists, so `ERR-01`
 * exempts its error shape and the pipeline cannot wrap it.
 *
 * The route and the device-code grant on `/token` each take two windows
 * through the pipeline's rate limiter over the kernel's admit log
 * (`CAP-17`). `POST /device_authorization` bounds one source address at ten a
 * minute. The device-code grant bounds one display's poll at twenty a minute,
 * keyed on the digest of a code the kernel stores, has not expired, has not
 * been consumed and issued to the client that authenticated, because the app's
 * confidential backend calls `/token` for every screen of that app and a
 * compliant screen polls every five seconds. Every other presentation takes a
 * ten-a-minute source-address window instead: a missing or unknown code, a
 * consumed or expired one, another client's code, and a request whose client
 * did not authenticate. A made-up or real code presented without the app's
 * secret therefore cannot mint a fresh bucket per code and spend the total.
 * Both routes keep a 300-a-minute total. A spent window is `429` with
 * `Retry-After`, and the refusal writes `device_route_throttled` with the route
 * and the bound, so an alert keys on a name (`OBS-02`). The caller's address is
 * read through the trusted ingress hops and enters the admit log only as an
 * HMAC pseudonym (`SEC-05`); a live device grant's key is the code's digest,
 * which the kernel already stores.
 *
 * The decisions live in `protocol/device.ts`; this module only reads the form,
 * admits the request and answers.
 *
 * SECURITY: nothing here logs a code, token, header or secret (`SEC-05`,
 * `JWT-08`).
 */

import type { Context, Hono } from "hono";
import { clientIp } from "@yourfriendaaron/capability/rest";
import type { Logger } from "@yourfriendaaron/capability";
import { OAuthError, oauthErrorBody, oauthErrorStatus, sha256Hex } from "../protocol/oauth.js";
import { callerKeyFor } from "../protocol/authorize-limit.js";
import { deviceAuthorization } from "../protocol/device.js";
import type { ClientRow } from "../db/identity/protocol.js";
import { kernelSurfaces } from "./config.js";
import {
  asOAuthError,
  logUnexpected,
  beginProtocolRequest,
  logRefusal,
  nowOf,
  parseFormBody,
  setSecurityHeaders,
} from "./protocol-shared.js";
import type { ProtocolSurfaceDeps } from "./protocol-shared.js";
import { formBodyLimit } from "./form-body.js";

/** RFC 8628 §3.1's path. */
export const DEVICE_AUTHORIZATION_PATH = "/device_authorization";

/** One source address may start this many device authorizations a minute. */
export const DEVICE_CALLER_LIMIT = "10/minute";

/**
 * One display's poll may take this many device-code grant calls a minute. A
 * compliant screen polls every five seconds, so the window is above the twelve
 * a minute that produces.
 */
export const DEVICE_POLL_CALLER_LIMIT = "20/minute";

/**
 * One source address may present a device code it cannot claim this many times
 * a minute: a missing or unknown code, a consumed or expired one, another
 * client's code, or any code from a client that did not authenticate. Below the
 * poll window, so a caller without the app's secret is stopped at the address
 * before it can spend the kernel's total.
 */
export const DEVICE_UNKNOWN_CODE_LIMIT = "10/minute";

/** The whole kernel may start this many across every source address in a minute. */
export const DEVICE_TOTAL_LIMIT = "300/minute";

/** The two routes the windows bound; `device_token` is the device grant at `/token`. */
export type DeviceRoute = "device_authorization" | "device_token";

/** Which of a route's two windows refused. */
export type DeviceLimitBound = "caller" | "total";

/** The per-route capability names in the admit log; the bound is the suffix. */
const LIMIT_KEYS: Readonly<Record<DeviceRoute, string>> = {
  device_authorization: "kernel.device_authorization",
  device_token: "kernel.device_token",
};

/**
 * A device route window is spent. RFC 8628 has no throttling code, so the body
 * is RFC 6749 §5.2's `temporarily_unavailable` and the status RFC 6585's `429`
 * with `Retry-After`.
 */
export class DeviceRouteThrottled extends OAuthError {
  readonly route: DeviceRoute;
  readonly bound: DeviceLimitBound;
  readonly retryAfterSeconds: number;

  constructor(route: DeviceRoute, bound: DeviceLimitBound, retryAfterSeconds: number) {
    super("temporarily_unavailable", "Too many device requests; retry later.");
    this.name = "DeviceRouteThrottled";
    this.route = route;
    this.bound = bound;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function retryAfter(seconds: number | undefined): number {
  return Math.max(1, Math.ceil(seconds ?? 60));
}

/**
 * True when the digest names a code the kernel stores, that has not expired,
 * has not been consumed and was issued to the client that authenticated
 * (`RFC 8628` §3.2/§3.4). Any other code is presented as an unknown one, so its
 * caller is bounded at the source address.
 */
async function liveCodeForClient(
  deps: ProtocolSurfaceDeps,
  digest: string,
  clientId: string,
): Promise<boolean> {
  const store = deps.token.displays;
  if (store === undefined) return false;
  const code = await store.findCodeByDeviceHash(digest);
  return (
    code !== undefined &&
    code.clientId === clientId &&
    code.consumedAt === undefined &&
    code.expiresAt.getTime() > nowOf(deps).getTime()
  );
}

/**
 * Take both of a device route's windows. The caller's window is taken first,
 * so one caller cannot spend the whole kernel's minute and the total window
 * only counts requests that already passed their own.
 *
 * `POST /device_authorization` keys it on the source address. The device-code
 * grant keys it on the digest of a code the kernel stores, has not expired,
 * has not been consumed and issued to the client that authenticated, because
 * the app's confidential backend makes that call for every screen of the app
 * and one address would otherwise refuse a compliant screen's own poll. Every
 * other presentation keys on the source address instead, at ten a minute: a
 * caller without the app's secret, and any code it cannot claim, is stopped at
 * the address before it can spend the total.
 */
export async function admitDeviceRoute(
  c: Context,
  deps: ProtocolSurfaceDeps,
  route: DeviceRoute,
  deviceCode?: string,
  client?: ClientRow,
): Promise<void> {
  const key = LIMIT_KEYS[route];
  const forwarded = clientIp(c.req.header("x-forwarded-for"), undefined, deps.authorizeLimit.trustedProxyHops);
  const digest = deviceCode === undefined || deviceCode === "" ? undefined : sha256Hex(deviceCode);
  const perCode =
    route === "device_token" &&
    client !== undefined &&
    client.clientSecretHash !== undefined &&
    digest !== undefined &&
    (await liveCodeForClient(deps, digest, client.id));
  const callerKey = perCode && digest !== undefined ? digest : callerKeyFor(deps.stateSecret, key, forwarded);
  const caller = await deps.authorizeLimit.limiter.take({
    capability: `${key}.caller`,
    principalSub: callerKey,
    limit:
      route === "device_authorization"
        ? DEVICE_CALLER_LIMIT
        : perCode
          ? DEVICE_POLL_CALLER_LIMIT
          : DEVICE_UNKNOWN_CODE_LIMIT,
  });
  if (!caller.allowed) {
    throw new DeviceRouteThrottled(route, "caller", retryAfter(caller.retry_after_seconds));
  }
  const total = await deps.authorizeLimit.limiter.take({
    capability: `${key}.total`,
    principalSub: "all",
    limit: DEVICE_TOTAL_LIMIT,
  });
  if (!total.allowed) {
    throw new DeviceRouteThrottled(route, "total", retryAfter(total.retry_after_seconds));
  }
}

/** The one line a spent window writes, and the response: `429`, `Retry-After`, the RFC body. */
export function deviceThrottledResponse(
  c: Context,
  error: DeviceRouteThrottled,
  correlationId: string,
  log: Logger,
): Response {
  log.internal("device_route_throttled", {
    route: error.route,
    bound: error.bound,
    correlation_id: correlationId,
  });
  c.header("Retry-After", String(error.retryAfterSeconds));
  return c.json(oauthErrorBody(error), 429);
}

export function mountDeviceSurface(app: Hono, deps: ProtocolSurfaceDeps): void {
  if (deps.deviceFlow === false) return;
  const log = deps.logger ?? kernelSurfaces().logger();

  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the kernel's protocol endpoint (api.md "Non-capability paths", the kernel's row)
  app.post(DEVICE_AUTHORIZATION_PATH, formBodyLimit, async (c) => {
    const correlationId = beginProtocolRequest(c);
    setSecurityHeaders(c);
    try {
      await admitDeviceRoute(c, deps, "device_authorization");
      const params = await parseFormBody(c);
      const response = await deviceAuthorization(deps.token, {
        clientId: params["client_id"],
        now: nowOf(deps),
      });
      return c.json(response);
    } catch (error) {
      if (error instanceof DeviceRouteThrottled) {
        return deviceThrottledResponse(c, error, correlationId, log);
      }
      const oauth = asOAuthError(error);
      logUnexpected(c, error, correlationId, log);
      logRefusal("device", oauth.code, correlationId, log);
      return c.json(oauthErrorBody(oauth), oauthErrorStatus(oauth.code) as 400);
    }
  });
}

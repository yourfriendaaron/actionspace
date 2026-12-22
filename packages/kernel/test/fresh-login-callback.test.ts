/**
 * The provider callback after `end_person_sessions`: a sign-in the kernel
 * refuses as no fresh login (`fresh_login_auth_time_stale` or `_missing`) restarts the provider
 * leg once with `max_age=0` and `prompt=login`, to the same return target and
 * with no session set; a fresh leg that still brings no fresh login is
 * refused, never asked again. Each refused callback writes one `auth_failed`
 * for an authentication failure and none for any other refusal (`OBS-05b`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { Logger } from "@yourfriendaaron/capability";
import { SignInSessionFailed, SignInVerificationFailed } from "../src/identity/provider.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import type { SignInResult } from "../src/identity/sign-in.js";
import { signState, verifyState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, kernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createProtocolSurface } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { countingLimiter, fixtureSessionCookie, fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const STATE_SECRET = Buffer.alloc(32, 9);
const PROVIDER = {
  authorizeEndpoint: "https://idp.fixture.test/authorize",
  tokenEndpoint: "https://idp.fixture.test/token",
  clientId: "kernel",
  clientSecret: "idp-secret",
  redirectUri: `${ISSUER}/authorize/callback`,
};

function surface(establish: () => Promise<SignInResult>, logger?: Logger, clients?: { findById(id: string): Promise<unknown> }) {
  return createProtocolSurface({
    ...(logger === undefined ? {} : { logger }),
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { clients },
    token: { users: { findBySubject: async () => undefined } },
    stateSecret: STATE_SECRET,
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    provider: PROVIDER,
    establishSession: establish,
  } as unknown as ProtocolSurfaceDeps);
}

/** The callback for a flow cookie of `flow`, the provider's code exchange answering with an id token. */
async function callback(app: ReturnType<typeof surface>, flow: Record<string, unknown>): Promise<Response> {
  const cookie = signState(STATE_SECRET, { kind: "provider", verifier: "v", stateNonce: "st-fresh", ...flow });
  return app.request("/authorize/callback?state=st-fresh&code=provider-code", {
    headers: { cookie: `${kernelSurfaces().cookieNames.flow}=${cookie}` },
  });
}

const notFresh = async (): Promise<SignInResult> => {
  throw new SignInSessionFailed("fresh_login_auth_time_stale", undefined);
};

/** The flow cookie a response sets, verified. */
function flowSet(response: Response): Record<string, unknown> {
  const name = kernelSurfaces().cookieNames.flow;
  const line = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`) && !value.includes("Max-Age=0"));
  if (line === undefined) throw new Error("no flow cookie was set");
  return verifyState(STATE_SECRET, line.slice(name.length + 1).split(";")[0]!);
}

describe("the provider callback after the person's sessions ended", () => {
  beforeEach(() => {
    configureFixtureIdentity();
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id_token: "provider-id-token" }), { status: 200 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetKernelSurfaces();
  });

  it("asks the provider once for a fresh login, to the same return target, setting no session", async () => {
    const params = { client_id: "notes", state: "app-state" };
    const response = await callback(surface(notFresh), { returnTo: "/authorize", params });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(PROVIDER.authorizeEndpoint);
    expect(location.searchParams.get("max_age")).toBe("0");
    expect(location.searchParams.get("prompt")).toBe("login");
    expect(location.searchParams.get("acr_values")).toBeNull();
    const flow = flowSet(response);
    expect(flow).toMatchObject({ kind: "provider", returnTo: "/authorize", params, freshLogin: true });
    expect(location.searchParams.get("state")).toBe(flow["stateNonce"]);
    expect(response.headers.getSetCookie().some((line) => line.startsWith(`${kernelSurfaces().cookieNames.session}=`))).toBe(false);
  });

  it("keeps an app's open page as the return target", async () => {
    const response = await callback(surface(notFresh), { returnTo: "/apps/notes", params: {} });
    expect(flowSet(response)).toMatchObject({ returnTo: "/apps/notes", freshLogin: true });
  });

  it("refuses a fresh leg that still brings no fresh login, rather than asking again", async () => {
    const response = await callback(surface(notFresh), { returnTo: "/authorize", params: {}, freshLogin: true });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "access_denied", error_description: "Sign in again at your identity provider." });
    expect(response.headers.get("location")).toBeNull();
  });

  it("signs in on a fresh leg that brings a fresh login", async () => {
    const response = await callback(
      surface(async () => ({ subject: "usr_person", email: "person@fixture.test", displayName: undefined, created: false })),
      { returnTo: "/apps/notes", params: {}, freshLogin: true },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${ISSUER}/apps/notes`);
    expect(response.headers.getSetCookie().some((line) => line.startsWith(`${kernelSurfaces().cookieNames.session}=`))).toBe(true);
  });
});

describe("a refused callback's auth_failed (OBS-05b)", () => {
  beforeEach(() => {
    configureFixtureIdentity();
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id_token: "provider-id-token" }), { status: 200 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetKernelSurfaces();
  });

  const fields = (log: ReturnType<typeof captureLogger>) => log.events("auth_failed").map((line) => line.fields);

  it("writes one for a flow cookie that fails its seal, beside the refusal line", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const app = surface(notFresh, log);
    const response = await app.request("/authorize/callback?state=st-fresh&code=provider-code", {
      headers: { cookie: `${kernelSurfaces().cookieNames.flow}=forged` },
    });
    expect(response.status).toBe(400);
    expect(fields(log)).toEqual([
      { surface: "protocol", correlation_id: response.headers.get("x-correlation-id"), reason: "callback_invalid", detail: "login_envelope_invalid" },
    ]);
    expect(log.events("kernel.protocol.refused")).toHaveLength(1);
  });

  it("writes credentials_missing, which the alert leaves out, for a callback that presents no parameter, with the same refusal", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const app = surface(notFresh, log);
    const cookie = `${kernelSurfaces().cookieNames.flow}=${signState(STATE_SECRET, { kind: "provider", verifier: "v", stateNonce: "st-fresh" })}`;
    const withFlow = await app.request("/authorize/callback", { headers: { cookie } });
    const withoutFlow = await app.request("/authorize/callback");
    for (const response of [withFlow, withoutFlow]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", error_description: "The sign-in state did not verify." });
    }
    expect(fields(log)).toEqual([
      { surface: "protocol", correlation_id: withFlow.headers.get("x-correlation-id"), reason: "credentials_missing" },
      { surface: "protocol", correlation_id: withoutFlow.headers.get("x-correlation-id"), reason: "credentials_missing" },
    ]);
    expect(log.events("kernel.protocol.refused").map((line) => line.fields["reason"])).toEqual(["no_params", "no_params"]);
  });

  it("still counts a callback whose state fails its check, one carrying a provider error, and one whose code exchange fails", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const app = surface(notFresh, log);
    const cookie = `${kernelSurfaces().cookieNames.flow}=${signState(STATE_SECRET, { kind: "provider", verifier: "v", stateNonce: "st-fresh" })}`;
    await app.request("/authorize/callback?state=st-other&code=provider-code", { headers: { cookie } });
    await app.request("/authorize/callback?state=st-fresh");
    await app.request("/authorize/callback?state=st-fresh&error=access_denied", { headers: { cookie } });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    await app.request("/authorize/callback?state=st-fresh&code=provider-code", { headers: { cookie } });
    expect(fields(log).map((line) => [line["reason"], line["detail"]])).toEqual([
      ["callback_invalid", "state_mismatch"],
      ["callback_invalid", "login_envelope_invalid"],
      ["callback_invalid", "missing_params"],
      ["code_exchange_failed", "non_ok"],
    ]);
  });

  it("writes one with the verifier's reason for a provider id token that fails verification", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const response = await callback(
      surface(async () => {
        throw new SignInVerificationFailed("token_expired");
      }, log),
      { returnTo: "/authorize", params: {} },
    );
    expect(response.status).toBe(400);
    expect(fields(log)).toEqual([{ surface: "protocol", correlation_id: response.headers.get("x-correlation-id"), reason: "expired" }]);
  });

  it("logs a sign-in the kernel failed with the failure's class, never its message, and a refused one with neither", async () => {
    class StoreDown extends Error {
      override name = "StoreDown";
    }
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const failing = surface(async () => {
      throw new SignInSessionFailed("upsert_failed", new StoreDown("no row for person@fixture.test"));
    }, log);
    const response = await callback(failing, { returnTo: "/authorize", params: {} });
    expect(response.status).toBe(400);
    expect(log.events("admin_page_failed").map((line) => line.fields)).toEqual([
      { page: "sign_in", stage: "upsert_failed", code: "internal_error", correlation_id: response.headers.get("x-correlation-id"), error_name: "StoreDown" },
    ]);
    const refused = captureLogger({ events: KERNEL_LOG_EVENTS });
    await callback(surface(async () => { throw new SignInVerificationFailed("token_expired"); }, refused), { returnTo: "/authorize", params: {} });
    await callback(surface(notFresh, refused), { returnTo: "/authorize", params: {}, freshLogin: true });
    expect(refused.events("admin_page_failed")).toEqual([]);
  });

  it("logs a failure behind /authorize once, with its class and none of the request's values (OBS-06, SEC-05)", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const state = "Zk3-state with spaces-9Qx";
    const session = fixtureSessionCookie(STATE_SECRET, "usr_person");
    const app = surface(notFresh, log, {
      findById: async () => {
        throw new TypeError(`no answer for /authorize?state=${encodeURIComponent(state)} or ${state} under ${session}`);
      },
    });
    const query = new URLSearchParams({ client_id: "app_notes", redirect_uri: "https://notes.fixture.test/cb", response_type: "code", state });
    const response = await app.request(`/authorize?${query.toString()}`, { headers: { cookie: session } });
    expect(await response.json()).toMatchObject({ error: "server_error" });
    const name = kernelSurfaces().cookieNames.session;
    expect(log.events("surface_error").map((line) => line.fields)).toEqual([
      expect.objectContaining({ surface: "protocol", error_name: "TypeError", error_message: `no answer for /authorize?state=[REDACTED] or [REDACTED] under ${name}=[REDACTED]` }),
    ]);
    expect(log.events("kernel.protocol.refused")).toHaveLength(1);
  });

  it("writes one for a fresh leg that still brings no fresh login", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    await callback(surface(notFresh, log), { returnTo: "/authorize", params: {}, freshLogin: true });
    expect(fields(log).map((line) => line["reason"])).toEqual(["claims_invalid"]);
  });

  it("writes none for a sign-in that failed inside the kernel rather than at a credential", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const response = await callback(
      surface(async () => {
        throw new SignInSessionFailed("upsert_failed", undefined);
      }, log),
      { returnTo: "/authorize", params: {} },
    );
    expect(response.status).toBe(400);
    expect(fields(log)).toEqual([]);
    expect(log.events("kernel.protocol.refused")).toHaveLength(1);
  });
});

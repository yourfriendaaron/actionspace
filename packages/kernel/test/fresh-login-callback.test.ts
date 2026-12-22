/**
 * The provider callback after `end_person_sessions`: a sign-in the kernel
 * refuses as no fresh login (`fresh_login_auth_time_stale` or `_missing`) restarts the provider
 * leg once with `max_age=0` and `prompt=login`, to the same return target and
 * with no session set; a fresh leg that still brings no fresh login is
 * refused, never asked again. Each refused callback writes one `auth_failed`
 * for an authentication failure and none for any other refusal (`OBS-05b`).
 * Each sign-in and step-up holds its own flow cookie, so tabs do not end each other's.
 */

import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { Logger } from "@yourfriendaaron/capability";
import { sessionEndedFor } from "../src/identity/session-cutoff.js";
import { SignInSessionFailed, SignInVerificationFailed } from "../src/identity/provider.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import type { SignInResult } from "../src/identity/sign-in.js";
import { signState, verifyState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, kernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { MAX_SIGN_IN_FLOWS, flowCookieFor } from "../src/surfaces/protocol-shared.js";
import { beginProviderSignIn, beginStepUp, createProtocolSurface } from "../src/surfaces/protocol-surface.js";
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

function surface(establish: () => Promise<SignInResult>, logger?: Logger, clients?: { findById(id: string): Promise<unknown> }, provider = PROVIDER) {
  return createProtocolSurface({
    ...(logger === undefined ? {} : { logger }),
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { clients },
    token: { users: { findBySubject: async () => undefined } },
    stateSecret: STATE_SECRET,
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    provider,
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
  const line = response.headers.getSetCookie().find((value) => value.startsWith(`${name}.`) && !value.includes("Max-Age=0"));
  if (line === undefined) throw new Error("no flow cookie was set");
  return verifyState(STATE_SECRET, line.slice(line.indexOf("=") + 1).split(";")[0]!);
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

describe("sessions ended while a sign-in is in flight (IDN-10a)", () => {
  it("ends the session a sign-in read before the cut-off goes on to set", async () => {
    configureFixtureIdentity();
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id_token: "provider-id-token" }), { status: 200 }));
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    try {
      const sessionsEndedAt = new Date("2026-01-01T00:00:02Z");
      const app = surface(async () => {
        // The person was read with no cut-off; it lands, then the sign-in goes on.
        vi.setSystemTime(new Date("2026-01-01T00:00:04Z"));
        return { subject: "usr_person", email: "person@fixture.test", displayName: undefined, created: false };
      });
      const response = await callback(app, { returnTo: "/inbox", params: {} });
      const name = `${kernelSurfaces().cookieNames.session}=`;
      const line = response.headers.getSetCookie().find((value) => value.startsWith(name))!;
      const session = verifyState(STATE_SECRET, line.slice(name.length).split(";")[0]!);
      expect(sessionEndedFor({ sessionsEndedAt }, new Date(Number(session["iat"]) * 1000))).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      resetKernelSurfaces();
    }
  });
});

describe("the code exchange at the identity provider", () => {
  beforeEach(() => {
    configureFixtureIdentity();
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  });
  afterEach(() => resetKernelSurfaces());

  it("follows no redirect, so the client secret reaches no other origin", async () => {
    const received: string[] = [];
    const elsewhere = createServer((req, res) => {
      req.on("data", (chunk: Buffer) => received.push(chunk.toString()));
      req.on("end", () => res.end(JSON.stringify({ id_token: "elsewhere" })));
      received.push(req.url ?? "");
    });
    const listen = (server: Server) =>
      new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`)));
    const target = await listen(elsewhere);
    let exchanged = 0;
    const provider = createServer((req, res) => {
      exchanged += 1;
      req.resume();
      res.writeHead(307, { location: `${target}/token` }).end();
    });
    try {
      const tokenEndpoint = `${await listen(provider)}/token`;
      const establish = vi.fn(async (): Promise<SignInResult> => ({ subject: "usr_person", email: "person@fixture.test", displayName: undefined, created: false }));
      const response = await callback(surface(establish, undefined, undefined, { ...PROVIDER, tokenEndpoint }), { returnTo: "/inbox", params: {} });
      expect(response.status).toBe(400);
      expect(establish).not.toHaveBeenCalled();
      expect(exchanged).toBe(1);
      expect(received).toEqual([]);
    } finally {
      for (const server of [provider, elsewhere]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });
});

describe("sign-ins in several tabs of one browser", () => {
  beforeEach(() => {
    configureFixtureIdentity();
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id_token: "provider-id-token" }), { status: 200 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetKernelSurfaces();
  });

  /** One browser: its cookies, its clock, and the two routes that begin a leg at the provider. */
  function browser(establish = async (): Promise<SignInResult> => ({ subject: "usr_person", email: "person@fixture.test", displayName: undefined, created: false })) {
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const stepped: Record<string, unknown>[] = [];
    const deps = {
      signingKeys: { jwks: async () => ({ keys: [] }) },
      authorize: {},
      token: { users: { findBySubject: async () => undefined } },
      stateSecret: STATE_SECRET,
      authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
      provider: { ...PROVIDER, stepUp: { acrValues: ["phr"], acceptedAcr: ["phr"] } },
      establishSession: establish,
      onStepUp: async (_c: unknown, returned: { flow: Record<string, unknown> }) => {
        stepped.push(returned.flow);
        return new Response("stepped up");
      },
      now: () => new Date(clock),
    } as unknown as ProtocolSurfaceDeps;
    const app = createProtocolSurface(deps);
    app.get("/begin/sign-in", (c) => beginProviderSignIn(c, deps, "/inbox")!);
    app.get("/begin/step-up", (c) => beginStepUp(c, deps, { inbox_item_id: "ibx_1" })!);
    const jar = new Map<string, string>();
    const visit = async (path: string): Promise<Response> => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const response = await app.request(path, { headers: { cookie } });
      for (const line of response.headers.getSetCookie()) {
        const [pair = "", ...attributes] = line.split("; ");
        const at = pair.indexOf("=");
        if (attributes.includes("Max-Age=0")) jar.delete(pair.slice(0, at));
        else jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return response;
    };
    const flows = (): string[] => [...jar.keys()].filter((name) => name.startsWith(kernelSurfaces().cookieNames.flow));
    const begin = async (leg: "sign-in" | "step-up"): Promise<{ state: string; response: Response }> => {
      clock += 1000;
      const response = await visit(`/begin/${leg}`);
      return { state: new URL(response.headers.get("location")!).searchParams.get("state")!, response };
    };
    const back = (state: string, query = "&code=provider-code") => visit(`/authorize/callback?state=${state}${query}`);
    return { jar, flows, begin, back, stepped };
  }

  it("completes both, whichever comes back first, each clearing its own cookie alone", async () => {
    for (const order of [[0, 1], [1, 0]] as const) {
      const tabs = browser();
      const states = [(await tabs.begin("sign-in")).state, (await tabs.begin("sign-in")).state];
      expect(tabs.flows()).toHaveLength(2);
      expect((await tabs.back(states[order[0]]!)).headers.get("location")).toBe(`${ISSUER}/inbox`);
      expect(tabs.flows()).toHaveLength(1);
      expect((await tabs.back(states[order[1]]!)).headers.get("location")).toBe(`${ISSUER}/inbox`);
      expect(tabs.flows()).toHaveLength(0);
    }
  });

  it("completes a sign-in and a step-up begun beside it", async () => {
    const tabs = browser();
    const stepUp = await tabs.begin("step-up");
    const signIn = await tabs.begin("sign-in");
    expect(await (await tabs.back(stepUp.state)).text()).toBe("stepped up");
    expect(tabs.stepped).toEqual([expect.objectContaining({ kind: "step_up", inbox_item_id: "ibx_1", stateNonce: stepUp.state })]);
    expect((await tabs.back(signIn.state)).status).toBe(302);
  });

  it("sets each cookie HttpOnly, Secure, SameSite=Lax and for ten minutes", async () => {
    const tabs = browser();
    for (const leg of ["sign-in", "step-up"] as const) {
      const [line = ""] = (await tabs.begin(leg)).response.headers.getSetCookie();
      expect(line.split("; ").slice(1)).toEqual(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=600"]);
    }
  });

  it("keeps the newest sign-ins up to the cap, by issue time, so a page that restarts sign-in cannot grow the header", async () => {
    const tabs = browser();
    const states: string[] = [];
    for (let i = 0; i < MAX_SIGN_IN_FLOWS + 2; i += 1) {
      states.push((await tabs.begin("sign-in")).state);
      // Sent newest first, so only the issue time tells which is oldest.
      const reversed = [...tabs.jar].reverse();
      tabs.jar.clear();
      for (const [name, value] of reversed) tabs.jar.set(name, value);
    }
    expect(tabs.flows().sort()).toEqual(states.slice(2).map((state) => flowCookieFor(state)).sort());
    expect((await tabs.back(states[0]!)).status).toBe(400);
    expect((await tabs.back(states[2]!)).status).toBe(302);
  });

  it("clears a sign-in's cookie on its own callback whatever the outcome", async () => {
    const refusing = browser(notFresh);
    const cancelled = await refusing.begin("sign-in");
    expect((await refusing.back(cancelled.state, "&error=access_denied")).status).toBe(400);
    expect(refusing.flows()).toEqual([]);

    const tampered = await refusing.begin("sign-in");
    refusing.jar.set(flowCookieFor(tampered.state), "forged");
    expect((await refusing.back(tampered.state)).status).toBe(400);
    expect(refusing.flows()).toEqual([]);

    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    const refused = await refusing.begin("sign-in");
    expect((await refusing.back(refused.state)).status).toBe(400);
    expect(refusing.flows()).toEqual([]);
  });

  it("completes a sign-in held under the bare name beside a named one, and never spends it for another state", async () => {
    const tabs = browser();
    const bare = kernelSurfaces().cookieNames.flow;
    tabs.jar.set(bare, signState(STATE_SECRET, { kind: "provider", returnTo: "/inbox", verifier: "v", stateNonce: "st-bare" }, { now: new Date("2026-01-01T00:00:00Z") }));
    await tabs.begin("sign-in");
    expect((await tabs.back("st-other")).status).toBe(400);
    expect(tabs.flows()).toHaveLength(2);
    expect((await tabs.back("st-bare")).status).toBe(302);
    expect(tabs.flows()).not.toContain(bare);
    expect(tabs.flows()).toHaveLength(1);
  });

  it("refuses a sign-in cookie filed under another sign-in's state", async () => {
    const tabs = browser();
    const mine = await tabs.begin("sign-in");
    const other = await tabs.begin("sign-in");
    tabs.jar.set(flowCookieFor(mine.state), tabs.jar.get(flowCookieFor(other.state))!);
    expect((await tabs.back(mine.state)).status).toBe(400);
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

  it("still counts a callback whose state fails its check, one with no flow cookie, one with no state, one carrying a provider error, and one whose code exchange fails", async () => {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const app = surface(notFresh, log);
    const cookie = `${kernelSurfaces().cookieNames.flow}=${signState(STATE_SECRET, { kind: "provider", verifier: "v", stateNonce: "st-fresh" })}`;
    await app.request("/authorize/callback?state=st-other&code=provider-code", { headers: { cookie } });
    await app.request("/authorize/callback?state=st-fresh");
    await app.request("/authorize/callback?code=provider-code", { headers: { cookie } });
    await app.request("/authorize/callback?state=st-fresh&error=access_denied", { headers: { cookie } });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 400 }));
    await app.request("/authorize/callback?state=st-fresh&code=provider-code", { headers: { cookie } });
    expect(fields(log).map((line) => [line["reason"], line["detail"]])).toEqual([
      ["callback_invalid", "state_mismatch"],
      ["callback_invalid", "login_envelope_invalid"],
      ["callback_invalid", "missing_params"],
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

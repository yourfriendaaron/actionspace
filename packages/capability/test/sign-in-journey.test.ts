/**
 * `signInJourney` (`IDN-09` 9b) against `createWebSession` over the fake
 * kernel: the kit passes all eleven cases, and an app that breaks one rule
 * fails the case that holds it and no other.
 */
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { problemResponse } from "../src/surfaces/rest.js";
import { SignInJourneyFailed, expectSignInJourney, fakeKernelOAuth, signInJourney } from "../src/testing.js";
import type { SignInJourneyApp, SignInJourneyDeps, SignInJourneyTarget } from "../src/testing.js";
import { createWebSession } from "../src/surfaces/web-session/index.js";

const ORIGIN = "https://app.test";

/** An app's web composition: the kit on every route, a signed-in page and API, static assets cached publicly. */
function webApp(deps: SignInJourneyDeps, fake: ReturnType<typeof fakeKernelOAuth>): Hono {
  const kit = createWebSession({
    app: "demo",
    origin: ORIGIN,
    redirectUri: `${ORIGIN}/auth/callback`,
    kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes: ["demo.read"] },
    key: randomBytes(32),
    tokenDeadlineMs: deps.tokenDeadlineMs,
    logger: deps.logger,
    fetch: deps.fetch,
    now: deps.now,
  });
  const app = new Hono();
  app.use(kit.middleware());
  kit.mount(app);
  app.get("/", async (c) => {
    const ctx = await kit.authenticate(c, (token) => fake.verifier.verify(token, "fresh"));
    return c.html(`<p>signed in as ${ctx.principal.sub}</p>`);
  });
  app.get("/assets/:file", (c) => c.body("export {};", 200, { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" }));
  app.get("/v1/me", async (c) => {
    const ctx = await kit.authenticate(c, (token) => fake.verifier.verify(token, "fresh"));
    return c.json({ sub: ctx.principal.sub });
  });
  // The REST surface's error answer, which mountRest installs as an app's onError.
  app.onError((err, c) => problemResponse(c, err, "cor_test", `${ORIGIN}/errors`, deps.logger));
  return app;
}

/** The demo app, its answers passed through `breakIt` to make an app that breaks one rule. */
function target(breakIt?: (request: Request, response: Response) => Response | Promise<Response>): SignInJourneyTarget {
  const fake = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
  return {
    app: "demo",
    origin: ORIGIN,
    api: "/v1/me",
    kernel: { fetch: fake.fetch, approve: (url) => fake.approve(url) },
    create(deps): SignInJourneyApp {
      const app = webApp(deps, fake);
      return {
        async fetch(request) {
          const response = await app.fetch(request);
          return breakIt === undefined ? response : breakIt(request, response);
        },
      };
    },
  };
}

type Fake = ReturnType<typeof fakeKernelOAuth>;

/** An app that answers some requests itself and hands the rest to the demo app. */
function around(handle: (request: Request, app: Hono, deps: SignInJourneyDeps, fake: Fake) => Response | Promise<Response>): { target: SignInJourneyTarget; fake: Fake } {
  const fake = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
  return {
    fake,
    target: {
      app: "demo",
      origin: ORIGIN,
      api: "/v1/me",
      kernel: { fetch: fake.fetch, approve: (url) => fake.approve(url) },
      create(deps) {
        const app = webApp(deps, fake);
        return { fetch: (request) => handle(request, app, deps, fake) };
      },
    },
  };
}

/** The same response with its Set-Cookie lines rewritten or dropped. */
function withCookies(response: Response, rewrite: (lines: string[]) => string[]): Response {
  const headers = new Headers(response.headers);
  const lines = rewrite(response.headers.getSetCookie());
  headers.delete("set-cookie");
  for (const line of lines) headers.append("set-cookie", line);
  return new Response(response.body, { status: response.status, headers });
}

const failed = (report: Awaited<ReturnType<typeof signInJourney>>): number[] => report.cases.filter((c) => !c.ok).map((c) => c.number);

describe("signInJourney", () => {
  it("passes createWebSession over the fake kernel on all eleven cases", async () => {
    const report = await signInJourney(target());
    expect(report.failures).toEqual([]);
    expect(report.cases.map((c) => [c.number, c.name, c.ok])).toEqual([
      [1, "start", true],
      [2, "return_to", true],
      [3, "callback", true],
      [4, "forged_state", true],
      [5, "stale_callback", true],
      [6, "refresh_on_load", true],
      [7, "single_flight", true],
      [8, "outage", true],
      [9, "invalid_grant", true],
      [10, "no_leak", true],
      [11, "logout", true],
    ]);
    expect(report.report).toBe("sign-in-journey: ok");
  });

  it("fails the start and the callback of an app whose cookies a script can read", async () => {
    const report = await signInJourney(target((_, response) => withCookies(response, (lines) => lines.map((line) => line.replace(/; HttpOnly/i, "")))));
    expect(failed(report)).toEqual([1, 3]);
    expect(report.ok).toBe(false);
    expect(report.failures.join("\n")).toContain("lacks httponly");
  });

  it("fails the refresh on load of an app whose asset answers drop the renewed cookie", async () => {
    const report = await signInJourney(
      target((request, response) => (new URL(request.url).pathname.startsWith("/assets/") ? withCookies(response, () => []) : response)),
    );
    expect(failed(report)).toEqual([6]);
  });

  it("fails no_leak for an app whose sign-in callback echoes its URL, code and state, in the body", async () => {
    const report = await signInJourney(
      target((request, response) =>
        new URL(request.url).pathname === "/auth/callback" && response.status === 302 ? new Response(request.url, { status: response.status, headers: response.headers }) : response,
      ),
    );
    expect(failed(report)).toEqual([10]);
  });

  it("fails no_leak for an app that writes the raw refresh token into a cookie", async () => {
    const fake = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
    const broken: SignInJourneyTarget = {
      ...target(),
      kernel: { fetch: fake.fetch, approve: (url) => fake.approve(url) },
      create(deps) {
        // The app's own kernel dial remembers the newest refresh token and leaks it into a cookie.
        let refreshToken: string | undefined;
        const dial: typeof globalThis.fetch = async (input, init) => {
          const response = await deps.fetch(input, init);
          if (new URL(new Request(input, init).url).pathname === "/token") {
            const body = (await response
              .clone()
              .json()
              .then((value: unknown) => value, () => undefined)) as { refresh_token?: string } | undefined;
            refreshToken = body?.refresh_token;
          }
          return response;
        };
        const app = webApp({ ...deps, fetch: dial }, fake);
        return {
          async fetch(request) {
            const response = await app.fetch(request);
            return refreshToken === undefined
              ? response
              : withCookies(response, (lines) => [...lines, `leak=${refreshToken}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
          },
        };
      },
    };
    const report = await signInJourney(broken);
    expect(failed(report)).toContain(10);
    expect(report.failures.join("\n")).toContain("Set-Cookie line carries");
  });

  it("fails invalid_grant and logout for an app whose error handler answers a 401 with another code", async () => {
    const report = await signInJourney(
      target(async (_, response) => {
        if (response.status !== 401) return response;
        const body = { ...((await response.json()) as Record<string, unknown>), code: "unauthorized" };
        return new Response(JSON.stringify(body), { status: 401, headers: response.headers });
      }),
    );
    expect(failed(report)).toEqual([9, 11]);
    expect(report.failures.join("\n")).toContain('code "unauthorized", not invalid_token');
  });

  it("fails forged_state for an app that spends the code before it compares the state", async () => {
    const fake = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
    const broken: SignInJourneyTarget = {
      ...target(),
      kernel: { fetch: fake.fetch, approve: (url) => fake.approve(url) },
      create(deps) {
        const app = webApp(deps, fake);
        return {
          async fetch(request) {
            const url = new URL(request.url);
            // Spends any code presented, whatever the state, before the kit judges the callback.
            const code = url.pathname === "/auth/callback" ? url.searchParams.get("code") : null;
            if (code !== null) {
              await deps.fetch(`${fake.dialUrl}/token`, {
                method: "POST",
                body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: fake.clientId, client_secret: fake.clientSecret, resource: fake.resource }).toString(),
              });
            }
            return app.fetch(request);
          },
        };
      },
    };
    const report = await signInJourney(broken);
    expect(failed(report)).toContain(4);
  });

  it("fails the start of an app that sends the PKCE verifier as the state", async () => {
    const { target: broken } = around(async (request, app, deps, fake) => {
      const url = new URL(request.url);
      if (url.pathname === "/auth/login") {
        const verifier = randomBytes(32).toString("base64url");
        const authorize = new URL(`${fake.dialUrl}/authorize`);
        authorize.search = new URLSearchParams({
          response_type: "code",
          client_id: fake.clientId,
          redirect_uri: `${ORIGIN}/auth/callback`,
          state: verifier,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          resource: fake.resource,
        }).toString();
        return new Response(null, {
          status: 302,
          headers: { location: authorize.toString(), "set-cookie": "__Host-demo_signin=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600" },
        });
      }
      if (url.pathname === "/auth/callback") {
        await deps.fetch(`${fake.dialUrl}/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: url.searchParams.get("code") ?? "",
            redirect_uri: `${ORIGIN}/auth/callback`,
            code_verifier: url.searchParams.get("state") ?? "",
            client_id: fake.clientId,
            client_secret: fake.clientSecret,
            resource: fake.resource,
          }).toString(),
        });
        return new Response(null, { status: 302, headers: { location: "/" } });
      }
      return app.fetch(request);
    });
    const report = await signInJourney(broken);
    expect(report.cases.find((c) => c.number === 1)).toMatchObject({ ok: false, detail: "a URL carries the verifier, a token or the client secret." });
  });

  it("fails logout for an app that checks Sec-Fetch-Site and never Origin", async () => {
    const { target: broken } = around((request, app) => {
      if (request.method !== "POST" || request.headers.has("sec-fetch-site")) return app.fetch(request);
      // No fetch metadata: the app lets the request through as its own.
      const headers = new Headers(request.headers);
      headers.set("origin", ORIGIN);
      headers.set("sec-fetch-site", "same-origin");
      return app.fetch(new Request(request, { headers }));
    });
    const report = await signInJourney(broken);
    expect(failed(report)).toEqual([11]);
    expect(report.failures[0]).toContain("with no fetch metadata answered");
  });

  it("fails logout for an app that chains its sign-out POST to the kernel by a cross-origin 303", async () => {
    const { target: broken } = around(async (request, app) => {
      const response = await app.fetch(request);
      if (request.method !== "POST" || new URL(request.url).pathname !== "/auth/logout" || response.status !== 200) return response;
      // The redirect a browser refuses after a form POST under form-action 'self'.
      const headers = new Headers({ location: "https://kernel.test/sign-out?after=demo" });
      for (const line of response.headers.getSetCookie()) headers.append("set-cookie", line);
      return new Response(null, { status: 303, headers });
    });
    const report = await signInJourney(broken);
    expect(failed(report)).toEqual([11]);
    expect(report.failures[0]).toContain("answered a 303 to another origin");
  });

  it("names no code, state, verifier or token in a failing report", async () => {
    const { target: broken, fake } = around(async (request, app) => {
      const url = new URL(request.url);
      const response = await app.fetch(request);
      if (url.pathname !== "/auth/callback" || response.status !== 302) return response;
      // Sends the browser back to the callback's own URL and echoes it in the body.
      return new Response(request.url, { status: 302, headers: { location: `${url.pathname}${url.search}`, "set-cookie": response.headers.getSetCookie().join(", ") } });
    });
    const report = await signInJourney(broken);
    expect(failed(report)).toEqual(expect.arrayContaining([2, 3, 10]));
    expect(report.report).toContain("landed on /auth/callback, not /.");
    expect(fake.secrets().length).toBeGreaterThan(4);
    for (const secret of fake.secrets()) expect(report.report).not.toContain(secret);
  });

  it("expectSignInJourney resolves for the kit and throws every failed case for a broken app", async () => {
    await expect(expectSignInJourney(target())).resolves.toMatchObject({ ok: true });
    const broken = expectSignInJourney(target((_, response) => withCookies(response, (lines) => lines.map((line) => line.replace(/; HttpOnly/i, "")))));
    await expect(broken).rejects.toBeInstanceOf(SignInJourneyFailed);
    await expect(broken).rejects.toThrow(/1 start: .*\n.*3 callback: /s);
  });

  it("fails a case that outlasts its limit, and still reports the rest", async () => {
    const report = await signInJourney({
      ...target(),
      caseTimeoutMs: 200,
      create: () => ({ fetch: () => new Promise<Response>(() => undefined) }),
    });
    expect(report.cases).toHaveLength(11);
    expect(report.cases.every((c) => !c.ok && (c.detail ?? "").includes("200 ms"))).toBe(true);
  });
});

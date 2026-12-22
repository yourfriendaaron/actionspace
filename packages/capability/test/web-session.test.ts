/**
 * The web sign-in kit (`IDN-09` 9b), driven over HTTP on a Hono app against
 * the fake kernel: the spec's journey cases 1-11 and the cookie's size.
 *
 * SECURITY: case 10 holds every code, `state`, verifier and token the fake
 * issued or received to no log line or response body, and the verifier to no
 * URL.
 */
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { problemDetails, statusFor, InvalidToken } from "../src/index.js";
import { captureLogger, createTestTokens, fakeKernelOAuth, type FakeKernelOAuth } from "../src/testing.js";
import type { FakeKernelFault } from "../src/testing.js";
import { openEnvelope, sealEnvelope } from "../src/surfaces/web-session/envelope.js";
import { createWebSession } from "../src/surfaces/web-session/index.js";

const ORIGIN = "https://app.test";
const SESSION = "__Host-demo_session";
const FLOW = "__Host-demo_signin";
const DEADLINE_MS = 300;
const DOCUMENT = { accept: "text/html", "sec-fetch-dest": "document" };
const API = { accept: "application/json", "sec-fetch-dest": "empty" };

interface Seen {
  readonly status: number;
  readonly location: string | null;
  readonly cacheControl: string | null;
  readonly contentType: string | null;
  readonly setCookies: readonly string[];
  readonly body: string;
  readonly dueIn: string | null;
}

function world(overrides: { fetch?: typeof globalThis.fetch; renews?: { retryAfterMs?: number } } = {}) {
  let clock = Date.parse("2026-11-06T09:00:00Z");
  const now = (): number => clock;
  const fake = fakeKernelOAuth({ now, redirectUris: [`${ORIGIN}/auth/callback`] });
  const log = captureLogger();
  const key = randomBytes(32);

  /** One copy of the app on a host: its own kit instance, the shared key, kernel and clock. */
  const people = new Map<string, string>();
  /** The reason each revocation told the kernel, `null` for none. */
  const revocations: (string | null)[] = [];
  /** A request to `/api/slow` reports it has entered and answers once the test releases it. */
  const slow: { entered: () => void; release: Promise<void> } = { entered: () => undefined, release: Promise.resolve() };
  /** The fake names one subject; a token listed in `people` is another person's, or no one's when blank. */
  const verify = async (token: string) => {
    const ctx = await fake.verify(token);
    const sub = people.get(token);
    if (sub === "") throw new InvalidToken(undefined, "signature_invalid");
    return sub === undefined ? ctx : { ...ctx, principal: { ...ctx.principal, sub } };
  };
  const hostCopy = (scopes: readonly string[] = ["demo.read"], renews = overrides.renews !== undefined): Hono => {
    const kit = createWebSession({
      app: "demo",
      origin: ORIGIN,
      redirectUri: `${ORIGIN}/auth/callback`,
      kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes },
      ...(!renews ? {} : { scopeRenewal: { verify, ...overrides.renews } }),
      key,
      tokenDeadlineMs: DEADLINE_MS,
      logger: log,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname === "/revoke") revocations.push(new URLSearchParams(await request.text()).get("revocation_reason"));
        return (overrides.fetch ?? fake.fetch)(input, init);
      },
      now,
    });
    const app = new Hono();
    app.use(kit.middleware());
    kit.mount(app);
    const page = async (c: Parameters<typeof kit.authenticate>[0]) => {
      const ctx = await kit.authenticate(c, verify);
      return c.html(`<p>signed in as ${ctx.principal.sub}</p>`);
    };
    app.get("/", page);
    app.get("/deep/path", page);
    app.post("/deep/path", page);
    app.get("/api/slow", async (c) => {
      await slow.entered();
      await slow.release;
      return c.text("slow");
    });
    app.get("/assets/:file", (c) => c.body("export {};", 200, { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" }));
    app.get("/api/me", async (c) => {
      const ctx = await kit.authenticate(c, (token) => fake.verify(token));
      return c.json({ sub: ctx.principal.sub });
    });
    // Any other path is a signed-in page too, so a hostile request path reaches the kit's answers.
    app.get("*", page);
    app.onError((err, c) =>
      c.body(JSON.stringify(problemDetails({ err, correlation_id: "cor_test", typeBaseUri: `${ORIGIN}/errors` })), statusFor(err) as 500, {
        "content-type": "application/problem+json",
      }),
    );
    return app;
  };
  const primary = hostCopy();

  const seen: Seen[] = [];
  const urls: string[] = [];

  /** A browser's cookie jar: the newest value per name, a `Max-Age=0` line deletes. */
  class Browser {
    readonly jar = new Map<string, string>();
    constructor(public host: Hono) {}
    /** The same cookies; `host` sends its requests to another copy of the app. */
    copy(host: Hono = this.host): Browser {
      const twin = new Browser(host);
      for (const [name, value] of this.jar) twin.jar.set(name, value);
      return twin;
    }
    async request(path: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Seen> {
      urls.push(path);
      const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const response = await this.host.request(`${ORIGIN}${path}`, {
        method: init.method ?? "GET",
        headers: { ...DOCUMENT, ...(init.headers ?? {}), ...(cookie === "" ? {} : { cookie }) },
      });
      const result: Seen = {
        status: response.status,
        location: response.headers.get("location"),
        cacheControl: response.headers.get("cache-control"),
        contentType: response.headers.get("content-type"),
        setCookies: response.headers.getSetCookie(),
        body: await response.text(),
        dueIn: response.headers.get("x-session-due-in"),
      };
      if (result.location !== null) urls.push(result.location);
      seen.push(result);
      this.keep(result);
      return result;
    }
    /** Takes an answer's cookies, as a browser does in the order answers arrive. */
    keep(answer: Seen): void {
      for (const line of answer.setCookies) {
        const [pair = ""] = line.split(";");
        const at = pair.indexOf("=");
        const name = pair.slice(0, at);
        if (/Max-Age=0(;|$)/.test(line)) this.jar.delete(name);
        else this.jar.set(name, pair.slice(at + 1));
      }
    }
    /**
     * Sign-in start to callback answer, the person approving at the kernel.
     * `scope` stands in for what the kernel grants, so a person holding none
     * of the app's scopes can sign in.
     */
    async signIn(returnTo = "/", scope?: string): Promise<Seen> {
      const start = await this.request(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
      const authorize = new URL(start.location ?? "");
      if (scope !== undefined) authorize.searchParams.set("scope", scope);
      const back = new URL(fake.approve(authorize.toString()));
      urls.push(back.toString());
      return this.request(`${back.pathname}${back.search}`);
    }
  }

  return {
    fake,
    log,
    seen,
    urls,
    key,
    people,
    revocations,
    slow,
    now,
    hostCopy,
    browser: () => new Browser(primary),
    advance(ms: number) {
      clock += ms;
    },
  };
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;

function cookieNamed(lines: readonly string[], name: string): string | undefined {
  return lines.find((line) => line.startsWith(`${name}=`));
}

/** The names of the sign-ins a browser has in flight, oldest first. */
function flowsOf(browser: { readonly jar: ReadonlyMap<string, string> }): string[] {
  return [...browser.jar.keys()].filter((name) => name === FLOW || name.startsWith(`${FLOW}.`));
}

/** The one sign-in a browser has in flight. */
function flowOf(browser: { readonly jar: ReadonlyMap<string, string> }): { name: string; value: string } {
  const [name, ...others] = flowsOf(browser);
  if (name === undefined || others.length > 0) throw new Error("not one flow cookie");
  return { name, value: browser.jar.get(name) ?? "" };
}

function clears(lines: readonly string[], name: string): boolean {
  return lines.some((line) => line.startsWith(`${name}=;`) && /Max-Age=0(;|$)/.test(line));
}

describe("web sign-in kit", () => {
  it("1. start redirects to authorize with S256, state and resource, under a __Host- Lax flow cookie", async () => {
    const w = world();
    const start = await w.browser().request("/auth/login");
    expect(start.status).toBe(302);
    const location = new URL(start.location ?? "");
    expect(`${location.origin}${location.pathname}`).toBe("https://kernel.test/authorize");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(location.searchParams.get("resource")).toBe(w.fake.resource);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(location.searchParams.has("code_verifier")).toBe(false);

    const flow = cookieNamed(start.setCookies, `${FLOW}.${(location.searchParams.get("state") ?? "").slice(0, 16)}`);
    expect(flow).toBeDefined();
    const attributes = (flow ?? "").split(";").map((part) => part.trim());
    expect(attributes).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));

    // Of everything the kernel issued or received, the verifier and the tokens
    // included, only the code and the state ride a URL.
    await w.browser().signIn();
    expect(w.fake.calls().authorizationCode).toBe(1);
    for (const secret of w.fake.secrets()) {
      for (const url of w.urls.filter((u) => u.includes(secret))) {
        const params = new URL(url, ORIGIN).searchParams;
        expect([params.get("code"), params.get("state")]).toContain(secret);
      }
    }
  });

  it.each(["//x", "https://x", "/\\x", "/auth/callback", "/%61uth/callback", "/%E0%A4%A", "/.//evil.test/x", "/..//evil.test/x", "/a/..//evil.test/x", "/.%2F/evil.test/x", "/%2F/evil.test/x", "/%5C/evil.test/x", "/auth/%2E%2E%2Fx"])("2. return_to %s lands on /", async (returnTo) => {
    const w = world();
    const callback = await w.browser().signIn(returnTo);
    expect(callback.status).toBe(302);
    expect(callback.location).toBe("/");
  });

  it("2. a flow sealed with an off-site return_to still lands on /", async () => {
    const w = world();
    const browser = w.browser();
    const start = await browser.request("/auth/login?return_to=%2F");
    const at = Date.parse("2026-11-06T09:00:00Z");
    const { name, value } = flowOf(browser);
    const flow = openEnvelope(w.key, "flow", value, at, ["state", "verifier", "return_to"] as const);
    if (flow === undefined) throw new Error("no flow cookie");
    browser.jar.set(name, sealEnvelope(w.key, "flow", { state: flow.state, verifier: flow.verifier, return_to: "//evil.test/x" }, at, 600));
    const back = new URL(w.fake.approve(start.location ?? ""));
    const callback = await browser.request(`${back.pathname}${back.search}`);
    expect(callback.status).toBe(302);
    expect(callback.location).toBe("/");
  });

  it("3. the callback lands on the exact deep path, sets the session and clears the flow cookie", async () => {
    const w = world();
    const browser = w.browser();
    const start = await browser.request("/auth/login?return_to=%2Fdeep%2Fpath%3Fq%3D1");
    const { name } = flowOf(browser);
    const back = new URL(w.fake.approve(start.location ?? ""));
    const callback = await browser.request(`${back.pathname}${back.search}`);
    expect(callback.status).toBe(302);
    expect(callback.location).toBe("/deep/path?q=1");
    const session = cookieNamed(callback.setCookies, SESSION) ?? "";
    expect(session.split(";").map((part) => part.trim())).toEqual(
      expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]),
    );
    expect(clears(callback.setCookies, name)).toBe(true);
    expect(session.length).toBeLessThan(4096);

    const landed = await browser.request("/deep/path?q=1");
    expect(landed.status).toBe(200);
    expect(landed.body).toContain("usr_fake");
  });

  it("4. a forged state is refused with zero token calls", async () => {
    const w = world();
    const browser = w.browser();
    const start = await browser.request("/auth/login");
    const back = new URL(w.fake.approve(start.location ?? ""));
    back.searchParams.set("state", "forged-state-value");
    const callback = await browser.request(`${back.pathname}${back.search}`);
    expect(w.fake.calls().authorizationCode).toBe(0);
    expect(cookieNamed(callback.setCookies, SESSION)).toBeUndefined();
    expect(callback.status).toBe(200);
    expect(callback.contentType).toContain("text/html");
  });

  it("4. a state that names a sign-in's cookie and differs in the rest is refused with zero token calls", async () => {
    const w = world();
    const browser = w.browser();
    const start = await browser.request("/auth/login");
    const back = new URL(w.fake.approve(start.location ?? ""));
    const state = back.searchParams.get("state") ?? "";
    const forged = new URL(back);
    forged.searchParams.set("state", `${state.slice(0, 16)}${"A".repeat(state.length - 16)}`);
    for (const answer of [forged.search, `?error=access_denied&state=${forged.searchParams.get("state") ?? ""}`]) {
      const refusal = await browser.request(`${forged.pathname}${answer}`);
      expect([refusal.status, refusal.location]).toEqual([200, null]);
    }
    expect(w.fake.calls().authorizationCode).toBe(0);
    // The person's own answer still completes.
    expect((await browser.request(`${back.pathname}${back.search}`)).status).toBe(302);
  });

  describe("two tabs signing in at once", () => {
    const leaves = async (w: ReturnType<typeof world>, browser: ReturnType<ReturnType<typeof world>["browser"]>, path: string) => {
      const start = await browser.request(`/auth/login?return_to=${encodeURIComponent(path)}`);
      return new URL(w.fake.approve(start.location ?? ""));
    };
    const lands = async (browser: ReturnType<ReturnType<typeof world>["browser"]>, back: URL) => {
      const seen = await browser.request(`${back.pathname}${back.search}`);
      return { status: seen.status, location: seen.location };
    };

    it.each(["before", "after"])("the first tab, back %s the second, lands on its own page", async (when) => {
      const w = world();
      const browser = w.browser();
      const first = { back: await leaves(w, browser, "/deep/path?tab=1"), location: "/deep/path?tab=1" };
      const second = { back: await leaves(w, browser, "/deep/path?tab=2"), location: "/deep/path?tab=2" };
      for (const tab of when === "before" ? [first, second] : [second, first]) {
        expect(await lands(browser, tab.back)).toEqual({ status: 302, location: tab.location });
      }
      expect(flowsOf(browser)).toEqual([]);
    });

    it("a declined first tab leaves the second tab's sign-in standing", async () => {
      const w = world();
      const browser = w.browser();
      const first = await leaves(w, browser, "/deep/path?tab=1");
      const second = await leaves(w, browser, "/deep/path?tab=2");
      await browser.request(`/auth/callback?error=access_denied&state=${first.searchParams.get("state") ?? ""}`);
      expect(flowsOf(browser)).toHaveLength(1);
      expect(await lands(browser, second)).toEqual({ status: 302, location: "/deep/path?tab=2" });
    });

    it("holds five sign-ins, the oldest cleared for a sixth, and an unreadable one before any", async () => {
      const w = world();
      const browser = w.browser();
      const unreadable = `${FLOW}.${"x".repeat(16)}`;
      const tabs: URL[] = [];
      for (const tab of [1, 2, 3, 4]) {
        tabs.push(await leaves(w, browser, `/deep/path?tab=${String(tab)}`));
        w.advance(1000);
      }
      browser.jar.set(unreadable, "tampered");
      tabs.push(await leaves(w, browser, "/deep/path?tab=5"));
      expect(flowsOf(browser)).toHaveLength(5);
      expect(browser.jar.has(unreadable)).toBe(false);

      // Sent newest first, so age and not the order sent picks the one cleared.
      const sent = [...browser.jar].reverse();
      browser.jar.clear();
      for (const [name, value] of sent) browser.jar.set(name, value);
      w.advance(1000);
      tabs.push(await leaves(w, browser, "/deep/path?tab=6"));
      expect(flowsOf(browser)).toHaveLength(5);
      const [oldest, ...rest] = tabs;
      expect((await lands(browser, oldest as URL)).status).toBe(200);
      for (const [at, back] of rest.entries()) {
        expect(await lands(browser, back)).toEqual({ status: 302, location: `/deep/path?tab=${String(at + 2)}` });
      }
    });

    it("holds the cookies of long return paths to 4 KB, the newest kept", async () => {
      const w = world();
      const browser = w.browser();
      const long = (tab: number): string => `/deep/path?tab=${String(tab)}&q=${"q".repeat(1000)}`;
      let last: URL | undefined;
      for (const tab of [1, 2, 3, 4, 5]) {
        last = await leaves(w, browser, long(tab));
        w.advance(1000);
        const bytes = flowsOf(browser).reduce((sum, name) => sum + `${name}=${browser.jar.get(name) ?? ""}; `.length, 0);
        expect(bytes).toBeLessThanOrEqual(4096);
      }
      expect(await lands(browser, last as URL)).toEqual({ status: 302, location: long(5) });
    });

    it("a sign-in begun under the bare cookie name completes, and clears it", async () => {
      const w = world();
      const browser = w.browser();
      const back = await leaves(w, browser, "/deep/path?tab=1");
      const { name, value } = flowOf(browser);
      browser.jar.delete(name);
      browser.jar.set(FLOW, value);
      expect(await lands(browser, back)).toEqual({ status: 302, location: "/deep/path?tab=1" });
      expect(flowsOf(browser)).toEqual([]);
    });

    it("signing out clears every sign-in in flight", async () => {
      const w = world();
      const browser = w.browser();
      await browser.signIn();
      await leaves(w, browser, "/deep/path?tab=1");
      await leaves(w, browser, "/deep/path?tab=2");
      browser.jar.set(FLOW, "tampered");
      const hop = browser.copy();
      await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN } });
      expect(flowsOf(browser)).toEqual([]);
      await hop.request("/auth/sign-out", { headers: { "sec-fetch-site": "same-site" } });
      expect(flowsOf(hop)).toEqual([]);
    });
  });

  it("5. a stale callback: signed out gets a 200 sign-in page, signed in a 302 to /", async () => {
    const w = world();
    const signedOut = await w.browser().request("/auth/callback?code=old&state=old");
    expect(signedOut.status).toBe(200);
    expect(signedOut.contentType).toContain("text/html");
    expect(signedOut.body).toContain('href="/auth/login');

    const browser = w.browser();
    const start = await browser.request("/auth/login");
    const back = new URL(w.fake.approve(start.location ?? ""));
    await browser.request(`${back.pathname}${back.search}`);
    const replayed = await browser.request(`${back.pathname}${back.search}`);
    expect(replayed.status).toBe(302);
    expect(replayed.location).toBe("/");
  });

  it("5b. a callback that presents no parameter answers as a stale one and logs credentials_missing; a forged state and a provider error still count", async () => {
    const w = world();
    const signedOut = await w.browser().request("/auth/callback");
    expect(signedOut.status).toBe(200);
    expect(signedOut.body).toContain('href="/auth/login');

    const browser = w.browser();
    const start = await browser.request("/auth/login");
    const back = new URL(w.fake.approve(start.location ?? ""));
    const bare = await browser.request("/auth/callback");
    expect(bare.status).toBe(200);
    expect(bare.body).toContain('href="/auth/login');
    await browser.request("/auth/callback?code=x&state=forged-state-value");
    await browser.request(`/auth/callback?error=access_denied&state=${back.searchParams.get("state") ?? ""}`);
    expect(w.log.events("auth_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ reason: "credentials_missing", surface: "web_session" }),
      expect.objectContaining({ reason: "credentials_missing", surface: "web_session" }),
      expect.objectContaining({ reason: "callback_invalid", detail: "state_mismatch" }),
      expect.objectContaining({ reason: "callback_invalid", detail: "provider_error" }),
    ]);
    expect(w.log.events("auth_failed")[0]?.fields).not.toHaveProperty("detail");
  });

  it("6. a refresh due on GET / and on an asset delivers Set-Cookie with private, and the next refresh succeeds", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();

    w.advance(FIFTEEN_MINUTES);
    const home = await browser.request("/");
    expect(home.status).toBe(200);
    expect(cookieNamed(home.setCookies, SESSION)).toBeDefined();
    expect(home.cacheControl).toMatch(/\bprivate\b/);
    expect(w.fake.calls().refresh).toBe(1);

    w.advance(FIFTEEN_MINUTES);
    const asset = await browser.request("/assets/app.3f9a1c.js", { headers: { accept: "*/*", "sec-fetch-dest": "script" } });
    expect(asset.status).toBe(200);
    expect(cookieNamed(asset.setCookies, SESSION)).toBeDefined();
    expect(asset.cacheControl).toMatch(/\bprivate\b/);
    expect(asset.cacheControl).not.toMatch(/\bpublic\b/);
    expect(w.fake.calls().refresh).toBe(2);

    w.advance(FIFTEEN_MINUTES);
    const next = await browser.request("/");
    expect(next.status).toBe(200);
    expect(w.fake.calls().refresh).toBe(3);
    expect(w.fake.revokedFamilies()).toBe(0);
  });

  it("7. eight concurrent requests at expiry make one token call and all carry one newest envelope", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    w.advance(FIFTEEN_MINUTES);

    const answers = await Promise.all(Array.from({ length: 8 }, () => browser.copy().request("/")));
    expect(w.fake.calls().refresh).toBe(1);
    expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(200));
    const envelopes = new Set(answers.map((answer) => cookieNamed(answer.setCookies, SESSION)));
    expect(envelopes.size).toBe(1);
    expect([...envelopes][0]).toBeDefined();
  });

  it("7. within ten seconds of a rotation, the retired token is served the current session with no kernel call", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const behind = browser.copy();
    w.advance(FIFTEEN_MINUTES);
    const refreshed = await browser.request("/");
    w.advance(5_000);
    const late = await behind.request("/");
    expect(late.status).toBe(200);
    expect(w.fake.calls().refresh).toBe(1);
    expect(cookieNamed(late.setCookies, SESSION)).toBe(cookieNamed(refreshed.setCookies, SESSION));
  });

  it.each<FakeKernelFault>(["server_error", "stall", "invalid_client", "network", "unparseable"])(
    "8. a kernel %s answers 503 within the deadline plus 1 s and keeps the cookie",
    async (fault) => {
      const w = world();
      const browser = w.browser();
      await browser.signIn();
      w.advance(FIFTEEN_MINUTES);

      w.fake.failNext(fault);
      // real time: the kernel's stall is a real socket, and the case bounds the 503 by the deadline plus 1 s.
      const started = performance.now();
      const page = await browser.request("/");
      expect(performance.now() - started).toBeLessThan(DEADLINE_MS + 1000);
      expect(page.status).toBe(503);
      expect(page.contentType).toContain("text/html");
      expect(clears(page.setCookies, SESSION)).toBe(false);

      w.fake.failNext(fault);
      const api = await browser.request("/api/me", { headers: API });
      expect(api.status).toBe(503);
      expect(JSON.parse(api.body)).toMatchObject({ code: "service_unavailable", status: 503 });
      expect(clears(api.setCookies, SESSION)).toBe(false);

      const recovered = await browser.request("/");
      expect(recovered.status).toBe(200);
    },
  );

  it.each<FakeKernelFault>(["server_error", "stall"])(
    "8. a kernel %s inside the refresh margin serves the unexpired access token, and answers 503 once it has expired",
    async (fault) => {
      const w = world();
      const browser = w.browser();
      // Signed in at 09:00:00 with a 900 s access token: it expires at 09:15:00.
      await browser.signIn();

      w.advance(870_000); // 09:14:30, 30 s before exp
      w.fake.failNext(fault);
      const before = await browser.request("/");
      expect(before.status).toBe(200);
      expect(before.body).toContain("usr_fake");
      expect(w.fake.calls().refresh).toBe(1);

      w.advance(31_000); // 09:15:01, past exp
      w.fake.failNext(fault);
      const after = await browser.request("/");
      expect(after.status).toBe(503);
      expect(clears(after.setCookies, SESSION)).toBe(false);
    },
  );

  it.each(["//evil.test/x", "/\\evil.test/x"])("8. the 503 page's retry link for %s stays on this site", async (path) => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    w.advance(FIFTEEN_MINUTES);
    w.fake.failNext("server_error");
    const page = await browser.request(path);
    expect(page.status).toBe(503);
    const hrefs = [...page.body.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs).toEqual(["/"]);
  });

  it("9. invalid_grant clears the cookie: a document is sent to sign-in, an API request gets 401", async () => {
    const w = world();
    const reader = w.browser();
    await reader.signIn("/deep/path?q=1");
    w.advance(FIFTEEN_MINUTES);
    w.fake.failNext("invalid_grant");
    const page = await reader.request("/deep/path?q=1");
    expect(page.status).toBe(302);
    expect(page.location).toBe(`/auth/login?return_to=${encodeURIComponent("/deep/path?q=1")}`);
    expect(clears(page.setCookies, SESSION)).toBe(true);

    const caller = w.browser();
    await caller.signIn();
    w.advance(FIFTEEN_MINUTES);
    w.fake.failNext("invalid_grant");
    const api = await caller.request("/api/me", { headers: API });
    expect(api.status).toBe(401);
    expect(JSON.parse(api.body)).toMatchObject({ code: "invalid_token" });
    expect(clears(api.setCookies, SESSION)).toBe(true);
  });

  it("sends a token retired past the overlap to the kernel, which ends the family (JWT-16)", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const behind = browser.copy();
    w.advance(FIFTEEN_MINUTES);
    await browser.request("/");
    w.advance(11_000);
    const late = await behind.request("/");
    expect(w.fake.calls().refresh).toBe(2);
    expect(late.status).toBe(302);
    expect(w.fake.revokedFamilies()).toBe(1);
  });

  it("refuses a cross-site sign-out that carries no Origin", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const forged = await browser.request("/auth/logout", { method: "POST", headers: { "sec-fetch-site": "cross-site" } });
    expect(forged.status).toBe(403);
    expect(w.fake.revokedFamilies()).toBe(0);
  });

  it("9. a document with no session is redirected to sign-in, never sent problem+json", async () => {
    const w = world();
    const page = await w.browser().request("/deep/path?q=1");
    expect(page.status).toBe(302);
    expect(page.location).toBe(`/auth/login?return_to=${encodeURIComponent("/deep/path?q=1")}`);
    expect(page.contentType ?? "").not.toContain("problem+json");
  });

  it("10. no code, state, verifier or token appears in a log line or a response body", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn("/deep/path?q=1");
    await browser.request("/deep/path?q=1");
    w.advance(FIFTEEN_MINUTES);
    await browser.request("/assets/app.js", { headers: { accept: "*/*", "sec-fetch-dest": "script" } });
    w.advance(FIFTEEN_MINUTES);
    w.fake.failNext("server_error");
    await browser.request("/");
    await browser.request("/api/me", { headers: API });
    await w.browser().request("/auth/callback?code=stale&state=stale");
    const start = await browser.request("/auth/login");
    const back = new URL(w.fake.approve(start.location ?? ""));
    back.searchParams.set("error", "access_denied");
    await browser.request(`${back.pathname}${back.search}`);
    await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });

    const secrets = w.fake.secrets();
    expect(secrets.length).toBeGreaterThan(8);
    const logged = JSON.stringify(w.log.lines);
    expect(w.log.events("auth_failed").length).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
      for (const answer of w.seen) expect(answer.body).not.toContain(secret);
    }
  });

  it("11. a cross-origin logout is refused; a same-origin one revokes the family and clears the cookie", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const before = browser.copy();

    const forged = await browser.request("/auth/logout", { method: "POST", headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } });
    expect(forged.status).toBe(403);
    // Safari 17's shape for any no-referrer page's POST, an attacker's included.
    const padded = await browser.request("/auth/logout", { method: "POST", headers: { origin: "null", "sec-fetch-site": "none" } });
    expect(padded.status).toBe(403);
    expect(w.fake.calls().revoke).toBe(0);
    expect((await browser.request("/")).status).toBe(200);

    const out = await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(out.status).toBe(200);
    expect(out.location).toBeNull();
    expect(out.contentType).toBe("text/html; charset=utf-8");
    expect(out.body).toContain('<meta http-equiv="refresh" content="0;url=https://kernel.test/sign-out?after=demo">');
    expect(out.body).toContain('<a href="https://kernel.test/sign-out?after=demo">Continue signing out</a>');
    expect(out.body).toContain("There is one more step on the next page to sign out of every app.");
    expect(out.body).not.toContain("<script");
    expect(clears(out.setCookies, SESSION)).toBe(true);
    expect(w.fake.calls().revoke).toBe(1);
    expect(w.fake.revokedFamilies()).toBe(1);

    // The copy of the cookie taken before sign-out no longer refreshes.
    w.advance(FIFTEEN_MINUTES);
    const replay = await before.request("/");
    expect(replay.status).toBe(302);
    expect(replay.location).toBe("/auth/login?return_to=%2F");
  });

  it("tells a live session's page when its refresh is due, and a page with no session nothing", async () => {
    const w = world();
    const signedOut = await w.browser().request("/api/me", { headers: API });
    expect(signedOut.dueIn).toBeNull();
    const browser = w.browser();
    await browser.signIn();
    const fresh = await browser.request("/api/me", { headers: API });
    expect(fresh.dueIn).toBe(String(FIFTEEN_MINUTES / 1000 - 60));
    expect(fresh.setCookies).toEqual([]);
    expect(fresh.cacheControl).toMatch(/^private\b/);
    w.advance(5 * 60 * 1000);
    expect((await browser.request("/api/me", { headers: API })).dueIn).toBe(String(FIFTEEN_MINUTES / 1000 - 60 - 300));
    w.advance(FIFTEEN_MINUTES);
    const refreshed = await browser.request("/api/me", { headers: API });
    expect(w.fake.calls().refresh).toBe(1);
    expect(refreshed.dueIn).toBe(String(FIFTEEN_MINUTES / 1000 - 60));
  });

  it("a copy of the app that has never seen the session serves the cookie's fresh access token with no kernel call", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    w.advance(60_000);
    const elsewhere = await browser.copy(w.hostCopy()).request("/");
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.body).toContain("usr_fake");
    expect(w.fake.calls()).toEqual({ authorizationCode: 1, refresh: 0, revoke: 0 });
    expect(cookieNamed(elsewhere.setCookies, SESSION)).toBeUndefined();
  });

  it("a copy of the app given a cookie whose access token is within a minute of expiry redeems once", async () => {
    const w = world();
    const browser = w.browser();
    // Signed in at 09:00:00 with a 900 s access token: at 09:14:30 it is 30 s from expiry.
    await browser.signIn();
    w.advance(870_000);
    const elsewhere = browser.copy(w.hostCopy());
    const first = await elsewhere.request("/");
    const second = await elsewhere.request("/");
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(w.fake.calls().refresh).toBe(1);
    expect(cookieNamed(first.setCookies, SESSION)).toBeDefined();
  });

  it("a session cookie sealed without an access token still signs in, by redeeming", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const sealed = openEnvelope(w.key, "session", browser.jar.get(SESSION), Date.parse("2026-11-06T09:00:00Z"), ["sid", "rt", "tid"] as const);
    expect(sealed).toBeDefined();
    const { sid, rt, tid } = sealed ?? { sid: "", rt: "", tid: "" };
    const older = browser.copy(w.hostCopy());
    older.jar.set(SESSION, sealEnvelope(w.key, "session", { sid, rt, tid }, Date.parse("2026-11-06T09:00:00Z"), 90 * 24 * 60 * 60));
    const page = await older.request("/");
    expect(page.status).toBe(200);
    expect(page.body).toContain("usr_fake");
    expect(w.fake.calls().refresh).toBe(1);
    expect(cookieNamed(page.setCookies, SESSION)).toBeDefined();
  });

  it("after a redemption the cookie carries the new access token: another copy serves it to its margin with no kernel call", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    w.advance(FIFTEEN_MINUTES);
    const refreshed = await browser.request("/");
    expect(cookieNamed(refreshed.setCookies, SESSION)).toBeDefined();
    expect(w.fake.calls().refresh).toBe(1);
    // 09:20: the token the sign-in issued expired at 09:15, the redeemed one lasts to 09:30.
    w.advance(5 * 60 * 1000);
    const elsewhere = await browser.copy(w.hostCopy()).request("/");
    expect(elsewhere.status).toBe(200);
    expect(w.fake.calls().refresh).toBe(1);
  });

  it("a copy that signed a session out does not serve a copy of its cookie taken before", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn();
    const before = browser.copy();
    await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    const replay = await before.request("/");
    expect(replay.status).toBe(302);
    expect(replay.location).toBe("/auth/login?return_to=%2F");
  });

  it("keeps the session Set-Cookie within a browser's 4096 bytes with a realistic user access token", async () => {
    const tokens = await createTestTokens({ issuer: "https://kernel.client-name.example.com", audience: "https://invoices.client-name.example.com" });
    // A user token as the kernel mints one for the invoices app: its role, every scope, a long email and name.
    const realistic = await tokens.mint({
      sub: "usr_01JC8Z4M6Q3V5X7Y9B1D3F5H7K",
      jti: "tok_01JC8Z4M6Q3V5X7Y9B1D3F5H7K",
      email: "firstname.middlename.lastname@a-long-client-domain.example.com",
      name: "Firstname Middlename Lastname-Doublebarrel",
      roles: ["invoices.user"],
      scopes: ["invoices:read", "invoices:write", "invoices:audit", "invoices:agent_tasks.read"],
    });
    expect(realistic.length).toBeGreaterThan(800);
    // The world's own fake kernel answers; the wrapper swaps its opaque access token for the realistic one.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const answer = await w.fake.fetch(input, init);
      if (new URL(new Request(input, init).url).pathname !== "/token" || !answer.ok) return answer;
      const body = (await answer.json()) as Record<string, unknown>;
      return Response.json({ ...body, access_token: realistic }, { status: answer.status });
    };
    const w = world({ fetch });
    const browser = w.browser();
    const callback = await browser.signIn();
    w.advance(FIFTEEN_MINUTES);
    const refreshed = await browser.request("/assets/app.3f9a1c.js", { headers: { accept: "*/*", "sec-fetch-dest": "script" } });
    for (const lines of [callback.setCookies, refreshed.setCookies]) {
      const line = cookieNamed(lines, SESSION) ?? "";
      expect(line).not.toBe("");
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(4096);
    }
  });

  it("retries a revoke that answers 503 once: the family is revoked over two revoke calls", async () => {
    let revokes = 0;
    // The world's own fake kernel answers; the wrapper only fails the first revoke.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname === "/revoke") {
        revokes += 1;
        if (revokes === 1) return new Response(null, { status: 503 });
      }
      return w.fake.fetch(input, init);
    };
    const w = world({ fetch });
    const browser = w.browser();
    await browser.signIn();
    const out = await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(out.status).toBe(200);
    expect(revokes).toBe(2);
    expect(w.fake.revokedFamilies()).toBe(1);
  });

  it("refuses a tampered session cookie naming the envelope, not a missing cookie", async () => {
    const fake = fakeKernelOAuth({ now: () => Date.parse("2026-11-06T09:00:00Z"), redirectUris: [`${ORIGIN}/auth/callback`] });
    const kit = createWebSession({
      app: "demo",
      origin: ORIGIN,
      redirectUri: `${ORIGIN}/auth/callback`,
      kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes: ["demo.read"] },
      key: randomBytes(32),
      tokenDeadlineMs: DEADLINE_MS,
      logger: captureLogger(),
      fetch: fake.fetch,
      now: () => Date.parse("2026-11-06T09:00:00Z"),
    });
    const app = new Hono();
    app.use(kit.middleware());
    kit.mount(app);
    app.get("/api/me", async (c) => {
      try {
        await kit.authenticate(c, (token) => fake.verify(token));
        return c.text("signed in");
      } catch (error) {
        return c.json({ detail: error instanceof InvalidToken ? (error.sign_in_detail ?? null) : null });
      }
    });
    const answer = await app.request(`${ORIGIN}/api/me`, { headers: { ...API, cookie: `${SESSION}=tampered-envelope` } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ detail: "session_envelope_invalid" });
  });
});

describe("a page for a person with no access", () => {
  it("a document from a person holding none of the app's scopes gets the 403 no-access page with a same-origin sign-out form, logged without the request", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn("/", "other.read");
    const page = await browser.request("/deep/path?q=<script>");
    expect(page.status).toBe(403);
    expect(page.contentType ?? "").toContain("text/html");
    expect(page.body).toContain("You do not have access");
    expect(page.body).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(page.body).toContain('<form method="post" action="/auth/logout">');
    expect(page.body).not.toContain("deep/path");
    expect(page.body).not.toContain("script>");
    expect(page.body).not.toContain("usr_fake");
    const denied = w.log.events("page_access_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]?.fields).toMatchObject({ reason: "missing_scope" });
    expect(JSON.stringify(denied)).not.toContain("@");
  });

  it("a document from a person holding one of the app's scopes is served", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn("/", "demo.read other.read");
    const page = await browser.request("/deep/path");
    expect(page.status).toBe(200);
    expect(page.body).toContain("signed in as usr_fake");
    expect(w.log.events("page_access_denied")).toHaveLength(0);
  });

  it("an API call from a person holding none of the app's scopes is not refused by the kit", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn("/", "other.read");
    const api = await browser.request("/api/me", { headers: API });
    expect(api.status).toBe(200);
    expect(JSON.parse(api.body)).toEqual({ sub: "usr_fake" });
    expect(w.log.events("page_access_denied")).toHaveLength(0);
  });
});

describe("scope renewal", () => {
  const MARK = "__Host-demo_scopes";
  const DAY = 24 * 60 * 60 * 1000;
  const OLD = "demo.read";
  const BOTH = ["demo.read", "demo.export"];
  const LOGIN = `/auth/login?return_to=${encodeURIComponent("/deep/path?q=1")}&renew=1`;
  type World = ReturnType<typeof world>;
  type Person = ReturnType<World["browser"]>;

  /** A person signed in on a build declaring only the old scope, now on one declaring both. */
  async function renewing(overrides: Parameters<typeof world>[0] = {}) {
    const w = world({ renews: {}, ...overrides });
    const browser = w.browser();
    await browser.signIn("/");
    browser.host = w.hostCopy(BOTH);
    return { w, browser };
  }
  const load = (browser: Person, headers: Record<string, string> = {}) => browser.request("/deep/path?q=1", { headers });
  /** Leaves for the kernel and answers the callback path to come back on; `granted` is what the kernel gives. */
  async function leave(w: World, browser: Person, granted = OLD): Promise<URL> {
    const page = await load(browser);
    expect(page.location).toBe(LOGIN);
    const start = await browser.request(LOGIN);
    const authorize = new URL(start.location ?? "");
    expect(authorize.searchParams.get("scope")).toBe("demo.read demo.export");
    authorize.searchParams.set("scope", granted);
    return new URL(w.fake.approve(authorize.toString()));
  }
  const HANDOFF = "__Host-demo_handoff";
  const GAIN = "demo.read demo.export";
  const signOut = (browser: Person) =>
    browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
  const land = (browser: Person, back: URL) => browser.request(`${back.pathname}${back.search}`);
  function asError(back: URL, error: string): URL {
    back.searchParams.delete("code");
    back.searchParams.set("error", error);
    return back;
  }
  async function expectServed(browser: Person) {
    const page = await load(browser);
    expect(page.status).toBe(200);
    expect(page.body).toContain("signed in as usr_fake");
  }

  it("off, a newly declared scope starts nothing and no mark is set", async () => {
    const w = world();
    const browser = w.browser();
    await browser.signIn("/");
    browser.host = w.hostCopy(BOTH);
    await expectServed(browser);
    expect(browser.jar.has(MARK)).toBe(false);
  });

  it("gains a newly declared scope on a page load, comes back to the page, and revokes only the replaced family", async () => {
    const { w, browser } = await renewing();
    const landed = await land(browser, await leave(w, browser, "demo.read demo.export"));
    expect(landed.location).toBe("/deep/path?q=1");
    await expectServed(browser);
    expect(w.fake.revokedFamilies()).toBe(1);
    w.advance(FIFTEEN_MINUTES);
    await expectServed(browser);
  });

  it("marks the try before the redirect leaves, under the kit's cookie rules, so an abandoned try does not loop", async () => {
    const { w, browser } = await renewing();
    const page = await load(browser);
    expect(page.cacheControl).toContain("private");
    const line = cookieNamed(page.setCookies, MARK) ?? "";
    expect(line.split(";").map((part) => part.trim())).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));
    await expectServed(browser);
    expect(w.fake.revokedFamilies()).toBe(0);
  });

  it.each([
    ["a form POST", "POST", { origin: ORIGIN, "sec-fetch-site": "same-origin" }],
    ["a HEAD", "HEAD", {}],
    ["a prefetch", "GET", { "sec-purpose": "prefetch;prerender" }],
    ["an API call", "GET", API],
    ["a frame", "GET", { "sec-fetch-dest": "iframe" }],
  ] as const)("%s starts nothing", async (_name, method, headers) => {
    const { browser } = await renewing();
    const answer = await browser.request("/deep/path?q=1", { method, headers: { ...headers } });
    expect(answer.status).toBe(200);
    expect(cookieNamed(answer.setCookies, MARK)).toBeUndefined();
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it("a page load on the kit's own paths starts nothing", async () => {
    const { browser } = await renewing();
    expect((await browser.request("/auth/elsewhere")).status).toBe(200);
  });

  it("while the kernel cannot refresh, the page is served and no try is spent", async () => {
    const { w, browser } = await renewing();
    w.advance(870_000); // 30 s before the token expires
    w.fake.failNext("server_error");
    await expectServed(browser);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it("with no grantable scopes from the kernel, a person lacking the scope is asked again only after the interval, across a refresh and a stale host copy", async () => {
    const { w, browser } = await renewing();
    await land(browser, await leave(w, browser));
    // A refresh, then another copy writing back the session envelope it knew: the mark is neither's to lose.
    const stale = browser.jar.get(SESSION) ?? "";
    w.advance(FIFTEEN_MINUTES);
    await expectServed(browser);
    browser.jar.set(SESSION, stale);
    await expectServed(browser);
    w.advance(DAY - FIFTEEN_MINUTES - 1);
    await expectServed(browser);
    w.advance(1);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  describe("when the kernel names the scopes the person's roles allow", () => {
    const HOUR = 60 * 60 * 1000;
    /** Page loads an hour apart, each served with no trip to the kernel's sign-in. */
    async function servedHourly(w: World, browser: Person, hours: number) {
      const before = w.fake.calls().authorizationCode;
      for (let hour = 0; hour < hours; hour += 1) {
        w.advance(HOUR);
        const page = await load(browser);
        expect([page.status, page.location]).toEqual([200, null]);
      }
      expect(w.fake.calls().authorizationCode).toBe(before);
    }

    it("a person allowed only one of two declared scopes, loading pages hourly for 4 days, is never sent to renew", async () => {
      const w = world({ renews: {} });
      w.fake.grantable([OLD]);
      const browser = w.browser();
      browser.host = w.hostCopy(BOTH);
      await browser.signIn("/", OLD);
      await servedHourly(w, browser, 4 * 24);
    });

    it("a refresh whose answer allows the missing scope renews on the first page load past the interval, not inside it", async () => {
      const w = world({ renews: {} });
      w.fake.grantable([OLD]);
      const browser = w.browser();
      browser.host = w.hostCopy(BOTH);
      await browser.signIn("/", OLD);
      w.advance(DAY / 2);
      await expectServed(browser);
      w.fake.grantable(BOTH);
      // Past the access token's life, so this load refreshes and reads the new answer, inside the interval.
      w.advance(FIFTEEN_MINUTES);
      await expectServed(browser);
      expect(w.fake.calls().refresh).toBeGreaterThan(0);
      w.advance(DAY / 2 - FIFTEEN_MINUTES);
      expect((await load(browser)).location).toBe(LOGIN);
    });

    it("a scope declared after sign-in that the roles do not allow renews exactly once", async () => {
      const w = world({ renews: {} });
      w.fake.grantable([OLD]);
      const browser = w.browser();
      await browser.signIn("/");
      browser.host = w.hostCopy(BOTH);
      await land(browser, await leave(w, browser));
      await servedHourly(w, browser, 4 * 24);
    });
  });

  it("a scope granted after a try that gained nothing arrives on the first page load after the interval", async () => {
    const { w, browser } = await renewing({ renews: { retryAfterMs: 3_600_000 } });
    await land(browser, await leave(w, browser));
    w.advance(3_600_000);
    await land(browser, await leave(w, browser, "demo.read demo.export"));
    w.advance(DAY);
    await expectServed(browser);
  });

  it("a decline keeps the session, returns to the page, and is not asked again until a fresh sign-in", async () => {
    const { w, browser } = await renewing();
    const landed = await land(browser, asError(await leave(w, browser), "access_denied"));
    expect(landed.location).toBe("/deep/path?q=1");
    w.advance(30 * DAY);
    await expectServed(browser);
    expect(w.fake.revokedFamilies()).toBe(0);
    await browser.signIn("/", OLD);
    w.advance(DAY);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it("a decline is asked again for a newly declared scope", async () => {
    const { w, browser } = await renewing();
    await land(browser, asError(await leave(w, browser), "access_denied"));
    browser.host = w.hostCopy([...BOTH, "demo.share"]);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it("a forged decline marks nothing and goes home", async () => {
    const { w, browser } = await renewing();
    const back = asError(await leave(w, browser), "access_denied");
    back.searchParams.set("state", "forged");
    expect((await land(browser, back)).location).toBe("/");
    w.advance(DAY);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it.each(["provider", "invalid_grant", "server_error", "network", "unparseable"] as const)(
    "a %s failure keeps the session, returns to the page and is retried after the interval",
    async (failure) => {
      const { w, browser } = await renewing();
      let back = await leave(w, browser);
      if (failure === "provider") back = asError(back, "temporarily_unavailable");
      else w.fake.failNext(failure);
      const landed = await land(browser, back);
      expect([landed.status, landed.location]).toEqual([302, "/deep/path?q=1"]);
      await expectServed(browser);
      // Twice more: a try that came back never uses up the unreturned ones.
      for (let i = 0; i < 2; i += 1) {
        w.advance(DAY);
        await land(browser, asError(await leave(w, browser), "server_error"));
      }
      w.advance(DAY);
      expect((await load(browser)).location).toBe(LOGIN);
    },
  );

  it("a try that never returned is tried once more after the interval, then not until a fresh sign-in", async () => {
    const { w, browser } = await renewing();
    await leave(w, browser);
    w.advance(DAY);
    await leave(w, browser);
    w.advance(30 * DAY);
    await expectServed(browser);
    await browser.signIn("/", OLD);
    w.advance(DAY);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  it("a person holding none of the app's scopes gets one try, then the no-access page; signing in again after a grant gains access", async () => {
    const w = world({ renews: {} });
    const browser = w.browser();
    await browser.signIn("/", "other.read");
    browser.host = w.hostCopy(BOTH);
    await land(browser, await leave(w, browser, "other.read"));
    w.advance(5 * DAY);
    const denied = await load(browser);
    expect(denied.status).toBe(403);
    expect(denied.body).toContain('<form method="post" action="/auth/logout">');
    expect(denied.body).toContain("then sign in again");
    await browser.request("/auth/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    await browser.signIn("/", "demo.read demo.export");
    await expectServed(browser);
  });

  it("a person holding none of the old scopes gains a newly declared one instead of the no-access page", async () => {
    const w = world({ renews: {} });
    const browser = w.browser();
    await browser.signIn("/", "other.read");
    expect((await load(browser)).status).toBe(403);
    browser.host = w.hostCopy(BOTH);
    await land(browser, await leave(w, browser, "demo.export"));
    await expectServed(browser);
  });

  it("two builds declaring different scopes in one deploy ask once each, not in turns", async () => {
    const { w, browser } = await renewing();
    const [one, two] = [browser.host, w.hostCopy(["demo.read", "demo.share"])];
    expect((await load(browser)).location).toBe(LOGIN);
    browser.host = two;
    expect((await load(browser)).location).toBe(LOGIN);
    for (const host of [one, two, one, two]) {
      browser.host = host;
      await expectServed(browser);
    }
  });

  it.each([["another person", "usr_other"], ["a token that does not verify", ""]])(
    "a renewal answered with %s keeps the session and revokes the new family",
    async (_name, sub) => {
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const answer = await w.fake.fetch(input, init);
        if (swap && answer.ok && new URL(new Request(input, init).url).pathname === "/token") {
          w.people.set(((await answer.clone().json()) as { access_token: string }).access_token, sub);
        }
        return answer;
      };
      let swap = false;
      const w = world({ renews: {}, fetch });
      const browser = w.browser();
      await browser.signIn("/");
      browser.host = w.hostCopy(BOTH);
      const back = await leave(w, browser, "demo.read demo.export");
      swap = true;
      expect((await land(browser, back)).location).toBe("/deep/path?q=1");
      swap = false;
      await expectServed(browser);
      expect(w.fake.revokedFamilies()).toBe(1);
      w.advance(FIFTEEN_MINUTES);
      await expectServed(browser);
    },
  );

  it("a mark does not carry to another person's session", async () => {
    const { w, browser } = await renewing();
    await land(browser, asError(await leave(w, browser), "access_denied"));
    const other = w.browser();
    await other.signIn("/");
    const token = openEnvelope(w.key, "session", other.jar.get(SESSION), w.now(), ["at"] as const)?.at ?? "";
    w.people.set(token, "usr_other");
    other.host = browser.host;
    other.jar.set(MARK, browser.jar.get(MARK) ?? "");
    expect((await load(other)).location).toBe(LOGIN);
  });

  it("a request sent with the replaced cookie does not put it back or sign the person out", async () => {
    const { w, browser } = await renewing();
    const late = browser.copy();
    await land(browser, await leave(w, browser, "demo.read demo.export"));
    const answer = await late.request("/api/me", { headers: API });
    expect(answer.status).toBe(200);
    expect(clears(answer.setCookies, SESSION)).toBe(false);
    expect(late.jar.get(SESSION)).toBe(browser.jar.get(SESSION));
    w.advance(FIFTEEN_MINUTES);
    await expectServed(late);
  });

  it("a slow request that refreshed the replaced session answers with the new one's cookie", async () => {
    const { w, browser } = await renewing();
    const back = await leave(w, browser, "demo.read demo.export");
    const other = browser.copy();
    let release: () => void = () => undefined;
    w.slow.release = new Promise((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { w.slow.entered = resolve; });
    // Due for refresh; the ten-minute flow cookie is resealed as if the person left just now.
    w.advance(FIFTEEN_MINUTES);
    const { name, value: flow } = flowOf(browser);
    const pending = other.request("/api/slow", { headers: API });
    await entered;
    expect(w.fake.calls().refresh).toBe(1);
    const flowStart = Date.parse("2026-11-06T09:00:00Z");
    const opened = openEnvelope(w.key, "flow", flow, flowStart, ["state", "verifier", "return_to", "sid", "sub"] as const);
    if (opened === undefined) throw new Error("no flow cookie");
    browser.jar.set(name, sealEnvelope(w.key, "flow", opened, w.now(), 600));
    await land(browser, back);
    release();
    await pending;
    expect(other.jar.get(SESSION)).toBe(browser.jar.get(SESSION));
  });

  it("a try that gains nothing keeps the session and ends only the new family, told to the kernel as a renewal", async () => {
    const { w, browser } = await renewing();
    const before = browser.jar.get(SESSION);
    expect((await land(browser, await leave(w, browser))).location).toBe("/deep/path?q=1");
    expect(browser.jar.get(SESSION)).toBe(before);
    expect(browser.jar.has(HANDOFF)).toBe(false);
    expect(w.revocations).toEqual(["renewed"]);
    w.advance(FIFTEEN_MINUTES);
    await expectServed(browser);
  });

  it("a gain tells the kernel a renewal ended the replaced family; signing out tells it nothing", async () => {
    const { w, browser } = await renewing();
    await land(browser, await leave(w, browser, GAIN));
    expect(w.revocations).toEqual(["renewed"]);
    await signOut(browser);
    expect(w.revocations).toEqual(["renewed", null]);
  });

  it("a mark restarts at a fresh sign-in and for a newly declared scope", async () => {
    const { w, browser } = await renewing();
    await land(browser, await leave(w, browser));
    w.advance(DAY / 2);
    await browser.signIn("/", OLD);
    w.advance(DAY / 2);
    await expectServed(browser);
    w.advance(DAY / 2);
    expect((await load(browser)).location).toBe(LOGIN);
    browser.host = w.hostCopy([...BOTH, "demo.share"]);
    expect((await load(browser)).location).toBe(LOGIN);
  });

  describe("an answer from another host copy after the session was replaced", () => {
    /** A late request with the replaced cookie, its access token due, at another copy; `slow` ones refresh before the revoke. */
    async function raced(kind: "cleared" | "restored") {
      const { w, browser } = await renewing();
      const other = w.hostCopy(BOTH);
      const late = browser.copy(other);
      const opened = openEnvelope(w.key, "session", late.jar.get(SESSION), w.now(), ["sid", "rt", "tid", "at"] as const);
      if (opened === undefined) throw new Error("no session cookie");
      late.jar.set(SESSION, sealEnvelope(w.key, "session", { ...opened, atx: String(w.now() + 30_000) }, w.now(), 600));
      let release: () => void = () => undefined;
      let pending: Promise<Seen> | undefined;
      if (kind === "restored") {
        w.slow.release = new Promise((resolve) => { release = resolve; });
        const entered = new Promise<void>((resolve) => { w.slow.entered = resolve; });
        pending = late.request("/api/slow", { headers: API });
        await entered;
      }
      await land(browser, await leave(w, browser, GAIN));
      const renewed = browser.jar.get(SESSION);
      release();
      const answer = await (pending ?? late.request("/api/me", { headers: API }));
      if (kind === "cleared") expect(clears(answer.setCookies, SESSION)).toBe(true);
      else expect(cookieNamed(answer.setCookies, SESSION)).toBeDefined();
      return { w, browser, other, answer, renewed };
    }
    const sidOf = (w: World, browser: Person) =>
      openEnvelope(w.key, "session", browser.jar.get(SESSION), w.now(), ["sid"] as const)?.sid;

    it.each(["cleared", "restored"] as const)("that %s the old cookie leaves the person signed in with the gained scope", async (kind) => {
      for (const where of ["the copy that renewed", "the other copy", "a third copy"]) {
        const { w, browser, other, answer, renewed } = await raced(kind);
        const sid = sidOf(w, browser);
        browser.keep(answer);
        expect(browser.jar.get(SESSION)).not.toBe(renewed);
        if (where !== "the copy that renewed") browser.host = where === "the other copy" ? other : w.hostCopy(BOTH);
        expect((await browser.request("/api/me", { headers: API })).status).toBe(200);
        expect(sidOf(w, browser)).toBe(sid);
        w.advance(FIFTEEN_MINUTES);
        await expectServed(browser);
        expect(w.fake.revokedFamilies()).toBe(1);
      }
    });

    it("is undone within a minute only", async () => {
      const { w, browser, answer } = await raced("cleared");
      browser.keep(answer);
      w.advance(60_000);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
    });

    it.each(["cleared", "restored"] as const)("that %s the old cookie: signing out ends the renewed session and nothing brings it back", async (kind) => {
      const { w, browser, other, answer } = await raced(kind);
      const before = browser.copy(other);
      before.keep(answer);
      browser.keep(answer);
      const out = await signOut(browser);
      expect(clears(out.setCookies, HANDOFF)).toBe(true);
      expect(w.fake.revokedFamilies()).toBe(2);
      expect(browser.jar.has(SESSION)).toBe(false);
      browser.keep(answer);
      w.advance(FIFTEEN_MINUTES);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
    });

    it("a sign-out sent before the renewal answered clears the handoff that arrived first", async () => {
      const { w, browser } = await renewing();
      const early = browser.copy();
      await land(browser, await leave(w, browser, GAIN));
      expect(browser.jar.has(HANDOFF)).toBe(true);
      browser.keep(await signOut(early));
      expect([browser.jar.has(SESSION), browser.jar.has(HANDOFF)]).toEqual([false, false]);
    });

    it("the copy that signed the renewed session out never adopts a handoff kept from before", async () => {
      const { browser, answer } = await raced("cleared");
      const kept = browser.copy();
      kept.keep(answer);
      await signOut(browser);
      expect((await kept.request("/api/me", { headers: API })).status).toBe(401);
    });

    it("another session ignores the handoff, and a new sign-in clears it", async () => {
      const { w, browser } = await raced("cleared");
      const other = w.browser();
      other.host = browser.host;
      await other.signIn("/", GAIN);
      const own = other.jar.get(SESSION);
      other.jar.set(HANDOFF, browser.jar.get(HANDOFF) ?? "");
      expect((await other.request("/api/me", { headers: API })).status).toBe(200);
      expect(other.jar.get(SESSION)).toBe(own);
      other.jar.set(SESSION, "tampered");
      expect((await other.request("/api/me", { headers: API })).status).toBe(401);
      expect(clears((await browser.signIn("/", GAIN)).setCookies, HANDOFF)).toBe(true);
    });

    it("is not adopted once its access token is due, so a refresh token already rotated is never presented", async () => {
      const { w, browser, answer } = await raced("cleared");
      const opened = openEnvelope(w.key, "handoff", browser.jar.get(HANDOFF), w.now(), ["from", "sid", "rt", "tid", "at"] as const);
      if (opened === undefined) throw new Error("no handoff cookie");
      browser.keep(answer);
      browser.host = w.hostCopy(BOTH);
      browser.jar.set(HANDOFF, sealEnvelope(w.key, "handoff", { ...opened, atx: String(w.now() + 60_000) }, w.now(), 60));
      const refreshes = w.fake.calls().refresh;
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
      expect(w.fake.calls().refresh).toBe(refreshes);
    });

    it("the end of the renewed session clears the handoff", async () => {
      const { w, browser } = await raced("cleared");
      const opened = openEnvelope(w.key, "session", browser.jar.get(SESSION), w.now(), ["sid", "rt", "tid", "at"] as const);
      if (opened === undefined) throw new Error("no session cookie");
      browser.host = w.hostCopy(BOTH);
      browser.jar.set(SESSION, sealEnvelope(w.key, "session", { ...opened, atx: String(w.now() + 30_000) }, w.now(), 600));
      w.fake.failNext("invalid_grant");
      const answer = await browser.request("/api/me", { headers: API });
      expect(answer.status).toBe(401);
      expect(clears(answer.setCookies, HANDOFF)).toBe(true);
    });

    it("an unsafe request served by the handoff passes the same Origin check", async () => {
      const { browser, answer } = await raced("cleared");
      browser.keep(answer);
      const forged = await browser.request("/deep/path", { method: "POST", headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } });
      expect(forged.status).toBe(403);
    });

    /** Requests sent at a third copy before sign-out: with the replaced cookie and the handoff, and answered after it. */
    async function signedOutDuringARequest() {
      const { w, browser, other, answer } = await raced("restored");
      const renewed = browser.copy();
      const before = browser.copy(w.hostCopy(BOTH));
      before.keep(answer);
      const late = await before.request("/api/me", { headers: API });
      expect(cookieNamed(late.setCookies, SESSION)).toBeDefined();
      const out = await signOut(browser);
      expect(browser.jar.has(SESSION)).toBe(false);
      return { w, browser, other, late, renewed, before, out };
    }
    const ENDED = "__Host-demo_ended";

    it("after sign-out, a late answer that adopted the handoff signs nobody back in, at any copy", async () => {
      for (const where of ["the copy that signed out", "another copy", "a copy new to the session"]) {
        const { w, browser, other, late } = await signedOutDuringARequest();
        browser.keep(late);
        expect(browser.jar.has(SESSION)).toBe(true);
        if (where !== "the copy that signed out") browser.host = where === "another copy" ? other : w.hostCopy(BOTH);
        const page = await load(browser);
        expect([page.status, page.location]).toEqual([302, `/auth/login?return_to=${encodeURIComponent("/deep/path?q=1")}`]);
        expect(clears(page.setCookies, SESSION)).toBe(true);
        browser.keep(late);
        expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
        expect(w.log.events("auth_failed").at(-1)?.fields).toMatchObject({ reason: "session_refresh_failed", detail: "refresh_ended" });
      }
    });

    it("after sign-out, neither the replaced cookie nor a handoff put back signs anyone in, however late", async () => {
      const { w, browser, renewed, before } = await signedOutDuringARequest();
      const put = [renewed.jar.get(SESSION), before.jar.get(SESSION), undefined];
      for (const later of [0, 30 * DAY]) {
        w.advance(later);
        for (const session of put) {
          // Each copy is new to the session, so only the browser's own cookies can refuse it.
          browser.host = w.hostCopy(BOTH);
          if (session === undefined) browser.jar.delete(SESSION);
          else browser.jar.set(SESSION, session);
          const handoff = renewed.jar.get(HANDOFF);
          if (handoff !== undefined) browser.jar.set(HANDOFF, handoff);
          expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
          expect(browser.jar.has(SESSION)).toBe(false);
        }
      }
    });

    it("a renewal answered after sign-out signs nobody back in, and its family is revoked", async () => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const sent = browser.copy(w.hostCopy(BOTH));
      const late = await land(sent, back);
      await signOut(browser);
      browser.keep(late);
      browser.host = w.hostCopy(BOTH);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
      expect(browser.jar.has(SESSION)).toBe(false);
      expect(w.fake.revokedFamilies()).toBe(2);
    });

    it.each(["the same person", "another person"])("after sign-out, %s signs in and stays signed in", async (who) => {
      const { w, browser, late } = await signedOutDuringARequest();
      browser.keep(late);
      const known = new Set(w.fake.secrets());
      await browser.signIn("/", GAIN);
      if (who === "another person") for (const secret of w.fake.secrets()) if (!known.has(secret)) w.people.set(secret, "usr_other");
      browser.host = w.hostCopy(BOTH);
      for (const later of [0, FIFTEEN_MINUTES]) {
        w.advance(later);
        expect((await browser.request("/api/me", { headers: API })).status).toBe(200);
      }
    });

    it.each(["due to refresh", "already gone"])("sign-out where the handoff is not adopted (its session %s) still revokes the renewed family", async (why) => {
      const { w, browser, answer } = await raced("cleared");
      const opened = openEnvelope(w.key, "handoff", browser.jar.get(HANDOFF), w.now(), ["from", "sid", "rt", "tid", "at"] as const, ["root"] as const);
      if (opened === undefined) throw new Error("no handoff cookie");
      const renewedCookie = browser.jar.get(SESSION) ?? "";
      browser.jar.set(HANDOFF, sealEnvelope(w.key, "handoff", { ...opened, atx: String(w.now() + 60_000) }, w.now(), 60));
      if (why === "already gone") browser.keep(answer);
      else {
        const session = openEnvelope(w.key, "session", renewedCookie, w.now(), ["rt", "tid", "at", "atx"] as const) ?? {};
        browser.jar.set(SESSION, sealEnvelope(w.key, "session", { ...session, sid: opened.from, rt: "retired" }, w.now(), 600));
        w.fake.failNext("invalid_grant");
      }
      browser.host = w.hostCopy(BOTH);
      await signOut(browser);
      expect(w.fake.revokedFamilies()).toBe(2);
      browser.jar.set(SESSION, renewedCookie);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
    });

    it("a renewed session refreshed at a copy new to it is still ended by a sign-out sent before that refresh answered", async () => {
      const { w, browser } = await renewing();
      await land(browser, await leave(w, browser, GAIN));
      w.advance(FIFTEEN_MINUTES);
      const sent = browser.copy(w.hostCopy(BOTH));
      expect((await sent.request("/api/me", { headers: API })).status).toBe(200);
      const refreshed = sent.jar.get(SESSION) ?? "";
      await signOut(browser);
      browser.jar.set(SESSION, refreshed);
      browser.host = w.hostCopy(BOTH);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
      expect(browser.jar.has(SESSION)).toBe(false);
    });

    it("sign-out leaves another session's handoff alone", async () => {
      const { w, browser } = await raced("cleared");
      const other = w.browser();
      await other.signIn("/", GAIN);
      other.jar.set(HANDOFF, browser.jar.get(HANDOFF) ?? "");
      const revoked = w.fake.revokedFamilies();
      await signOut(other);
      expect(w.fake.revokedFamilies()).toBe(revoked + 1);
      browser.host = w.hostCopy(BOTH);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(200);
    });

    it("a renewed session the kernel ended is served from its handoff only until its access token is due", async () => {
      const { w, browser, answer } = await raced("cleared");
      browser.keep(answer);
      browser.host = w.hostCopy(BOTH);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(200);
      w.advance(FIFTEEN_MINUTES - 60_000);
      w.fake.failNext("invalid_grant");
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
      expect(browser.jar.has(SESSION)).toBe(false);
    });

    it("the sign-out marker holds no token, follows the kit's cookie rules and stays small; off, none is set", async () => {
      const { w, browser } = await renewing();
      let line = "";
      for (let i = 0; i < 60; i += 1) {
        await browser.signIn("/", GAIN);
        line = cookieNamed((await signOut(browser)).setCookies, ENDED) ?? "";
      }
      expect(line.split(";").map((part) => part.trim())).toEqual(
        expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=7776000"]),
      );
      expect(line.length).toBeLessThanOrEqual(1024);
      const marker = JSON.stringify(openEnvelope(w.key, "ended", browser.jar.get(ENDED), w.now(), ["roots"] as const));
      expect(marker).toContain("roots");
      for (const secret of w.fake.secrets()) expect(marker).not.toContain(secret);
      const off = world();
      const plain = off.browser();
      await plain.signIn("/");
      expect(cookieNamed((await signOut(plain)).setCookies, ENDED)).toBeUndefined();
    });

    it("a second sign-out keeps what the first one ended", async () => {
      const { w, browser, late } = await signedOutDuringARequest();
      browser.host = w.hostCopy(BOTH);
      await browser.signIn("/", GAIN);
      await signOut(browser);
      browser.keep(late);
      browser.host = w.hostCopy(BOTH);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
    });

    it("the handoff follows the kit's cookie rules, and off it is neither set nor read", async () => {
      const { w, browser } = await renewing();
      const line = cookieNamed((await land(browser, await leave(w, browser, GAIN))).setCookies, HANDOFF) ?? "";
      expect(line.split(";").map((part) => part.trim())).toEqual(
        expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=60"]),
      );
      expect(line.length).toBeLessThanOrEqual(4096);
      const off = world();
      const plain = off.browser();
      expect(cookieNamed((await plain.signIn("/")).setCookies, HANDOFF)).toBeUndefined();
      expect(cookieNamed((await signOut(plain)).setCookies, HANDOFF)).toBeUndefined();
    });
  });

  describe("a renewal that returns after its person signed out", () => {
    const callback = (back: URL) => `${back.pathname}${back.search}`;
    /** Signed out now and at every copy, through two days of hourly page loads and API calls. */
    async function expectSignedOut(w: World, browser: Person) {
      for (let hour = 0; hour < 48; hour += 1) {
        browser.host = w.hostCopy(BOTH);
        expect((await browser.request("/api/me", { headers: API })).status).toBe(401);
        const page = await load(browser);
        expect([page.status, page.location?.startsWith("/auth/login?return_to=")]).toEqual([302, true]);
        w.advance(60 * 60 * 1000);
      }
    }

    it.each(["at once", "nine minutes later", "with the old cookie put back", "at the copy that signed out"])("%s creates no session and spends no code", async (when) => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const old = browser.jar.get(SESSION) ?? "";
      const flow = flowOf(browser);
      await signOut(browser);
      // The callback left with its flow cookie before the sign-out's answer cleared it.
      browser.jar.set(flow.name, flow.value);
      if (when === "nine minutes later") w.advance(9 * 60 * 1000);
      if (when === "with the old cookie put back") browser.jar.set(SESSION, old);
      if (when !== "at the copy that signed out") browser.host = w.hostCopy(BOTH);
      const spent = w.fake.calls().authorizationCode;
      const answer = await land(browser, back);
      expect([answer.status, answer.location]).toEqual([200, null]);
      expect(answer.body).toContain("/auth/login");
      expect(w.fake.calls().authorizationCode).toBe(spent);
      expect(answer.setCookies.filter((line) => line.startsWith(`${SESSION}=v1`))).toEqual([]);
      expect(cookieNamed(answer.setCookies, HANDOFF)).toBeUndefined();
      expect(clears(answer.setCookies, flow.name)).toBe(true);
      await expectSignedOut(w, browser);
    });

    it("creates no session with the marker lost either, nor for a flow naming another root", async () => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const before = browser.copy();
      const left = flowOf(browser);
      await signOut(browser);
      browser.jar.set(left.name, left.value);
      browser.jar.delete("__Host-demo_ended");
      browser.host = w.hostCopy(BOTH);
      await land(browser, back);
      await expectSignedOut(w, browser);

      const other = await renewing();
      const next = await leave(other.w, other.browser, GAIN);
      const sealed = flowOf(other.browser);
      const flow = openEnvelope(other.w.key, "flow", sealed.value, other.w.now(), ["state", "verifier", "return_to", "sid", "sub", "had"] as const);
      other.browser.jar.set(sealed.name, sealEnvelope(other.w.key, "flow", { ...flow, root: "another" }, other.w.now(), 600));
      const kept = other.browser.jar.get(SESSION);
      const spent = other.w.fake.calls().authorizationCode;
      expect((await land(other.browser, next)).location).toBe("/deep/path?q=1");
      expect(other.browser.jar.get(SESSION)).toBe(kept);
      expect(other.w.fake.calls().authorizationCode).toBe(spent);
      expect(before.jar.has(SESSION)).toBe(true);
    });

    it.each(["exchange", "revoke of the old family"])("signed out at the same copy during its %s: the new family ends and no session is set", async (stage) => {
      let fetchFrom: typeof globalThis.fetch | undefined;
      let hold = false;
      let entered: () => void = () => undefined;
      let release: () => void = () => undefined;
      const at = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const w = world({
        renews: {},
        fetch: async (input, init) => {
          const path = new URL(new Request(input, init).url).pathname;
          if (fetchFrom === undefined) throw new Error("no kernel");
          const answer = await fetchFrom(input, init);
          if (hold && path === (stage === "exchange" ? "/token" : "/revoke")) {
            hold = false;
            entered();
            await gate;
          }
          return answer;
        },
      });
      fetchFrom = w.fake.fetch;
      const browser = w.browser();
      await browser.signIn("/");
      browser.host = w.hostCopy(BOTH);
      const back = await leave(w, browser, GAIN);
      const sent = browser.copy();
      hold = true;
      const pending = sent.request(callback(back));
      await at;
      await signOut(browser);
      release();
      const answer = await pending;
      expect(answer.setCookies.filter((line) => line.startsWith(`${SESSION}=v1`))).toEqual([]);
      expect(answer.setCookies.filter((line) => line.startsWith(`${HANDOFF}=v1`))).toEqual([]);
      expect(w.fake.revokedFamilies()).toBe(2);
      browser.keep(answer);
      await expectSignedOut(w, browser);
    });

    it("signed out while its sign-out is still revoking at the same copy: the renewal creates no session", async () => {
      let fetchFrom: typeof globalThis.fetch | undefined;
      let hold = false;
      let entered: () => void = () => undefined;
      let release: () => void = () => undefined;
      const at = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const w = world({
        renews: {},
        fetch: async (input, init) => {
          if (fetchFrom === undefined) throw new Error("no kernel");
          if (hold && new URL(new Request(input, init).url).pathname === "/revoke") {
            hold = false;
            entered();
            await gate;
          }
          return fetchFrom(input, init);
        },
      });
      fetchFrom = w.fake.fetch;
      const browser = w.browser();
      await browser.signIn("/");
      browser.host = w.hostCopy(BOTH);
      const back = await leave(w, browser, GAIN);
      const sent = browser.copy();
      hold = true;
      const leaving = signOut(browser);
      await at;
      const answer = await sent.request(callback(back));
      release();
      await leaving;
      expect(answer.setCookies.filter((line) => line.startsWith(`${SESSION}=v1`))).toEqual([]);
      browser.keep(answer);
      await expectSignedOut(w, browser);
    });

    it.each([false, true])("with renewal switched off before it returns, it signs nobody in (signed out first: %s)", async (out) => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const flow = flowOf(browser);
      if (out) await signOut(browser);
      browser.jar.set(flow.name, flow.value);
      const kept = browser.jar.get(SESSION);
      browser.host = w.hostCopy(BOTH, false);
      const spent = w.fake.calls().authorizationCode;
      const answer = await land(browser, back);
      expect(w.fake.calls().authorizationCode).toBe(spent);
      expect(browser.jar.get(SESSION)).toBe(kept);
      expect([answer.status, answer.location]).toEqual(out ? [200, null] : [302, "/deep/path?q=1"]);
      expect(answer.setCookies.filter((line) => !line.startsWith(`${flow.name}=`))).toEqual([]);
      expect((await browser.request("/api/me", { headers: API })).status).toBe(out ? 401 : 200);
    });

    it("a second tab's renewal, returning once the first has renewed, spends no code and keeps the renewed session", async () => {
      const { w, browser } = await renewing();
      const first = await leave(w, browser, GAIN);
      const start = await browser.request(LOGIN);
      const second = new URL(w.fake.approve(start.location ?? ""));
      await land(browser, first);
      const renewed = browser.jar.get(SESSION);
      const spent = w.fake.calls().authorizationCode;
      expect((await land(browser, second)).location).toBe("/deep/path?q=1");
      expect(w.fake.calls().authorizationCode).toBe(spent);
      expect(browser.jar.get(SESSION)).toBe(renewed);
    });

    it.each(["access_denied", "server_error"])("answered %s, it signs nobody in", async (error) => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const flow = flowOf(browser);
      await signOut(browser);
      browser.jar.set(flow.name, flow.value);
      await land(browser, asError(back, error));
      await expectSignedOut(w, browser);
    });

    it("an answer sent before sign-out and arriving after it is refused at every copy", async () => {
      const { w, browser } = await renewing();
      const back = await leave(w, browser, GAIN);
      const late = await land(browser.copy(w.hostCopy(BOTH)), back);
      await signOut(browser);
      browser.keep(late);
      await expectSignedOut(w, browser);
      expect(w.fake.revokedFamilies()).toBe(2);
    });

    it("an ordinary sign-in straight after sign-out, its marker present, works and renews as any other", async () => {
      const { w, browser } = await renewing();
      await signOut(browser);
      browser.host = w.hostCopy(["demo.read"]);
      expect((await browser.signIn("/deep/path?q=1", OLD)).location).toBe("/deep/path?q=1");
      browser.host = w.hostCopy(BOTH);
      expect((await land(browser, await leave(w, browser, GAIN))).location).toBe("/deep/path?q=1");
      browser.host = w.hostCopy(BOTH);
      await expectServed(browser);
    });

    it("deletes each cookie under the name, path and flags it was set with", async () => {
      const { w, browser } = await renewing();
      await land(browser, await leave(w, browser, GAIN));
      const out = await signOut(browser);
      for (const name of [SESSION, HANDOFF]) {
        expect((cookieNamed(out.setCookies, name) ?? "").split("; ").sort()).toEqual(
          [`${name}=`, "HttpOnly", "Max-Age=0", "Path=/", "SameSite=Lax", "Secure"].sort(),
        );
      }
    });
  });

  it("a renewal that returns after the browser signed in afresh keeps that session and spends no code", async () => {
    const { w, browser } = await renewing();
    const back = await leave(w, browser, "demo.read demo.export");
    await browser.signIn("/", OLD);
    const current = browser.jar.get(SESSION);
    const spent = w.fake.calls().authorizationCode;
    expect((await land(browser, back)).location).toBe("/deep/path?q=1");
    expect(browser.jar.get(SESSION)).toBe(current);
    expect(w.fake.calls().authorizationCode).toBe(spent);
  });

  it("a decline still holds in a session kept alive past a cookie's longest life", async () => {
    const { w, browser } = await renewing();
    await land(browser, asError(await leave(w, browser), "access_denied"));
    for (let i = 0; i < 7; i += 1) {
      w.advance(80 * DAY);
      await expectServed(browser);
    }
  });

  it("stays within a browser's 4096 bytes over two builds of 100 scopes each, and refuses more at construction", async () => {
    const w = world({ renews: {} });
    const browser = w.browser();
    const named = (prefix: string) => Array.from({ length: 100 }, (_, i) => `demo.${prefix}_${String(i)}`);
    await browser.signIn("/");
    const [one, two] = [w.hostCopy(named("first")), w.hostCopy(named("second"))];
    browser.host = one;
    await load(browser);
    browser.host = two;
    const line = cookieNamed((await load(browser)).setCookies, MARK) ?? "";
    expect(line).not.toBe("");
    expect(line.length).toBeLessThanOrEqual(4096);
    browser.host = one;
    expect((await load(browser)).location).toBeNull();
    expect(() => w.hostCopy([...named("first"), "demo.one_more"])).toThrow("at most 100");
  });

  it("writes no code, state, verifier or token to a log line, body or URL", async () => {
    const { w, browser } = await renewing();
    await land(browser, asError(await leave(w, browser), "server_error"));
    w.advance(DAY);
    await land(browser, await leave(w, browser, "demo.read demo.export"));
    const logged = JSON.stringify(w.log.lines);
    for (const secret of w.fake.secrets()) {
      expect(logged).not.toContain(secret);
      for (const answer of w.seen) expect(answer.body).not.toContain(secret);
      for (const url of w.urls.filter((u) => u.includes(secret))) {
        const params = new URL(url, ORIGIN).searchParams;
        expect([params.get("code"), params.get("state")]).toContain(secret);
      }
    }
  });
});

describe("the fake kernel's verifier", () => {
  it("verifies an access token it issued, stamped with the claims the caller passes, and refuses one it did not", async () => {
    const w = world();
    await w.browser().signIn();
    const verified = await Promise.allSettled(w.fake.secrets().map((secret) => w.fake.verifier.verify(secret, "degraded")));
    const contexts = verified.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.claims).toBe("degraded");
    expect(contexts[0]?.principal.sub).toBe("usr_fake");
    await expect(w.fake.verifier.verify("not-issued", "fresh")).rejects.toBeInstanceOf(InvalidToken);
  });
});

describe("the fake kernel refuses what the kernel refuses", () => {
  const REDIRECT = `${ORIGIN}/auth/callback`;
  const VERIFIER = "v".repeat(43);

  function authorizeUrl(fake: FakeKernelOAuth, redirectUri = REDIRECT): string {
    const authorize = new URL(`${fake.dialUrl}/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: fake.clientId,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(VERIFIER, "utf8").digest("base64url"),
      resource: fake.resource,
      redirect_uri: redirectUri,
      state: "state-of-the-test",
    }).toString();
    return authorize.toString();
  }

  /** A code for `VERIFIER`, and its exchange with the fields or content type a test changes. */
  function granted() {
    let clock = Date.parse("2026-11-06T09:00:00Z");
    const fake = fakeKernelOAuth({ now: () => clock, redirectUris: [REDIRECT] });
    const code = new URL(fake.approve(authorizeUrl(fake))).searchParams.get("code") ?? "";
    const post = async (path: string, fields: Record<string, string>, contentType = "application/x-www-form-urlencoded") => {
      const body = new URLSearchParams({ client_id: fake.clientId, client_secret: fake.clientSecret, resource: fake.resource, ...fields }).toString();
      const answer = await fake.fetch(`${fake.dialUrl}${path}`, { method: "POST", headers: { "content-type": contentType }, body });
      const text = await answer.text();
      return { status: answer.status, body: (text === "" ? {} : JSON.parse(text)) as { error?: string; refresh_token?: string } };
    };
    const exchange = (fields: Record<string, string> = {}, contentType?: string) =>
      post("/token", { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...fields }, contentType);
    return {
      fake,
      post,
      exchange,
      refresh: (token: string | undefined) => post("/token", { grant_type: "refresh_token", refresh_token: token ?? "" }),
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it.each([
    ["on another host", "https://elsewhere.test/auth/callback"],
    ["under another path", `${REDIRECT}/more`],
    ["with a query", `${REDIRECT}?next=1`],
  ])("approves no redirect URI %s when the registered ones are named", (_name, redirectUri) => {
    const fake = fakeKernelOAuth({ redirectUris: [REDIRECT] });
    expect(() => fake.approve(authorizeUrl(fake, redirectUri))).toThrow("redirect_uri is not registered");
    expect(new URL(fake.approve(authorizeUrl(fake))).pathname).toBe("/auth/callback");
  });

  it("approves any redirect URI when none is named, and no one's for an empty list", () => {
    const open = fakeKernelOAuth();
    expect(new URL(open.approve(authorizeUrl(open, "https://elsewhere.test/cb"))).host).toBe("elsewhere.test");
    const closed = fakeKernelOAuth({ redirectUris: [] });
    expect(() => closed.approve(authorizeUrl(closed))).toThrow("redirect_uri is not registered");
  });

  it("reads no field of a body sent under another content type", async () => {
    const { fake, post, exchange } = granted();
    expect(await exchange({}, "text/plain")).toMatchObject({ status: 401, body: { error: "invalid_client" } });
    const { body } = await exchange({}, "application/x-www-form-urlencoded; charset=UTF-8");
    expect(body.refresh_token).toBeDefined();
    expect((await post("/revoke", { token: body.refresh_token ?? "" }, "text/plain")).status).toBe(401);
    expect(fake.revokedFamilies()).toBe(0);
  });

  it.each([
    [5 * 60 * 1000 - 1, 200],
    [5 * 60 * 1000, 400],
  ])("answers a code %d ms old %d (JWT-05)", async (age, status) => {
    const { exchange, advance } = granted();
    advance(age);
    expect((await exchange()).status).toBe(status);
  });

  it("ends the family of a code redeemed twice (JWT-16)", async () => {
    const { fake, exchange, refresh } = granted();
    const { body } = await exchange();
    expect(await exchange()).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await refresh(body.refresh_token)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(fake.revokedFamilies()).toBe(1);
  });

  it.each([
    ["verifier", { code_verifier: "w".repeat(43) }],
    ["redirect URI", { redirect_uri: "https://elsewhere.test/auth/callback" }],
  ])("spends a code presented with another %s (JWT-16)", async (_name, fields) => {
    const { exchange } = granted();
    expect((await exchange(fields)).status).toBe(400);
    expect(await exchange()).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
  });
});

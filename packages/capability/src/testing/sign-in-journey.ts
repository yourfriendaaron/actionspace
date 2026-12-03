// SECURITY: the journey every app's browser sign-in passes (`IDN-09` 9b), `contracts/security.md` "Security-sensitive paths".
/**
 * `signInJourney(target)`: the web sign-in kit's journey (`IDN-09` 9b, the
 * check `sign-in-journey`), run by every app with a web surface in its
 * `test/sign-in-journey.test.ts` (`templates/sign-in-journey.test.ts`).
 *
 * The journey builds the app afresh for each case over its own network,
 * clock and logger (`create(deps)`), drives it over HTTP as a browser does,
 * and reports each case:
 *
 * | Case | Holds |
 * | --- | --- |
 * | 1 `start` | the authorize Location carries S256, `state` and `resource`; no verifier, token or client secret rides any URL, even as the code or `state`; the flow cookie is `__Host-`, `HttpOnly`, `Secure`, `Lax` |
 * | 2 `return_to` | `//x`, `https://x`, `/\x`, `/auth/callback`, `/%61uth/callback` and `//evil.test/x` all land on `/` |
 * | 3 `callback` | a 302 to the exact `/deep/path?q=1`, the session cookie set with its attributes, the flow cookie cleared |
 * | 4 `forged_state` | a forged `state` is refused with zero token calls |
 * | 5 `stale_callback` | signed out, a 200 HTML page with a sign-in link; signed in, a 302 to `/` |
 * | 6 `refresh_on_load` | a refresh due on `GET /` and on `GET /assets/<hash>.js` delivers `Set-Cookie` with `private`, and the next refresh with it succeeds |
 * | 7 `single_flight` | eight concurrent requests at expiry make one token call and carry one newest envelope |
 * | 8 `outage` | a kernel `500`, a stall past the deadline, `invalid_client`, a network error or an unparseable `200`, past the access token's expiry: a `503` within the deadline plus 1 s, the cookie kept |
 * | 9 `invalid_grant` | the cookie is cleared; a document gets a 302 to sign-in, an API request a `401` problem+json `invalid_token` (`JWT-07`); a document with no session is sent to sign-in |
 * | 10 `no_leak` | no code, `state`, verifier, token or client secret in a log line, a response body or a Set-Cookie line |
 * | 11 `logout` | a cross-origin sign-out is refused, with fetch metadata and with only an `Origin`; a same-origin one revokes the family at the kernel, clears the cookie and answers a `200` page whose meta refresh continues to the kernel's `/sign-out?after=<app>` (never a redirect off the app's origin, which a browser refuses after a form `POST` under `form-action 'self'`), and a copy taken before it gets a 302 to sign-in on a page and a `401` `invalid_token` on the API; the kernel's sign-out hop, `GET /auth/sign-out`, ends nothing on a cross-site, `none` or unmarked arrival, and on a same-site one revokes the family, clears the cookie and answers a 303 to the kernel's `/sign-out?after=<app>` |
 *
 * The journey's network sits between the app and `target.kernel.fetch`: it
 * counts the token and revocation calls, collects every secret that crosses
 * it as a canary, and scripts the kernel's failures. The kernel itself, the
 * fake (`fakeKernelOAuth`) or the real one, judges codes, PKCE, rotation and
 * revocation. The journey's clock drives only the app (hand `deps.now` to
 * `createWebSession`); the kernel and the access-token verify keep their own.
 * Case 7 proves the single flight inside one process. Two replicas redeeming
 * the same refresh token at once meet the kernel's overlap window (`JWT-16`),
 * which the kernel's own tests prove, not the journey.
 *
 * Never throws for the app's failure: a case that throws or outlasts
 * `caseTimeoutMs` fails, with its detail, every canary in it replaced by
 * `[redacted]` and every URL cut to its path. `expectSignInJourney` is the
 * asserting form an app's test calls: it throws `SignInJourneyFailed`
 * listing every failed case.
 */

import { JWT_LIFETIME_CEILINGS } from "../jwt.js";
import { mergeLogEvents, permittedLogFields } from "../log-events.js";
import type { LogEventCatalog } from "../log-events.js";
import type { Logger } from "../ports.js";

/** What the journey builds the app over. */
export interface SignInJourneyDeps {
  /** Hand to `createWebSession` as its `fetch`: the kernel's token and revocation calls pass through the journey. */
  readonly fetch: typeof globalThis.fetch;
  /** Hand to `createWebSession` as its `now`. */
  readonly now: () => number;
  /** Hand to `createWebSession` and the app's composition as their logger. */
  readonly logger: Logger;
  /** Hand to `createWebSession` as its `tokenDeadlineMs`. */
  readonly tokenDeadlineMs: number;
}

/** The app as the journey drives it: a Hono app is one. */
export interface SignInJourneyApp {
  fetch(request: Request): Response | Promise<Response>;
}

export interface SignInJourneyTarget {
  /** The app name `createWebSession` was given: the session cookie is `__Host-<app>_session`. */
  readonly app: string;
  /** The app's origin, `createWebSession`'s `origin`. */
  readonly origin: string;
  readonly kernel: {
    /** The kernel's token and revocation endpoints: the fake's `fetch`, or the real kernel's. */
    readonly fetch: typeof globalThis.fetch;
    /** The person approving at the kernel's `/authorize`: returns the URL the browser is sent back to. */
    approve(authorizeUrl: string): string | Promise<string>;
  };
  /** A document path whose page calls `authenticate`. Default `/`. */
  readonly page?: string;
  /** An API path whose route calls `authenticate`, such as `/v1/me`. */
  readonly api: string;
  /** Builds the app, `createWebSession` over `deps`, once per case. */
  create(deps: SignInJourneyDeps): SignInJourneyApp | Promise<SignInJourneyApp>;
  /** The app's own log event catalog, so its lines are held as production writes them. */
  readonly events?: LogEventCatalog;
  /** The most one case may take. Default 10 000 ms. */
  readonly caseTimeoutMs?: number;
  /** Default 300 ms. */
  readonly tokenDeadlineMs?: number;
}

export const SIGN_IN_JOURNEY_CASES = [
  "start",
  "return_to",
  "callback",
  "forged_state",
  "stale_callback",
  "refresh_on_load",
  "single_flight",
  "outage",
  "invalid_grant",
  "no_leak",
  "logout",
] as const;

export type SignInJourneyCaseName = (typeof SIGN_IN_JOURNEY_CASES)[number];

export interface SignInJourneyCase {
  /** 1 to 11, the spec's numbering. */
  readonly number: number;
  readonly name: SignInJourneyCaseName;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface SignInJourneyReport {
  readonly ok: boolean;
  readonly cases: readonly SignInJourneyCase[];
  /** `<number> <name>: <detail>` for each failed case. */
  readonly failures: readonly string[];
  readonly report: string;
}

/** How a canary crossed: as the code, as the state, or as a secret no URL may carry. */
type CanaryRole = "code" | "state" | "secret";

/** The kernel failures case 8 scripts, and case 9's ended grant. */
type Fault = "server_error" | "stall" | "invalid_client" | "network" | "unparseable" | "invalid_grant";

const OUTAGES: readonly Fault[] = ["server_error", "stall", "invalid_client", "network", "unparseable"];
const RETURN_TO_OFF_SITE = ["//x", "https://x", "/\\x", "/auth/callback", "/%61uth/callback", "//evil.test/x", "/.//evil.test/x", "/..//evil.test/x", "/a/..//evil.test/x", "/.%2F/evil.test/x"] as const;
const DEEP_LINK = "/deep/path?q=1";
const ASSET = "/assets/journey.3f9a1c.js";
/** Past any user access token's expiry (`JWT-05`), so the next request's refresh is due. */
const DUE_MS = (JWT_LIFETIME_CEILINGS.user_access + 1) * 1000;
const DOCUMENT = { accept: "text/html", "sec-fetch-dest": "document" };
const API = { accept: "application/json", "sec-fetch-dest": "empty" };
const SCRIPT = { accept: "*/*", "sec-fetch-dest": "script" };
const EVIL_ORIGIN = "https://evil.test";
const CROSS_SITE = { origin: EVIL_ORIGIN, "sec-fetch-site": "cross-site" };
/** Where the kernel's single sign-out reaches the app. */
const SIGN_OUT_HOP = "/auth/sign-out";
/** What stands in for a canary in every message the report builds. */
const REDACTED = "[redacted]";

class JourneyFailure extends Error {}

function expectThat(holds: boolean, message: string): asserts holds {
  if (!holds) throw new JourneyFailure(message);
}

interface Seen {
  readonly url: string;
  readonly status: number;
  readonly location: string | null;
  readonly cacheControl: string | null;
  readonly contentType: string | null;
  readonly setCookies: readonly string[];
  readonly body: string;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function cookieNamed(lines: readonly string[], name: string): string | undefined {
  return lines.find((line) => line.startsWith(`${name}=`));
}

function cookieValue(line: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  const [pair = ""] = line.split(";");
  return pair.slice(pair.indexOf("=") + 1);
}

function clears(lines: readonly string[], name: string): boolean {
  return lines.some((line) => line.startsWith(`${name}=`) && /;\s*Max-Age=0\s*(;|$)/i.test(line));
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** An attribute value as the browser reads it: numeric and the five named references decoded. */
function unescapeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** The cookie's attributes, lower-cased, without its value. */
function attributes(line: string): string[] {
  return line
    .split(";")
    .slice(1)
    .map((part) => part.trim().toLowerCase());
}

function missingAttributes(line: string): string[] {
  const held = attributes(line);
  return ["httponly", "secure", "path=/", "samesite=lax"].filter((attribute) => !held.includes(attribute));
}

/** One case's app, network, clock and logger. */
async function world(target: SignInJourneyTarget) {
  let clock = Date.now();
  const deadlineMs = target.tokenDeadlineMs ?? 300;
  const catalog = mergeLogEvents(target.events);
  const logged: { event: string; fields: Record<string, string | number | boolean> }[] = [];
  const logger: Logger = {
    internal(event, fields) {
      const spec = Object.hasOwn(catalog, event) ? catalog[event] : undefined;
      // Production drops a field the event does not permit (`OBS-09a`); an uncatalogued event keeps every field.
      logged.push({ event, fields: spec === undefined ? { ...fields } : permittedLogFields(spec, fields) });
    },
  };
  const calls = { code: 0, refresh: 0, revoke: 0, revoked: 0 };
  const faults: Fault[] = [];
  /** Every canary, with each role it was seen in: the code and the state may ride a URL as themselves; nothing else may. */
  const secrets = new Map<string, Set<CanaryRole>>();
  const keep = (value: string | null | undefined, role: CanaryRole): void => {
    if (typeof value !== "string" || value.length < 8) return;
    const roles = secrets.get(value) ?? new Set<CanaryRole>();
    roles.add(role);
    secrets.set(value, roles);
  };

  const network = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const form = new URLSearchParams(await request.clone().text());
    keep(form.get("code"), "code");
    for (const field of ["code_verifier", "refresh_token", "token", "client_secret"]) keep(form.get(field), "secret");
    if (path.endsWith("/revoke")) {
      calls.revoke += 1;
      const answer = await target.kernel.fetch(input, init);
      if (answer.ok) calls.revoked += 1;
      return answer;
    }
    if (path.endsWith("/token")) {
      if (form.get("grant_type") === "refresh_token") calls.refresh += 1;
      else calls.code += 1;
      const fault = faults.shift();
      if (fault !== undefined) return failure(fault, init?.signal ?? request.signal);
      const answer = await target.kernel.fetch(input, init);
      // A body that is not JSON carries no token to collect.
      const body = (await answer.clone().json().then((value: unknown) => value, () => undefined)) as Record<string, unknown> | undefined;
      for (const field of ["access_token", "refresh_token"]) keep(typeof body?.[field] === "string" ? body[field] : undefined, "secret");
      return answer;
    }
    return target.kernel.fetch(input, init);
  };

  const app = await target.create({ fetch: network as typeof globalThis.fetch, now: () => clock, logger, tokenDeadlineMs: deadlineMs });
  const seen: Seen[] = [];
  const urls: string[] = [];

  /** A browser's cookie jar: the newest value per name, a `Max-Age=0` line deletes. */
  class Browser {
    readonly jar = new Map<string, string>();
    /** The flow cookie the last sign-in start set. */
    flowCookie: string | undefined;

    copy(): Browser {
      const twin = new Browser();
      for (const [name, value] of this.jar) twin.jar.set(name, value);
      return twin;
    }

    /** `metadata: false` sends no fetch metadata, as a browser without it does. */
    async request(path: string, init: { method?: string; headers?: Record<string, string>; metadata?: false } = {}): Promise<Seen> {
      urls.push(path);
      const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const response = await app.fetch(
        new Request(`${target.origin}${path}`, {
          method: init.method ?? "GET",
          headers: { ...(init.metadata === false ? { accept: DOCUMENT.accept } : DOCUMENT), ...(init.headers ?? {}), ...(cookie === "" ? {} : { cookie }) },
          redirect: "manual",
        }),
      );
      const result: Seen = {
        url: path,
        status: response.status,
        location: response.headers.get("location"),
        cacheControl: response.headers.get("cache-control"),
        contentType: response.headers.get("content-type"),
        setCookies: response.headers.getSetCookie(),
        body: await response.text(),
      };
      if (result.location !== null) urls.push(result.location);
      seen.push(result);
      for (const line of result.setCookies) {
        const [pair = ""] = line.split(";");
        const at = pair.indexOf("=");
        const name = pair.slice(0, at).trim();
        if (/;\s*Max-Age=0\s*(;|$)/i.test(line)) this.jar.delete(name);
        else this.jar.set(name, pair.slice(at + 1));
      }
      return result;
    }

    /** The sign-in start, without following it to the kernel. */
    async start(returnTo?: string): Promise<Seen> {
      const start = await this.request(returnTo === undefined ? "/auth/login" : `/auth/login?return_to=${encodeURIComponent(returnTo)}`);
      expectThat(start.status === 302 && start.location !== null, `GET /auth/login answered ${String(start.status)}, not a 302 to the kernel.`);
      keep(new URL(start.location).searchParams.get("state"), "state");
      const flow = start.setCookies.find((line) => line.startsWith("__Host-") && !line.startsWith(`${sessionCookie}=`));
      this.flowCookie = flow?.slice(0, flow.indexOf("="));
      return start;
    }

    /** The person approves at the kernel; returns the callback path and query the browser is sent back to. */
    async approve(start: Seen): Promise<URL> {
      const back = new URL(await target.kernel.approve(start.location ?? ""));
      keep(back.searchParams.get("code"), "code");
      urls.push(back.toString());
      return back;
    }

    /** Sign-in start to callback answer. */
    async signIn(returnTo?: string): Promise<Seen> {
      const back = await this.approve(await this.start(returnTo));
      return this.request(`${back.pathname}${back.search}`);
    }

    /** Signed in, as case 3 proves a callback signs in. */
    async signedIn(returnTo?: string): Promise<Seen> {
      const callback = await this.signIn(returnTo);
      expectThat(callback.status === 302 && cookieNamed(callback.setCookies, sessionCookie) !== undefined, `the callback answered ${String(callback.status)} and set no ${sessionCookie}.`);
      return callback;
    }
  }

  const sessionCookie = `__Host-${target.app}_session`;
  return {
    app,
    calls: () => ({ ...calls }),
    faults,
    logged,
    seen,
    urls,
    deadlineMs,
    sessionCookie,
    secrets: () => [...secrets.keys()],
    /** The roles a canary was seen in. */
    roles: (secret: string): ReadonlySet<CanaryRole> => secrets.get(secret) ?? new Set<CanaryRole>(),
    browser: () => new Browser(),
    advance(ms: number) {
      clock += ms;
    },
    failNext(fault: Fault) {
      faults.push(fault);
    },
  };
}

function failure(fault: Fault, signal: AbortSignal): Promise<Response> {
  switch (fault) {
    case "server_error":
      return Promise.resolve(json({ error: "server_error" }, 500));
    case "invalid_client":
      return Promise.resolve(json({ error: "invalid_client" }, 401));
    case "invalid_grant":
      return Promise.resolve(json({ error: "invalid_grant" }, 400));
    case "unparseable":
      return Promise.resolve(new Response("<html>not a token answer</html>", { status: 200, headers: { "content-type": "text/html" } }));
    case "network":
      return Promise.reject(new TypeError("fetch failed"));
    case "stall":
      return new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
  }
}

type World = Awaited<ReturnType<typeof world>>;

/** A URL's path alone: a message names where, never the query a code or state rides. */
function pathOf(url: string): string {
  try {
    return new URL(url, "https://journey.invalid").pathname;
  } catch (error) {
    return `an unparseable URL (${error instanceof Error ? error.name : "error"})`;
  }
}
type Run = (w: World, target: SignInJourneyTarget) => Promise<void>;

const loginFor = (path: string): string => `/auth/login?return_to=${encodeURIComponent(path)}`;

/** `JWT-07`: an API request with no live session gets `401` with a problem+json body whose `code` is `invalid_token`. */
function expectInvalidToken(api: Seen, when: string): void {
  expectThat(api.status === 401, `${when} the API answered ${String(api.status)}, not 401.`);
  expectThat((api.contentType ?? "").includes("application/problem+json"), `${when} the API's 401 is ${String(api.contentType)}, not application/problem+json.`);
  let code: unknown;
  try {
    code = (JSON.parse(api.body) as Record<string, unknown> | null)?.["code"];
  } catch (error) {
    throw new JourneyFailure(`${when} the API's 401 body is not JSON (${error instanceof Error ? error.name : "unparseable"}).`);
  }
  expectThat(code === "invalid_token", `${when} the API's 401 carries code ${JSON.stringify(code) ?? "none"}, not invalid_token.`);
}

const RUNS: Record<SignInJourneyCaseName, Run> = {
  async start(w) {
    const browser = w.browser();
    const start = await browser.start();
    const location = new URL(start.location ?? "");
    const params = location.searchParams;
    expectThat(location.pathname.endsWith("/authorize"), `the start sent the browser to ${location.pathname}, not the kernel's /authorize.`);
    expectThat(params.get("code_challenge_method") === "S256", "the authorize URL does not ask for PKCE S256.");
    expectThat((params.get("code_challenge") ?? "") !== "", "the authorize URL carries no code_challenge.");
    expectThat((params.get("state") ?? "") !== "", "the authorize URL carries no state.");
    expectThat((params.get("resource") ?? "") !== "", "the authorize URL names no resource.");
    expectThat(!params.has("code_verifier"), "the authorize URL carries the PKCE verifier.");
    const flow = start.setCookies.find((line) => line.startsWith("__Host-") && !line.startsWith(`${w.sessionCookie}=`));
    expectThat(flow !== undefined, "the start set no __Host- flow cookie.");
    const missing = missingAttributes(flow);
    expectThat(missing.length === 0, `the flow cookie lacks ${missing.join(", ")}.`);

    const back = await browser.approve(start);
    await browser.request(`${back.pathname}${back.search}`);
    expectThat(w.calls().code === 1, `the sign-in made ${String(w.calls().code)} code exchanges, not one.`);
    // Of every secret that crossed the kernel's wire, only the code and the state ride a URL, each as its own
    // parameter; a value that is also the verifier, a token or the client secret rides none, whatever else it is.
    for (const secret of w.secrets()) {
      const roles = w.roles(secret);
      for (const url of w.urls.filter((u) => u.includes(secret))) {
        expectThat(!roles.has("secret"), "a URL carries the verifier, a token or the client secret.");
        const at = new URL(url, "https://journey.invalid").searchParams;
        const asItself = (roles.has("code") && at.get("code") === secret) || (roles.has("state") && at.get("state") === secret);
        expectThat(asItself, "a URL carries a code or state outside its own parameter.");
      }
    }
  },

  async return_to(w) {
    for (const returnTo of RETURN_TO_OFF_SITE) {
      const callback = await w.browser().signIn(returnTo);
      expectThat(callback.status === 302 && callback.location === "/", `return_to ${returnTo} landed on ${callback.location === null ? "no Location" : pathOf(callback.location)}, not /.`);
    }
  },

  async callback(w, target) {
    const browser = w.browser();
    const callback = await browser.signIn(DEEP_LINK);
    expectThat(callback.status === 302, `the callback answered ${String(callback.status)}, not a 302.`);
    expectThat(callback.location === DEEP_LINK, `the callback sent the browser to ${String(callback.location)}, not ${DEEP_LINK}.`);
    const session = cookieNamed(callback.setCookies, w.sessionCookie);
    expectThat(session !== undefined, `the callback set no ${w.sessionCookie}.`);
    const missing = missingAttributes(session);
    expectThat(missing.length === 0, `the session cookie lacks ${missing.join(", ")}.`);
    expectThat(browser.flowCookie !== undefined && clears(callback.setCookies, browser.flowCookie), "the callback did not clear the flow cookie.");
    const page = await browser.request(target.page ?? "/");
    expectThat(page.status === 200, `the signed-in page answered ${String(page.status)}, not 200.`);
  },

  async forged_state(w) {
    const browser = w.browser();
    const back = await browser.approve(await browser.start());
    back.searchParams.set("state", "forged-state-value-0000");
    const callback = await browser.request(`${back.pathname}${back.search}`);
    expectThat(w.calls().code === 0, `a forged state reached the kernel: ${String(w.calls().code)} code exchanges.`);
    expectThat(cookieNamed(callback.setCookies, w.sessionCookie) === undefined, "a forged state set a session.");
    expectThat(!(callback.contentType ?? "").includes("problem+json"), "a forged state sent the document problem+json.");
  },

  async stale_callback(w) {
    const signedOut = await w.browser().request("/auth/callback?code=stale-code&state=stale-state");
    expectThat(signedOut.status === 200, `a stale callback, signed out, answered ${String(signedOut.status)}, not 200.`);
    expectThat((signedOut.contentType ?? "").includes("text/html"), "a stale callback, signed out, is not an HTML page.");
    expectThat(/href="\/auth\/login/.test(signedOut.body), "a stale callback, signed out, offers no sign-in link.");

    const browser = w.browser();
    const back = await browser.approve(await browser.start());
    await browser.request(`${back.pathname}${back.search}`);
    const replayed = await browser.request(`${back.pathname}${back.search}`);
    expectThat(replayed.status === 302 && replayed.location === "/", `a stale callback, signed in, answered ${String(replayed.status)} to ${String(replayed.location)}, not a 302 to /.`);
  },

  async refresh_on_load(w) {
    const browser = w.browser();
    await browser.signedIn();
    w.advance(DUE_MS);
    const home = await browser.request("/");
    expectThat(cookieNamed(home.setCookies, w.sessionCookie) !== undefined, "a refresh due on GET / delivered no Set-Cookie.");
    expectThat(/\bprivate\b/.test(home.cacheControl ?? ""), "GET / carried Set-Cookie without Cache-Control private.");
    expectThat(w.calls().refresh === 1, `GET / made ${String(w.calls().refresh)} refreshes, not one.`);

    w.advance(DUE_MS);
    const asset = await browser.request(ASSET, { headers: SCRIPT });
    expectThat(cookieNamed(asset.setCookies, w.sessionCookie) !== undefined, `a refresh due on GET ${ASSET} delivered no Set-Cookie.`);
    expectThat(/\bprivate\b/.test(asset.cacheControl ?? "") && !/\bpublic\b/.test(asset.cacheControl ?? ""), `GET ${ASSET} carried Set-Cookie with Cache-Control ${String(asset.cacheControl)}.`);
    expectThat(w.calls().refresh === 2, `the asset load made ${String(w.calls().refresh - 1)} refreshes, not one.`);

    w.advance(DUE_MS);
    const next = await browser.request("/");
    expectThat(next.status < 400 && w.calls().refresh === 3, `the refresh after the asset's answered ${String(next.status)}.`);
    expectThat(!clears(next.setCookies, w.sessionCookie), "the refresh with the asset's cookie ended the session.");
  },

  async single_flight(w, target) {
    const browser = w.browser();
    await browser.signedIn();
    w.advance(DUE_MS);
    const answers = await Promise.all(Array.from({ length: 8 }, () => browser.copy().request(target.page ?? "/")));
    expectThat(w.calls().refresh === 1, `eight concurrent requests made ${String(w.calls().refresh)} token calls, not one.`);
    expectThat(answers.every((answer) => answer.status === 200), `the eight answered ${answers.map((a) => String(a.status)).join(", ")}.`);
    const envelopes = new Set(answers.map((answer) => cookieValue(cookieNamed(answer.setCookies, w.sessionCookie))));
    expectThat(envelopes.size === 1 && !envelopes.has(undefined), `the eight carried ${String(envelopes.size)} distinct session envelopes, not one.`);
  },

  async outage(w, target) {
    const page = target.page ?? "/";
    for (const fault of OUTAGES) {
      const browser = w.browser();
      await browser.signedIn();
      w.advance(DUE_MS);
      w.failNext(fault);
      const started = performance.now();
      const document = await browser.request(page);
      const took = performance.now() - started;
      expectThat(took < w.deadlineMs + 1000, `a kernel ${fault} took ${String(Math.round(took))} ms to answer, past the deadline plus 1 s.`);
      expectThat(document.status === 503, `a kernel ${fault} answered the page ${String(document.status)}, not 503.`);
      expectThat((document.contentType ?? "").includes("text/html"), `a kernel ${fault} answered the page with ${String(document.contentType)}, not an HTML page.`);
      expectThat(!clears(document.setCookies, w.sessionCookie), `a kernel ${fault} cleared the session cookie.`);

      w.failNext(fault);
      const api = await browser.request(target.api, { headers: API });
      expectThat(api.status === 503, `a kernel ${fault} answered the API ${String(api.status)}, not 503.`);
      expectThat(!clears(api.setCookies, w.sessionCookie), `a kernel ${fault} cleared the session cookie on the API.`);

      const recovered = await browser.request(page);
      expectThat(recovered.status === 200, `after a kernel ${fault}, the next page answered ${String(recovered.status)}, not 200.`);
    }
  },

  async invalid_grant(w, target) {
    const page = target.page ?? "/";
    const signedOut = await w.browser().request(page);
    expectThat(signedOut.status === 302 && signedOut.location === loginFor(page), `a document with no session answered ${String(signedOut.status)} to ${String(signedOut.location)}, not a 302 to sign-in.`);
    expectThat(!(signedOut.contentType ?? "").includes("problem+json"), "a document with no session was sent problem+json.");

    const reader = w.browser();
    await reader.signedIn();
    w.advance(DUE_MS);
    w.failNext("invalid_grant");
    const document = await reader.request(page);
    expectThat(document.status === 302 && document.location === loginFor(page), `after invalid_grant the page answered ${String(document.status)} to ${String(document.location)}, not a 302 to sign-in.`);
    expectThat(clears(document.setCookies, w.sessionCookie), "invalid_grant did not clear the session cookie.");

    const caller = w.browser();
    await caller.signedIn();
    w.advance(DUE_MS);
    w.failNext("invalid_grant");
    const api = await caller.request(target.api, { headers: API });
    expectInvalidToken(api, "after invalid_grant");
    expectThat(clears(api.setCookies, w.sessionCookie), "invalid_grant did not clear the session cookie on the API.");
  },

  async no_leak(w, target) {
    const page = target.page ?? "/";
    const browser = w.browser();
    await browser.signIn(DEEP_LINK);
    await browser.request(page);
    w.advance(DUE_MS);
    await browser.request(ASSET, { headers: SCRIPT });
    w.advance(DUE_MS);
    w.failNext("server_error");
    await browser.request(page);
    await browser.request(target.api, { headers: API });
    await w.browser().request("/auth/callback?code=stale-code&state=stale-state");
    const back = await browser.approve(await browser.start());
    back.searchParams.set("error", "access_denied");
    await browser.request(`${back.pathname}${back.search}`);
    await browser.request("/auth/logout", { method: "POST", headers: { origin: target.origin, "sec-fetch-site": "same-origin" } });

    const secrets = w.secrets();
    expectThat(secrets.length >= 6, `only ${String(secrets.length)} secrets crossed the kernel's wire; the journey saw no full sign-in and refresh.`);
    expectThat(w.logged.length > 0, "the sign-ins and the outage wrote no log line.");
    const logged = JSON.stringify(w.logged);
    for (const secret of secrets) {
      expectThat(!logged.includes(secret), "a log line carries a code, state, verifier, token or the client secret.");
      const body = w.seen.find((answer) => answer.body.includes(secret));
      expectThat(body === undefined, `the answer to ${body === undefined ? "" : pathOf(body.url)} carries a code, state, verifier, token or the client secret in its body.`);
      const cookie = w.seen.flatMap((answer) => answer.setCookies).find((line) => line.includes(secret));
      expectThat(cookie === undefined, "a Set-Cookie line carries a code, state, verifier, token or the client secret.");
    }
  },

  async logout(w, target) {
    const page = target.page ?? "/";
    const browser = w.browser();
    await browser.signedIn();
    const before = browser.copy();
    const beforeApi = browser.copy();

    const forged = await browser.request("/auth/logout", { method: "POST", headers: CROSS_SITE });
    expectThat(forged.status === 403, `a cross-origin sign-out answered ${String(forged.status)}, not 403.`);
    expectThat(w.calls().revoke === 0, "a cross-origin sign-out reached the kernel's revocation.");
    expectThat(!clears(forged.setCookies, w.sessionCookie), "a cross-origin sign-out cleared the session cookie.");
    // An Origin check, not a fetch-metadata one: a browser that sends Origin and no Sec-Fetch-Site is refused too (`SEC-17`).
    const bare = await browser.request("/auth/logout", { method: "POST", headers: { origin: EVIL_ORIGIN }, metadata: false });
    expectThat(bare.status === 403, `a cross-origin sign-out with no fetch metadata answered ${String(bare.status)}, not 403.`);
    expectThat(w.calls().revoke === 0, "a cross-origin sign-out with no fetch metadata reached the kernel's revocation.");
    const still = await browser.request(page);
    expectThat(still.status === 200, `after a refused sign-out the page answered ${String(still.status)}, not 200.`);

    const out = await browser.request("/auth/logout", { method: "POST", headers: { origin: target.origin, "sec-fetch-site": "same-origin" } });
    expectThat(out.status < 400, `a same-origin sign-out answered ${String(out.status)}.`);
    // A browser holds the redirect of a form submission to `form-action 'self'`: a sign-out POST answered with a redirect off the app's origin never arrives.
    const redirectedTo = out.status >= 300 && out.status < 400 && out.location !== null ? new URL(out.location, target.origin) : undefined;
    expectThat(
      redirectedTo === undefined || redirectedTo.origin === new URL(target.origin).origin,
      `a same-origin sign-out answered a ${String(out.status)} to another origin, which a browser refuses after a form POST under form-action 'self'.`,
    );
    const refresh = /<meta http-equiv="refresh" content="0;url=([^"]*)">/.exec(out.body)?.[1];
    const onward = refresh !== undefined && URL.canParse(unescapeHtml(refresh)) ? new URL(unescapeHtml(refresh)) : undefined;
    expectThat(out.status === 200 && onward !== undefined, `a same-origin sign-out answered ${String(out.status)}, not the signed-out page that continues to the kernel's sign-out.`);
    expectThat(
      onward.origin !== new URL(target.origin).origin && onward.pathname === "/sign-out" && onward.search === `?after=${encodeURIComponent(target.app)}`,
      `a same-origin sign-out continued to ${onward.pathname}${onward.search}, not the kernel's /sign-out?after=${target.app}.`,
    );
    expectThat(clears(out.setCookies, w.sessionCookie), "a same-origin sign-out did not clear the session cookie.");
    expectThat(w.calls().revoke === 1 && w.calls().revoked === 1, `a same-origin sign-out made ${String(w.calls().revoke)} revocations, ${String(w.calls().revoked)} accepted, not one.`);

    // The copy of the cookie taken before sign-out no longer refreshes: the kernel ended the family.
    w.advance(DUE_MS);
    const replay = await before.request(page);
    expectThat(replay.status === 302 && replay.location === loginFor(page), `the cookie copied before sign-out answered ${String(replay.status)}, not a 302 to sign-in.`);
    expectInvalidToken(await beforeApi.request(target.api, { headers: API }), "with the cookie copied before sign-out");

    // Single sign-out's hop: only an arrival from the app's own site ends the session, and it returns only to the kernel's sign-out.
    const hopper = w.browser();
    await hopper.signedIn();
    const revokes = w.calls().revoke;
    for (const site of ["cross-site", "none"]) {
      const refused = await hopper.request(SIGN_OUT_HOP, { headers: { "sec-fetch-site": site } });
      expectThat(refused.status === 403, `a sign-out hop arriving ${site} answered ${String(refused.status)}, not 403.`);
      expectThat(!clears(refused.setCookies, w.sessionCookie), `a sign-out hop arriving ${site} cleared the session cookie.`);
    }
    const unmarked = await hopper.request(SIGN_OUT_HOP, { metadata: false });
    expectThat(unmarked.status === 403, `a sign-out hop with no fetch metadata answered ${String(unmarked.status)}, not 403.`);
    expectThat(w.calls().revoke === revokes, "a refused sign-out hop reached the kernel's revocation.");
    const kept = await hopper.request(page);
    expectThat(kept.status === 200, `after a refused sign-out hop the page answered ${String(kept.status)}, not 200.`);

    const hop = await hopper.request(SIGN_OUT_HOP, { headers: { "sec-fetch-site": "same-site" } });
    const back = hop.location !== null && URL.canParse(hop.location) ? new URL(hop.location) : undefined;
    expectThat(hop.status === 303 && back !== undefined, `the kernel's sign-out hop answered ${String(hop.status)}, not a 303 back to the kernel.`);
    expectThat(
      back.origin !== new URL(target.origin).origin && back.pathname === "/sign-out" && back.search === `?after=${encodeURIComponent(target.app)}`,
      `the kernel's sign-out hop returned to ${back.pathname}${back.search}, not the kernel's /sign-out?after=${target.app}.`,
    );
    expectThat(clears(hop.setCookies, w.sessionCookie), "the kernel's sign-out hop did not clear the session cookie.");
    expectThat(w.calls().revoke === revokes + 1 && w.calls().revoked === revokes + 1, "the kernel's sign-out hop did not revoke the family once.");
    const gone = await hopper.request(page);
    expectThat(gone.status === 302 && gone.location === loginFor(page), `after the kernel's sign-out hop the page answered ${String(gone.status)}, not a 302 to sign-in.`);
  },
};

async function runCase(target: SignInJourneyTarget, name: SignInJourneyCaseName, number: number): Promise<SignInJourneyCase> {
  const limit = target.caseTimeoutMs ?? 10_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JourneyFailure(`the case did not finish within ${String(limit)} ms.`)), limit);
  });
  let w: World | undefined;
  try {
    await Promise.race([
      (async () => {
        w = await world(target);
        await RUNS[name](w, target);
      })(),
      timeout,
    ]);
    return { number, name, ok: true };
  } catch (error) {
    const raw = error instanceof JourneyFailure ? error.message : `threw ${error instanceof Error ? error.name : "a non-error"}: ${error instanceof Error ? error.message : String(error)}`;
    // No canary reaches the report, which a test prints into CI's log (`SEC-05`).
    const detail = (w?.secrets() ?? []).reduce((text, secret) => text.replaceAll(secret, REDACTED), raw);
    return { number, name, ok: false, detail };
  } finally {
    clearTimeout(timer);
  }
}

/** The journey failed: its message lists every failed case, and `report` is the whole report. */
export class SignInJourneyFailed extends Error {
  constructor(readonly report: SignInJourneyReport) {
    super(report.report);
    this.name = "SignInJourneyFailed";
  }
}

/** Runs the journey and throws `SignInJourneyFailed`, listing every failed case, unless all eleven pass: the form an app's test calls. */
export async function expectSignInJourney(target: SignInJourneyTarget): Promise<SignInJourneyReport> {
  const report = await signInJourney(target);
  if (!report.ok) throw new SignInJourneyFailed(report);
  return report;
}

/** Runs the sign-in journey's eleven cases against the app (`IDN-09` 9b). */
export async function signInJourney(target: SignInJourneyTarget): Promise<SignInJourneyReport> {
  const cases: SignInJourneyCase[] = [];
  for (const [index, name] of SIGN_IN_JOURNEY_CASES.entries()) cases.push(await runCase(target, name, index + 1));
  const failures = cases.filter((c) => !c.ok).map((c) => `${String(c.number)} ${c.name}: ${c.detail ?? ""}`);
  const ok = failures.length === 0;
  return { ok, cases, failures, report: ok ? "sign-in-journey: ok" : ["sign-in-journey:", ...failures.map((f) => `  ${f}`)].join("\n") };
}

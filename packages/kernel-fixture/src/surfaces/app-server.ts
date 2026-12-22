/* eslint-disable actionspace/no-hand-mounted-surface -- the fixture app's BFF, webhook and test-only routes are its non-capability paths; every capability route is mountRest */
/**
 * The fixture app's server: its REST surface, the display's BFF, the
 * contacts domain's verified webhook (`/webhooks/<provider>`, `CONN-20`) and
 * the two served bundles, and its two favicons, public before sign-in. The deployment's build stamp and compatibility level are
 * fields of the current deployment, so the test-only swap moves the open page
 * to a new stamp and a higher level without restarting the process.
 *
 * SECURITY: a person signs in through the kernel with the web sign-in kit
 * (`IDN-09` 9b): `/auth/login`, `/auth/callback` and `/auth/logout`, its
 * session cookie committed on every response. A display's refresh family is
 * the sealed cookie of `display-cookie.ts` (`IDN-09` 9a). Neither access token
 * leaves the app backend's memory; the browser never receives one.
 */

import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import { createDisplayEntry, InvalidToken, securityHeaders, serveWebhook, sharedDisplayTokenCache, webhookPath } from "@yourfriendaaron/capability";
import type { DisplayEntry, DisplaySessionState, InboxPort, Logger } from "@yourfriendaaron/capability";
import { createKernelVerifier } from "@yourfriendaaron/capability/jwt";
import { mountRest } from "@yourfriendaaron/capability/rest";
import type { RestDeps } from "@yourfriendaaron/capability/rest";
import { createScriptedChannelProvider } from "@yourfriendaaron/capability/testing";
import { escapeHtml } from "@yourfriendaaron/capability/ui-shell";
import { createWebSession } from "@yourfriendaaron/capability/web-session";
import type { ScriptedChannelProvider } from "@yourfriendaaron/capability/testing";
import { landAgentTaskRound, startAgentTask } from "../app/agent-tasks.js";
import type { LandedRound, StartedAgentTask } from "../app/agent-tasks.js";
import { createAppRuntime } from "../app/runtime.js";
import type { AppDatabase, AppRuntime } from "../app/runtime.js";
import { createSealer, displayCookieSession, readCookie, sessionKey as randomSessionKey } from "./display-cookie.js";
import { sameOriginRefusal } from "./same-origin.js";

/** The kit's app name: a person's session cookie is `__Host-invoices_session`. */
export const WEB_SESSION_APP = "invoices";
const PERSON_COOKIE = `__Host-${WEB_SESSION_APP}_session`;
/** What a person's sign-in asks the kernel for; the kernel issues those within the person's grant. */
const PERSON_SCOPES = ["invoices:read", "invoices:write", "invoices:audit", "invoices:agent_tasks.read"] as const;
export const APP_DISPLAY_COOKIE = "fixture_display_session";
export const DISPLAY_PATH = "/display";
/** One agent task's live view page, `/agent-tasks/<task id>`; the SPA reads the task through `read_agent_task`. */
const AGENT_TASK_PAGE = /^\/agent-tasks\/[^/]{1,200}$/;

interface Deployment {
  build: string;
  compat: number;
  uiDir: string;
  app: Hono;
  runtime: AppRuntime;
}

export interface AppServerOptions {
  db: AppDatabase;
  /** The kernel's issuer, no trailing slash. */
  kernel: string;
  /** The app's own base URL, its token audience. */
  appBase: string;
  clientId: string;
  clientSecret: () => string;
  /**
   * SECRET. The 32-byte key the one cookie is sealed with. Required outside
   * test, so a restart or a second replica keeps the screens enrolled; under
   * test a random per-process key stands in when none is given. That
   * tolerance is the display key's only: the sign-in kit's single flight
   * spans one process, so sign-in needs one process or requests routed
   * sticky by the session cookie.
   */
  sessionKey?: () => Buffer;
  /** The first served bundle. */
  uiDir: string;
  /** The bundle a deploy swaps to. */
  nextUiDir: string;
  build: string;
  compat: number;
  logger: Logger;
  /** Mounts the `__test__` deploy and agent-task writers; the stack sets it only under test. */
  testMode: boolean;
  /** The fetch the display entry and the sign-in kit use for the kernel; the global one where absent. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** The sign-in kit's clock; `Date.now` where absent. */
  now?: () => number;
  /** The most one kernel token call of the sign-in kit may take; the kit's default where absent. */
  tokenDeadlineMs?: number;
  /** The contacts domain's settings (`CNT-01` to `CNT-10`). */
  contacts: AppServerContacts;
  /**
   * The directory holding the app's two committed favicons, `favicon.svg`
   * and `favicon.ico`, served at `/favicon.svg` and `/favicon.ico`; absent,
   * neither path is served.
   */
  brandDir?: string;
}

/** The app's favicons: each an exact public path to one committed file of the brand directory. */
const FAVICONS = [
  { path: "/favicon.svg", file: "favicon.svg", contentType: "image/svg+xml" },
  { path: "/favicon.ico", file: "favicon.ico", contentType: "image/x-icon" },
] as const;

export interface AppServerContacts {
  /** SECRET. What the scripted channel provider signs and verifies inbound deliveries with; the stack supplies it. */
  channelSecret: () => string;
  /** `contacts.coordinator_sub`: who an unmatched inbound and a service's missed delivery reach. */
  coordinatorSub: string;
  /** The kernel's inbox; absent, an inbox post fails closed and the drain posts it again. */
  inbox?: InboxPort;
}

export interface AppDeployInput {
  build?: string;
  compat?: number;
  bundle?: "a" | "b";
}

export interface AppServer {
  app: Hono;
  /** The scripted channel provider every deployment sends through and verifies with (`SEC-20g`): its capture is the test's. */
  readonly channel: ScriptedChannelProvider;
  /** Swaps the served bundle and the build stamp under a running page. */
  deploy(input: AppDeployInput): Deployment;
  readonly current: Deployment;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function contentType(path: string): string {
  const dot = path.lastIndexOf(".");
  return CONTENT_TYPES[path.slice(dot)] ?? "application/octet-stream";
}

/** A file under the bundle, or `undefined` when the path would escape it. */
function assetOf(uiDir: string, path: string): { body: Buffer; type: string } | undefined {
  const relative = normalize(path).replace(/^([/\\])+/, "");
  if (relative.startsWith("..") || relative.includes("\0")) return undefined;
  try {
    return { body: readFileSync(join(uiDir, relative)), type: contentType(relative) };
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a missing bundle file is not found, so the static answer is its 404
  } catch {
    return undefined;
  }
}

/** What the display page reads: never a token, never the device code. */
function publicSession(state: DisplaySessionState): Record<string, unknown> {
  if (state.state === "pending") {
    return {
      state: "pending",
      user_code: state.enrollment.userCode,
      verification_uri: state.enrollment.verificationUri,
      interval: state.enrollment.interval,
    };
  }
  if (state.state === "enrolled") return { state: "enrolled" };
  if (state.state === "not_enrolled") return { state: "not_enrolled" };
  return { state: "unavailable" };
}

/** The shared posture (`SEC-16`, `SEC-17`), never a header named here. */
function applySecurityHeaders(c: Context, profile: "app" | "json"): void {
  for (const [name, value] of Object.entries(securityHeaders(profile))) {
    if (!c.res.headers.has(name)) c.header(name, value);
  }
}

/** A state-changing route's first line (`SEC-17`): `true` when the request is refused. */
function crossOrigin(c: Context, origin: string): boolean {
  return sameOriginRefusal(c, origin) !== undefined;
}

/**
 * The scopes the display's access token carries, for this screen's own
 * rendering. The one kernel verifier reads them; a token it refuses names no
 * scope, and every read behind them is verified again.
 */
async function sessionAnswer(
  display: DisplayEntry,
  verify: (token: string) => Promise<readonly string[]>,
  enroll: boolean,
): Promise<Record<string, unknown>> {
  const state = await display.session({ enroll });
  if (state.state !== "enrolled") return publicSession(state);
  const access = await display.accessToken();
  if (access === undefined) return publicSession(state);
  try {
    return { ...publicSession(state), scopes: await verify(access.accessToken) };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- the verifier logs its own refusal (JWT-07); an unreadable token names no scope
  } catch {
    return publicSession(state);
  }
}

export function createAppServer(options: AppServerOptions): AppServer {
  const givenKey = options.sessionKey?.();
  if (givenKey === undefined && !options.testMode) {
    throw new Error("the fixture app needs a session key outside test (IDN-09)");
  }
  const key = givenKey ?? randomSessionKey();
  const sealer = createSealer(key);
  // The display entry sends through it inside fetchWithDeadline; absent, the global one.
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  const logger = options.logger;
  const verifier = createKernelVerifier({
    issuer: options.kernel,
    audience: options.appBase,
    jwksUri: `${options.kernel}/jwks.json`,
    logger,
  });
  const verifyScopes = async (token: string): Promise<readonly string[]> => (await verifier.verify(token, "fresh")).scopes;
  // Local and test send through the scripted channel provider only (`SEC-20g`); the vendor signs the app's own URL.
  const channel = createScriptedChannelProvider({ secret: options.contacts.channelSecret(), public_url: `${options.appBase}${webhookPath("scripted-channel")}` });

  // A person's browser session (`IDN-09` 9b): one kit per process, so every deployment shares its held sessions.
  const webSession = createWebSession({
    app: WEB_SESSION_APP,
    origin: options.appBase,
    redirectUri: `${options.appBase}/auth/callback`,
    kernel: {
      dialUrl: options.kernel,
      clientId: options.clientId,
      clientSecret: options.clientSecret(),
      resource: options.appBase,
      scopes: PERSON_SCOPES,
    },
    key,
    logger,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch as typeof globalThis.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.tokenDeadlineMs === undefined ? {} : { tokenDeadlineMs: options.tokenDeadlineMs }),
  });

  /** The signed-in person, or the kit's refusal: a page turns it into the sign-in redirect or the 503 page. */
  const person = (c: Context, correlationId?: string) =>
    webSession.authenticate(c, (token) => verifier.verify(token, "fresh", correlationId === undefined ? {} : { correlation_id: correlationId }));

  function authenticate(): RestDeps["authenticate"] {
    type Verified = Awaited<ReturnType<RestDeps["authenticate"]>>;
    return async (c: Context, request: { correlation_id: string }) => {
      // A browser carrying a person's session, or none at all, is a person; a screen carries only its display cookie.
      if (readCookie(c, PERSON_COOKIE) !== undefined || readCookie(c, APP_DISPLAY_COOKIE) === undefined) {
        return (await person(c, request.correlation_id)) as unknown as Verified;
      }
      const cookie = displayCookieSession(c, APP_DISPLAY_COOKIE, sealer);
      const display = createDisplayEntry({
        kernel: options.kernel,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        session: cookie.port,
        ...fetchOption,
        cache: sharedDisplayTokenCache,
        logger,
      });
      const access = await display.accessToken();
      cookie.commit();
      if (access === undefined) throw new InvalidToken();
      return (await verifier.verify(access.accessToken, "fresh", { correlation_id: request.correlation_id })) as unknown as Verified;
    };
  }

  function buildDeployment(input: { build: string; compat: number; uiDir: string }): Deployment {
    const runtime = createAppRuntime({
      db: options.db,
      buildStamp: input.build,
      compat: input.compat,
      app: "invoices",
      kernel: options.kernel,
      logger,
      contacts: {
        provider: channel,
        coordinator_sub: options.contacts.coordinatorSub,
        public_origin: options.appBase,
        ...(options.contacts.inbox === undefined ? {} : { inbox: options.contacts.inbox }),
      },
    });
    const app = new Hono();

    // The posture on every response: a document or asset runs the app's CSP,
    // the API and health answer the JSON one (`SEC-16`, `SEC-17`).
    app.use("*", async (c, next) => {
      // eslint-disable-next-line actionspace/no-foreign-framework-idiom -- Hono's middleware continuation, not Express
      await next();
      const path = c.req.path;
      const json = path.startsWith("/v1/") || path.startsWith("/api/") || path.startsWith("/webhooks/") || path === "/health";
      applySecurityHeaders(c, json ? "json" : "app");
    });

    // A person's session on every route, assets included: a due refresh runs here and its cookie rides any answer.
    app.use("*", webSession.middleware());
    webSession.mount(app);

    // The served bundle: before the REST routes, and never for their paths or the kit's.
    app.use("*", async (c, next) => {
      const path = c.req.path;
      // eslint-disable-next-line actionspace/no-foreign-framework-idiom -- Hono's middleware continuation, not Express
      if (path.startsWith("/v1/") || path.startsWith("/api/") || path.startsWith("/webhooks/") || path.startsWith("/auth/")) return next();
      if (path === "/health") return c.text("ok");
      if (path === "/runtime-config.js") {
        return c.body(
          `window.__FIXTURE_BUILD__=${JSON.stringify(input.build)};window.__FIXTURE_COMPAT__=${String(input.compat)};`,
          200,
          { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
        );
      }
      if (path === "/" || path === DISPLAY_PATH || AGENT_TASK_PAGE.test(path)) {
        // A person's pages need their session; a signed-out browser is sent to sign in. The screen's page has its own enrollment.
        const signedIn = path === DISPLAY_PATH ? undefined : await person(c);
        const index = assetOf(input.uiDir, "index.html");
        if (index === undefined) return c.text("the bundle is missing", 503);
        // The root names the person, so a draft the page rescues before a reload comes back to them alone.
        const root = signedIn === undefined ? '<div id="root">' : `<div id="root" data-person-id="${escapeHtml(signedIn.acting_for.sub)}">`;
        return c.body(index.body.toString("utf8").replace('<div id="root">', () => root), 200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
      }
      const asset = assetOf(input.uiDir, path);
      if (asset === undefined) return c.text("not found", 404);
      const bytes = asset.body.buffer.slice(asset.body.byteOffset, asset.body.byteOffset + asset.body.byteLength) as ArrayBuffer;
      return c.body(bytes, 200, {
        "content-type": asset.type,
        "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
      });
    });

    mountRest(app, {
      registry: runtime.registry,
      invoke: runtime.invoke,
      authenticate: authenticate(),
      logger,
      typeBaseUri: `${options.appBase}/errors`,
      newCorrelationId: () => `cor_${crypto.randomUUID()}`,
      newRequestId: () => `req_${crypto.randomUUID()}`,
      build: { stamp: input.build },
    });

    // `CONN-20`: verified over the raw body before anything parses it. The fixture has no ingress hop in front of it,
    // so every caller shares one source key for the refusal limit.
    app.post("/webhooks/:provider", (c) =>
      serveWebhook(runtime.webhook, c.req.raw, { provider: c.req.param("provider"), source: "direct", correlation_id: `cor_${crypto.randomUUID()}` }),
    );

    app.get("/api/display/session", async (c) => {
      // A GET never enrolls (`API-06`): with no session the screen is told to
      // start one through the POST, so a cross-site GET mints nothing.
      if (readCookie(c, APP_DISPLAY_COOKIE) === undefined) {
        return c.json({ state: "not_enrolled" }, 200, { "cache-control": "no-store" });
      }
      const cookie = displayCookieSession(c, APP_DISPLAY_COOKIE, sealer);
      const display = createDisplayEntry({
        kernel: options.kernel,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        session: cookie.port,
        ...fetchOption,
        cache: sharedDisplayTokenCache,
        logger,
      });
      const answer = await sessionAnswer(display, verifyScopes, false);
      cookie.commit();
      return c.json(answer, 200, { "cache-control": "no-store" });
    });

    app.post("/api/display/enroll", async (c) => {
      if (crossOrigin(c, options.appBase)) return c.body(null, 403);
      const cookie = displayCookieSession(c, APP_DISPLAY_COOKIE, sealer);
      const display = createDisplayEntry({
        kernel: options.kernel,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        session: cookie.port,
        ...fetchOption,
        cache: sharedDisplayTokenCache,
        logger,
      });
      const answer = await sessionAnswer(display, verifyScopes, true);
      cookie.commit();
      return c.json(answer, 200, { "cache-control": "no-store" });
    });

    app.post("/api/display/sign-out", async (c) => {
      if (crossOrigin(c, options.appBase)) return c.body(null, 403);
      const cookie = displayCookieSession(c, APP_DISPLAY_COOKIE, sealer);
      const display = createDisplayEntry({
        kernel: options.kernel,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        session: cookie.port,
        ...fetchOption,
        cache: sharedDisplayTokenCache,
        logger,
      });
      await display.signOut();
      cookie.commit();
      return c.body(null, 204);
    });

    return { build: input.build, compat: input.compat, uiDir: input.uiDir, app, runtime };
  }

  const initial = buildDeployment({ build: options.build, compat: options.compat, uiDir: options.uiDir });
  let current = initial;
  const outer = new Hono();

  // The health answer and the test-only writers carry the JSON posture too.
  outer.use("*", async (c, next) => {
    // eslint-disable-next-line actionspace/no-foreign-framework-idiom -- Hono's middleware continuation, not Express
    await next();
    applySecurityHeaders(c, "json");
  });

  outer.get("/health", (c) => c.text("ok"));

  /**
   * The favicons, public and before the session kit, so a signed-out tab and
   * the sign-in redirect still show the app's icon. Each is an exact path to
   * one file read at start, so there is no name to steer (`SEC-01`); a query
   * string is refused, so the answer is a function of the path alone. The
   * bytes never change for a path, hence `immutable`.
   */
  if (options.brandDir !== undefined) {
    for (const icon of FAVICONS) {
      const bytes = new Uint8Array(readFileSync(join(options.brandDir, icon.file)));
      outer.on(["GET", "HEAD"], icon.path, (c) => {
        if (c.req.url.includes("?")) return c.text("not found", 404);
        return c.body(bytes, 200, { "content-type": icon.contentType, "cache-control": "public, max-age=31536000, immutable" });
      });
    }
  }

  if (options.testMode) {
    // The live task view's journey: a task's records, then each round as the agent-task activities write it.
    outer.post("/__test__/agent-tasks", async (c) => {
      if (crossOrigin(c, options.appBase)) return c.body(null, 403);
      await startAgentTask(options.db, (await c.req.json()) as StartedAgentTask);
      return c.body(null, 204);
    });

    outer.post("/__test__/agent-tasks/rounds", async (c) => {
      if (crossOrigin(c, options.appBase)) return c.body(null, 403);
      await landAgentTaskRound(options.db, (await c.req.json()) as LandedRound);
      return c.body(null, 204);
    });

    outer.post("/__test__/deploy", async (c) => {
      if (crossOrigin(c, options.appBase)) return c.body(null, 403);
      const body = (await c.req.json().catch(() => ({}))) as AppDeployInput;
      const next = buildDeployment({
        build: body.build ?? `fixture.${String(Date.now())}`,
        compat: body.compat === undefined ? current.compat : body.compat,
        uiDir: body.bundle === "a" ? options.uiDir : options.nextUiDir,
      });
      current = next;
      return c.json({ build: next.build, compat: next.compat });
    });
  }

  outer.all("*", (c) => current.app.fetch(c.req.raw));

  return {
    app: outer,
    channel,
    deploy(input) {
      current = buildDeployment({
        build: input.build ?? `fixture.${String(Date.now())}`,
        compat: input.compat === undefined ? current.compat : input.compat,
        uiDir: input.bundle === "a" ? options.uiDir : options.nextUiDir,
      });
      return current;
    },
    get current() {
      return current;
    },
  };
}

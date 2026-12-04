/**
 * The kernel's HTTP listener: the protocol surface and the REST projection on
 * one Hono app, so both share the same not-found and error envelopes, bridged
 * onto `node:http` by the capability package's `listen` (no second HTTP
 * dependency, `WF-08`).
 *
 * SECURITY: the body is capped at `MAX_BODY_BYTES`, because `/token` and
 * `/authorize` are unauthenticated by design (`SEC-01`). Nothing
 * here logs a token, header, body or secret (`SEC-05`). The `Authorization`
 * header is read only here, for the single verifier (`SEC-02`).
 */

import type { Server } from "node:http";
import type { Server as TlsServer } from "node:https";
import { Hono } from "hono";
import type { Context } from "hono";
import { listen } from "@yourfriendaaron/capability/node-server";
import { mountRest } from "@yourfriendaaron/capability/rest";
import type { AuthzContext, CapabilityRuntimePorts } from "@yourfriendaaron/capability";
import type { RestDeps } from "@yourfriendaaron/capability/rest";
import { kernelIdentity } from "../identity/policy.js";
import { beginProviderSignIn, createProtocolSurface } from "./protocol-surface.js";
import type { ProtocolSurfaceDeps } from "./protocol-surface.js";
import { kernelSurfaces } from "./config.js";
import { unservedAdminPages } from "./admin-shell.js";
import type { AdminReturnPath } from "./admin-shell.js";
import { mountAuthorizationAdmin } from "./authorization-admin.js";
import { mountDisplaysAdmin } from "./displays-admin.js";
import { mountFreezeAdmin } from "./freeze-admin.js";
import { mountModelCredentialsAdmin } from "./model-credentials-admin.js";
import { mountAgentRegistry } from "./agent-registry.js";
import { mountAdminAudit } from "./admin-audit.js";
import { mountAdminHome } from "./admin-home.js";
import { mountSignOut } from "./sign-out.js";
import { mountAppOpen } from "./app-open.js";
import { mountAdminTheme } from "./admin-theme.js";
import { mountSettingsAdmin } from "./settings-admin.js";
import { createSessionAuthenticate, mountSpendAdmin } from "./spend-admin.js";

export { NON_PROBLEM_ROUTES } from "./non-problem-routes.js";
export type { NonProblemRoute } from "./non-problem-routes.js";

/**
 * What the listener runs on: the composition's runtime, of which it reads the
 * protocol surface's dependencies, the REST adapter's, the token verifier, the
 * logger and clock, and the scheduled tick.
 */
export interface KernelSurfaceRuntime {
  ports: Pick<CapabilityRuntimePorts, "logger" | "now">;
  verifyToken(token: string): Promise<AuthzContext>;
  /** The REST adapter's dependencies minus `authenticate`, which `createKernelApp` adds. */
  rest: Omit<RestDeps, "authenticate">;
  protocol: ProtocolSurfaceDeps;
  /** The inbox pages (as-fsy.6); absent in a composition that serves none. */
  inbox?: { mount(app: Hono): void };
  /** The mandate signing page (as-8wp.3); absent in a composition that serves none. */
  mandates?: { mount(app: Hono): void };
  /** The scheduled work (`ARCH-21`); the listener runs it only when given an interval. */
  tick(now?: Date): Promise<unknown>;
}

/** 1 MiB: far above any input this API takes. A transport guard, not a capability limit (`CAP-25`). */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The protocol surface, the admin pages, then every capability that declares
 * `rest`. On the REST surface a missing or non-Bearer header gets the same
 * `invalid_token` as a failed verification (`JWT-07`).
 */
export function createKernelApp(runtime: KernelSurfaceRuntime): Hono {
  const app = createProtocolSurface(runtime.protocol);

  // An optional area's admin page is mounted, and in the navigation, only when its area is declared (`contracts/scope.md`).
  const unserved = unservedAdminPages(runtime.rest.registry);
  // The admin pages: the session cookie only, never the bearer header (`SEC-17`).
  const adminPages = {
    registry: runtime.rest.registry,
    invoke: runtime.rest.invoke,
    authenticate: createSessionAuthenticate({
      protocol: runtime.protocol,
      audience: kernelSurfaces().audience(),
      verifyToken: runtime.verifyToken,
      logger: runtime.ports.logger,
    }),
    signIn: (c: Context, returnTo: AdminReturnPath) => beginProviderSignIn(c, runtime.protocol, returnTo),
    origin: new URL(kernelIdentity().issuer()).origin,
    today: () => runtime.ports.now().toISOString().slice(0, 10),
    typeBaseUri: runtime.rest.typeBaseUri,
    newCorrelationId: runtime.rest.newCorrelationId,
    newRequestId: runtime.rest.newRequestId,
    trustedProxyHops: runtime.rest.trustedProxyHops,
    logger: runtime.ports.logger,
    unservedPages: unserved,
  };
  mountAdminHome(app, adminPages);
  mountAuthorizationAdmin(app, {
    ...adminPages,
    inviteEmailDomain: () => kernelSurfaces().inviteEmailDomain?.(),
    peopleDirectory: () => kernelSurfaces().peopleDirectory !== undefined,
    freshLogin: () => kernelSurfaces().identityProvider().freshLogin === true,
  });
  if (!unserved.has("displays")) mountDisplaysAdmin(app, adminPages);
  mountAdminAudit(app, adminPages);
  mountSpendAdmin(app, adminPages);
  if (!unserved.has("agents")) mountAgentRegistry(app, adminPages);
  mountFreezeAdmin(app, adminPages);
  if (!unserved.has("modelCredentials")) mountModelCredentialsAdmin(app, adminPages);
  mountSettingsAdmin(app, adminPages);
  const formRoute = {
    protocol: runtime.protocol,
    origin: adminPages.origin,
    newCorrelationId: runtime.rest.newCorrelationId,
    logger: runtime.ports.logger,
  };
  mountSignOut(app, formRoute);
  mountAdminTheme(app, formRoute);
  runtime.inbox?.mount(app);
  runtime.mandates?.mount(app);
  mountAppOpen(app, { protocol: runtime.protocol, newCorrelationId: runtime.rest.newCorrelationId, logger: runtime.ports.logger });

  mountRest(app, {
    ...runtime.rest,
    authenticate: async (c: Context) => {
      const header = c.req.header("authorization");
      const match = header === undefined ? null : /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
      const token = match?.[1] ?? "";
      return runtime.verifyToken(token);
    },
  });

  return app;
}

export interface KernelServerOptions {
  runtime: KernelSurfaceRuntime;
  port?: number;
  /**
   * The interface to bind. Absent in a deployment (the ingress needs every
   * interface); the local environment passes loopback.
   */
  host?: string;
  /**
   * The in-process tick interval, or `false`. A local-development convenience;
   * deployments pass `false` and schedule `tick` externally (`ARCH-21`).
   */
  tickIntervalMs?: number | false;
  /**
   * Present, the listener ends TLS itself. Absent in a deployment, whose
   * ingress ends it; the local environment passes its certificate, since its
   * issuer is an `https` origin with nothing in front (`MCP-16`).
   */
  tls?: { key: Buffer; cert: Buffer };
  /**
   * Routes outside the deployed kernel: no composition root passes this, only
   * a test's fixture (`SEC-01`). Runs after both surfaces are mounted, so the not-found handler
   * is already in place.
   */
  devRoutes?: (app: Hono) => void;
}

export interface KernelServer {
  readonly server: Server | TlsServer;
  readonly port: number;
  close(): Promise<void>;
}

export async function startKernelServer(options: KernelServerOptions): Promise<KernelServer> {
  const app = createKernelApp(options.runtime);
  options.devRoutes?.(app);
  const port = options.port ?? kernelSurfaces().port();
  const listening = await listen(app, {
    port,
    maxBodyBytes: MAX_BODY_BYTES,
    typeBaseUri: options.runtime.rest.typeBaseUri,
    newCorrelationId: options.runtime.rest.newCorrelationId,
    logger: options.runtime.ports.logger,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  });

  const tickIntervalMs = options.tickIntervalMs ?? 24 * 60 * 60 * 1000;
  const timer = tickIntervalMs === false
    ? undefined
    : setInterval(() => {
        // `unref`, so the interval never holds the process open; the tick logs
        // its own failure.
        void options.runtime.tick().catch(() => undefined);
      }, tickIntervalMs);
  timer?.unref();

  return {
    server: listening.server,
    port: listening.port,
    close: async () => {
      if (timer !== undefined) clearInterval(timer);
      await listening.close();
    },
  };
}

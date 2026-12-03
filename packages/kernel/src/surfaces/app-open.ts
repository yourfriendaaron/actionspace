/**
 * An app's open page, `GET /apps/<app>`: the one link of the welcome
 * notification (`kernel.access_granted`, `NTF-05`). Without a kernel session
 * it starts the sign-in, returning here, so a first sign-in redeems the
 * person's invite (`identity/sign-in.ts`); with one it sends the person to
 * the app's own address, where the app signs them in through the kernel.
 *
 * SECURITY:
 * - Authenticated by the session cookie; without one, and with no identity
 *   provider configured, the page is not found. No new unauthenticated route
 *   (`SEC-01`).
 * - The redirect target is the environment manifest's `base_url` for the
 *   named app, or the kernel's admin home for the kernel app: never a
 *   request value (no open redirect). An app the manifest does not name is
 *   not found.
 * - Invokes no capability and writes nothing; logs nothing beyond what the
 *   session read logs.
 */

import type { Context, Hono } from "hono";
import { NotFound, problemDetails, securityHeaders } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { APP_OPEN_PATH_PREFIX } from "../identity/access-labels.js";
import { kernelIdentity } from "../identity/policy.js";
import { KERNEL_APP } from "../identity/scopes.js";
import { ADMIN_HOME_PATH } from "./admin-shell.js";
import { kernelSurfaces } from "./config.js";
import { beginProviderSignIn, isAppOpenPath } from "./protocol-shared.js";
import { readKernelSession } from "./protocol-surface.js";
import type { ProtocolSurfaceDeps } from "./protocol-surface.js";

export interface AppOpenDeps {
  protocol: ProtocolSurfaceDeps;
  newCorrelationId: () => string;
  logger: Logger;
}

/** Where the app named opens: the kernel's admin home, the manifest's address for the app, or nowhere. */
export function appOpenTarget(name: string): string | undefined {
  if (name === KERNEL_APP) return `${new URL(kernelIdentity().issuer()).origin}${ADMIN_HOME_PATH}`;
  return kernelIdentity()
    .manifest()
    .apps.find((app) => app.name === name)?.base_url;
}

/** The kernel's not-found document (`ERR-06`, `API-08`): the problem body with the correlation id, under the consent security headers. */
function notFound(c: Context, correlationId: string): Response {
  const body = problemDetails({
    err: new NotFound("app"),
    correlation_id: correlationId,
    typeBaseUri: kernelSurfaces().errorTypeBaseUri(),
  });
  return c.body(JSON.stringify(body), 404, {
    ...securityHeaders("consent"),
    "content-type": "application/problem+json",
    "cache-control": "private, no-store",
    "x-correlation-id": correlationId,
  });
}

export function mountAppOpen(app: Hono, deps: AppOpenDeps): void {
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- the welcome's link: it reads the session cookie and redirects to a manifest address, invoking no capability; no Non-capability paths row names it
  app.get(`${APP_OPEN_PATH_PREFIX}/:name`, async (c) => {
    const correlationId = deps.newCorrelationId();
    const path = `${APP_OPEN_PATH_PREFIX}/${c.req.param("name")}`;
    const target = isAppOpenPath(path) ? appOpenTarget(c.req.param("name")) : undefined;
    if (!isAppOpenPath(path) || target === undefined) return notFound(c, correlationId);
    if (await readKernelSession(deps.protocol, c, deps.logger, correlationId) === undefined) {
      return beginProviderSignIn(c, deps.protocol, path) ?? notFound(c, correlationId);
    }
    c.header("cache-control", "private, no-store");
    c.header("x-correlation-id", correlationId);
    return c.redirect(target, 302);
  });
}

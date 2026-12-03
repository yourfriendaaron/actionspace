/**
 * The app's REST surface: every route is the generic adapter's projection of
 * a registered capability (`CAP-13`), search among them at
 * `POST /v1/records/search`. No route is written here.
 *
 * The composition root supplies the invoker over its ports and an
 * `authenticate` that puts every request's bearer token through the kernel
 * verifier (`JWT-06`); an app writes that function in this file, over
 * `createKernelVerifier` from `@yourfriendaaron/capability/jwt`.
 */
import type { Hono } from "hono";
import { mountRest } from "../../../surfaces/rest.js";
import type { RestDeps } from "../../../surfaces/rest.js";
import type { Briefing } from "../app.js";

export function mountBriefingRest(app: Hono, briefing: Briefing, deps: Omit<RestDeps, "registry">): void {
  mountRest(app, { ...deps, registry: briefing.registry });
}

/**
 * The adopter's web composition `templates/sign-in-journey.test.ts` imports
 * as `../src/web.js`, so the type checker holds the template against the
 * app-side shape it reads. An app builds it with `createWebSession` from
 * `@yourfriendaaron/capability/web-session` over the options handed in, on
 * the Hono app `mountRest` of `@yourfriendaaron/capability/rest` mounts, whose
 * error answer, `problemResponse`, gives an API request with no live session
 * its `401` problem+json `invalid_token` (`JWT-07`).
 * Vitest collects no file here; the journey over the real kit is held by
 * `packages/capability/test/sign-in-journey.test.ts`.
 */

import type { KernelVerifier } from "@yourfriendaaron/capability/jwt";
import type { SignInJourneyApp, SignInJourneyDeps } from "@yourfriendaaron/capability/testing";

export interface WebOptions extends SignInJourneyDeps {
  /** The app's origin; the callback is `<origin>/auth/callback`. */
  origin: string;
  kernel: { dialUrl: string; clientId: string; clientSecret: string; resource: string };
  /** The kernel verifier: the function handed `session.authenticate` returns `verifier.verify(token, "fresh")`. */
  verifier: KernelVerifier;
  /** The build directory the page hands `renderShellHtml`; the app defaults it to `uiDistDir(<the app's directory URL>)`. */
  distDir?: URL;
}

/** The app's Hono app, the kit on every route, as its composition root builds it. */
export function buildWeb(options: WebOptions): SignInJourneyApp {
  return {
    fetch: () => new Response(`no web composition at ${options.origin}`, { status: 503 }),
  };
}

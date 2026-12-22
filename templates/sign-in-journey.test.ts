/**
 * TEMPLATE — `IDN-09` 9b, the check `sign-in-journey`. The app's browser
 * session, `createWebSession` of `@yourfriendaaron/capability/web-session`,
 * passes the sign-in journey's eleven cases: start, return path, callback,
 * forged and stale callbacks, refresh on page and asset loads, one refresh
 * for concurrent requests, a kernel outage, an ended grant, no secret in a
 * log line or body, and sign-out. Copy to `apps/<app>/test/sign-in-journey.test.ts`
 * and change only the imports and the three constants below.
 *
 * The composition root exports a builder that mounts the kit over the
 * journey's `fetch`, `now`, `logger` and `tokenDeadlineMs`, so the journey
 * sees every kernel call and moves the app's clock, on the app `mountRest`
 * mounts, so the journey reads the REST surface's own error answer: an API
 * request with no live session gets `401` problem+json `invalid_token`
 * (`JWT-07`), and a hand-written `onError` that answers otherwise fails cases
 * 9 and 11. The builder takes the kernel verifier, `verifier: KernelVerifier`,
 * and the function it hands `session.authenticate` returns
 * `verifier.verify(token, "fresh", …)`, so the rule
 * `no-identity-sdk-outside-kernel` can show the session verifies on each
 * call (`JWT-06`). The fake kernel and its verifier stand in here; the
 * first acceptance runs the same journey against the local kernel
 * (`contracts/guides/new-app-runsheet.md` "First acceptance").
 *
 * The builder takes the build directory its page hands `renderShellHtml`,
 * `distDir`; `fixtureUiBuild()` stands in for the UI build, so the journey
 * passes in a run that has not built the UI.
 */
import { it } from "vitest";
import { expectSignInJourney, fakeKernelOAuth, fixtureUiBuild } from "@yourfriendaaron/capability/testing";
// FILL IN: the module that builds the app's web composition over the options below.
import { buildWeb } from "../src/web.js";

// FILL IN: the app name createWebSession is given, its origin, and an API path whose route calls authenticate.
const APP = "example";
const ORIGIN = "https://example.test";
const API = "/v1/me";

it("passes the sign-in journey (IDN-09b)", async () => {
  const kernel = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
  // Throws listing every failed case; the check sign-in-journey requires this call, awaited and never skipped.
  await expectSignInJourney({
    app: APP,
    origin: ORIGIN,
    api: API,
    kernel: { fetch: kernel.fetch, approve: (url) => kernel.approve(url) },
    create: (deps) =>
      buildWeb({
        ...deps,
        origin: ORIGIN,
        kernel: { dialUrl: kernel.dialUrl, clientId: kernel.clientId, clientSecret: kernel.clientSecret, resource: kernel.resource },
        verifier: kernel.verifier,
        distDir: fixtureUiBuild(),
      }),
  });
}, 120_000);

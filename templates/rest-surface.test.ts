/**
 * TEMPLATE — `API-20`, `ERR-14`. Every response of the app's mounted REST
 * surface names the running build (`AUD-06c`) and the app's compatibility
 * level (`CAP-14`), refusals included; a caller below the level is refused
 * `426 client_outdated` before authentication or the handler runs; a caller
 * with no level is served. Copy to `apps/<app>/test/rest-surface.test.ts` and
 * change only the imports and the one route below.
 *
 * `mountRest` requires `build: { stamp }`; the level comes from
 * `registry.compatLevel`, so the header and the snapshot cannot disagree.
 * `build.compat` is optional and, when passed, must equal that level.
 *
 * The composition root also exports the two counts the 426 test reads, one
 * wrapped around its `authenticate` and one around its invocation: a refusal
 * that reached either would move its count (`ERR-14`).
 */
import { describe, expect, it } from "vitest";
import {
  BUILD_HEADER,
  CLIENT_COMPAT_HEADER,
  COMPAT_HEADER,
  checkBuildHeaders,
} from "@yourfriendaaron/conformance";
// FILL IN: the module that exports the app's mounted REST surface, the build it runs and its counters.
import { app, build, counters } from "../src/server.js";

// FILL IN: one route of the app.
const ROUTE = "/v1/example";
const REQUEST: RequestInit = { method: "GET" };

describe("every REST response names the build and the level (API-20)", () => {
  it("a success", async () => {
    const answer = await app.request(ROUTE, REQUEST);
    expect(answer.status).toBeLessThan(400);
    const verdict = checkBuildHeaders({ answer, build });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(answer.headers.get(BUILD_HEADER)).toBe(build.stamp);
    expect(answer.headers.get(COMPAT_HEADER)).toBe(String(build.compat));
  });

  it("a refusal", async () => {
    // FILL IN: a request the app refuses, such as one with no credential.
    const answer = await app.request(ROUTE, { ...REQUEST, headers: { authorization: "Bearer invalid" } });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    const verdict = checkBuildHeaders({ answer, build });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("refuses an outdated caller with 426 client_outdated before authentication or the handler runs", async () => {
    const clientCompat = String(build.compat - 1);
    const before = { ...counters };
    const answer = await app.request(ROUTE, {
      ...REQUEST,
      // A credential the app refuses: reaching authentication at all would answer 401, not 426.
      headers: { [CLIENT_COMPAT_HEADER]: clientCompat, authorization: "Bearer invalid" },
    });
    expect(answer.status).toBe(426);
    // The edge answered before authentication or the handler, so neither counter moved (`ERR-14`).
    expect(counters).toEqual(before);
    const envelope = (await answer.json()) as unknown;
    const verdict = checkBuildHeaders({ answer, build, clientCompat, envelope });
    expect(verdict.ok, verdict.report).toBe(true);
  });
});

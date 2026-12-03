/**
 * `templates/rest-surface.test.ts` asserts over an adopter's mounted surface.
 * Its example module (`template-app/src/server.ts`) is the shape an adopter's
 * `src/server.js` exports: the same 426 call leaves the composition's
 * authentication and handler counters untouched, and a call at the level moves
 * both (`ERR-14`).
 */
import { describe, expect, it } from "vitest";
import { CLIENT_COMPAT_HEADER } from "../src/index.js";
import { app, build, counters } from "./template-app/src/server.js";

describe("the REST surface template over its example app", () => {
  it("refuses an outdated caller before authentication or the handler runs", async () => {
    const before = { ...counters };
    const answer = await app.request("/v1/example", {
      method: "GET",
      // A credential the example refuses: reaching authentication at all would answer 401.
      headers: { [CLIENT_COMPAT_HEADER]: String(build.compat - 1), authorization: "Bearer invalid" },
    });
    expect(answer.status).toBe(426);
    expect(counters).toEqual(before);
  });

  it("moves both counters when the same call is current", async () => {
    const before = { ...counters };
    const answer = await app.request("/v1/example", { method: "GET" });
    expect(answer.status).toBe(200);
    expect(counters).toEqual({ authenticated: before.authenticated + 1, handled: before.handled + 1 });
  });
});

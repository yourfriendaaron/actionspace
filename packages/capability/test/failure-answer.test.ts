/**
 * Every surface answers a failure through `failureAnswer` (`ERR-01`): the
 * envelope, its status, the retry hint every surface carries (`API-17`) and
 * the log line the surface owns (`OBS-05a`, `OBS-05b`).
 */
import { describe, expect, it } from "vitest";
import {
  Conflict,
  InvalidToken,
  NotFound,
  RateLimited,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  ServiceUnavailable,
  SpendCapReached,
} from "../src/errors.js";
import { failureAnswer, idempotencyKeyFrom } from "../src/surfaces/edge.js";
import { captureLogger } from "../src/testing.js";

const typeBaseUri = "https://acme.com/errors";

describe("failureAnswer, one table for every surface", () => {
  it.each<[string, unknown, { code: string; status: number; retry: number | undefined; logged: string | undefined; extensions?: Record<string, string> }]>([
    ["a rate limit", new RateLimited("Over the limit of 5/minute.", 42), { code: "rate_limited", status: 429, retry: 42, logged: undefined }],
    ["a reached spend cap", new SpendCapReached("The daily spend cap is reached.", 3600), { code: "spend_cap_reached", status: 429, retry: 3600, logged: undefined }],
    [
      "an unreadable control plane",
      new ServiceUnavailable(),
      { code: "service_unavailable", status: 503, retry: SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS, logged: "surface_error" },
    ],
    [
      "a key in flight, whoever throws it",
      new Conflict("idempotency_in_flight", "Another run is recording this fire time."),
      { code: "conflict", status: 409, retry: 1, logged: undefined, extensions: { reason: "idempotency_in_flight" } },
    ],
    ["a business conflict", new Conflict("version_mismatch", "The firm changed."), { code: "conflict", status: 409, retry: undefined, logged: undefined }],
    ["a plain error", new Error("pool failed"), { code: "internal_error", status: 500, retry: undefined, logged: "surface_error" }],
    ["a refused token", new InvalidToken(undefined, "expired"), { code: "invalid_token", status: 401, retry: undefined, logged: "auth_failed" }],
    ["an expected refusal", new NotFound("firm"), { code: "not_found", status: 404, retry: undefined, logged: undefined }],
  ])("%s", (_name, err, want) => {
    for (const surface of ["rest", "mcp", "cli"] as const) {
      const logger = captureLogger();
      const answer = failureAnswer(logger, { surface, err, correlation_id: "cor_1", typeBaseUri });
      expect(answer.status).toBe(want.status);
      expect(answer.retryAfter).toBe(want.retry);
      expect(answer.envelope).toMatchObject({ code: want.code, status: want.status, correlation_id: "cor_1" });
      expect(answer.envelope.extensions).toEqual(want.extensions);
      if (want.retry === undefined) expect(answer.envelope).not.toHaveProperty("retry_after_seconds");
      else expect(answer.envelope.retry_after_seconds).toBe(want.retry);
      expect(logger.lines.map((line) => [line.event, line.fields["surface"]])).toEqual(
        want.logged === undefined ? [] : [[want.logged, surface]],
      );
    }
  });

  it("keeps a 500's detail generic and its message out of the envelope (ERR-09)", () => {
    const answer = failureAnswer(captureLogger(), {
      surface: "rest",
      err: new Error("pool failed at 10.0.0.7"),
      correlation_id: "cor_1",
      typeBaseUri,
    });
    expect(JSON.stringify(answer.envelope)).not.toContain("10.0.0.7");
  });
});

describe("idempotencyKeyFrom (API-13)", () => {
  it.each<[unknown, string | undefined]>([
    [undefined, undefined],
    ["k-1", "k-1"],
    ["", ""],
    [true, ""],
    [7, ""],
  ])("%j reaches step 4a as %j", (value, want) => {
    expect(idempotencyKeyFrom(value)).toBe(want);
  });
});

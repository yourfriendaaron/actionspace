/**
 * `OBS-05b`: a sign-in refusal's `auth_failed` line carries a `detail` from
 * its reason's closed set, naming the check that refused. Each set is pinned
 * member for member, so a new check is added here on purpose; every detail is
 * a fixed code, and the line never carries the token, state or code.
 */
import { describe, expect, it } from "vitest";
import { AUTH_FAILURE_REASONS, InvalidToken, PLATFORM_EVENTS, SIGN_IN_REFUSAL_DETAILS, problemDetails } from "../src/index.js";
import type { SignInRefusalDetail } from "../src/index.js";
import { failureAnswer } from "../src/surfaces/edge.js";
import { captureLogger } from "../src/testing.js";

/** Each list is its source union, member for member: a missing or foreign member fails the type check. */
type Exactly<Union, List extends readonly Union[]> = [Union] extends [List[number]] ? List : never;

const CALLBACK: Exactly<SignInRefusalDetail<"callback_invalid">, readonly ["missing_params", "state_mismatch", "login_envelope_invalid", "provider_error"]> = [
  "missing_params",
  "state_mismatch",
  "login_envelope_invalid",
  "provider_error",
];
const EXCHANGE: Exactly<SignInRefusalDetail<"code_exchange_failed">, readonly ["unreachable", "non_ok", "unparseable"]> = ["unreachable", "non_ok", "unparseable"];
const SESSION: Exactly<SignInRefusalDetail<"session_invalid">, readonly ["session_envelope_invalid", "session_unknown"]> = [
  "session_envelope_invalid",
  "session_unknown",
];
const EXPIRED: Exactly<SignInRefusalDetail<"session_expired">, readonly ["idle_timeout", "absolute_timeout"]> = ["idle_timeout", "absolute_timeout"];
const REFRESH: Exactly<SignInRefusalDetail<"session_refresh_failed">, readonly ["refresh_ended", "refresh_unavailable"]> = ["refresh_ended", "refresh_unavailable"];

const FIXED_CODE = /^[a-z][a-z_]*$/;

describe("the sign-in refusal vocabulary (OBS-05b)", () => {
  it("pins each reason's closed set", () => {
    expect(SIGN_IN_REFUSAL_DETAILS).toEqual({
      callback_invalid: CALLBACK,
      code_exchange_failed: EXCHANGE,
      session_invalid: SESSION,
      session_expired: EXPIRED,
      session_refresh_failed: REFRESH,
    });
  });

  it("keys every set on an auth failure reason, and every detail is a fixed code", () => {
    for (const [reason, details] of Object.entries(SIGN_IN_REFUSAL_DETAILS)) {
      expect(AUTH_FAILURE_REASONS as readonly string[]).toContain(reason);
      for (const detail of details) expect(detail).toMatch(FIXED_CODE);
    }
  });

  it("catalogs detail on the auth_failed line", () => {
    expect(PLATFORM_EVENTS.auth_failed.fields).toContain("detail");
  });

  it("logs the reason and the check that refused, and the envelope says only invalid_token", () => {
    const logger = captureLogger();
    const refused = InvalidToken.signIn("callback_invalid", "state_mismatch");
    failureAnswer(logger, { surface: "rest", err: refused, correlation_id: "cor_sign_in", typeBaseUri: "https://acme.test/errors" });
    expect(logger.events("auth_failed").map((line) => [line.fields["reason"], line.fields["detail"]])).toEqual([["callback_invalid", "state_mismatch"]]);
    const problem = problemDetails({ err: refused, typeBaseUri: "https://acme.test/errors", correlation_id: "cor_sign_in" });
    expect(JSON.stringify(problem)).not.toContain("state_mismatch");
    expect(problem.code).toBe("invalid_token");
  });

  it("adds no detail to a refusal that is not a sign-in's", () => {
    const logger = captureLogger();
    failureAnswer(logger, { surface: "rest", err: new InvalidToken("The token could not be verified.", "expired"), correlation_id: "cor_token", typeBaseUri: "https://acme.test/errors" });
    expect(logger.events("auth_failed")[0]?.fields).not.toHaveProperty("detail");
  });
});

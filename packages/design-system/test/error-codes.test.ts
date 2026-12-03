/**
 * The `ERR-03` code map onto screen states. The code list is pinned to the
 * capability runtime's by `packages/conformance/test/error-codes.test.ts`.
 */

import { describe, expect, it } from "vitest";

import { errorCodes, screenStateForRefusal, stateByCode, stateForCode } from "../src/error-codes.js";
import { SCREEN_STATES } from "../src/states.js";

describe("the code map, ERR-03", () => {
  it("mirrors the contract's whole standard code set, in its order", () => {
    // `contracts/errors.md`'s order, so a diff reads as an edit to the contract.
    expect([...errorCodes]).toEqual([
      "bad_request",
      "invalid_token",
      "forbidden",
      "not_found",
      "method_not_allowed",
      "conflict",
      "gone",
      "superseded",
      "expired",
      "payload_too_large",
      "unsupported_media_type",
      "invalid_input",
      "locked",
      "client_outdated",
      "rate_limited",
      "spend_cap_reached",
      "internal_error",
      "bad_gateway_upstream",
      "service_unavailable",
      "gateway_timeout_upstream",
      "indeterminate",
    ]);
  });

  it("gives the four codes that have a state of their own their state", () => {
    expect(stateForCode("conflict")).toBe("conflict");
    expect(stateForCode("forbidden")).toBe("denied");
    expect(stateForCode("locked")).toBe("frozen");
    expect(stateForCode("rate_limited")).toBe("overLimit");
  });

  it("renders a reached spend cap as the generic error, not over the limit (CAP-18)", () => {
    expect(stateForCode("spend_cap_reached")).toBe("error");
  });

  it("shows no screen state for an outdated client, which reloads instead (ERR-14, DSN-18)", () => {
    expect(stateByCode.client_outdated).toBeNull();
    expect(stateForCode("client_outdated")).toBeNull();
  });

  it("renders every other code as the generic error", () => {
    const special = new Set(Object.keys(stateByCode));
    for (const code of errorCodes) {
      if (special.has(code)) continue;
      expect(stateForCode(code)).toBe("error");
    }
  });

  it("maps only codes the contract declares", () => {
    const declared = new Set<string>(errorCodes);
    for (const code of Object.keys(stateByCode)) {
      expect(declared.has(code)).toBe(true);
    }
  });

  it("selects only states this package renders, read from its own list", () => {
    for (const state of Object.values(stateByCode)) {
      if (state === null) continue;
      expect([...SCREEN_STATES]).toContain(state);
    }
  });
});

describe("a refusal as the screen's state, DSN-09", () => {
  const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

  it("gives a standard code its own state, carrying the code so the person reads its sentence", () => {
    expect(screenStateForRefusal({ code: "forbidden", correlation_id: CORRELATION_ID })).toEqual({ kind: "denied", code: "forbidden" });
    expect(screenStateForRefusal({ code: "locked", correlation_id: null })).toEqual({ kind: "frozen", code: "locked" });
    expect(screenStateForRefusal({ code: "internal_error", correlation_id: CORRELATION_ID })).toEqual({
      kind: "error",
      correlationId: CORRELATION_ID,
      code: "internal_error",
    });
  });

  it("waits the refusal's Retry-After seconds when over the limit, a minute where it names none", () => {
    expect(screenStateForRefusal({ code: "rate_limited", correlation_id: null, retry_after_seconds: 30 })).toEqual({
      kind: "overLimit",
      retryAfterSeconds: 30,
      code: "rate_limited",
    });
    expect(screenStateForRefusal({ code: "rate_limited", correlation_id: null })).toEqual({
      kind: "overLimit",
      retryAfterSeconds: 60,
      code: "rate_limited",
    });
  });

  it("shows an app's own code as the error state with its correlation id, never its detail", () => {
    const refusal = { code: "invoice_on_hold", detail: "On hold.", correlation_id: CORRELATION_ID };
    expect(screenStateForRefusal(refusal)).toEqual({ kind: "error", correlationId: CORRELATION_ID });
  });
});

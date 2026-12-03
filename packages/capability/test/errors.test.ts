/**
 * The one error shape. `contracts/errors.md`.
 */
import { describe, expect, it } from "vitest";
import {
  Conflict,
  DomainError,
  Forbidden,
  InvalidInput,
  NotFound,
  RateLimited,
  SpendCapReached,
  secondsToSpendWindowReset,
  STATUS_BY_CODE,
  problemDetails,
} from "../src/index.js";

const base = "https://acme.com/errors";

describe("the code set is the map", () => {
  it("covers every code ERR-03 names, with its status", () => {
    expect(STATUS_BY_CODE).toMatchObject({
      bad_request: 400,
      invalid_token: 401,
      forbidden: 403,
      not_found: 404,
      method_not_allowed: 405,
      conflict: 409,
      gone: 410,
      superseded: 410,
      expired: 410,
      payload_too_large: 413,
      unsupported_media_type: 415,
      invalid_input: 422,
      locked: 423,
      rate_limited: 429,
      spend_cap_reached: 429,
      internal_error: 500,
      bad_gateway_upstream: 502,
      service_unavailable: 503,
      gateway_timeout_upstream: 504,
      indeterminate: 504,
    });
  });

  it("refuses an app-specific code that passes no status (ERR-03)", () => {
    expect(() => new DomainError({ code: "crm.period_closed", detail: "x" })).toThrow(
      /not in the standard set and passed no status/,
    );
  });

  it("accepts an app-specific code that passes one", () => {
    const err = new DomainError({ code: "crm.period_closed", detail: "x", status: 409 });
    expect(err.status).toBe(409);
  });
});

describe("the envelope", () => {
  it("carries type, title, status, detail, code and correlation_id", () => {
    const env = problemDetails({
      err: new NotFound("firm", "frm_01"),
      correlation_id: "cor_01",
      typeBaseUri: base,
    });
    expect(env).toEqual({
      type: "https://acme.com/errors/not_found",
      title: "Not found",
      status: 404,
      detail: "No firm with id frm_01.",
      code: "not_found",
      correlation_id: "cor_01",
    });
  });

  it("includes every validation issue and no bare value (ERR-04)", () => {
    const env = problemDetails({
      err: new InvalidInput([
        { path: "firm.country", code: "invalid_enum", message: "Unsupported country code." },
        { path: "firm.name", code: "too_short", message: "Must be at least 1 character." },
      ]),
      correlation_id: "cor_01",
      typeBaseUri: base,
    });
    expect(env.status).toBe(422);
    expect(env.errors).toHaveLength(2);
  });

  it("never returns an unmapped error's message (ERR-09)", () => {
    const env = problemDetails({
      err: new Error("connection string postgres://user:hunter2@db/acme failed"),
      correlation_id: "cor_01",
      typeBaseUri: base,
    });
    expect(env.status).toBe(500);
    expect(env.code).toBe("internal_error");
    expect(JSON.stringify(env)).not.toContain("hunter2");
    expect(env.detail).toContain("correlation id");
  });

  it("tolerates a base uri with a trailing slash", () => {
    const env = problemDetails({
      err: new Conflict("firm_exists", "frm_01"),
      correlation_id: "c",
      typeBaseUri: "https://acme.com/errors/",
    });
    expect(env.type).toBe("https://acme.com/errors/conflict");
  });

  it("keeps the denial reason on the error for the audit row", () => {
    expect(new Forbidden("missing_scope").reason).toBe("missing_scope");
  });

  it("gives a reached spend cap its own code, title and retry hint (CAP-18)", () => {
    const err = new SpendCapReached("spent", 3600);
    expect(err.code).toBe("spend_cap_reached");
    expect(err.status).toBe(429);
    expect(err.retry_after_seconds).toBe(3600);
    expect(err).not.toBeInstanceOf(RateLimited);
    const env = problemDetails({ err, correlation_id: "cor_1", typeBaseUri: "https://acme.com/errors" });
    expect(env).toMatchObject({
      type: "https://acme.com/errors/spend_cap_reached",
      title: "Spend cap reached",
      status: 429,
      code: "spend_cap_reached",
      detail: "spent",
    });
  });

  it("counts the spend window's reset to the next UTC midnight (CAP-18)", () => {
    expect(secondsToSpendWindowReset(new Date("2026-05-08T18:54:00.123Z"))).toBe(18_360);
    expect(secondsToSpendWindowReset(new Date("2026-05-08T00:00:00.000Z"))).toBe(86_400);
    expect(secondsToSpendWindowReset(new Date("2026-05-08T23:59:59.999Z"))).toBe(1);
    expect(secondsToSpendWindowReset(new Date("2026-12-31T23:00:00.000Z"))).toBe(3_600);
  });
});

describe("ERR-13, extension members", () => {
  const blocked = () =>
    new DomainError({
      code: "desk.send_pending",
      status: 409,
      detail: "A send for this draft is already pending.",
      extensions: { pending_send_id: "pss_1" },
    });

  it("renders a domain error's extensions as one named member", () => {
    const env = problemDetails({ err: blocked(), correlation_id: "cor_1", typeBaseUri: base });
    expect(env.extensions).toEqual({ pending_send_id: "pss_1" });
    expect(env).not.toHaveProperty("pending_send_id");
  });

  it("withholds them on a 500 (ERR-09)", () => {
    const err = new DomainError({
      code: "desk.store_down",
      status: 500,
      detail: "x",
      extensions: { pending_send_id: "pss_1" },
    });
    const env = problemDetails({ err, correlation_id: "cor_1", typeBaseUri: base });
    expect(env).not.toHaveProperty("extensions");
  });

  it("omits the member when there are none", () => {
    const none = new DomainError({ code: "desk.x", status: 409, detail: "x" });
    const empty = new DomainError({ code: "desk.x", status: 409, detail: "x", extensions: {} });
    for (const err of [none, empty, new Error("plain")]) {
      expect(problemDetails({ err, correlation_id: "cor_1", typeBaseUri: base })).not.toHaveProperty(
        "extensions",
      );
    }
  });

  it.each([
    ["a name that is not snake_case", { pendingSendId: "pss_1" }, /snake_case/],
    ["a value that is not a string", { count: 3 as unknown as string }, /string/],
  ])("refuses %s at the throw site", (_name, extensions, refusal) => {
    expect(() => new DomainError({ code: "desk.x", status: 409, detail: "x", extensions })).toThrow(refusal);
  });

  it("keeps a copy, so a later change to the caller's object does not reach the envelope", () => {
    const source: Record<string, string> = { pending_send_id: "pss_1" };
    const err = new DomainError({ code: "desk.x", status: 409, detail: "x", extensions: source });
    source["pending_send_id"] = "pss_2";
    expect(problemDetails({ err, correlation_id: "cor_1", typeBaseUri: base }).extensions).toEqual({
      pending_send_id: "pss_1",
    });
  });
});


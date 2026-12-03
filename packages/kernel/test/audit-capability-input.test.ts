/**
 * `read_audit_log`'s query parameters reach SQL casts (`::timestamptz`,
 * `::bigint`): a value that only carries a length bound answers 500, so the
 * input schema itself must refuse it (the pipeline reports a parse failure
 * as `invalid_input`).
 */

import { Registry } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import { declareAuditCapabilities } from "../src/capabilities/audit/audit.js";

function readAuditLogInput() {
  const registry = new Registry();
  declareAuditCapabilities({}, registry);
  const cap = registry.all().find((c) => c.name === "read_audit_log");
  if (cap === undefined) throw new Error("read_audit_log was not declared");
  return cap.input;
}

describe("read_audit_log input", () => {
  const input = readAuditLogInput();

  it("refuses a cursor that is not a bounded sequence number", () => {
    expect(input.safeParse({ cursor: "abc" }).success).toBe(false);
    // 19 digits: beyond the precision of a safe integer in Number().
    expect(input.safeParse({ cursor: "1234567890123456789" }).success).toBe(false);
    expect(input.safeParse({ cursor: "9999999999999999" }).success).toBe(false);
    expect(input.safeParse({ cursor: "999999999999999" }).success).toBe(true);
    expect(input.safeParse({ cursor: "42" }).success).toBe(true);
  });

  it("refuses a timestamp bound that is not an ISO 8601 datetime", () => {
    expect(input.safeParse({ from_ts: "yesterday" }).success).toBe(false);
    expect(input.safeParse({ to_ts: "2026-13-01T00:00:00Z" }).success).toBe(false);
    expect(input.safeParse({ from_ts: "2026-09-15T10:00:00Z", to_ts: "2026-09-16T10:00:00Z" }).success).toBe(true);
  });
});

describe("read_audit_feed input", () => {
  const registry = new Registry();
  declareAuditCapabilities({}, registry);
  const cap = registry.all().find((c) => c.name === "read_audit_feed");
  if (cap === undefined) throw new Error("read_audit_feed was not declared");

  it("caps its cursors at 15 digits, as read_audit_log's", () => {
    expect(cap.input.safeParse({ cursor: "999999999999999999" }).success).toBe(false);
    expect(cap.input.safeParse({ since: "1234567890123456789" }).success).toBe(false);
    expect(cap.input.safeParse({ cursor: "999999999999999" }).success).toBe(true);
  });
});

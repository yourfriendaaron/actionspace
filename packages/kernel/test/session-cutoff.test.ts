/**
 * The per-person session cut-off compares in whole seconds, as a session's
 * `iat` is, and refuses an `iat` in the cut-off's own second.
 */
import { describe, expect, it } from "vitest";
import { sessionEndedFor } from "../src/identity/session-cutoff.js";

const CUT = new Date("2026-11-10T12:00:00.400Z");

describe("sessionEndedFor", () => {
  it("never ends a session for a person with no cut-off", () => {
    expect(sessionEndedFor({}, new Date(0))).toBe(false);
  });

  it("ends a session issued before the cut-off or in its second, and keeps one issued in a later second", () => {
    expect(sessionEndedFor({ sessionsEndedAt: CUT }, new Date("2026-11-10T11:59:59.999Z"))).toBe(true);
    expect(sessionEndedFor({ sessionsEndedAt: CUT }, new Date("2026-11-10T12:00:00.000Z"))).toBe(true);
    expect(sessionEndedFor({ sessionsEndedAt: CUT }, new Date("2026-11-10T12:00:00.999Z"))).toBe(true);
    expect(sessionEndedFor({ sessionsEndedAt: CUT }, new Date("2026-11-10T12:00:01.000Z"))).toBe(false);
  });
});

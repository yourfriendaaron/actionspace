/**
 * The re-attest date fails once passed and has a ceiling, so `9999-12-31`
 * cannot retire the control. Every test pins `today` so verdicts are date-independent.
 */

import { describe, expect, it } from "vitest";
import { expectCites } from "./corpus.js";
import { DEFAULT_HORIZON_DAYS, OptOutSchema, checkAttestations } from "../src/index.js";

const TODAY = "2026-09-06";

/** One serialized capability carrying an opt-out in the named field. */
function withOptOut(field: string, optOut: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "list_rooms",
    required_scope: "crm:room.list",
    side_effects: ["read", "external"],
    surfaces: ["rest"],
    data_class: "internal",
    [field]: optOut,
  };
}

const REASON = "fan-out is bounded by the queue depth";

describe("the gate step reads the date", () => {
  it("passes an opt-out attested into the future", () => {
    const verdict = checkAttestations(
      [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2026-12-01" })],
      { today: TODAY },
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.report).toContain("2026-09-06");
  });

  it("fails once the date has passed, and names the reason it is re-reading", () => {
    const verdict = checkAttestations(
      [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2026-09-05" })],
      { today: TODAY },
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.kind).toBe("expired");
    expect(verdict.report).toContain(REASON);
  });

  it("passes on the day itself, and fails the day after", () => {
    const on = checkAttestations(
      [withOptOut("visibility", { none: true, reason: REASON, reattest_by: TODAY })],
      { today: TODAY },
    );
    const after = checkAttestations(
      [withOptOut("visibility", { none: true, reason: REASON, reattest_by: TODAY })],
      { today: "2026-09-07" },
    );
    expect(on.ok).toBe(true);
    expect(after.ok).toBe(false);
  });

  it("fails an opt-out that carries no date at all", () => {
    const verdict = checkAttestations([withOptOut("rate_limit", { none: true, reason: REASON })], {
      today: TODAY,
    });
    expect(verdict.findings[0]?.kind).toBe("missing");
  });

  it("fails a date that is not a calendar date", () => {
    const verdict = checkAttestations(
      [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2026-02-31" })],
      { today: TODAY },
    );
    expect(verdict.findings[0]?.kind).toBe("malformed");
  });

  it("fails a date beyond the horizon, which is the retirement move", () => {
    const verdict = checkAttestations(
      [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "9999-12-31" })],
      { today: TODAY },
    );
    expect(verdict.findings[0]?.kind).toBe("beyond_horizon");
    expect(verdict.report).toContain(String(DEFAULT_HORIZON_DAYS));
  });

  it("takes the horizon as a parameter, because no contract names one", () => {
    const optOut = [
      withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2027-06-01" }),
    ];
    expect(checkAttestations(optOut, { today: TODAY }).ok).toBe(true);
    expect(checkAttestations(optOut, { today: TODAY, horizonDays: 90 }).ok).toBe(false);
  });
});

describe("the gate step reads both fields and nothing else", () => {
  it("checks a visibility opt-out the same way as a rate-limit one", () => {
    const verdict = checkAttestations(
      [withOptOut("visibility", { none: true, reason: REASON, reattest_by: "2020-01-01" })],
      { today: TODAY },
    );
    expect(verdict.findings[0]?.field).toBe("visibility");
  });

  it("says nothing about a declared limit or a declared visibility", () => {
    const declared = [
      {
        name: "create_firm",
        rate_limit: { per_principal: "30/minute" },
        visibility: { resource: "deal_room", relation: ["owner"], id: "deal_room_id" },
      },
    ];
    expect(checkAttestations(declared, { today: TODAY }).ok).toBe(true);
  });

  it("reads JSON text as readily as a parsed snapshot", () => {
    const text = JSON.stringify([
      withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2020-01-01" }),
    ]);
    expect(checkAttestations(text, { today: TODAY }).ok).toBe(false);
  });

  it("treats an unreadable snapshot as a finding and never as an empty one", () => {
    expect(checkAttestations("{oops", { today: TODAY }).ok).toBe(false);
    expect(checkAttestations(42, { today: TODAY }).ok).toBe(false);
    // `Registry.serialize()` emits a list, so an empty name-keyed object is no snapshot.
    expect(checkAttestations({}, { today: TODAY }).ok).toBe(false);
  });

  it("refuses a snapshot wrapped in an object, rather than reading it as empty", () => {
    const wrapped = JSON.stringify({
      capabilities: [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2020-01-01" })],
    });
    const verdict = checkAttestations(wrapped, { today: TODAY });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.message).toContain("not a serialized registry");
  });

  it("refuses a snapshot holding a non-object entry, rather than reading a smaller registry", () => {
    for (const snapshot of [
      [withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2020-01-01" }), "not a capability"],
      { list_rooms: withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2020-01-01" }), other: 3 },
    ]) {
      const verdict = checkAttestations(snapshot, { today: TODAY });
      expect(verdict.ok).toBe(false);
      expect(verdict.findings[0]?.message).toContain("not a serialized registry");
    }
  });

  it("reads a name-keyed registry as readily as a list", () => {
    const entry = withOptOut("rate_limit", { none: true, reason: REASON, reattest_by: "2020-01-01" });
    expect(checkAttestations({ list_rooms: entry }, { today: TODAY }).findings).toEqual(
      checkAttestations([entry], { today: TODAY }).findings,
    );
  });

  it("refuses a today it cannot read, rather than defaulting to the clock", () => {
    // A silent fallback would make every expiry check pass or fail by accident.
    expect(() => checkAttestations([], { today: "yesterday" })).toThrow(/calendar date/);
  });
});

describe("the opt-out shape", () => {
  it("accepts the field the enforcement guide's deferral describes", () => {
    const parsed = OptOutSchema.safeParse({
      none: true,
      reason: REASON,
      reattest_by: "2027-03-01",
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses an empty reason and a missing date", () => {
    expect(OptOutSchema.safeParse({ none: true, reason: "", reattest_by: "2027-03-01" }).success)
      .toBe(false);
    expect(OptOutSchema.safeParse({ none: true, reason: REASON }).success).toBe(false);
  });
});

describe("each finding cites its rule", () => {
  it("names CAP-17 for rate_limit and CAP-19 for visibility", () => {
    for (const [field, id] of [["rate_limit", "CAP-17"], ["visibility", "CAP-19"]] as const) {
      for (const reattest_by of [undefined, "nope", "2026-01-01", "2090-01-01"]) {
        const verdict = checkAttestations([withOptOut(field, { none: true, reason: REASON, reattest_by })], { today: TODAY });
        expect(verdict.ok).toBe(false);
        expect(verdict.findings[0]?.message).toContain(id);
        expectCites(verdict.findings[0]?.message ?? "", `${field} ${reattest_by}`);
      }
    }
  });
});

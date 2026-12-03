/**
 * The sensitivity ladder's ORDER. `define()` (`CAP-09`), pipeline auditing
 * (`AUD-04`) and redaction all read positions in `DATA_CLASS_ORDER`, so a
 * reorder silently moves every audit threshold.
 */
import { describe, expect, it } from "vitest";
import { AUDIT_THRESHOLD, DATA_CLASS_ORDER, atLeast, isDataClass, isSensitive } from "../src/index.js";

describe("DATA_CLASS_ORDER (CAP-16)", () => {
  it("is the contract's four rungs, lowest first", () => {
    // Exact and ordered: consumers read positions, not membership.
    expect([...DATA_CLASS_ORDER]).toEqual(["public", "internal", "confidential", "restricted"]);
  });

  it("names the audit threshold as confidential", () => {
    // `AUD-04`'s floor, stated once.
    expect(AUDIT_THRESHOLD).toBe("confidential");
  });
});

describe("atLeast", () => {
  it("is true at the floor itself", () => {
    // The boundary: `>` for `>=` would lose only this case.
    for (const cls of DATA_CLASS_ORDER) {
      expect(atLeast(cls, cls), cls).toBe(true);
    }
  });

  it("is true above the floor and false below it", () => {
    expect(atLeast("restricted", "confidential")).toBe(true);
    expect(atLeast("confidential", "internal")).toBe(true);
    expect(atLeast("internal", "public")).toBe(true);

    expect(atLeast("public", "internal")).toBe(false);
    expect(atLeast("internal", "confidential")).toBe(false);
    expect(atLeast("confidential", "restricted")).toBe(false);
  });

  it("orders every pair by its position in the ladder", () => {
    // The whole matrix catches a transposition anywhere.
    DATA_CLASS_ORDER.forEach((cls, i) => {
      DATA_CLASS_ORDER.forEach((floor, j) => {
        expect(atLeast(cls, floor), `${cls} vs ${floor}`).toBe(i >= j);
      });
    });
  });
});

describe("isSensitive (AUD-04)", () => {
  it("is the top two rungs and only those", () => {
    expect(isSensitive("public")).toBe(false);
    expect(isSensitive("internal")).toBe(false);
    expect(isSensitive("confidential")).toBe(true);
    expect(isSensitive("restricted")).toBe(true);
  });

  it("agrees with the threshold it is derived from", () => {
    // Derived, so function and expectation cannot agree on a wrong threshold.
    for (const cls of DATA_CLASS_ORDER) {
      expect(isSensitive(cls), cls).toBe(atLeast(cls, AUDIT_THRESHOLD));
    }
  });
});

describe("isDataClass", () => {
  it("accepts every rung and nothing else", () => {
    for (const cls of DATA_CLASS_ORDER) expect(isDataClass(cls), cls).toBe(true);
    for (const other of ["", "Public", "secret", "PUBLIC"]) {
      expect(isDataClass(other), other).toBe(false);
    }
  });

  it("refuses a non-string, which is what an adopter's own JSON hands it", () => {
    for (const other of [undefined, null, 0, 2, {}, ["public"]]) {
      expect(isDataClass(other), String(other)).toBe(false);
    }
  });
});

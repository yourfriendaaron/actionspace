/**
 * The numeric-cap comparison the lab's and the repairs app's mandate policies
 * share: a smaller cap is narrower, caps moving apart are incomparable, and a
 * cap that is not a safe integer compares with nothing.
 */
import { describe, expect, it } from "vitest";
import { labPolicies } from "../src/capabilities/lab/policies.js";
import { createLabStore } from "../src/capabilities/lab/store.js";
import { createRepairsStore, repairsPolicies } from "../src/capabilities/repairs/repairs.js";

const repairs = repairsPolicies(createRepairsStore()).book_contractor.compare;
const lab = labPolicies(createLabStore(), () => new Date("2026-11-03T09:00:00.000Z")).reserve_gpu_allocation.compare;

const cases = [
  [{ a: 5, b: 5 }, { a: 5, b: 5 }, "equal"],
  [{ a: 5, b: 5 }, { a: 4, b: 5 }, "narrower"],
  [{ a: 5, b: 5 }, { a: 6, b: 5 }, "wider"],
  [{ a: 5, b: 5 }, { a: 4, b: 6 }, "incomparable"],
  [{ a: 5, b: 5 }, { a: 5.5, b: 5 }, "incomparable"],
  [{ a: 5, b: 5 }, { a: "5", b: 5 }, "incomparable"],
  [{ a: 5, b: 5 }, { b: 5 }, "incomparable"],
] as const;

describe("compareCaps", () => {
  it.each(cases)("orders %j to %j as %s in the lab and the repairs app", (old, next, expected) => {
    const rename = (bounds: Readonly<Record<string, unknown>>, keys: readonly [string, string]) =>
      Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key === "a" ? keys[0] : keys[1], value]));
    expect(repairs(rename(old, ["max_amount_minor", "max_open_per_contact"]), rename(next, ["max_amount_minor", "max_open_per_contact"]))).toBe(expected);
    expect(lab(rename(old, ["max_rate_micro_per_day", "max_days"]), rename(next, ["max_rate_micro_per_day", "max_days"]))).toBe(expected);
  });
});

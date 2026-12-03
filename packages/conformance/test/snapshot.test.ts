import { describe, expect, it } from "vitest";
import { compareSnapshot, stableStringify } from "../src/index.js";

describe("the registry snapshot helper", () => {
  it("sorts keys at every level, so an unrelated change produces no diff", () => {
    const a = stableStringify({ b: 1, a: { d: 2, c: [{ f: 3, e: 4 }] } });
    const b = stableStringify({ a: { c: [{ e: 4, f: 3 }], d: 2 }, b: 1 });
    expect(a).toBe(b);
  });

  it("reports the first differing line rather than dumping both files", () => {
    const committed = stableStringify([{ name: "create_firm", required_scope: "crm:firm.create" }]);
    const widened = [{ name: "create_firm", required_scope: "crm:write" }];
    const diff = compareSnapshot(widened, committed);
    expect(diff.matches).toBe(false);
    expect(diff.message).toContain("crm:firm.create");
    expect(diff.message).toContain("crm:write");
  });

  it("passes when the snapshot is current", () => {
    const value = [{ name: "create_firm" }];
    expect(compareSnapshot(value, stableStringify(value)).matches).toBe(true);
  });
});

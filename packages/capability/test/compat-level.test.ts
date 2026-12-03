/**
 * `CAP-14`. The app declares its compatibility level once, and the committed
 * registry snapshot records it on every row, so a breaking capability change
 * (`API-15a`) has a number to raise.
 */
import { describe, expect, it } from "vitest";
import { Registry } from "../src/index.js";
import { descriptor } from "./helpers.js";

describe("the registry's compatibility level", () => {
  it("defaults to 1 and records it on every serialized capability", () => {
    const registry = new Registry();
    registry.define(descriptor({ name: "create_firm" }));
    registry.define(descriptor({ name: "create_firm_2", rest: { method: "POST", path: "/v1/firms-2", success: 201 } }));
    expect(registry.compatLevel).toBe(1);
    expect(registry.serialize().map((row) => row.compat_level)).toEqual([1, 1]);
  });

  it("records the level the app set, and its getter answers with it", () => {
    const registry = new Registry();
    registry.define(descriptor());
    registry.setCompatLevel(4);
    expect(registry.compatLevel).toBe(4);
    expect(registry.serialize().map((row) => row.compat_level)).toEqual([4]);
  });

  it("refuses a level that is not a positive integer", () => {
    const registry = new Registry();
    for (const level of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => registry.setCompatLevel(level), String(level)).toThrow(/positive integer/);
    }
    expect(registry.compatLevel).toBe(1);
  });

  it("refuses a second, different level: the app sets it once at composition", () => {
    const registry = new Registry();
    registry.setCompatLevel(2);
    expect(() => registry.setCompatLevel(3)).toThrow(/already 2/);
    registry.setCompatLevel(2);
    expect(registry.compatLevel).toBe(2);
  });
});

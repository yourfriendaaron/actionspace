/**
 * The one canonical serializer and SHA-256 digest (`API-13`, `AUD-16`):
 * `sha256Hex` matches Node's builtin over UTF-8, and `canonicalize` is public.
 * Mode asymmetry and the repeated-reference refusal in both modes are tested
 * in `audit-digest.test.ts`.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalize, sha256Hex } from "../src/index.js";
import { InternalError } from "../src/index.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("sha256Hex", () => {
  it("is lowercase-hex SHA-256 over the UTF-8 bytes", async () => {
    for (const text of ["", "a", "Northwind Capital", "héllo — ✓"]) {
      expect(await sha256Hex(text)).toBe(sha256(text));
    }
  });
});

describe("canonicalize", () => {
  it("is key-order independent for objects, at every level", () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe(canonicalize({ a: 2, b: 1 }));
    expect(canonicalize({ o: { b: [1, 2], a: "x" } })).toBe(
      canonicalize({ o: { a: "x", b: [1, 2] } }),
    );
  });

  it("keeps array order significant", () => {
    expect(canonicalize([1, 2])).not.toBe(canonicalize([2, 1]));
  });

  it("throws an InternalError, not a bare Error, for a repeated reference", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrow(InternalError);
  });
});

/**
 * Strict mode is RFC 8785 (JCS) for every JSON value: the RFC's own samples,
 * byte for byte, over the parsed text (sections 3.2.2 and 3.2.3, Appendix B).
 * A mandate's grant and a target's snapshot are hashed over these bytes.
 */
describe("canonicalize in strict mode is RFC 8785", () => {
  // The RFC's texts carry JSON escapes; `~` stands for one backslash, so the escapes stay escapes in this file.
  const json = (text: string): string => text.replaceAll("~", String.fromCharCode(92));

  it("serializes primitives and sorts properties as sections 3.2.2 and 3.2.3 show", () => {
    const parsed: unknown = JSON.parse(
      json(`{"numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001], "string": "~u20ac$~u000F~u000aA'~u0042~u0022~u005c~~~"~/", "literals": [null, true, false]}`),
    );
    const euro = String.fromCharCode(0x20ac);
    expect(canonicalize(parsed, { strict: true })).toBe(
      json(`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"${euro}$~u000f~nA'B~"~~~~~"/"}`),
    );
  });

  it("sorts property names by UTF-16 code unit (section 3.2.3's test data)", () => {
    const parsed = JSON.parse(
      json(
        `{"~u20ac": "Euro Sign", "~r": "Carriage Return", "~ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One", "~ud83d~ude00": "Emoji: Grinning Face", "~u0080": "Control", "~u00f6": "Latin Small Letter O With Diaeresis"}`,
      ),
    ) as Record<string, string>;
    // Read from the canonical text: parsing it again would put the integer-like key first.
    const text = canonicalize(parsed, { strict: true });
    expect(Object.values(parsed).every((value) => text.includes(`"${value}"`))).toBe(true);
    expect(Object.values(parsed).sort((a, b) => text.indexOf(`"${a}"`) - text.indexOf(`"${b}"`))).toEqual([
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });

  it("serializes Appendix B's IEEE 754 samples as the RFC lists them", () => {
    const samples: [string, string][] = [
      ["0000000000000000", "0"],
      ["8000000000000000", "0"],
      ["0000000000000001", "5e-324"],
      ["8000000000000001", "-5e-324"],
      ["7fefffffffffffff", "1.7976931348623157e+308"],
      ["ffefffffffffffff", "-1.7976931348623157e+308"],
      ["4340000000000000", "9007199254740992"],
      ["c340000000000000", "-9007199254740992"],
      ["4430000000000000", "295147905179352830000"],
      ["44b52d02c7e14af5", "9.999999999999997e+22"],
      ["44b52d02c7e14af6", "1e+23"],
      ["44b52d02c7e14af7", "1.0000000000000001e+23"],
      ["444b1ae4d6e2ef4e", "999999999999999700000"],
      ["444b1ae4d6e2ef4f", "999999999999999900000"],
      ["444b1ae4d6e2ef50", "1e+21"],
      ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
      ["3eb0c6f7a0b5ed8d", "0.000001"],
      ["41b3de4355555553", "333333333.3333332"],
      ["41b3de4355555554", "333333333.33333325"],
      ["41b3de4355555555", "333333333.3333333"],
      ["41b3de4355555556", "333333333.3333334"],
      ["41b3de4355555557", "333333333.33333343"],
      ["becbf647612f3696", "-0.0000033333333333333333"],
      ["43143ff3c1cb0959", "1424953923781206.2"],
    ];
    for (const [ieee, expected] of samples) {
      expect(canonicalize([Buffer.from(ieee, "hex").readDoubleBE(0)], { strict: true })).toBe(`[${expected}]`);
    }
  });

  it("refuses NaN and Infinity, which JSON cannot carry (Appendix B note 3)", () => {
    for (const ieee of ["7fffffffffffffff", "7ff0000000000000"]) {
      expect(() => canonicalize([Buffer.from(ieee, "hex").readDoubleBE(0)], { strict: true })).toThrow();
    }
  });
});

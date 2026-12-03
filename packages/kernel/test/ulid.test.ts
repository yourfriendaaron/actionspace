/** `src/id/ulid.ts`: canonical form, timestamp round-trip, prefixes, refusal of malformed ids. */

import { describe, expect, it } from "vitest";
import { ID_PREFIXES, InvalidUlidError, isPrefixedId, isUlid, prefixedId, ulid, ulidTime } from "../src/id/ulid.js";

const T0 = 1_758_000_000_000;

describe("ulid", () => {
  it("is 26 canonical characters with the timestamp in the top ten", () => {
    const id = ulid(T0);
    expect(id).toHaveLength(26);
    expect(isUlid(id)).toBe(true);
    expect(ulidTime(id)).toBe(T0);
    // A fixed vector pins the canonical encoding, which round-trip alone would not.
    expect(id.slice(0, 10)).toBe("01K58FEB00");
  });

  it("encodes the two ends of the 48-bit range", () => {
    expect(ulid(0).slice(0, 10)).toBe("0000000000");
    expect(ulid(281_474_976_710_655).slice(0, 10)).toBe("7ZZZZZZZZZ");
    expect(ulidTime(ulid(281_474_976_710_655))).toBe(281_474_976_710_655);
  });

  it("never uses the characters Crockford excludes", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(ulid(T0 + i)).not.toMatch(/[ILOU]/);
    }
  });

  it("sorts lexicographically in timestamp order", () => {
    const early = ulid(T0);
    const late = ulid(T0 + 1);
    expect(early < late).toBe(true);
  });

  it("sorts by timestamp across a millisecond boundary, not by randomness", () => {
    const ids = [ulid(T0), ulid(T0 + 1), ulid(T0 + 2)];
    expect([...ids].sort()).toEqual(ids);
  });

  it("is not deterministic: two ids in one millisecond differ", () => {
    const seen = new Set(Array.from({ length: 500 }, () => ulid(T0)));
    expect(seen.size).toBe(500);
  });

  it("refuses a timestamp outside the 48-bit millisecond range", () => {
    expect(() => ulid(-1)).toThrow(InvalidUlidError);
    expect(() => ulid(2 ** 48)).toThrow(/48-bit/);
    expect(() => ulid(1.5)).toThrow(InvalidUlidError);
  });

  it("refuses a first character above '7', which the 48-bit range cannot produce", () => {
    expect(isUlid(`8${ulid(T0).slice(1)}`)).toBe(false);
  });

  it("is not lenient about Crockford's look-alikes", () => {
    const id = ulid(T0);
    expect(isUlid(`${id.slice(0, 25)}I`)).toBe(false);
    expect(isUlid(`${id.slice(0, 25)}l`)).toBe(false);
    expect(isUlid(`${id.slice(0, 25)}O`)).toBe(false);
  });

  it("refuses the wrong length and non-strings", () => {
    expect(isUlid(ulid(T0).slice(0, 25))).toBe(false);
    expect(isUlid(`${ulid(T0)}0`)).toBe(false);
    expect(isUlid(undefined)).toBe(false);
    expect(isUlid(42)).toBe(false);
  });
});

describe("prefixedId", () => {
  it("mints each of the four prefixes the runsheet fixes", () => {
    for (const prefix of ID_PREFIXES) {
      const id = prefixedId(prefix, T0);
      expect(id.startsWith(`${prefix}_`)).toBe(true);
      expect(isPrefixedId(id, prefix)).toBe(true);
    }
  });

  it("does not accept one prefix's id as another's", () => {
    const subject = prefixedId("usr", T0);
    expect(isPrefixedId(subject, "svc")).toBe(false);
    expect(isPrefixedId(subject, "usr")).toBe(true);
  });

  it("refuses a valid ULID with no prefix, and a prefixed non-ULID", () => {
    expect(isPrefixedId(ulid(T0), "usr")).toBe(false);
    expect(isPrefixedId("usr_not-a-ulid", "usr")).toBe(false);
  });

  it("refuses an unknown prefix at mint time rather than minting an untyped id", () => {
    // @ts-expect-error the prefix union is the point: an unknown one is a compile error.
    expect(() => prefixedId("grn", T0)).toThrow(InvalidUlidError);
  });

  it("carries the timestamp through the prefix", () => {
    expect(ulidTime(prefixedId("tok", T0).slice(4))).toBe(T0);
  });
});

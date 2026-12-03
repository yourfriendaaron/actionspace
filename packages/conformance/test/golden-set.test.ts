/**
 * The golden-set runner over a fixture search: a set that passes, one below
 * the recall threshold, one that misses exact-key-first, and the sets it
 * refuses because they could not mean anything. The example's own set runs
 * on the real database in
 * `packages/capability/test/live/cross-domain-briefing.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { GOLDEN_MIN_CASES, GOLDEN_RECALL_AT_TEN, GOLDEN_RECALL_FLOOR, runGoldenSet } from "../src/golden-set.js";
import type { GoldenCase } from "../src/golden-set.js";

const analyst = { as: "analyst" } as const;

/** Nineteen cases, each expecting one firm by its name; the first also expects it before the person who names it. */
const NAMES = [
  "Arden", "Birch", "Calder", "Dunmore", "Ember", "Fallow", "Garnet", "Hollis", "Ibsen", "Juniper",
  "Kestrel", "Larch", "Marlow", "Nettle", "Orrin", "Pike", "Quarry", "Rowan", "Sorrel",
];
const BY_NAME: GoldenCase[] = NAMES.map((name, index) => ({
  name: `a firm by name: ${name}`,
  caller: analyst,
  text: name,
  expected: [`${name} Capital`],
  ...(index === 0 ? { first: [`${name} Capital`] } : {}),
}));
const BY_KEY: GoldenCase = {
  name: "a firm's email domain beside another firm's name",
  caller: analyst,
  text: "Birch",
  shared_keys: [{ key_kind: "email_domain", value: "arden.example" }],
  expected: ["Arden Capital", "Birch Capital"],
  first: ["Arden Capital"],
};
/** Twenty cases: the fewest a set holds. */
const SET: GoldenCase[] = [...BY_NAME, BY_KEY];

/** A search that finds a firm by its name, then the person who names it, and puts a shared-key match first. */
const search = (query: GoldenCase): string[] => [
  ...(query.shared_keys ?? []).map((key) => `${(key.value[0] ?? "").toUpperCase()}${key.value.slice(1, key.value.indexOf("."))} Capital`),
  ...((query.text ?? "") === "" ? [] : [`${query.text ?? ""} Capital`, `${query.text ?? ""} Vale`]),
];

describe("runGoldenSet", () => {
  it("passes a set whose every expected record is in the first ten and whose named records are first", async () => {
    const verdict = await runGoldenSet({ cases: SET, search });
    expect(verdict.report).toBe(
      [
        "golden set: passed (20 cases)",
        "  recall at ten       1.000 over 20 cases, threshold 0.900: ok",
        "  exact-key-first     1 of 1 cases naming a shared key: ok",
        "  expected first      1 of 1 other cases naming a first record: ok",
        "  can fail on order   2 of 2 cases naming a first record returned a competitor",
        "  not to be returned  0 returned: ok",
      ].join("\n"),
    );
    expect(verdict).toMatchObject({ ok: true, recall_at_ten: 1, threshold: GOLDEN_RECALL_AT_TEN, exact_key_first: { held: 1, of: 1 }, contested: { cases: 2, of: 2 } });
  });

  it("fails a set below 0.90 recall at ten, and its report names each miss with what came back", async () => {
    // A ranking that has lost three of the twenty: recall at ten is 0.85.
    const lossy = (query: GoldenCase): string[] => (["Ember", "Hollis", "Pike"].includes(query.text ?? "") ? ["Juniper Capital"] : search(query));
    const verdict = await runGoldenSet({ cases: SET, search: lossy });
    expect(verdict.ok).toBe(false);
    expect(verdict.recall_at_ten).toBeCloseTo(0.85);
    expect(verdict.report).toBe(
      [
        "golden set: FAILED (20 cases)",
        "  recall at ten       0.850 over 20 cases, threshold 0.900: FAILED",
        "  exact-key-first     1 of 1 cases naming a shared key: ok",
        "  expected first      1 of 1 other cases naming a first record: ok",
        "  can fail on order   2 of 2 cases naming a first record returned a competitor",
        "  not to be returned  0 returned: ok",
        '  - a firm by name: Ember [text "Ember", as analyst]',
        "      missing from the first ten: Ember Capital",
        "      returned: Juniper Capital",
        '  - a firm by name: Hollis [text "Hollis", as analyst]',
        "      missing from the first ten: Hollis Capital",
        "      returned: Juniper Capital",
        '  - a firm by name: Pike [text "Pike", as analyst]',
        "      missing from the first ten: Pike Capital",
        "      returned: Juniper Capital",
      ].join("\n"),
    );
  });

  it("holds 0.90 exactly, and reads no record past the tenth", async () => {
    const two = (query: GoldenCase): string[] => (["Ember", "Pike"].includes(query.text ?? "") ? [] : search(query));
    const held = await runGoldenSet({ cases: SET, search: two });
    expect(held.recall_at_ten).toBeCloseTo(0.9);
    expect(held.ok).toBe(true);
    const eleventh = (query: GoldenCase): string[] => [...NAMES.slice(0, 10).map((name) => `${name} Holdings`), ...search(query)];
    const verdict = await runGoldenSet({ cases: SET, search: eleventh });
    expect(verdict.recall_at_ten).toBe(0);
    expect(verdict.cases[0]?.returned).toHaveLength(10);
  });

  it("fails on one exact-key-first miss, whatever the recall", async () => {
    const textFirst = (query: GoldenCase): string[] => {
      const found = search(query);
      return (query.shared_keys ?? []).length === 0 ? found : [...found.slice(1), ...found.slice(0, 1)];
    };
    const verdict = await runGoldenSet({ cases: SET, search: textFirst });
    expect(verdict.recall_at_ten).toBe(1);
    expect(verdict.exact_key_first).toEqual({ held: 0, of: 1 });
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toContain("  exact-key-first     0 of 1 cases naming a shared key: FAILED");
    expect(verdict.report).toContain(
      [
        '  - a firm\'s email domain beside another firm\'s name [text "Birch" + email_domain "arden.example", as analyst]',
        "      not first (exact-key-first): Arden Capital",
        "      returned: Birch Capital; Birch Vale; Arden Capital",
      ].join("\n"),
    );
  });

  it("fails on a record expected first that is not, on a case naming no shared key", async () => {
    const weakFirst = (query: GoldenCase): string[] => (query.text === "Arden" && query.shared_keys === undefined ? ["Arden Vale", "Arden Capital"] : search(query));
    const verdict = await runGoldenSet({ cases: SET, search: weakFirst });
    expect(verdict).toMatchObject({ ok: false, recall_at_ten: 1, expected_first: { held: 0, of: 1 } });
    expect(verdict.report).toContain("  expected first      0 of 1 other cases naming a first record: FAILED");
    expect(verdict.report).toContain("      not first: Arden Capital");
  });

  it("takes several records expected first in any order among themselves", async () => {
    const city: GoldenCase = { name: "a city code", caller: analyst, shared_keys: [{ key_kind: "city", value: "PTLIS" }], text: "Birch", expected: ["A", "B", "Birch Capital"], first: ["A", "B"] };
    const cases = [...BY_NAME, city];
    const placed = (order: string[]) => (query: GoldenCase): string[] => (query.name === city.name ? order : search(query));
    expect((await runGoldenSet({ cases, search: placed(["B", "A", "Birch Capital"]) })).ok).toBe(true);
    expect((await runGoldenSet({ cases, search: placed(["B", "Birch Capital", "A"]) })).exact_key_first).toEqual({ held: 0, of: 1 });
  });

  it("counts the ordering cases that returned a competitor: one that returns its own records alone cannot fail on order", async () => {
    const alone = (query: GoldenCase): string[] => search(query).filter((record) => !record.endsWith(" Vale") && (query.first === undefined || query.first.includes(record)));
    const verdict = await runGoldenSet({ cases: SET, search: alone });
    expect(verdict.ok).toBe(true);
    expect(verdict.contested).toEqual({ cases: 0, of: 2 });
    expect(verdict.report).toContain("  can fail on order   0 of 2 cases naming a first record returned a competitor");
  });

  it("fails on a record returned to a caller who may not see it, wherever it comes back", async () => {
    const cases: GoldenCase[] = [
      { name: "a site's name, without the clinical read scope", caller: { as: "associate", scopes: ["desk:firm.read"] }, text: "Quay", expected: [], absent: ["Belem Quay Unit"] },
      ...SET,
    ];
    const leaky = (query: GoldenCase): string[] => (query.text === "Quay" ? [...NAMES.slice(0, 10), "x", "Belem Quay Unit"] : search(query));
    const verdict = await runGoldenSet({ cases, search: leaky });
    expect(verdict).toMatchObject({ ok: false, recall_at_ten: 1, leaked: 1 });
    expect(verdict.report).toContain("  not to be returned  1 returned: FAILED");
    expect(verdict.report).toContain('[text "Quay", as associate holding desk:firm.read]');
    expect(verdict.report).toContain("      returned to a caller who may not see it: Belem Quay Unit");
    expect((await runGoldenSet({ cases, search })).ok).toBe(true);
  });

  describe("refuses a set that cannot mean anything", () => {
    it("fewer cases than the minimum, however well they score", async () => {
      expect(GOLDEN_MIN_CASES).toBe(20);
      const verdict = await runGoldenSet({ cases: SET.slice(1), search });
      expect(verdict.recall_at_ten).toBe(1);
      expect(verdict.ok).toBe(false);
      expect(verdict.malformed).toContain("the set holds 19 case(s) and a golden set holds at least 20");
      expect((await runGoldenSet({ cases: [], search })).malformed[0]).toBe("the set holds 0 case(s) and a golden set holds at least 20");
    });

    it("no keyed case, and no ordering case without a key", async () => {
      const extra: GoldenCase = { name: "a firm by name: Thorn", caller: analyst, text: "Thorn", expected: ["Thorn Capital"] };
      const unkeyed = await runGoldenSet({ cases: [...BY_NAME, extra], search });
      expect(unkeyed.malformed).toEqual(["no case names a shared key, so exact-key-first is held on nothing"]);
      expect(unkeyed.ok).toBe(false);
      const unordered = await runGoldenSet({ cases: [...BY_NAME.slice(1), extra, BY_KEY], search });
      expect(unordered.malformed).toEqual([
        "no case without a shared key names a record expected first, so nothing sees recency or a weaker match overtake the best one",
      ]);
      expect(unordered.ok).toBe(false);
    });

    it("a threshold under the spec's 0.90 less a fifth, or above 1", async () => {
      expect(GOLDEN_RECALL_FLOOR).toBeCloseTo(GOLDEN_RECALL_AT_TEN * 0.8);
      await expect(runGoldenSet({ cases: SET, search, recallAtTen: 0.71 })).rejects.toThrow(/recall threshold "0.71" is not a share from 0.72 to 1/);
      await expect(runGoldenSet({ cases: SET, search, recallAtTen: 0 })).rejects.toThrow(/recall threshold/);
      await expect(runGoldenSet({ cases: SET, search, recallAtTen: 90 })).rejects.toThrow(/recall threshold/);
      expect((await runGoldenSet({ cases: SET, search, recallAtTen: 0.72 })).threshold).toBe(0.72);
    });

    it("a case that asks or expects nothing, a keyed case naming no first record, and the other faults of one case", async () => {
      const cases: GoldenCase[] = [
        ...SET,
        { name: "empty", caller: analyst, expected: ["Arden Capital"] },
        { name: "idle", caller: analyst, text: "Arden", expected: [] },
        { name: "keyed", caller: analyst, shared_keys: [{ key_kind: "email_domain", value: "arden.example" }], expected: ["Arden Capital"] },
        { name: "keyed", caller: analyst, text: "Arden", expected: ["Arden Capital"], first: ["Birch Capital"], absent: ["Arden Capital"] },
        { name: "wide", caller: analyst, text: "Capital", expected: [...NAMES.slice(0, 10), "Kestrel"] },
      ];
      const verdict = await runGoldenSet({ cases, search });
      expect(verdict.ok).toBe(false);
      expect(verdict.malformed).toEqual([
        '"empty": it asks nothing, neither text nor a shared key',
        '"idle": it expects no record and excludes none, so it measures nothing',
        '"keyed": it names a shared key and no record expected first, so exact-key-first is not held on it',
        '"keyed": two cases carry this name',
        '"keyed": Birch Capital is expected first and is not among its expected records',
        '"keyed": Arden Capital is both expected and not to be returned',
        '"wide": it expects 11 records and is read to 10',
      ]);
      expect(verdict.report).toContain('  malformed: "idle": it expects no record and excludes none, so it measures nothing');
    });
  });
});

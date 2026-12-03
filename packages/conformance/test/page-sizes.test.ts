/**
 * One list of page sizes (`contracts/api.md` `API-10`), held in three places
 * because the packages do not depend on one another: the capability runtime's
 * schemas, the design system's `Pagination` options, and the lint rule's
 * default. This pins them equal.
 */
import { describe, expect, it } from "vitest";
import { PAGE_SIZES as runtime } from "../../capability/src/pagination.js";
import { PAGE_SIZES as screens } from "../../design-system/src/pagination.js";
import { PAGE_SIZES as rule } from "../src/eslint/rules/page-pagination.js";

describe("the page sizes", () => {
  it("are the same list in the runtime, the design system and the lint rule", () => {
    expect([...screens]).toEqual([...runtime]);
    expect([...rule]).toEqual([...runtime]);
  });
});

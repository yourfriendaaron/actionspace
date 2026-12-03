/**
 * List paging, `contracts/api.md` `API-10`: the builders produce Carbon's
 * paging model and refuse every other shape.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_PAGE_SIZE,
  PAGE_SIZES,
  listInput,
  listOutput,
  pageResult,
  pageWindow,
  searchInput,
} from "../src/index.js";

describe("listInput", () => {
  it("defaults to Carbon's first page and first page size", () => {
    expect(listInput().parse({})).toEqual({ page: 1, page_size: 10 });
    expect(DEFAULT_PAGE_SIZE).toBe(PAGE_SIZES[0]);
  });

  it("accepts exactly the page sizes Carbon offers", () => {
    for (const size of PAGE_SIZES) {
      expect(listInput().parse({ page_size: size }).page_size).toBe(size);
    }
    for (const size of [0, 5, 25, 51, 200]) {
      expect(listInput().safeParse({ page_size: size }).success).toBe(false);
    }
  });

  it("refuses a page below 1 and a fractional page", () => {
    expect(listInput().safeParse({ page: 0 }).success).toBe(false);
    expect(listInput().safeParse({ page: 1.5 }).success).toBe(false);
  });

  it("takes the last page whose offset is a safe integer at the largest page size, and refuses the one past it", () => {
    const largest = PAGE_SIZES[PAGE_SIZES.length - 1]!;
    const last = Math.floor(Number.MAX_SAFE_INTEGER / largest) + 1;
    expect(Number.isSafeInteger((last - 1) * largest)).toBe(true);
    expect(Number.isSafeInteger(last * largest)).toBe(false);
    expect(listInput().parse({ page: last, page_size: largest })).toMatchObject({ page: last });
    expect(listInput().safeParse({ page: last + 1 }).success).toBe(false);
    expect(searchInput({ resource_types: ["firm"] }).parse({ text: "acme", page: last })).toMatchObject({ page: last });
    expect(searchInput({ resource_types: ["firm"] }).safeParse({ text: "acme", page: last + 1 }).success).toBe(false);
  });

  it("refuses cursor and offset parameters, because the object is closed", () => {
    for (const field of ["cursor", "offset", "limit", "skip"]) {
      expect(listInput().safeParse({ [field]: 1 }).success).toBe(false);
    }
  });

  it("closes sort over the declared fields and defaults order to asc", () => {
    const input = listInput({ sort: ["name", "created_at"] });
    expect(input.parse({ sort: "name" })).toEqual({ page: 1, page_size: 10, sort: "name", order: "asc" });
    expect(input.safeParse({ sort: "password_hash" }).success).toBe(false);
    expect(input.safeParse({ order: "sideways" }).success).toBe(false);
    expect(listInput().safeParse({ sort: "name" }).success).toBe(false);
  });

  it("carries the declared filters beside the paging fields", () => {
    const input = listInput({ filters: { status: z.enum(["open", "closed"]).optional() } });
    expect(input.parse({ status: "open", page: 2 })).toEqual({ status: "open", page: 2, page_size: 10 });
  });
});

describe("listOutput and the helpers", () => {
  it("shapes the response Carbon's Pagination reads", () => {
    const output = listOutput(z.string());
    const input = listInput().parse({ page: 2, page_size: 20 });
    const result = pageResult(input, ["a"], 21);
    expect(output.parse(result)).toEqual({ items: ["a"], page: 2, page_size: 20, total_items: 21 });
  });

  it("answers a page past the end with no items and the real total", () => {
    const input = listInput().parse({ page: 9 });
    expect(pageResult(input, [], 12)).toEqual({ items: [], page: 9, page_size: 10, total_items: 12 });
  });

  it("maps a page to its row window", () => {
    expect(pageWindow({ page: 1, page_size: 10 })).toEqual({ limit: 10, offset: 0 });
    expect(pageWindow({ page: 3, page_size: 20 })).toEqual({ limit: 20, offset: 40 });
  });

  it("publishes page_size as a closed enum to agent tool schemas", () => {
    const schema = z.toJSONSchema(listInput(), { io: "input" }) as unknown as {
      properties: { page_size: { enum?: number[] } };
    };
    expect(schema.properties.page_size.enum).toEqual([...PAGE_SIZES]);
  });
});

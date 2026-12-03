/**
 * `MCP-32`: whether a list result is the whole set, and what the next read
 * adds when it is not, for each list shape the package builds, and which
 * output schemas are one.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { continuationOutput, isListOutput, listCompleteness, listOutput, searchOutput } from "../src/index.js";

describe("listCompleteness", () => {
  it("reads a paged list against its total", () => {
    expect(listCompleteness({ items: Array(10).fill({}), page: 1, page_size: 10, total_items: 25 })).toEqual({ complete: false, next_cursor: { page: 2 } });
    expect(listCompleteness({ items: Array(5).fill({}), page: 3, page_size: 10, total_items: 25 })).toEqual({ complete: true });
    expect(listCompleteness({ items: [], page: 1, page_size: 10, total_items: 0 })).toEqual({ complete: true });
  });

  it("reads a search by its more flag", () => {
    expect(listCompleteness({ items: [{}], page: 2, page_size: 10, more: true })).toEqual({ complete: false, next_cursor: { page: 3 } });
    expect(listCompleteness({ items: [{}], page: 2, page_size: 10, more: false })).toEqual({ complete: true });
  });

  it("reads a continuation list by its next cursor", () => {
    expect(listCompleteness({ items: [{}], page_size: 10, next: "c_2" })).toEqual({ complete: false, next_cursor: { cursor: "c_2" } });
    expect(listCompleteness({ items: [{}], page_size: 10, next: null })).toEqual({ complete: true });
  });

  it("says nothing of an output that is not a list", () => {
    for (const output of [null, "x", [1], { state: "open" }, { items: "x" }, { items: [], page: "1" }, { items: [], next: 3 }]) {
      expect(listCompleteness(output)).toBeUndefined();
    }
  });
});

describe("isListOutput", () => {
  it("knows each list shape the package builds, and nothing else", () => {
    const item = z.object({ id: z.string() });
    expect(isListOutput(listOutput(item))).toBe(true);
    expect(isListOutput(continuationOutput(item))).toBe(true);
    expect(isListOutput(searchOutput({ resource_types: ["grants.grant"], match_reasons: ["text"] }))).toBe(true);
    expect(isListOutput(z.object({ state: z.string() }))).toBe(false);
    expect(isListOutput(z.object({ items: z.string(), page: z.number(), more: z.boolean() }))).toBe(false);
    expect(isListOutput(z.object({ items: z.array(item), page: z.number() }))).toBe(false);
    expect(isListOutput(z.array(item))).toBe(false);
  });
});

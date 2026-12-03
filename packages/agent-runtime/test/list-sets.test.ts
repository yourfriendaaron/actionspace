/**
 * `MCP-32`: a list read's set and place, and the set the workflow follows
 * across reads, for a paged list and a continuation list. The workflow's own
 * runs over a paged list are in `turn-bounds.test.ts`.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalize, listCompleteness } from "@yourfriendaaron/capability";
import { LIST_SET_START, ListSets, followListSet, listSetReadOf } from "../src/list-sets.js";
import { SET_DIGEST_CONTEXT, setDigest } from "../src/set-acts.js";
import type { ListSetRead, ListSetState } from "../src/list-sets.js";

const digest = (value: unknown): string => `#${canonicalize(value)}`;
const readOf = (input: unknown, output: unknown): ListSetRead => {
  const set = listCompleteness(output);
  if (set === undefined) throw new Error("not a list");
  return listSetReadOf(input, output, set, digest);
};
const follow = (reads: readonly ListSetRead[]): ListSetState | undefined =>
  reads.reduce<ListSetState | undefined>((state, read) => followListSet(state, read), undefined);

describe("a list read's set and place", () => {
  it("keys the set by its input without paging, in any key order", () => {
    const a = readOf({ grant_id: "g-1", state: "open", page: 2, page_size: 20 }, { items: [], page: 2, page_size: 20, total_items: 50 });
    const b = readOf({ state: "open", grant_id: "g-1" }, { items: [], page: 1, page_size: 10, total_items: 50 });
    expect(a.set_id).toBe(b.set_id);
    expect(readOf({ grant_id: "g-2" }, { items: [], page: 1, page_size: 10, total_items: 50 }).set_id).not.toBe(b.set_id);
    expect(a).toMatchObject({ at: "page:2:20", next: "page:3:20" });
    expect(b).toMatchObject({ at: LIST_SET_START, next: "page:2:10" });
  });

  it("places a continuation list by the cursor its input sent", () => {
    const first = readOf({ q: "x" }, { items: [{}], page_size: 10, next: "c_2" });
    const second = readOf({ q: "x", cursor: "c_2" }, { items: [{}], page_size: 10, next: null });
    expect(first).toEqual({ set_id: first.set_id, at: LIST_SET_START, next: `cursor:#${canonicalize({ cursor: "c_2" })}` });
    expect(second).toEqual({ set_id: first.set_id, at: `cursor:#${canonicalize({ cursor: "c_2" })}` });
    expect(follow([first, second])).toEqual({ set_id: first.set_id, complete: true });
    // A cursor the set did not name next starts it again as incomplete.
    expect(follow([first, readOf({ q: "x", cursor: "c_9" }, { items: [], page_size: 10, next: null })])).toEqual({ set_id: first.set_id, complete: false });
  });
});

describe("the set the workflow follows", () => {
  /** Page `n` of `total` grants, ten a page, with the items it holds. */
  const page = (n: number, total = 25, grant = "g-1") =>
    readOf({ grant_id: grant, page: n }, { items: Array(Math.max(0, Math.min(10, total - (n - 1) * 10))).fill({}), page: n, page_size: 10, total_items: total });

  it("is complete only from its start, page after page, to the end", () => {
    expect(follow([page(1), page(2), page(3)])?.complete).toBe(true);
    expect(follow([page(1, 5)])?.complete).toBe(true);
    expect(follow([page(1), page(3)])?.complete).toBe(false);
    expect(follow([page(3)])?.complete).toBe(false);
    expect(follow([page(9)])?.complete).toBe(false);
    expect(follow([page(1), page(2, 25, "g-2"), page(3)])?.complete).toBe(false);
    // A complete set read again from its start is followed afresh.
    expect(follow([page(1), page(2), page(3), page(1)])?.complete).toBe(false);
  });

  it("leaves no set after a result with no list shape", () => {
    expect(followListSet({ set_id: "k", complete: true }, undefined)).toBeUndefined();
  });
});

describe("the sets of a task", () => {
  const page = (n: number, total: number, grant: string) =>
    readOf({ grant_id: grant, page: n }, { items: Array(Math.max(0, Math.min(10, total - (n - 1) * 10))).fill({}), page: n, page_size: 10, total_items: total });

  it("keeps a set first read past its start unfinished, so a whole read of another set does not admit the act", () => {
    const sets = new ListSets();
    sets.follow("list_grants", page(2, 25, "g-1"));
    sets.follow("list_grants", page(1, 0, "g-2"));
    expect(sets.complete("list_grants")).toBe(false);
    // Read whole from its start, it no longer holds the act back.
    for (const n of [1, 2, 3]) sets.follow("list_grants", page(n, 25, "g-1"));
    sets.follow("list_grants", page(1, 0, "g-2"));
    expect(sets.complete("list_grants")).toBe(true);
  });

  it("takes a set not in ListSetRead's shape for no set, as another release's answer carries", () => {
    const sets = new ListSets();
    sets.follow("list_grants", page(1, 5, "g-1"));
    expect(sets.complete("list_grants")).toBe(true);
    for (const old of [{ key: "k", at: LIST_SET_START }, { set_id: 7, at: LIST_SET_START }, { set_id: "k", at: LIST_SET_START, next: 2 }, "k", null]) {
      sets.follow("list_grants", old);
      expect(sets.complete("list_grants"), JSON.stringify(old)).toBe(false);
      sets.follow("list_grants", page(1, 5, "g-1"));
    }
  });
});

describe("the set digest", () => {
  it("binds its context, so no HMAC of the same key over the bare value matches it", () => {
    const key = "k".repeat(32);
    const value = { set: { grant_id: "g-1" } };
    expect(setDigest(key)(value)).toBe(createHmac("sha256", key).update(`${SET_DIGEST_CONTEXT}${canonicalize(value)}`).digest("hex"));
    expect(setDigest(key)(value)).not.toBe(createHmac("sha256", key).update(canonicalize(value)).digest("hex"));
    expect(SET_DIGEST_CONTEXT).toBe("actionspace.listset.v1.");
  });
});

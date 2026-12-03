/**
 * The context index reader: one list read at assembly, all or nothing, with a
 * fixed outcome code. `contracts/mcp.md` "The app's own agent".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Forbidden, InternalError, NotFound, RateLimited, readContextIndex } from "../src/index.js";
import type { ContextIndexOutcome } from "../src/index.js";

const capability = { name: "list_events" } as const;
const input = { start: "2026-10-17T00:00:00Z", page_size: 50 };

function page(items: unknown[], total = items.length) {
  return { items, page: 1, page_size: 50, total_items: total };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("readContextIndex", () => {
  it("returns the rows when the whole window fits the page (included)", async () => {
    const invoke = vi.fn(() => Promise.resolve(page([{ id: "a" }, { id: "b" }])));
    const read = await readContextIndex({ capability, invoke, input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "included", items: [{ id: "a" }, { id: "b" }] });
    expect(invoke).toHaveBeenCalledWith(capability, input);
  });

  it("includes an empty window as an empty index", async () => {
    const read = await readContextIndex({ capability, invoke: () => Promise.resolve(page([])), input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "included", items: [] });
  });

  it("reads nothing when the turn is not offered the capability (not_offered)", async () => {
    const invoke = vi.fn(() => Promise.resolve(page([])));
    const read = await readContextIndex({ capability: null, invoke, input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "not_offered" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["forbidden", new Forbidden("missing_scope")],
    ["not found", new NotFound("calendar")],
    ["rate limited", new RateLimited("Slow down.", 5)],
  ])("maps a %s refusal to refused", async (_name, err) => {
    const read = await readContextIndex({ capability, invoke: () => Promise.reject(err), input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "refused" });
  });

  it("maps a refusal thrown synchronously to refused", async () => {
    const invoke = () => {
      throw new Forbidden("missing_scope");
    };
    const read = await readContextIndex({ capability, invoke, input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "refused" });
  });

  it.each([
    ["an internal error", () => Promise.reject(new InternalError("boom"))],
    ["a plain throw", () => Promise.reject(new Error("socket hang up"))],
    ["a non-error rejection", () => Promise.reject("nope")],
    ["an output with no items array", () => Promise.resolve({ items: "x", total_items: 1 })],
    ["a null output", () => Promise.resolve(null)],
    ["a synchronous throw", () => {
      throw new Error("sync");
    }],
  ])("maps %s to failed", async (_name, invoke: () => Promise<unknown>) => {
    const read = await readContextIndex({ capability, invoke, input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "failed" });
  });

  it("maps a predicate that throws to failed", async () => {
    const read = await readContextIndex({
      capability,
      invoke: () => Promise.resolve(page([{ id: "a" }])),
      input,
      waitMs: 1_000,
      incomplete: () => {
        throw new Error("bad predicate");
      },
    });
    expect(read).toEqual({ outcome: "failed" });
  });

  it("gives no rows when the window holds more than the page (incomplete)", async () => {
    const read = await readContextIndex({
      capability,
      invoke: () => Promise.resolve(page([{ id: "a" }, { id: "b" }], 51)),
      input,
      waitMs: 1_000,
    });
    expect(read).toEqual({ outcome: "incomplete" });
  });

  it("reads a search page's more flag", async () => {
    const search = (more: boolean) => () => Promise.resolve({ items: [{ id: "a" }], page: 1, page_size: 10, more });
    expect(await readContextIndex({ capability, invoke: search(true), input, waitMs: 1_000 })).toEqual({
      outcome: "incomplete",
    });
    expect(await readContextIndex({ capability, invoke: search(false), input, waitMs: 1_000 })).toEqual({
      outcome: "included",
      items: [{ id: "a" }],
    });
  });

  it("fails closed on a page that says neither its total nor whether more remain", async () => {
    const read = await readContextIndex({ capability, invoke: () => Promise.resolve({ items: [{ id: "a" }] }), input, waitMs: 1_000 });
    expect(read).toEqual({ outcome: "incomplete" });
  });

  it("takes the caller's predicate for a list paged another way", async () => {
    const read = await readContextIndex<typeof capability, { id: string }>({
      capability,
      invoke: () => Promise.resolve({ items: [{ id: "a" }], next_cursor: "c2" }),
      input,
      waitMs: 1_000,
      incomplete: (output) => typeof output["next_cursor"] === "string",
    });
    expect(read).toEqual({ outcome: "incomplete" });
  });

  it("answers slow when the wait elapses first, and ignores the late rows", async () => {
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    const pending = new Promise<unknown>((r) => {
      resolve = r;
    });
    const read = readContextIndex({ capability, invoke: () => pending, input, waitMs: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await read).toEqual({ outcome: "slow" });
    resolve(page([{ id: "late" }]));
    await vi.runAllTimersAsync();
    expect(await read).toEqual({ outcome: "slow" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[ContextIndexOutcome, () => Promise<unknown>]>([
    ["included", () => Promise.resolve(page([{ id: "a" }]))],
    ["refused", () => Promise.reject(new Forbidden("missing_scope"))],
    ["failed", () => Promise.reject(new Error("x"))],
    ["incomplete", () => Promise.resolve(page([], 3))],
  ])("clears the timer when the read settles %s", async (outcome, invoke) => {
    vi.useFakeTimers();
    const read = await readContextIndex({ capability, invoke, input, waitMs: 1_500 });
    expect(read.outcome).toBe(outcome);
    expect(vi.getTimerCount()).toBe(0);
  });
});

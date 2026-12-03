/**
 * `withDeadline` (`DSN-20`) on its own, as an app wraps a fetch outside the
 * live client: each wait has the whole deadline, the caller's signal aborts
 * it, and a deadline that is not a positive number is refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_READ_TIMEOUT_MS } from "../src/read-timeout.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { withDeadline, type LiveFetch } from "../src/live/deadline.js";

/** A fetch that answers a body sending one chunk per `everyMs`, `chunks` times, then stalls. */
function trickle(chunks: number, everyMs: number): LiveFetch {
  return async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        if (sent === chunks) return new Promise<void>(() => {});
        await new Promise((resolve) => setTimeout(resolve, everyMs));
        sent += 1;
        stream.enqueue(new TextEncoder().encode("x"));
      },
    });
    return new Response(body, { status: 200 });
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("withDeadline", () => {
  it("fails a response that never starts within the deadline with a TimeoutError", async () => {
    const bounded = withDeadline(() => new Promise<Response>(() => {}), { timeoutMs: 1_000 });
    const outcome = bounded("/v1/report").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await outcome) as DOMException).toMatchObject({ name: "TimeoutError" });
  });

  it("gives each body chunk the whole deadline, then fails the stream that stalls", async () => {
    const bounded = withDeadline(trickle(3, 800), { timeoutMs: 1_000 });
    const response = await bounded("/v1/answer");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const read = async (): Promise<unknown> => {
      const next = reader.read().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      return next;
    };
    // Three chunks over 2.4 s, past a 1 s deadline for the whole exchange.
    for (let chunk = 0; chunk < 3; chunk += 1) expect(await read()).toMatchObject({ done: false });
    expect(await read()).toMatchObject({ name: "TimeoutError" });
  });

  it("aborts when the caller's signal aborts first", async () => {
    const caller = new AbortController();
    const bounded = withDeadline(() => new Promise<Response>(() => {}));
    const outcome = bounded("/v1/report", { signal: caller.signal }).catch((error: unknown) => error);
    caller.abort(new Error("superseded"));
    expect(((await outcome) as Error).message).toBe("superseded");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes DEFAULT_READ_TIMEOUT_MS where none is given, and refuses one that is not positive", async () => {
    const bounded = withDeadline(() => new Promise<Response>(() => {}));
    const outcome = bounded("/v1/report").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await outcome) as DOMException).toMatchObject({ name: "TimeoutError" });
    expect(() => withDeadline(fetch, { timeoutMs: 0 })).toThrow(DesignSystemRefusal);
  });
});

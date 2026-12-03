/**
 * The display screen's poll read (`journeys/ui`): a read the poll's own
 * deadline aborted shows the screen unavailable; one aborted because the
 * poll stopped, the page hid or a newer read superseded it leaves the screen
 * as it is.
 */

import { DEFAULT_READ_TIMEOUT_MS } from "@yourfriendaaron/design-system/live";
import { pollWhenVisible, type PollResult } from "@yourfriendaaron/design-system";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { showsReadFailure } from "../journeys/ui/src/read-abort.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A read that rejects when its signal aborts, recording whether the screen would show the failure. */
function heldRead(shown: boolean[]): (signal: AbortSignal) => Promise<PollResult> {
  return (signal) =>
    new Promise<PollResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        shown.push(showsReadFailure(signal));
        reject(signal.reason as Error);
      });
    });
}

describe("a display poll read that fails", () => {
  it("shows unavailable when the poll's deadline aborts it", async () => {
    const shown: boolean[] = [];
    const stop = pollWhenVisible(heldRead(shown), { intervalMs: 5_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    stop();
    expect(shown[0]).toBe(true);
  });

  it("leaves the screen as it is when the poll stops", async () => {
    const shown: boolean[] = [];
    const stop = pollWhenVisible(heldRead(shown), { intervalMs: 5_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(1);
    stop();
    expect(shown).toEqual([false]);
  });

  it("shows a failure that no abort caused", () => {
    expect(showsReadFailure(new AbortController().signal)).toBe(true);
  });
});

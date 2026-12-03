/**
 * `pollWhenVisible` (`DSN-20`) on fake timers: the interval and its jitter,
 * full-jitter backoff on failure with its cap, `Retry-After` waited out up to that cap, a
 * hidden page reading nothing, and stop aborting the read in flight.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_READ_TIMEOUT_MS } from "../src/read-timeout.js";
import { pollWhenVisible, type PollResult } from "../src/poll.js";
import { DesignSystemRefusal } from "../src/refusals.js";

class FakePage {
  visibilityState = "visible";
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

let page: FakePage;
let browser: FakePage;

/** A read that answers from a script, recording when each call came and its signal. */
function scripted(...results: PollResult[]): {
  read: (signal: AbortSignal) => Promise<PollResult>;
  at: number[];
  signals: AbortSignal[];
} {
  const at: number[] = [];
  const signals: AbortSignal[] = [];
  let index = 0;
  return {
    at,
    signals,
    read: async (signal) => {
      at.push(Date.now());
      signals.push(signal);
      const result = results[Math.min(index, results.length - 1)] ?? { ok: true };
      index += 1;
      return result;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  page = new FakePage();
  browser = new FakePage();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", browser);
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("pollWhenVisible", () => {
  it("reads at once, then every interval plus its jitter", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const poll = scripted({ ok: true });
    const stop = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 200 });
    await vi.advanceTimersByTimeAsync(3_300);
    expect(poll.at).toEqual([0, 1_100, 2_200, 3_300]);
    stop();
  });

  it("draws each failure's wait from a window that doubles, capped, and returns to the interval on success", async () => {
    // The top roll draws the whole window, so the waits are the windows themselves.
    vi.spyOn(Math, "random").mockReturnValue(1);
    const poll = scripted({ ok: false }, { ok: false }, { ok: false }, { ok: false }, { ok: true }, { ok: true });
    const stop = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 0, maxBackoffMs: 5_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    // Windows: 2 s, 4 s, 5 s (capped), 5 s, then the 1 s interval after the success.
    expect(poll.at.slice(0, 7)).toEqual([0, 2_000, 6_000, 11_000, 16_000, 17_000, 18_000]);
    stop();
  });

  // Catches a backoff that adds a fixed base to its jitter: failing tabs would then still retry in step.
  it("draws a failure's wait over the whole window, from 0 up to its top", async () => {
    async function firstRetryAfter(rollValue: number): Promise<number> {
      vi.spyOn(Math, "random").mockReturnValue(rollValue);
      const poll = scripted({ ok: false }, { ok: true });
      const stop = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 500 });
      const started = Date.now();
      await vi.advanceTimersByTimeAsync(2_000);
      stop();
      return (poll.at[1] ?? Number.NaN) - started;
    }
    // The first failure's window is twice the 1 s interval: the lowest roll
    // retries at once, the highest at the window's top, a middle one inside it.
    expect(await firstRetryAfter(0)).toBe(0);
    expect(await firstRetryAfter(1)).toBe(2_000);
    const middle = await firstRetryAfter(0.4);
    expect(middle).toBeGreaterThan(0);
    expect(middle).toBeLessThan(2_000);
  });

  it("caps the window at five minutes where no cap is given", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const poll = scripted({ ok: false });
    const stop = pollWhenVisible(poll.read, { intervalMs: 60_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    stop();
    const waits = poll.at.slice(1).map((at, index) => at - (poll.at[index] ?? 0));
    // 120 s, 240 s, then never past 300 s.
    expect(waits.slice(0, 2)).toEqual([120_000, 240_000]);
    expect(Math.max(...waits)).toBe(300_000);
  });

  it("treats a thrown read as a failure", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const at: number[] = [];
    const stop = pollWhenVisible(
      async () => {
        at.push(Date.now());
        throw new Error("network down");
      },
      { intervalMs: 1_000, jitterMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(6_000);
    expect(at).toEqual([0, 2_000, 6_000]);
    stop();
  });

  it("waits out a Retry-After longer than its backoff", async () => {
    const poll = scripted({ ok: false, retryAfterMs: 30_000 }, { ok: true });
    const stop = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll.at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.at).toEqual([0, 30_000]);
    stop();
  });

  // Catches a Retry-After of an hour parking an open page that long.
  it("waits out a Retry-After only up to the cap", async () => {
    const poll = scripted({ ok: false, retryAfterMs: 60 * 60_000 }, { ok: true });
    const stop = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(poll.at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.at).toEqual([0, 5 * 60_000]);
    stop();
  });

  it("reads nothing while hidden, aborts the read in flight, and reads at once on return", async () => {
    let held: AbortSignal | undefined;
    const at: number[] = [];
    const stop = pollWhenVisible(
      (signal) => {
        at.push(Date.now());
        held = signal;
        return new Promise<PollResult>((resolve) => {
          signal.addEventListener("abort", () => resolve({ ok: false }));
          setTimeout(() => resolve({ ok: true }), 100);
        });
      },
      { intervalMs: 1_000, jitterMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(50);
    page.visibilityState = "hidden";
    page.dispatch("visibilitychange");
    expect(held?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(at).toEqual([0]);

    page.visibilityState = "visible";
    page.dispatch("visibilitychange");
    expect(at).toEqual([0, 10_050]);
    stop();
  });

  it("reads at once when the network returns", async () => {
    const poll = scripted({ ok: true });
    const stop = pollWhenVisible(poll.read, { intervalMs: 10_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(3_000);
    browser.dispatch("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.at).toEqual([0, 3_000]);
    // The interval restarts from that read.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(poll.at).toEqual([0, 3_000, 13_000]);
    stop();
  });

  it("aborts a read past its deadline and counts it a failure", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const at: number[] = [];
    const stop = pollWhenVisible(
      (signal) => {
        at.push(Date.now());
        return new Promise<PollResult>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error));
        });
      },
      { intervalMs: 1_000, jitterMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS + 2_000);
    expect(at).toEqual([0, DEFAULT_READ_TIMEOUT_MS + 2_000]);
    stop();
  });

  it("moves on from a read that ignores its signal once the deadline passes", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const at: number[] = [];
    const stop = pollWhenVisible(
      () => {
        at.push(Date.now());
        return new Promise<PollResult>(() => {});
      },
      { intervalMs: 1_000, jitterMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS + 2_000);
    expect(at).toEqual([0, DEFAULT_READ_TIMEOUT_MS + 2_000]);
    stop();
  });

  it("stops: aborts the read in flight, drops its timer and its listeners", async () => {
    let held: AbortSignal | undefined;
    const stop = pollWhenVisible(
      (signal) => {
        held = signal;
        return new Promise<PollResult>(() => {});
      },
      { intervalMs: 1_000 },
    );
    stop();
    expect(held?.aborted).toBe(true);
    expect(page.count("visibilitychange")).toBe(0);
    expect(browser.count("online")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses an interval that is not a positive number", () => {
    expect(() => pollWhenVisible(async () => ({ ok: true }), { intervalMs: 0 })).toThrow(DesignSystemRefusal);
    expect(() => pollWhenVisible(async () => ({ ok: true }), { intervalMs: 1_000, jitterMs: -1 })).toThrow(
      DesignSystemRefusal,
    );
  });

  it("runs on an injected clock, random roll and page, leaving the globals alone", async () => {
    const waits: number[] = [];
    let due: (() => void) | undefined;
    const clock = {
      setTimeout: (run: () => void, ms: number): unknown => {
        waits.push(ms);
        due = run;
        return waits.length;
      },
      clearTimeout: (): void => {
        due = undefined;
      },
    };
    const ownPage = new FakePage();
    const ownWindow = new FakePage();
    let shown = true;
    const poll = scripted({ ok: true }, { ok: false });
    const stop = pollWhenVisible(poll.read, {
      intervalMs: 1_000,
      jitterMs: 400,
      clock,
      random: () => 0.25,
      documentTarget: ownPage,
      windowTarget: ownWindow,
      isVisible: () => shown,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.count("visibilitychange") + browser.count("online")).toBe(0);
    expect(ownPage.count("visibilitychange")).toBe(1);
    expect(ownWindow.count("online")).toBe(1);
    // The interval plus a quarter of the jitter; the read's deadline is on the same clock.
    expect(waits.filter((ms) => ms !== DEFAULT_READ_TIMEOUT_MS)).toEqual([1_100]);

    due?.();
    await vi.advanceTimersByTimeAsync(0);
    // A failure draws a quarter of its window, twice the interval.
    expect(waits.filter((ms) => ms !== DEFAULT_READ_TIMEOUT_MS)).toEqual([1_100, 500]);

    shown = false;
    ownPage.dispatch("visibilitychange");
    expect(due).toBeUndefined();
    shown = true;
    ownWindow.dispatch("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.signals).toHaveLength(3);
    stop();
    expect(ownPage.count("visibilitychange") + ownWindow.count("online")).toBe(0);
  });

  it("reads now on request, superseding the read in flight, and restarts the interval from it", async () => {
    const signals: AbortSignal[] = [];
    const at: number[] = [];
    const control = pollWhenVisible(
      (signal) => {
        at.push(Date.now());
        signals.push(signal);
        return new Promise<PollResult>((resolve) => setTimeout(() => resolve({ ok: true }), 100));
      },
      { intervalMs: 1_000, jitterMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(50);
    control.readNow();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(at).toEqual([0, 50, 1_150]);
    control();
  });

  it("reads nothing on request while hidden or once stopped", async () => {
    const poll = scripted({ ok: true });
    const control = pollWhenVisible(poll.read, { intervalMs: 1_000, jitterMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    page.visibilityState = "hidden";
    control.readNow();
    page.visibilityState = "visible";
    control();
    control.readNow();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll.at).toEqual([0]);
  });
});

/**
 * The global timers each machine runs on where no clock is given: the two-step
 * confirm's window, a fetch's deadline and the reload scheduler's default
 * clock all read the page's own timers, on fake ones here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultReloadClock } from "../src/live/reload.js";
import { withDeadline } from "../src/live/deadline.js";
import { TWO_STEP_WINDOW_MS, createTwoStepConfirm } from "../src/two-step-confirm.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the default clocks", () => {
  it("runs a two-step confirm's window on the global timers", () => {
    const changes: boolean[] = [];
    const machine = createTwoStepConfirm({ onConfirm: () => {}, onChange: (armed) => changes.push(armed) });
    expect(machine.press()).toBe("armed");
    vi.advanceTimersByTime(TWO_STEP_WINDOW_MS - 1);
    expect(machine.armed).toBe(true);
    vi.advanceTimersByTime(1);
    expect(machine.armed).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it("runs a fetch's deadline on the global timers", async () => {
    const fetch = withDeadline(() => new Promise<Response>(() => {}), { timeoutMs: 100 });
    const outcome = expect(fetch("/slow")).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
  });

  it("gives the reload scheduler's clock the global time and timers", () => {
    vi.setSystemTime(5_000);
    expect(defaultReloadClock.now()).toBe(5_000);
    const ran: string[] = [];
    const kept = defaultReloadClock.setTimeout(() => ran.push("kept"), 10);
    const cleared = defaultReloadClock.setTimeout(() => ran.push("cleared"), 10);
    defaultReloadClock.clearTimeout(cleared);
    vi.advanceTimersByTime(10);
    expect(kept).toBeDefined();
    expect(ran).toEqual(["kept"]);
  });
});

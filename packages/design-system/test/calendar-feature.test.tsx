// @vitest-environment happy-dom
/**
 * The seam a calendar feature's test renders it through
 * (`./support/calendar-feature.tsx`): it hands the feature the context and
 * frame the calendar would, captures the frame the feature passes to `next`,
 * and draws that frame's rail panels and overlay.
 */

import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import type { CalendarEvent } from "../src/calendar/index.js";
import type { FeatureProps } from "../src/calendar/features/types.js";
import { baseFrame, featureContext, renderFeature, type RenderedFeature } from "./support/calendar-feature.js";

const PLAN: CalendarEvent = { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };

/** A feature as the contract has one compose: spread the frame, append, and read the context. */
function stub({ context, frame, next }: FeatureProps): ReactNode {
  return next({
    ...frame,
    options: { ...frame.options, weekNumbers: true },
    rail: [...frame.rail, { id: "legend", label: "Calendars", content: <p>{`${String(frame.events.length)} on ${context.day}`}</p> }],
    overlay: [...frame.overlay, <p key="overlay" className="stub-overlay">Overlay</p>],
    shortcuts: [...frame.shortcuts, { key: "g", label: "Go to the legend", run: () => context.announce("Legend") }],
  });
}

let rendered: RenderedFeature | undefined;

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
});

describe("renderFeature", () => {
  // Catches a seam that hands a feature a frame unlike the calendar's, loses what the feature passes on, or draws none of its panels.
  it("captures the frame a feature passes to next and draws its rail and overlay", () => {
    const context = featureContext({ day: "2026-11-20" });
    rendered = renderFeature(stub, { context, frame: baseFrame([PLAN]) });
    const passed = rendered.frame();
    expect(passed.options).toEqual({ weekNumbers: true });
    expect(passed.events.map((event) => event.id)).toEqual(["plan"]);
    expect(passed.views).toEqual(["day", "workWeek", "week", "month"]);
    expect(rendered.container.querySelector('section[aria-label="Calendars"]')?.textContent).toBe("1 on 2026-11-20");
    expect(rendered.container.querySelector(".stub-overlay")).not.toBeNull();
    passed.shortcuts[0]?.run();
    expect(context.announce).toHaveBeenCalledWith("Legend");
    expect(context.range).toEqual({ start: "2026-11-01", end: "2026-12-12" });

    rendered.rerender({ frame: baseFrame([]) });
    expect(rendered.passes()).toBe(2);
    expect(rendered.container.querySelector('section[aria-label="Calendars"]')?.textContent).toBe("0 on 2026-11-20");
  });
});

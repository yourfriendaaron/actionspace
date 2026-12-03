/**
 * Renders one calendar feature (`research/calendar/FEATURES.md`) on its own,
 * the way the chain does, so a feature's test reads what it adds to the frame
 * without drawing FullCalendar: `featureContext` and `baseFrame` are what the
 * calendar hands the first feature, and `renderFeature` captures the frame the
 * feature passes to `next`, drawing that frame's rail panels and overlay, inside the app's announcer, so
 * their markup can be queried and pressed.
 *
 * A test using it runs in happy-dom (`// @vitest-environment happy-dom`).
 */

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../../src/announce.js";
import { DEFAULT_WORKING_HOURS, drawable, offeredViews, viewDays, type CalendarEvent } from "../../src/calendar/days.js";
import type { CalendarFeature, FeatureContext, FeatureFrame } from "../../src/calendar/features/types.js";

const page = globalThis as unknown as Window;
type Element = ReturnType<typeof page.document.createElement>;

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A month calendar on Wednesday, November 18, 2026 in New York, with no
 * feature prop set: `overrides` replaces any field. `navigate`, `announce` and
 * `openPopup` are `vi.fn()`s, so a test reads their calls.
 */
export function featureContext(overrides: Partial<FeatureContext> = {}): FeatureContext {
  const view = overrides.view ?? "month";
  const day = overrides.day ?? "2026-11-18";
  const weekStart = overrides.weekStart ?? 0;
  const workingHours = overrides.workingHours ?? DEFAULT_WORKING_HOURS;
  const days = overrides.days ?? viewDays(view, day, weekStart, workingHours.days);
  return {
    props: { label: "Team calendar", events: [], empty: { of: "meetings", firstStep: "Add a meeting to see it here." }, timeZone: "America/New_York" },
    timeZone: "America/New_York",
    now: new Date("2026-11-18T15:00:00Z"),
    today: "2026-11-18",
    range: { start: days[0] ?? day, end: days[days.length - 1] ?? day },
    compact: false,
    navigate: vi.fn(),
    announce: vi.fn(),
    openPopup: vi.fn(),
    ...overrides,
    view,
    day,
    days,
    weekStart,
    workingHours,
  };
}

/** The frame the calendar hands the first feature: `events` as it draws them, the views a calendar offers by default, nothing else. */
export function baseFrame(events: readonly CalendarEvent[] = []): FeatureFrame {
  return {
    plugins: [],
    options: {},
    events: drawable(events),
    views: offeredViews(undefined),
    rail: [],
    overlay: [],
    popupActions: () => [],
    shortcuts: [],
  };
}

export interface RenderedFeature {
  /** Holds the frame's rail panels, each a `section` named by its label, then its overlay. */
  readonly container: Element;
  /** The frame the feature last passed to `next`; throws when it has not rendered `next`. */
  frame(): FeatureFrame;
  /** How many times the feature has rendered `next`. */
  passes(): number;
  /** Renders the feature again with a new context or frame, as a calendar render would. */
  rerender(next: { context?: FeatureContext; frame?: FeatureFrame }): void;
  unmount(): void;
}

/** Renders `feature` with `context` and `frame` (defaults: `featureContext()`, `baseFrame()`), capturing what it passes on. */
export function renderFeature(feature: CalendarFeature, given: { context?: FeatureContext; frame?: FeatureFrame } = {}): RenderedFeature {
  const container = page.document.createElement("div");
  page.document.body.append(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  let captured: FeatureFrame | undefined;
  let count = 0;
  let context = given.context ?? featureContext();
  let frame = given.frame ?? baseFrame();
  const Feature = feature;
  const next = (passed: FeatureFrame): ReactNode => {
    captured = passed;
    count += 1;
    return (
      <>
        {passed.rail.map((panel) => (
          <section key={panel.id} aria-label={panel.label}>
            {panel.content}
          </section>
        ))}
        {passed.overlay}
      </>
    );
  };
  const draw = (): void => {
    act(() => {
      root.render(
        <AnnouncerProvider>
          <Feature context={context} frame={frame} next={next} />
        </AnnouncerProvider>,
      );
    });
  };
  draw();
  return {
    container,
    frame: () => {
      if (captured === undefined) throw new Error("The feature has not rendered next.");
      return captured;
    },
    passes: () => count,
    rerender: (changed) => {
      context = changed.context ?? context;
      frame = changed.frame ?? frame;
      draw();
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

// @vitest-environment happy-dom
/**
 * The `Calendar`'s opt-in features (`../src/calendar/features/`,
 * `research/calendar/FEATURES.md`): a calendar given none of their props
 * loads none of their modules; a loaded feature's rail panel, overlay, popup
 * actions and keys are drawn from the chain's last frame; a view a feature
 * supplies waits, as its skeleton, for the feature; a module that fails to
 * load is reported once and left off; and the server draws no feature.
 *
 * The feature modules are replaced here with ones that record their loading,
 * so the calendar's loading is what is tested, never a lane's feature.
 */

import { act, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../src/announce.js";
import { Calendar, type CalendarEvent, type CalendarProps, type CalendarRangeChange } from "../src/calendar/index.js";
import type { FeatureProps } from "../src/calendar/features/types.js";
import { waitForRender } from "./support/wait-for-render.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the replaced modules record: which loaded, what their actions and keys ran, and the gate the views module waits on. */
const record = vi.hoisted(() => {
  let release = (): void => {};
  const viewsReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { loaded: [] as string[], ran: [] as string[], viewsReady, release: () => release() };
});

const passOn = ({ frame, next }: FeatureProps): ReactNode => next(frame);

vi.mock("../src/calendar/features/recurrence.js", () => {
  record.loaded.push("recurrence");
  return { default: passOn };
});
vi.mock("../src/calendar/features/mini-month.js", () => {
  record.loaded.push("miniMonth");
  return { default: passOn };
});
vi.mock("../src/calendar/features/zones.js", () => {
  record.loaded.push("zones");
  return { default: passOn };
});
vi.mock("../src/calendar/features/editing.js", () => {
  record.loaded.push("editing");
  throw new Error("The editing chunk did not load.");
});
vi.mock("../src/calendar/features/views.js", async () => {
  record.loaded.push("views");
  await record.viewsReady;
  const { default: listPlugin } = await import("@fullcalendar/react/list");
  const { default: multiMonthPlugin } = await import("@fullcalendar/react/multimonth");
  return { default: ({ frame, next }: FeatureProps): ReactNode => next({ ...frame, plugins: [...frame.plugins, listPlugin, multiMonthPlugin] }) };
});
vi.mock("../src/calendar/features/layers.js", () => {
  record.loaded.push("layers");
  return {
    default: ({ context, frame, next }: FeatureProps): ReactNode =>
      next({
        ...frame,
        // Every event may move, and a draggable one says so, as the editing feature would turn it on.
        options: { ...frame.options, editable: true, eventClass: (info: { isDraggable: boolean }) => (info.isDraggable ? "test-mark test-draggable" : "test-mark") },
        rail: [...frame.rail, { id: "legend", label: "Calendars", content: <p>{`Legend for the ${context.view}`}</p> }],
        overlay: [...frame.overlay, <p key="overlay" className="test-overlay">Overlay</p>],
        popupActions: (event) => [
          ...frame.popupActions(event),
          { id: "duplicate", label: "Duplicate", run: (chosen) => record.ran.push(`duplicate ${chosen.id}`) },
        ],
        shortcuts: [
          ...frame.shortcuts,
          { key: "g", label: "Go to the legend", run: () => record.ran.push("g") },
          { key: "o", label: "Open the planning meeting", run: () => context.openPopup("plan") },
          { key: "t", label: "Taken from the calendar", run: () => record.ran.push("t") },
        ],
      }),
  };
});

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Control = Element & { focus(): void; click(): void };

const NOW = new Date("2026-11-19T15:00:00Z");
const EMPTY = { of: "meetings", firstStep: "Add a meeting to see it here." };
const PLAN: CalendarEvent = { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };

let container: Element;
let root: Root | undefined;

function calendar(props: Partial<CalendarProps> = {}): ReactNode {
  return <Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} {...props} />;
}

function render(element: ReactNode): void {
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  act(() => {
    root?.render(<AnnouncerProvider>{element}</AnnouncerProvider>);
  });
}

function key(name: string, on: Element | null = container.querySelector(".as-ds-calendar")): void {
  act(() => {
    on?.dispatchEvent(new page.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
}

function grid(): Element | null {
  return container.querySelector(".as-ds-calendar__grid");
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
});

describe("Calendar features", () => {
  // Catches a feature module loaded for a calendar that turned none on, which would put its code on every calendar page.
  it("loads no feature module for a calendar given none of their props", async () => {
    render(
      <>
        <div className="bare">{calendar({ events: [PLAN] })}</div>
        <div className="layered">{calendar({ layers: [] })}</div>
      </>,
    );
    // The layered calendar's module loading shows a bare one had the same time to load its own.
    await waitForRender(() => {
      expect(container.querySelector(".layered .as-ds-calendar__rail")).not.toBeNull();
    });
    expect(record.loaded).toEqual(["layers"]);
    expect(container.querySelector(".bare .as-ds-calendar__rail")).toBeNull();
    expect(container.querySelector(".bare .test-overlay")).toBeNull();
  });

  // Catches a loaded feature whose panel, overlay, popup action, key or event class the calendar does not draw, and a feature key or class that takes the place of one of the calendar's own.
  it("draws a loaded feature's rail panel, overlay, popup actions and keys, the calendar's own keys first", async () => {
    render(calendar({ layers: [], events: [PLAN] }));
    await waitForRender(() => {
      expect(container.querySelector('.as-ds-calendar__rail-panel[aria-label="Calendars"]')?.textContent).toBe("Legend for the month");
    });
    expect(container.querySelector(".as-ds-calendar__rail")?.nextElementSibling?.querySelector(".as-ds-calendar__grid")).not.toBeNull();
    expect(container.querySelector(".test-overlay")).not.toBeNull();

    // No eventPanel: the feature's action alone makes the event open a popup.
    const plan = grid()?.querySelector('[data-event-id="plan"]') as Control | null;
    expect(plan?.getAttribute("aria-haspopup")).toBe("dialog");
    // A feature's event class sits beside the calendar's own, never in its place.
    expect(plan?.classList.contains("test-mark")).toBe(true);
    expect(plan?.classList.contains("as-ds-calendar__event-box")).toBe(true);
    act(() => {
      plan?.click();
    });
    const action = [...container.querySelectorAll(".as-ds-calendar__popup-actions button")].find(
      (each) => each.textContent === "Duplicate",
    ) as Control | undefined;
    expect(action).toBeDefined();
    act(() => {
      action?.click();
    });
    expect(record.ran).toEqual(["duplicate plan"]);
    expect(container.querySelector(".as-ds-calendar__popup")).toBeNull();

    key("g");
    key("]");
    key("t");
    expect(record.ran).toEqual(["duplicate plan", "g"]);
    expect(container.querySelector(".as-ds-calendar__title")?.textContent).toBe("November 2026");
    // The context's openPopup opens an event as choosing it does.
    key("o");
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__popup")?.textContent).toContain("Planning");
    });
  });

  // Catches a narrow calendar that squeezes the rail beside the grid instead of folding each panel above it.
  it("folds each rail panel above the grid, behind a disclosure, when the calendar is narrow", async () => {
    const measured = vi.spyOn(page.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const wide = this.classList.contains("as-ds-calendar") ? 500 : 0;
      return { x: 0, y: 0, left: 0, top: 0, right: wide, bottom: 0, width: wide, height: 0, toJSON: () => ({}) } as never;
    });
    try {
      render(calendar({ layers: [] }));
      await waitForRender(() => {
        expect(container.querySelector(".as-ds-calendar__rail--compact")?.textContent).toContain("Calendars");
      });
      expect(container.querySelector(".as-ds-calendar__rail-panel")).toBeNull();
      expect(container.querySelector(".as-ds-calendar__rail--compact button")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      measured.mockRestore();
    }
  });

  // Catches a server or hydrating render that draws a feature the server cannot have loaded, so hydration mismatches.
  it("draws no feature on the server or while hydrating, and draws it once hydrated", async () => {
    const html = renderToString(<AnnouncerProvider>{calendar({ layers: [] })}</AnnouncerProvider>);
    expect(html).not.toContain("as-ds-calendar__rail");
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is React's own server render of literals in this file, never ingested input; hydration needs it in place
    container.innerHTML = html;
    const recovered: unknown[] = [];
    act(() => {
      root = hydrateRoot(container as unknown as Parameters<typeof hydrateRoot>[0], <AnnouncerProvider>{calendar({ layers: [] })}</AnnouncerProvider>, {
        onRecoverableError: (error) => recovered.push(error),
      });
    });
    expect(recovered).toEqual([]);
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__rail")).not.toBeNull();
    });
  });

  // Catches a feature view drawn by FullCalendar before the plugins that draw it have loaded, or a wait that shows the wrong shape.
  it("holds a view a feature supplies, drawing its skeleton, until the feature has loaded", async () => {
    render(calendar({ views: ["month", "agenda"], view: "agenda", events: [PLAN], date: "2026-11-18" }));
    expect(container.querySelector('.as-ds-calendar__skeleton[data-view="agenda"]')).not.toBeNull();
    expect(grid()?.children).toHaveLength(0);
    // The agenda cannot be chosen until it can be drawn.
    expect(container.querySelector(".as-ds-calendar__views")).toBeNull();
    record.release();
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__skeleton")).toBeNull();
      expect(grid()?.textContent).toContain("Planning");
    });
    expect([...container.querySelectorAll(".as-ds-calendar__views button")].map((each) => each.textContent)).toEqual(["Month", "Agenda"]);
  });

  // Catches an event marked not editable, or one that opens a link, that a pointer could still drag once a feature turns moving on.
  it("keeps an event marked not editable, and one with an href, from moving when a feature lets events move", async () => {
    const fixed: CalendarEvent = { ...PLAN, id: "fixed", title: "Fixed", editable: false };
    const linked: CalendarEvent = { ...PLAN, id: "linked", title: "Linked", href: "/briefs/7" };
    render(calendar({ layers: [], events: [PLAN, fixed, linked] }));
    await waitForRender(() => {
      expect(grid()?.querySelector('[data-event-id="plan"]')?.classList.contains("test-mark")).toBe(true);
    });
    const draggable = (id: string): boolean | undefined => grid()?.querySelector(`[data-event-id="${id}"]`)?.classList.contains("test-draggable");
    expect([draggable("plan"), draggable("fixed"), draggable("linked")]).toEqual([true, false, false]);
  });

  // Catches a day number in the year that stays in the year, or opens a view the calendar does not offer.
  it("opens a day chosen in the year as its day, else its week, else its month", async () => {
    const places: { view: string; date: string }[] = [];
    render(
      <>
        <div className="all">{calendar({ views: ["day", "week", "month", "year"], view: "year", date: "2026-11-18", onNavigate: (place) => places.push(place) })}</div>
        <div className="weeks">{calendar({ views: ["week", "month", "year"], view: "year", date: "2026-11-18", onNavigate: (place) => places.push(place) })}</div>
        <div className="months">{calendar({ views: ["month", "year"], view: "year", date: "2026-11-18", onNavigate: (place) => places.push(place) })}</div>
      </>,
    );
    record.release();
    await waitForRender(() => {
      expect(container.querySelectorAll('.as-ds-calendar__day-button[data-date="2026-03-04"]')).toHaveLength(3);
    });
    for (const which of ["all", "weeks", "months"]) {
      act(() => {
        (container.querySelector(`.${which} .as-ds-calendar__day-button[data-date="2026-03-04"]`) as Control | null)?.click();
      });
    }
    expect(places).toEqual([
      { view: "day", date: "2026-03-04" },
      { view: "week", date: "2026-03-04" },
      { view: "month", date: "2026-03-04" },
    ]);
  });

  // Catches a phone opening on a month of counts, the switch to the agenda heard as a navigation or overriding an app's chosen view, or the app told to fetch the month it never drew.
  it("opens an uncontrolled calendar measured compact on the agenda, unannounced and without onNavigate", async () => {
    const measured = vi.spyOn(page.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const wide = this.classList.contains("as-ds-calendar") ? 500 : 0;
      return { x: 0, y: 0, left: 0, top: 0, right: wide, bottom: 0, width: wide, height: 0, toJSON: () => ({}) } as never;
    });
    const navigations: unknown[] = [];
    const ranges: CalendarRangeChange[] = [];
    try {
      render(
        <>
          <div className="own">
            {calendar({ views: ["month", "agenda"], events: [PLAN], onNavigate: (place) => navigations.push(place), onRangeChange: (range) => ranges.push(range) })}
          </div>
          <div className="chosen">{calendar({ views: ["month", "agenda"], defaultView: "month" })}</div>
          <div className="unoffered">{calendar({ views: ["month", "week"] })}</div>
        </>,
      );
      record.release();
      await waitForRender(() => {
        expect(container.querySelector(".own .as-ds-calendar__grid")?.textContent).toContain("Planning");
      });
      const drawn = (which: string): string | null | undefined => container.querySelector(`.${which} .as-ds-calendar__grid`)?.getAttribute("data-view");
      expect([drawn("own"), drawn("chosen"), drawn("unoffered")]).toEqual(["agenda", "month", "month"]);
      expect(navigations).toEqual([]);
      // The agenda's one week, Sunday 15 to Saturday 21 November, and no month before it.
      expect(ranges.map((range) => [range.start, range.end])).toEqual([["2026-11-15", "2026-11-21"]]);
      expect(container.querySelector('[data-cf="announcer"]')?.textContent ?? "").toBe("");
    } finally {
      measured.mockRestore();
    }
  });

  // Catches a failed chunk that breaks the calendar, retries on every render, or fails without a word to the app's error reporting.
  it("reports a module that failed to load once, and draws the calendar without it", async () => {
    const reported: unknown[] = [];
    vi.stubGlobal("reportError", (error: unknown) => reported.push(error));
    try {
      render(
        <>
          {calendar({ onCreate: () => {} })}
          {calendar({ onCreate: () => {} })}
        </>,
      );
      await waitForRender(() => {
        expect(reported).toHaveLength(1);
      });
      act(() => {
        root?.render(<AnnouncerProvider>{calendar({ onCreate: () => {} })}</AnnouncerProvider>);
      });
      expect(reported).toHaveLength(1);
      expect(String((reported[0] as { message?: string }).message)).toContain('"editing"');
      expect(record.loaded.filter((id) => id === "editing")).toHaveLength(1);
      expect(grid()?.children.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * The `miniMonth` feature (lane D): `research/calendar/FEATURES.md`
 * "miniMonth". Turned on by `miniMonth`. It adds a small month to the side
 * rail, below the panels of the features before it: today marked, the days
 * the calendar draws marked, and choosing a day moving the calendar there in
 * its current view.
 *
 * The month follows the calendar's focused day whenever that day changes,
 * and keeps its own place otherwise, so its previous and next look ahead
 * without moving the calendar. Its keyboard is the WAI-ARIA date grid: one
 * day in the tab order, arrows by day and week, Home and End to the week's
 * ends, PageUp and PageDown by month and with Shift by year.
 */
import { IconButton } from "@carbon/react";
import { ChevronLeft, ChevronRight } from "@carbon/react/icons/index.js";
import { useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { useFocusOnceRendered } from "../../focus.js";
import { formatInZone } from "../../zone.js";
import { LOCALE, addMonths, dayLabel, monthGrid, monthOf, stepFor, viewTitle, type CalendarView, type Weekday } from "../days.js";
import { useHeldKeyAnnounce } from "../held-key.js";
import type { CalendarFeature, RailPanel } from "./types.js";

/** The panel's name, and its disclosure's text when the calendar is narrow. */
const LABEL = "Month";

/** A day string as its noon in UTC, which `formatInZone` writes as that day in "UTC". */
function noon(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

/** A month grid's days as its weeks, seven days each. */
function weeksOf(days: readonly string[]): string[][] {
  return Array.from({ length: days.length / 7 }, (_, index) => days.slice(index * 7, index * 7 + 7));
}

/** The day `key` moves the focused day to, PageUp and PageDown with Shift by a year; `null` for a key the grid leaves alone. */
function stepOf(event: KeyboardEvent, day: string, weekStart: Weekday): string | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.shiftKey) {
    if (event.key === "PageUp") return addMonths(day, -12);
    if (event.key === "PageDown") return addMonths(day, 12);
    return null;
  }
  return stepFor(event.key, day, weekStart);
}

interface MiniMonthProps {
  /** The calendar's focused day, which the month follows whenever it changes. */
  day: string;
  today: string;
  /** The days the calendar draws. */
  days: readonly string[];
  view: CalendarView;
  weekStart: Weekday;
  navigate(view: CalendarView, day: string): void;
  announce(text: string): void;
}

function MiniMonth({ day, today, days, view, weekStart, navigate, announce }: MiniMonthProps): ReactNode {
  const id = useId();
  const titleId = `${id}-title`;
  // The day in the tab order; always in the month shown, so the month is the month of it.
  const [focused, setFocused] = useState(day);
  const [followed, setFollowed] = useState(day);
  if (followed !== day) {
    setFollowed(day);
    setFocused(day);
  }
  const focus = useFocusOnceRendered<HTMLButtonElement>();
  const shown = monthOf(focused);
  const title = viewTitle("month", [], shown);
  const grid = useMemo(() => weeksOf(monthGrid(shown, weekStart)), [shown, weekStart]);
  const drawn = useMemo(() => new Set(days), [days]);

  const announceMonth = useHeldKeyAnnounce(announce);
  /** Moves the month by whole months, the focused day with it, and says the month it shows. */
  const step = (months: number): void => {
    const to = addMonths(focused, months);
    setFocused(to);
    announceMonth(viewTitle("month", [], monthOf(to)));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTableElement>): void => {
    const to = stepOf(event, focused, weekStart);
    if (to === null) return;
    // Handled here, so the calendar's own keys and the page-wide ones leave it alone.
    event.preventDefault();
    setFocused(to);
    focus.request();
  };

  return (
    <div className="as-ds-calendar-mini-month">
      <div className="as-ds-calendar-mini-month__header">
        <p id={titleId} className="as-ds-calendar-mini-month__title">
          {title}
        </p>
        <IconButton
          kind="ghost"
          size="sm"
          label="Previous month"
          align="bottom"
          onClick={() => {
            step(-1);
          }}
        >
          <ChevronLeft />
        </IconButton>
        <IconButton
          kind="ghost"
          size="sm"
          label="Next month"
          align="bottom-end"
          onClick={() => {
            step(1);
          }}
        >
          <ChevronRight />
        </IconButton>
      </div>
      <table role="grid" className="as-ds-calendar-mini-month__grid" aria-labelledby={titleId} onKeyDown={onKeyDown}>
        <thead>
          <tr>
            {(grid[0] ?? []).map((each) => (
              <th key={each} scope="col" abbr={formatInZone(noon(each), { timeZone: "UTC", locale: LOCALE, weekday: "long" })}>
                {formatInZone(noon(each), { timeZone: "UTC", locale: LOCALE, weekday: "narrow" })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.map((week) => (
            // A week is keyed by its first day, so a week two months share keeps its buttons, and focus, across the turn of the month.
            <tr key={week[0]}>
              {week.map((each) => {
                const classes = ["as-ds-calendar-mini-month__day"];
                if (monthOf(each) !== shown) classes.push("as-ds-calendar-mini-month__day--outside");
                if (drawn.has(each)) classes.push("as-ds-calendar-mini-month__day--drawn");
                if (each === day) classes.push("as-ds-calendar-mini-month__day--focused");
                if (each === today) classes.push("as-ds-calendar-mini-month__day--today");
                return (
                  <td key={each} role="gridcell" aria-selected={each === day}>
                    <button
                      ref={each === focused ? focus.ref : undefined}
                      type="button"
                      className={classes.join(" ")}
                      tabIndex={each === focused ? 0 : -1}
                      aria-label={dayLabel(each)}
                      aria-current={each === today ? "date" : undefined}
                      onClick={() => {
                        setFocused(each);
                        focus.request();
                        navigate(view, each);
                      }}
                    >
                      {String(Number(each.slice(8)))}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MiniMonthFeature: CalendarFeature = ({ context, frame, next }) => {
  const { day, today, days, view, weekStart, navigate, announce } = context;
  const passed = useMemo(() => {
    const panel: RailPanel = {
      id: "miniMonth",
      label: LABEL,
      content: <MiniMonth day={day} today={today} days={days} view={view} weekStart={weekStart} navigate={navigate} announce={announce} />,
    };
    return { ...frame, rail: [...frame.rail, panel] };
  }, [frame, day, today, days, view, weekStart, navigate, announce]);
  return next(passed);
};

export default MiniMonthFeature;

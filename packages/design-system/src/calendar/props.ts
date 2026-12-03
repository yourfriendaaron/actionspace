/**
 * The `Calendar`'s props and the types they name, in a module of their own so
 * the calendar's opt-in features (`./features/`) read them without importing
 * the calendar.
 */
import type { ReactNode } from "react";
import type { ScreenStateDescriptor } from "../states.js";
import type {
  CalendarEvent,
  CalendarEventChange,
  CalendarLayer,
  CalendarRange,
  CalendarRangeChange,
  CalendarSlot,
  CalendarView,
  Weekday,
  WorkingHours,
} from "./days.js";

/** Where the reader went: the view and the focused team day, `YYYY-MM-DD`. */
export interface CalendarPlace {
  view: CalendarView;
  date: string;
}

/** A read the calendar's events could not come from, drawn in the grid's place (`DSN-09`). */
export type CalendarFailure = Extract<ScreenStateDescriptor, { kind: "error" | "denied" | "frozen" | "overLimit" }>;

/** A second zone the time grids label each hour in, beside the team zone. */
export interface CalendarSecondZone {
  /** An IANA zone: "Europe/London". */
  timeZone: string;
  /** What the axis header calls it; the zone's short name when none is given. */
  label?: string;
}

export interface CalendarProps {
  /** Names the calendar for a screen reader: "Team calendar". */
  label: string;
  /** The events to draw; the calendar shows those on the shown days. One with no start or end is left off. */
  events: readonly CalendarEvent[];
  /**
   * The empty state when no event falls on the shown days (`DSN-09`): what
   * would be here ("meetings") and how to add the first one.
   */
  empty: { of: string; firstStep: string };
  /** The team's IANA zone; the `ZoneProvider`'s where none is given. */
  timeZone?: string;
  /**
   * The views the reader can switch between, shown in the order day, work
   * week, week, month, year, agenda; day, work week, week and month when none
   * is given. With one, the switcher is not drawn, so an app with its own week
   * screen offers only `["month"]`. Naming `year` or `agenda` loads the views
   * that draw them.
   */
  views?: readonly CalendarView[];
  /** The view shown; the calendar keeps its own when none is given. */
  view?: CalendarView;
  /**
   * The view an uncontrolled calendar opens on: the month when none is given
   * and the month is offered, else the first view offered. A work week that
   * would hide today (a weekend) opens as the week instead.
   */
  defaultView?: CalendarView;
  /** The focused team day, `YYYY-MM-DD`; today when none is given. */
  date?: string;
  /** Called when the reader moves to another view or day. */
  onNavigate?: (place: CalendarPlace) => void;
  /**
   * Called once the calendar has mounted and whenever the days it draws
   * change, never twice for the same days, with those days and the days one
   * step before and after, so the app can fetch the events ahead.
   */
  onRangeChange?: (range: CalendarRangeChange) => void;
  /** The selected days; `null` for none. Leave it out and the calendar keeps its own. */
  selection?: CalendarRange | null;
  /** Called with each new selection, from the keyboard or a pointer. */
  onSelectionChange?: (selection: CalendarRange | null) => void;
  /**
   * Called with an event's id when the reader opens it (an event with no
   * `href`), and the occurrence's start for an occurrence of a series.
   */
  onEventSelect?: (id: string, occurrence?: string) => void;
  /**
   * The app's own content and actions for an open event, drawn in its popup
   * under the time, the `secondary` line and the repeat mark. Given, an event
   * with no `href` opens a popup when chosen; not given, it opens none unless
   * a feature offers an action for it.
   */
  eventPanel?: (event: CalendarEvent) => ReactNode;
  /** The app's own controls, at the toolbar's end after the view switcher, in reading and focus order. */
  toolbar?: ReactNode;
  /** The first day of the week, Sunday 0. Sunday when none is given. */
  weekStart?: Weekday;
  /** The working days and hours; Monday to Friday, nine to five, when none is given or they do not read. */
  workingHours?: WorkingHours;
  /** Events a month day shows before "+N more" opens the rest; three when none is given. */
  dayMaxEvents?: number;
  /** Tints the days before today, so what has passed reads apart from what is to come. */
  shadePast?: boolean;
  /** The events are still on their way: a skeleton in the grid's place once the wait runs past a moment. */
  loading?: boolean;
  /** The events could not be read: this state in the grid's place, so an empty grid never stands for free time. */
  failure?: CalendarFailure;
  /** The instant that is now; the clock's when none is given. Fix it to render the same markup twice. */
  now?: Date;
  /**
   * The layers events belong to, an event naming its layer by `layer`: a
   * "Calendars" legend in the side rail shows or hides each, and is the key
   * to their colours. Each layer's label joins its events' names. When no
   * layer sets a `color`, each gives its events a dot in the next of Carbon's
   * fourteen categorical colours, in the order listed (a kind of activity:
   * email, meeting, call); past the fourteenth, a layer takes no colour. When
   * any layer sets a `color`, none takes a category. An empty list draws no
   * legend; a layer colour outside `CALENDAR_EVENT_COLORS` is refused with a
   * `DesignSystemRefusal`.
   */
  layers?: readonly CalendarLayer[];
  /** What the layers' legend and its rail panel are called: "Activity". "Calendars" when none is given. */
  layersLabel?: string;
  /** The ids of the hidden layers. Leave it out and the calendar keeps its own, every layer shown. */
  hiddenLayers?: readonly string[];
  /** Called with the hidden layers' ids each time the reader shows or hides one. */
  onHiddenLayersChange?: (hidden: string[]) => void;
  /**
   * Lets the reader move and resize events, by pointer and keyboard, and
   * called with each change. Return `false`, reject or throw to put the event
   * back; while a returned promise is pending the event shows at its new place.
   * A thrown error or rejection reaches `reportError` and is announced
   * "Couldn't move <title>"; `false` is announced the same and reports
   * nothing. Undo sends the original change with `start` and `end` swapped back.
   */
  onEventChange?: (change: CalendarEventChange) => boolean | void | Promise<boolean | void>;
  /**
   * Lets the reader create an event by dragging across empty time or pressing
   * `c`, called with the span chosen. `c` is bound only with it, and creates
   * on the focused day: the next hour when that day is today, else the first
   * working hour.
   */
  onCreate?: (slot: CalendarSlot) => void;
  /** Adds a small month to the side rail that moves the calendar to the day chosen. */
  miniMonth?: boolean;
  /** Labels each hour of the time grids in a second zone beside the team zone. */
  secondZone?: CalendarSecondZone;
  /**
   * Binds the calendar's keys page-wide, not only while focus is inside it:
   * `t`, `j` or `n`, `k` or `p`, a letter per offered view and `?` for a list
   * of them all. A key typed in a field, a menu or a dialog is left alone.
   */
  shortcuts?: boolean;
}

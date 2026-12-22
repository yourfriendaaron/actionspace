/**
 * The interface between the calendar and its opt-in features
 * (`research/calendar/FEATURES.md`). A feature module's default export is a
 * `CalendarFeature`; the calendar loads it with `import()` only when its
 * props turn it on, and renders the loaded features as a chain, each one
 * adding to the frame and rendering `next` with it.
 *
 * A feature module never imports `../calendar.js`: `buildAppUi` resolves an
 * import of it to the split wrapper, which would pull the calendar's chunk
 * into the feature's, and the calendar imports the features' loaders. The
 * props are in `../props.js`.
 */
import type { ReactNode } from "react";
import type { CalendarOptions, PluginInput } from "@fullcalendar/react";
import type { CalendarProps } from "../props.js";
import type { CalendarEvent, CalendarRange, CalendarView, Weekday, WorkingHours } from "../days.js";

/** The ids of the opt-in features, in the order the chain runs them. */
export const FEATURE_ORDER = ["recurrence", "layers", "views", "editing", "miniMonth", "zones"] as const;
export type FeatureId = (typeof FEATURE_ORDER)[number];

/** A key the calendar binds: within the calendar always, and page-wide with `shortcuts`. */
export interface CalendarShortcut {
  /** The key as `KeyboardEvent.key` reports it, such as `z` or `ArrowLeft`. A key the calendar binds itself is never offered to a feature. */
  key: string;
  /** What it does, as the shortcut help lists it: "Undo the last change". */
  label: string;
  run(): void;
}

/** A button at the foot of the event popup. */
export interface PopupAction {
  id: string;
  label: string;
  /** Called with the chosen event, an occurrence for a series; the popup closes first, focus left to the action. */
  run(event: CalendarEvent): void;
}

/** A panel in the side rail: beside the grid at 672 px and wider, else above it behind a disclosure labelled `label`. */
export interface RailPanel {
  /** Stable across renders, the panel's React key. */
  id: string;
  /** The panel's accessible name, and its disclosure's text when the calendar is narrow: "Calendars". */
  label: string;
  content: ReactNode;
}

/** What a feature reads and the calendar's own actions, the same for every feature in one render. */
export interface FeatureContext {
  readonly props: CalendarProps;
  /** The team zone the calendar draws in. */
  readonly timeZone: string;
  /** The instant that is now: `props.now`, else the clock as last read, on a move or as the team's date turned. */
  readonly now: Date;
  /** Today in the team zone, `YYYY-MM-DD`. */
  readonly today: string;
  readonly view: CalendarView;
  /** The focused day the drawn range is placed on. */
  readonly day: string;
  /** The drawn days, in order. */
  readonly days: readonly string[];
  /** The drawn range: its first day and its last, both included. */
  readonly range: CalendarRange;
  readonly weekStart: Weekday;
  /** The working days and hours, read through `workingHoursOr`. */
  readonly workingHours: WorkingHours;
  /** True when the calendar is narrower than 672 px; false until it is measured, and on the server. */
  readonly compact: boolean;
  /** Moves the calendar, as its own toolbar does: through `onNavigate` when controlled, announced. */
  navigate(view: CalendarView, day: string): void;
  /** Reads `text` out through the app's polite announcer. */
  announce(text: string): void;
  /** Opens the popup on an event drawn now, as choosing it does; does nothing when it is not drawn. */
  openPopup(id: string, occurrence?: string): void;
}

/** What the chain builds: the calendar draws from the last frame. */
export interface FeatureFrame {
  /** Added to FullCalendar's plugins; keep each plugin object stable across renders. */
  readonly plugins: readonly PluginInput[];
  /** Spread over FullCalendar's options, after the calendar's own. */
  readonly options: Readonly<Partial<CalendarOptions>>;
  readonly events: readonly CalendarEvent[];
  readonly views: readonly CalendarView[];
  readonly rail: readonly RailPanel[];
  readonly overlay: readonly ReactNode[];
  /** The actions offered in the popup of `event`, by the features before. */
  popupActions(event: CalendarEvent): readonly PopupAction[];
  readonly shortcuts: readonly CalendarShortcut[];
}

export interface FeatureProps {
  readonly context: FeatureContext;
  readonly frame: FeatureFrame;
  /** Renders the rest of the chain with this frame; a feature renders it once, always. */
  next(frame: FeatureFrame): ReactNode;
}

/** A feature: a component that may use hooks and renders `next` with its additions. */
export type CalendarFeature = (props: FeatureProps) => ReactNode;

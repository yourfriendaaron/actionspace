/**
 * `Calendar`: a day, work-week and week time grid beside a month grid, built
 * on FullCalendar 7 (MIT) and styled by the opt-in `calendar.scss`. Generic:
 * it draws the events an app hands it and reports what the reader chose; it
 * holds no app data and fetches nothing (`DSN-10`).
 *
 * The month grid keeps one tab stop: the focused day, moved by arrows, Home,
 * End, Page Up and Page Down. Enter on one day and Enter on another selects
 * the run between them, Shift with an arrow extends it, and a pointer drag
 * does the same; the selection is the app's to hold (`selection` plus
 * `onSelectionChange`) or the calendar's own. Every step is said through the
 * app's one announcer (`DSN-24`). Days are the team's (`DSN-26`): an event
 * lands on the team day it happens on, whatever the browser's zone.
 *
 * With `eventPanel`, choosing an event with no `href` opens its popup, a
 * dialog named by the event's title that takes focus and hands it back to the
 * event on Escape or Close, with the app's own content and actions for the
 * event in it. Without it, choosing such an event calls `onEventSelect`.
 *
 * Under 42rem of its own width the month shows a count on each day, the
 * events hidden, and lists the focused day's events below the grid (`DSN-21`).
 *
 * Opt-in features (`research/calendar/FEATURES.md`) load with `import()`
 * only when their props turn them on, and run as a chain of components
 * (`./features/`): `Calendar` holds the state and the features' context, and
 * `CalendarDrawing`, the chain's end, draws from the last frame. A calendar
 * given none of their props draws exactly what it drew before them.
 */
import {
  Accordion,
  AccordionItem,
  Button,
  ContentSwitcher,
  Heading,
  IconButton,
  Link,
  Modal,
  Popover,
  PopoverContent,
  Select,
  SelectItem,
  Switch,
  Tooltip,
  useTheme,
} from "@carbon/react";
import { ChevronLeft, ChevronRight, Close, Repeat, Time } from "@carbon/react/icons/index.js";
import FullCalendar from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/react/daygrid";
import interactionPlugin from "@fullcalendar/react/interaction";
import timeGridPlugin from "@fullcalendar/react/timegrid";
import formaTheme from "@fullcalendar/react/themes/forma";
import type { DateSelectInfo, DayCellInfo, EventClickInfo, EventDisplayInfo, EventInput } from "@fullcalendar/react";
import {
  addTransitionType,
  Fragment,
  startTransition,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  ViewTransition,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useAnnounce } from "../announce.js";
import { addCalendarDays, teamDate } from "../app/team-zone.js";
import { useHeldKeyAnnounce } from "./held-key.js";
import { useFocusOnceRendered } from "../focus.js";
import { onSessionEnd } from "../live/resources.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "../refusals.js";
import { ScreenState } from "../states.js";
import { formatInZone, useZoneOr } from "../zone.js";
import {
  CALENDAR_EVENT_COLORS,
  between,
  dayLabel,
  DEFAULT_WORKING_HOURS,
  drawable,
  daysWithin,
  eventSpan,
  eventsOn,
  eventTime,
  halfHours,
  continuedLabel,
  isAllDay,
  layerMarks,
  LOCALE,
  offeredViews,
  openingView,
  rangeChange,
  rangeLabel,
  stepFor,
  stepView,
  viewDays,
  viewTitle,
  undrawnReason,
  visibleHours,
  whenLabel,
  workingHoursOr,
  zoneLine,
  type CalendarEvent,
  type CalendarRange,
  type CalendarView,
  type LayerMark,
  type Weekday,
  type WorkingHours,
  keyFor,
  keyOf,
} from "./days.js";
import type { CalendarPlace, CalendarProps } from "./props.js";
import { reportOnce } from "./report.js";
import { FEATURE_ORDER, FEATURE_VIEWS, featuresFor, useLoadedFeatures } from "./features/index.js";
import type { CalendarFeature, CalendarShortcut, FeatureContext, FeatureFrame, PopupAction } from "./features/types.js";
import { CalendarSkeleton, useLoadingShown } from "./skeleton.js";

export type { CalendarFailure, CalendarPlace, CalendarProps, CalendarSecondZone } from "./props.js";

const VIEW_LABELS: Record<CalendarView, string> = {
  month: "Month",
  week: "Week",
  workWeek: "Work week",
  day: "Day",
  year: "Year",
  agenda: "Agenda",
};
/** The views a day chosen in the year opens, the first offered. */
const YEAR_OPENS: readonly CalendarView[] = ["day", "week", "month"];
const UNIT: Record<CalendarView, string> = { month: "month", week: "week", workWeek: "week", day: "day", year: "year", agenda: "week" };
const FC_VIEW: Record<CalendarView, string> = {
  month: "dayGridMonth",
  week: "timeGridWeek",
  workWeek: "timeGridWeek",
  day: "timeGridDay",
  year: "multiMonthYear",
  agenda: "listWeek",
};
/** The view keys the calendar binds with no opt-in, each with the views it goes to, the first offered. */
const SHIPPED_VIEW_KEYS: Readonly<Record<string, readonly CalendarView[]>> = { d: ["day"], w: ["workWeek", "week"], m: ["month"] };
/** The view keys with `shortcuts`. */
const VIEW_KEYS: Readonly<Record<string, readonly CalendarView[]>> = {
  d: ["day"],
  w: ["week", "workWeek"],
  x: ["workWeek"],
  m: ["month"],
  y: ["year"],
  a: ["agenda"],
};
/** Events a month day shows before "+N more" opens the rest. */
const DAY_MAX_EVENTS = 3;
/** A half hour's row, Carbon's `spacing-06`, so a day of working hours fits a screen. */
const SLOT_MIN_HEIGHT = 24;
/** A block this short or shorter, an hour in compact rows, shows the one-line face. */
const EVENT_SHORT_HEIGHT = 40;
/** The view transition type a move to other dates runs under; the grid crossfades on it. */
const RANGE_STEP = "calendar-range";
/** The room a popup needs beside its event before it goes to the other side, or below on a phone. */
const POPUP_ROOM = { inline: 352, block: 480, phone: 672 } as const;
/** Narrower than this, 42rem, the calendar is compact: the month shows counts and the rail's panels sit above the grid. */
const COMPACT_WIDTH = 672;
/** The class every event element carries from its first render, so a press on it is known before FullCalendar's mount callback runs. */
const EVENT_BOX = "as-ds-calendar__event-box";
/** The class a list-item event (a month's timed line, an agenda row) carries, whose own dot FullCalendar draws. */
const LIST_ITEM = "as-ds-calendar__list-item";

const PLUGINS = [formaTheme, dayGridPlugin, timeGridPlugin, interactionPlugin];

const NEW_TAB = " (opens in a new tab)";
/** The least room a hint keeps from the page's edges. */
const HINT_MARGIN = 10;
/** How many drawn ranges keep their last events, so a reader going back and forth between views sees each held while it reads again. */
const RANGES_HELD = 4;

/** The hint's bubble, as the calendar places it on screen. */
interface HintBox {
  closest(selector: string): HintBox | null;
  getBoundingClientRect(): Box & { bottom: number };
  readonly style: { translate: string; maxBlockSize: string; overflowY: string };
}

/** An event's hint as shown: its text, and the event's box in the calendar. */
interface Hinted {
  text: string;
  box: { left: number; top: number; width: number; height: number };
}

/**
 * The room a bubble has above and below its event, less the `gap` its caret
 * keeps and the page's margin, and the side it sits on: above when it fits,
 * else below when it fits, else the side with more room.
 */
function hintRoom(event: { top: number; bottom: number }, height: number, gap: number): { align: "top" | "bottom"; top: number; bottom: number } {
  const top = Math.max(0, Math.floor(event.top - gap - HINT_MARGIN));
  const bottom = Math.max(0, Math.floor((page.innerHeight ?? Number.POSITIVE_INFINITY) - event.bottom - gap - HINT_MARGIN));
  return { align: height <= top ? "top" : height <= bottom || bottom > top ? "bottom" : "top", top, bottom };
}

/** Whether `element` is in the hint's bubble. */
function inHint(element: Drawn | null): boolean {
  return element !== null && typeof element.closest === "function" && element.closest(".as-ds-calendar__hint-anchor") !== null;
}

/**
 * An event's hint, shown at once in Carbon's tooltip over the event the
 * pointer rests on or focus is in. The browser's own `title` is not used: its
 * tooltip waits before it shows and never shows on focus. The calendar hands
 * it what to show through `showRef`, so only this redraws on a hover.
 */
function CalendarHint({ showRef }: { showRef: { current: (next: Hinted | null) => void } }): ReactNode {
  const [hinted, setHinted] = useState<Hinted | null>(null);
  const [align, setAlign] = useState<"top" | "bottom">("top");
  const hintRef = useRef<HintBox | null>(null);
  const anchorRef = useRef<HintBox | null>(null);
  const turned = useRef<Hinted | null>(null);
  useLayoutEffect(() => {
    showRef.current = (next) => {
      setHinted((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    return () => {
      showRef.current = () => undefined;
    };
  }, [showRef]);
  // Kept on screen at any size, before it paints: the bubble sits on the side
  // of its event it fits, or the roomier one, cut to that room and
  // scrolling; it is at most the page's width less a margin, and slides along
  // its event's edge until it fits; its caret stays on the event.
  useLayoutEffect(() => {
    const content = hintRef.current?.closest(".cds--popover-content") ?? null;
    const anchor = anchorRef.current?.getBoundingClientRect();
    if (content === null || anchor === undefined) return;
    content.style.translate = "";
    content.style.maxBlockSize = "";
    content.style.overflowY = "";
    const natural = content.getBoundingClientRect();
    const gap = align === "top" ? anchor.top - natural.bottom : natural.top - anchor.bottom;
    const room = hintRoom(anchor, natural.height, Math.max(0, gap));
    // Placed again once drawn on that side, once per hint, so a pixel's difference between the sides never flips it back.
    if (room.align !== align && turned.current !== hinted) {
      turned.current = hinted;
      setAlign(room.align);
      return;
    }
    const cap = room[align];
    if (natural.height > cap) {
      content.style.maxBlockSize = `${String(cap)}px`;
      content.style.overflowY = "auto";
    }
    const rect = content.getBoundingClientRect();
    const width = page.innerWidth ?? Number.POSITIVE_INFINITY;
    const shift = rect.left < HINT_MARGIN ? HINT_MARGIN - rect.left : rect.right > width - HINT_MARGIN ? width - HINT_MARGIN - rect.right : 0;
    if (shift !== 0) content.style.translate = `${String(Math.round(shift))}px 0`;
  }, [hinted, align]);
  // The bubble is laid over where its event was drawn: a resize moves the event, so the hint goes until the next hover.
  // Escape puts it away wherever focus is, without moving the pointer or focus.
  useEffect(() => {
    if (hinted === null) return;
    const hide = (): void => {
      setHinted(null);
    };
    const onKey = (event: { key: string }): void => {
      if (event.key === "Escape") hide();
    };
    page.addEventListener?.("resize", hide);
    page.document?.addEventListener("keydown", onKey, true);
    return () => {
      page.removeEventListener?.("resize", hide);
      page.document?.removeEventListener("keydown", onKey, true);
    };
  }, [hinted]);
  if (hinted === null) return null;
  return (
    <div
      ref={(element) => {
        anchorRef.current = element as unknown as HintBox | null;
      }}
      className="as-ds-calendar__popup-anchor as-ds-calendar__hint-anchor"
      style={{ left: hinted.box.left, top: hinted.box.top, width: hinted.box.width, height: hinted.box.height }}
      // The event's name already says the hint, so a screen reader does not hear it twice.
      aria-hidden="true"
    >
      <Popover className="as-ds-calendar__popup-box" open align={align} highContrast dropShadow={false}>
        <span className="as-ds-calendar__popup-trigger" />
        <PopoverContent>
          <span
            ref={(element) => {
              hintRef.current = element as unknown as HintBox | null;
            }}
            className="as-ds-calendar__hint"
          >
            {hinted.text}
          </span>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** A hint FullCalendar draws no `title` for: its type asks for a string, and it passes on whatever it is given. */
const NO_TITLE = (() => undefined) as unknown as (count: number) => string;

/** "+N more" as seen, named "+N more events" for a screen reader, as the link carries no title to say it. */
function moreLinkContent(info: { text: string }): ReactNode {
  return (
    <>
      {info.text}
      <span className="cds--visually-hidden"> events</span>
    </>
  );
}

/** What a key press is ignored on: a field being typed in, a menu or dialog, and a feature's control that owns the keys while open (a move handle, `data-owns-keys`). */
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const OWNS_KEYS = '[role="application"], [data-owns-keys]';
const BLOCKING = `.cds--modal, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .cds--overflow-menu-options, ${OWNS_KEYS}`;

interface SlotElement {
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
}

/** A rectangle on the page, as the browser measures an element. */
interface Box {
  left: number;
  top: number;
  right: number;
  width: number;
  height: number;
}

/**
 * The DOM the calendar touches, read structurally: the test tree typechecks
 * without the DOM lib.
 */
interface Drawn {
  readonly isConnected: boolean;
  readonly offsetParent?: unknown;
  focus(): void;
  getBoundingClientRect(): Box;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  closest(selector: string): Drawn | null;
  contains(other: unknown): boolean;
  querySelector(selector: string): Drawn | null;
  querySelectorAll(selector: string): ArrayLike<Drawn>;
}

interface Listening {
  addEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
}

/** A key press as the page-wide shortcut layer reads it. */
interface KeyPress {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented: boolean;
  readonly target: unknown;
  preventDefault(): void;
}

const page = globalThis as unknown as Partial<Listening> & {
  document?: Listening & { activeElement?: unknown; body?: unknown };
  innerWidth?: number;
  innerHeight?: number;
  ResizeObserver?: new (callback: () => void) => { observe(element: unknown): void; disconnect(): void };
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

/** The grid's wrapper as the held height reads and sets it. */
interface Holding {
  readonly style: { minBlockSize: string };
  readonly firstElementChild: { getBoundingClientRect(): Box } | null;
  getBoundingClientRect(): Box;
}

/**
 * FullCalendar draws a day's number inside `aria-hidden`, reading a hidden
 * date in its place. The focused-day control sits in that slot, so the hidden
 * wrapper is lifted once the control is on the page: a focusable control may
 * not sit inside `aria-hidden`.
 */
function liftHidden(element: HTMLButtonElement | null): void {
  // Read structurally: the test tree typechecks without the DOM lib.
  const wrapper = (element as unknown as { parentElement: SlotElement | null } | null)?.parentElement;
  if (wrapper?.getAttribute("aria-hidden") === "true") wrapper.removeAttribute("aria-hidden");
}

function isTyping(target: EventTarget): boolean {
  const element = target as { tagName?: string; isContentEditable?: boolean } & Partial<Pick<Drawn, "closest">>;
  if (element.isContentEditable === true || ["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName ?? "")) return true;
  // A move or duration handle owns every key while open, so the calendar's own keys do not move the dates under it.
  return typeof element.closest === "function" && element.closest(OWNS_KEYS) !== null;
}

/** Whether a page-wide press is left alone: handled already, mid-composition, with a modifier but Shift, or typed into a field, a menu or a dialog. */
function ignoredPress(press: KeyPress): boolean {
  if (press.defaultPrevented || press.isComposing === true || press.ctrlKey || press.metaKey || press.altKey) return true;
  const target = press.target as Partial<Drawn> & { isContentEditable?: boolean };
  if (typeof target.closest !== "function") return false;
  return target.isContentEditable === true || target.closest(EDITABLE) !== null || target.closest(BLOCKING) !== null;
}

function countLabel(count: number): string {
  return count === 0 ? "no events" : `${String(count)} ${count === 1 ? "event" : "events"}`;
}

/**
 * The event a pressed element draws, by its key: read from the event's own
 * face, which FullCalendar renders with the element, so a press before its
 * mount callback has run still finds it.
 */
function eventKeyOf(element: Drawn | null): string | null {
  if (element === null || typeof element.closest !== "function") return null;
  const marked = element.closest("[data-event-key]");
  if (marked !== null) return marked.getAttribute("data-event-key");
  return element.closest(`.${EVENT_BOX}`)?.querySelector("[data-event-key]")?.getAttribute("data-event-key") ?? null;
}

type PopupAlign = "right-start" | "right-end" | "left-start" | "left-end" | "bottom";

/**
 * Beside the event, never over it: to its right unless the right edge is near,
 * running down from its top unless that would leave the screen. A phone has
 * no room beside, so the popup sits below. Chosen on opening and on a resize,
 * never on a scroll, so the popup does not change sides as it follows its event.
 */
function alignFor(rect: Box): PopupAlign {
  const width = page.innerWidth ?? Number.POSITIVE_INFINITY;
  const height = page.innerHeight ?? Number.POSITIVE_INFINITY;
  if (width < POPUP_ROOM.phone) return "bottom";
  const side = rect.right + POPUP_ROOM.inline > width ? "left" : "right";
  const run = rect.top + POPUP_ROOM.block > height ? "end" : "start";
  return `${side}-${run}`;
}

/** The open event: which (by its key), what it was opened from, where that sits in the calendar, and the dates it was opened on. */
interface OpenEvent {
  key: string;
  anchor: Drawn;
  box: { left: number; top: number; width: number; height: number };
  align: PopupAlign;
  range: string;
}

/** What the features' chain draws from at its end: the calendar's state, kept above the chain so a feature loading keeps it. */
interface CalendarCore {
  props: CalendarProps;
  /** A read is under way on the dates drawn: the grid holds the last events drawn on them, marked busy. */
  refetching: boolean;
  timeZone: string;
  weekStart: Weekday;
  workingHours: WorkingHours;
  now: Date;
  today: string;
  view: CalendarView;
  day: string;
  days: readonly string[];
  /** The view's own feature has not loaded: its skeleton stands in the grid's place. */
  held: boolean;
  /** The loaded features' ids, part of what remounts FullCalendar. */
  loadedKey: string;
  compact: boolean;
  setCompact: Dispatch<SetStateAction<boolean>>;
  /** Marks the calendar's width measured once, so the first range reported is the one it opens on. */
  setMeasured: Dispatch<SetStateAction<boolean>>;
  ownSelection: CalendarRange | null;
  setOwnSelection: Dispatch<SetStateAction<CalendarRange | null>>;
  anchor: string | null;
  setAnchor: Dispatch<SetStateAction<string | null>>;
  open: OpenEvent | null;
  setOpen: Dispatch<SetStateAction<OpenEvent | null>>;
  /** Focus was inside the calendar when it last moved, so a redraw that drops it puts it back. */
  focusInside: boolean;
  setFocusInside: Dispatch<SetStateAction<boolean>>;
  /** The key of an event a feature asked to open, which the drawing opens once it finds the event drawn. */
  asked: string | null;
  setAsked: Dispatch<SetStateAction<string | null>>;
  /**
   * Moves to a place, and says `lead` then the new title when the title
   * changes, as one sentence. `then` runs in the same update, so focus asked
   * for there lands in the commit that draws the new place, not the one before.
   */
  navigate(next: CalendarPlace, lead?: string, then?: () => void): void;
}

const NO_ACTIONS: () => readonly PopupAction[] = () => [];

/** The most painted frames a held grid height waits for the new grid to measure before letting go. */
const MOST_HELD_FRAMES = 30;

/**
 * Holds the grid's height across a step to other dates in the same view. A
 * new range remounts FullCalendar, which lays its grid out over a few frames
 * and would collapse and regrow the page under the reader; the old height
 * stays as a minimum until the new grid has grown into it or stops growing.
 * A view switch is not held: its height is its own.
 */
function useHeldHeight(view: string, range: string): { current: Holding | null } {
  const grid = useRef<Holding | null>(null);
  const last = useRef<{ view: string; range: string; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = grid.current;
    if (element === null) return undefined;
    const before = last.current;
    let frame = 0;
    let stable = 0;
    let previous = -1;
    let handle = 0;
    const release = (): void => {
      element.style.minBlockSize = "";
      last.current = { view, range, height: element.getBoundingClientRect().height };
    };
    if (before !== null && before.view === view && before.range !== range && before.height > 0) {
      element.style.minBlockSize = `${String(before.height)}px`;
      const watch = (): void => {
        const grown = element.firstElementChild?.getBoundingClientRect().height ?? 0;
        stable = grown === previous ? stable + 1 : 0;
        previous = grown;
        frame += 1;
        if (grown >= before.height - 1 || (grown > 0 && stable >= 3) || frame >= MOST_HELD_FRAMES) release();
        else handle = page.requestAnimationFrame?.(watch) ?? 0;
      };
      handle = page.requestAnimationFrame?.(watch) ?? 0;
    } else {
      release();
    }
    // The height to hold is the one the reader last saw, so it follows a resize or events arriving between steps.
    const observer =
      page.ResizeObserver === undefined
        ? null
        : new page.ResizeObserver(() => {
            if (element.style.minBlockSize === "") last.current = { view, range, height: element.getBoundingClientRect().height };
          });
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      page.cancelAnimationFrame?.(handle);
      if (element.style.minBlockSize !== "") release();
    };
  }, [view, range]);
  return grid;
}

/** Renders the loaded features as a chain, each rendering the next with its frame, and the calendar's drawing at the end. */
function runChain(
  features: readonly { id: string; feature: CalendarFeature }[],
  context: FeatureContext,
  frame: FeatureFrame,
  end: (frame: FeatureFrame) => ReactNode,
): ReactNode {
  const [first, ...rest] = features;
  if (first === undefined) return end(frame);
  const Feature = first.feature;
  return (
    <Feature
      key={first.id}
      context={context}
      frame={frame}
      next={(nextFrame) => runChain(rest, context, nextFrame, end)}
    />
  );
}

export function Calendar(props: CalendarProps): ReactNode {
  refuseEscapeHatches("Calendar", props);
  // A series once given keeps its feature on, so events replaced by none for a moment do not redraw the grid without it.
  const [repeated, setRepeated] = useState(false);
  if (!repeated && props.events.some((event) => event.repeat !== undefined)) setRepeated(true);
  const offered = offeredViews(props.views);
  if (offered.length === 0) throw new DesignSystemRefusal("<Calendar views={…}> names no view. Leave it out to offer all four.");
  const dayMaxEvents = props.dayMaxEvents ?? DAY_MAX_EVENTS;
  if (!Number.isInteger(dayMaxEvents) || dayMaxEvents < 1) {
    throw new DesignSystemRefusal("<Calendar dayMaxEvents={…}> must be a whole number of at least 1.");
  }
  for (const event of props.events) {
    if (event.color !== undefined && !CALENDAR_EVENT_COLORS.includes(event.color)) {
      throw new DesignSystemRefusal(
        `<Calendar> event "${event.id}" has the colour "${String(event.color)}". An event's colour is one of ${CALENDAR_EVENT_COLORS.join(", ")} (DSN-01).`,
      );
    }
  }
  // Refused here, before the layers feature loads, so a wrong colour fails the render that passed it.
  for (const layer of props.layers ?? []) {
    if (layer.color !== undefined && !CALENDAR_EVENT_COLORS.includes(layer.color)) {
      throw new DesignSystemRefusal(
        `<Calendar layers={…}> layer "${layer.id}" has the colour "${String(layer.color)}". A layer's colour is one of ${CALENDAR_EVENT_COLORS.join(", ")} (DSN-01).`,
      );
    }
  }
  const timeZone = useZoneOr("Calendar", props.timeZone);
  const weekStart = props.weekStart ?? 0;
  const workingHours = useMemo(() => workingHoursOr(props.workingHours ?? DEFAULT_WORKING_HOURS), [props.workingHours]);
  const announce = useAnnounce();
  const announcePlace = useHeldKeyAnnounce(announce);

  // The clock as last read: again on each move, as FullCalendar counts its now line on from the instant each new grid is given, and once the team's date turns.
  const [clock, setClock] = useState(() => new Date());
  const [openedAt] = useState(clock);
  const now = props.now ?? clock;
  const today = teamDate(now, timeZone);
  const ownClock = props.now === undefined;
  useEffect(() => {
    if (!ownClock) return;
    const turn = (): void => {
      setClock((read) => (teamDate(read, timeZone) === teamDate(new Date(), timeZone) ? read : new Date()));
    };
    // By the minute, as a timer set for midnight comes late on a machine that slept through part of the wait.
    const timer = globalThis.setInterval(turn, 60_000);
    page.document?.addEventListener("visibilitychange", turn);
    return () => {
      globalThis.clearInterval(timer);
      page.document?.removeEventListener("visibilitychange", turn);
    };
  }, [ownClock, timeZone]);

  const wanted = featuresFor(props, repeated);
  const features = useLoadedFeatures(wanted);
  const loaded = FEATURE_ORDER.flatMap((id) => {
    const feature = wanted.includes(id) ? features.modules[id] : undefined;
    return feature === undefined ? [] : [{ id, feature }];
  });
  const loadedKey = loaded.map((each) => each.id).join(",");
  /** A view is drawn once its feature has loaded; a view with no feature always. */
  const ready = (each: CalendarView): boolean => {
    const owner = FEATURE_VIEWS[each];
    return owner === undefined || features.modules[owner] !== undefined;
  };
  // Its contents are what count, so it keeps its identity while they do.
  const availableKey = offered.filter(ready).join(",");
  const available = useMemo(() => (availableKey === "" ? [] : (availableKey.split(",") as CalendarView[])), [availableKey]);

  const [ownView, setOwnView] = useState<CalendarView>(() => openingView(offered, props.defaultView, today, workingHours));
  const [ownDate, setOwnDate] = useState<string | undefined>(undefined);
  const [ownSelection, setOwnSelection] = useState<CalendarRange | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [open, setOpen] = useState<OpenEvent | null>(null);
  const [compact, setCompact] = useState(false);
  const [measured, setMeasured] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [askedOpen, setAskedOpen] = useState<string | null>(null);
  const [navigated, setNavigated] = useState(false);
  const [compactSeen, setCompactSeen] = useState(false);

  // An uncontrolled calendar whose first measure comes out compact opens on the agenda, a phone's view: once, unannounced, and without `onNavigate`.
  if (compact && !compactSeen) {
    setCompactSeen(true);
    if (props.view === undefined && props.defaultView === undefined && !navigated && offered.includes("agenda")) setOwnView("agenda");
  }

  const asked = props.view ?? ownView;
  const owner = FEATURE_VIEWS[asked];
  // A view whose feature failed to load is not drawn: the calendar opens as it would without it.
  const view = owner !== undefined && features.failed.has(owner) ? openingView(available, undefined, today, workingHours) : asked;
  const held = !ready(view);
  // The day it opened on until the reader moves: the date turning never changes the dates under them.
  const day = props.date ?? ownDate ?? teamDate(props.now ?? openedAt, timeZone);
  const days = useMemo(() => viewDays(view, day, weekStart, workingHours.days), [view, day, weekStart, workingHours.days]);
  const first = days[0] ?? day;
  const last = days[days.length - 1] ?? day;

  // The app hears of each drawn range once, after it is drawn, with its neighbours to fetch ahead; not before the first measure, which can open a phone on the agenda instead.
  const { onRangeChange } = props;
  const reported = useRef<string | null>(null);
  useEffect(() => {
    const drawn = `${view}:${first}:${last}`;
    if (onRangeChange === undefined || !measured || reported.current === drawn) return;
    reported.current = drawn;
    onRangeChange(rangeChange(view, day, weekStart, workingHours.days));
  }, [onRangeChange, measured, view, first, last, day, weekStart, workingHours.days]);

  // A read under way on dates already drawn keeps the grid and the last events drawn on them, the grid marked busy, so a refetch never blanks the grid or swaps it for the skeleton.
  // The last events are kept for each of the few ranges drawn most recently, so returning to one (month, week, month) holds it while its read runs.
  // New dates still wait in the skeleton: events from other dates never stand for theirs.
  const drawnRange = `${view}:${first}`;
  const [settled, setSettled] = useState<ReadonlyMap<string, readonly CalendarEvent[]>>(() => new Map());
  const waiting = props.loading === true && props.failure === undefined;
  // Events read under a session that has ended are held no longer, nor held again while the app has yet to let go of them.
  const [ended, setEnded] = useState<readonly CalendarEvent[] | null>(null);
  const given = useRef(props.events);
  useLayoutEffect(() => {
    given.current = props.events;
  }, [props.events]);
  useEffect(
    () =>
      onSessionEnd(() => {
        setSettled(new Map());
        setEnded(given.current);
      }),
    [],
  );
  if (!waiting && props.failure === undefined && !held && props.events !== ended && settled.get(drawnRange) !== props.events) {
    // The range moves to the newest place; the oldest goes past the bound.
    const next = new Map([...settled].filter(([range]) => range !== drawnRange));
    next.set(drawnRange, props.events);
    setSettled(new Map([...next].slice(-RANGES_HELD)));
  }
  const heldEvents = settled.get(drawnRange);
  const refetching = waiting && !held && heldEvents !== undefined;
  const drawnProps: CalendarProps = refetching ? { ...props, events: heldEvents, loading: false } : props;
  const events = useMemo(() => drawable(drawnProps.events), [drawnProps.events]);
  useEffect(() => {
    for (const event of drawnProps.events) {
      const reason = undrawnReason(event);
      if (reason !== null) reportOnce(`${event.id}\u0000${reason}`, `Calendar: event "${event.id}" ${reason}, so it is not drawn.`);
    }
  }, [drawnProps.events]);
  const frame = useMemo<FeatureFrame>(
    () => ({ plugins: [], options: {}, events, views: available, rail: [], overlay: [], popupActions: NO_ACTIONS, shortcuts: [] }),
    [events, available],
  );
  const title = viewTitle(view, days, day);

  const navigate = (next: CalendarPlace, lead = "", then?: () => void): void => {
    const nextDays = viewDays(next.view, next.date, weekStart, workingHours.days);
    const nextTitle = viewTitle(next.view, nextDays, next.date);
    const apply = (): void => {
      if (props.view === undefined) setOwnView(next.view);
      if (props.date === undefined) setOwnDate(next.date);
      setNavigated(true);
      setClock(new Date());
      props.onNavigate?.(next);
      then?.();
    };
    setOpen(null);
    // Other dates crossfade in a transition, so typing elsewhere is never held up; a step within them draws at once.
    if (next.view !== view || nextDays[0] !== days[0]) {
      startTransition(() => {
        addTransitionType(RANGE_STEP);
        apply();
      });
    } else {
      apply();
    }
    const sentence = [lead, nextTitle === title ? "" : `${nextTitle}.`].filter((part) => part !== "").join(" ");
    if (sentence !== "") announcePlace(sentence);
  };
  const context: FeatureContext = {
    props: drawnProps,
    timeZone,
    now,
    today,
    view,
    day,
    days,
    range: { start: first, end: last },
    weekStart,
    workingHours,
    compact,
    navigate: (nextView, nextDay) => {
      navigate({ view: nextView, date: nextDay });
    },
    announce,
    openPopup: (id, occurrence) => {
      setAskedOpen(keyFor(id, occurrence));
    },
  };

  const core: CalendarCore = {
    props: drawnProps,
    refetching,
    timeZone,
    weekStart,
    workingHours,
    now,
    today,
    view,
    day,
    days,
    held,
    loadedKey,
    compact,
    setCompact,
    setMeasured,
    ownSelection,
    setOwnSelection,
    anchor,
    setAnchor,
    open,
    setOpen,
    focusInside,
    setFocusInside,
    asked: askedOpen,
    setAsked: setAskedOpen,
    navigate,
  };
  return runChain(loaded, context, frame, (last) => <CalendarDrawing core={core} frame={last} />);
}

/** The calendar as the chain's last frame has it: toolbar, grid, rail, popup and keys. */
function CalendarDrawing({ core, frame }: { core: CalendarCore; frame: FeatureFrame }): ReactNode {
  const { props, timeZone, weekStart, workingHours, now, today, view, day, days, held, compact } = core;
  const { setOwnSelection, anchor, setAnchor, open, setOpen } = core;
  const { label, empty, onSelectionChange, onEventSelect, eventPanel, failure, loading = false, shadePast = false } = props;
  const pageWide = props.shortcuts === true;
  const offered = frame.views;
  const dayMaxEvents = props.dayMaxEvents ?? DAY_MAX_EVENTS;
  const announce = useAnnounce();
  const { theme } = useTheme();
  const focus = useFocusOnceRendered<HTMLButtonElement>();
  const titleFocus = useFocusOnceRendered<Drawn>();
  const dialogFocus = useFocusOnceRendered<Drawn>();
  const id = useId();
  const [helpOpen, setHelpOpen] = useState(false);

  const selection = props.selection === undefined ? core.ownSelection : props.selection;
  const loadingShown = useLoadingShown((loading || held) && failure === undefined);

  const events = frame.events;
  const range = `${view}:${days[0] ?? day}`;
  const gridRef = useHeldHeight(view, range);
  const title = viewTitle(view, days, day);
  const byKey = useMemo(() => new Map(events.map((event) => [keyOf(event), event])), [events]);
  /** How many events each drawn day has, with no entry for a day that has none. */
  const counts = useMemo(() => {
    const perDay = new Map<string, number>();
    for (const event of events) {
      for (const each of daysWithin(eventSpan(event, timeZone), days)) perDay.set(each, (perDay.get(each) ?? 0) + 1);
    }
    return perDay;
  }, [events, days, timeZone]);
  const anyShown = counts.size > 0;

  const marks = useMemo(() => layerMarks(props.layers ?? []), [props.layers]);
  /** The listed layer an event belongs to: its label, said with the event, and its category colour. */
  const markOf = (event: CalendarEvent): LayerMark | undefined => (event.layer === undefined ? undefined : marks.get(event.layer));
  /** The dot in its layer's category colour, as the legend's swatch beside the layer's name; none for an event with no category. */
  const dotOf = (event: CalendarEvent): ReactNode => {
    const category = markOf(event)?.category ?? null;
    return category === null ? null : <span className={`as-ds-calendar__event-dot as-ds-calendar__category--${String(category)}`} aria-hidden="true" />;
  };

  /** Whether choosing `event` opens its popup: the app gives it content, or a feature an action. */
  const opensPopup = (event: CalendarEvent): boolean => eventPanel !== undefined || frame.popupActions(event).length > 0;

  // The popup shows while its event is drawn on the dates it was opened on:
  // moving dates or view, or the event leaving the drawn events, closes it.
  const shownOpen = open !== null && open.range === range && byKey.has(open.key) ? open : null;
  const openEvent = shownOpen === null ? undefined : byKey.get(shownOpen.key);
  const openActions = openEvent === undefined ? [] : frame.popupActions(openEvent);
  // Closed for good, so the event coming back or the dates returning does not reopen it.
  useLayoutEffect(() => {
    if (open !== null && shownOpen === null) setOpen(null);
  }, [open, shownOpen, setOpen]);

  const sectionRef = useRef<Drawn | null>(null);
  const popupRef = useRef<Drawn | null>(null);
  const afterRef = useRef<Drawn | null>(null);
  const openKeyRef = useRef<string | null>(null);
  const returnTo = useRef<Drawn | null>(null);
  const viewFocus = useRef<CalendarView | null>(null);
  const helpReturn = useRef<Drawn | null>(null);

  const { navigate } = core;

  /** Sets the selection, the app's or the calendar's own, and says `sentence` unless it is empty. */
  const select = useCallback(
    (next: CalendarRange | null, sentence: string): void => {
      if (props.selection === undefined) setOwnSelection(next);
      onSelectionChange?.(next);
      if (sentence !== "") announce(sentence);
    },
    [props.selection, onSelectionChange, announce, setOwnSelection],
  );

  /** The element an event is drawn by now, by its key. */
  const drawnOf = useCallback((key: string): Drawn | null => {
    const drawn = Array.from(sectionRef.current?.querySelectorAll(`.${EVENT_BOX}, [data-event-key]`) ?? []);
    return drawn.find((element) => eventKeyOf(element) === key) ?? null;
  }, []);

  /** The element the open event is drawn by now: the one it was opened from, or the grid's redrawn one. */
  const anchorOf = useCallback((at: OpenEvent): Drawn | null => (at.anchor.isConnected ? at.anchor : drawnOf(at.key)), [drawnOf]);

  /** Where an element sits in the calendar, which the popup's anchor box is laid over. */
  const boxOf = useCallback((element: Drawn): OpenEvent["box"] => {
    const rect = element.getBoundingClientRect();
    const frameBox = sectionRef.current?.getBoundingClientRect() ?? { left: 0, top: 0 };
    // Whole pixels: a popup laid at a fraction of one draws its text a pixel either side from one paint to the next.
    return {
      left: Math.round(rect.left - frameBox.left),
      top: Math.round(rect.top - frameBox.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }, []);

  // The event the pointer rests on or focus is in, its hint shown over it at
  // once by `CalendarHint`, whose own state it is: a hover never draws the
  // grid again, so it cannot break a drag or close FullCalendar's popover.
  const showHintRef = useRef<(next: Hinted | null) => void>(() => undefined);
  const hintAt = useCallback(
    (target: unknown, pressed = false): void => {
      const element = target as Drawn | null;
      let next: Hinted | null = null;
      // The hint stays while the pointer is on it, to be read or scrolled.
      if (!pressed && inHint(element)) return;
      // Not while a button is down (a drag), nor inside the open event's popup.
      if (!pressed && element !== null && typeof element.closest === "function" && element.closest(".as-ds-calendar__popup") === null) {
        const over = element.closest(`.${EVENT_BOX}, .as-ds-calendar__day-list-item`) ?? element.closest("[data-event-key]");
        const key = over?.getAttribute("data-hint-key") ?? eventKeyOf(element);
        const event = key === null ? undefined : byKey.get(key);
        if (over !== null && event !== undefined) {
          // Over the event; `CalendarHint` chooses the side it fits.
          next = { text: event.hint ?? event.title, box: boxOf(over) };
        }
      }
      showHintRef.current(next);
    },
    [byKey, boxOf],
  );
  // A grid drawn again on other events or dates moves or drops the event a hint is laid over: the hint goes until the next hover.
  useEffect(
    () => () => {
      showHintRef.current(null);
    },
    [events, range],
  );

  const close = useCallback(
    (returnFocus: boolean): void => {
      if (returnFocus && shownOpen !== null) returnTo.current = anchorOf(shownOpen);
      setOpen(null);
    },
    [shownOpen, anchorOf, setOpen],
  );

  /** Reports the choice of an event, and opens its popup when it has one. */
  const choose = (event: CalendarEvent, element: Drawn): void => {
    const key = keyOf(event);
    if (opensPopup(event)) {
      if (shownOpen?.key === key) {
        close(false);
        return;
      }
      setOpen({ key, anchor: element, box: boxOf(element), align: alignFor(element.getBoundingClientRect()), range });
      dialogFocus.request();
    }
    if (event.occurrence === undefined) onEventSelect?.(event.id);
    else onEventSelect?.(event.id, event.occurrence);
  };

  // A feature's `openPopup` opens the event once the drawing finds it drawn; one not drawn opens nothing.
  const { asked, setAsked } = core;
  useLayoutEffect(() => {
    if (asked === null) return;
    setAsked(null);
    const element = byKey.has(asked) ? drawnOf(asked) : null;
    if (element === null) return;
    setOpen({ key: asked, anchor: element, box: boxOf(element), align: alignFor(element.getBoundingClientRect()), range });
    dialogFocus.request();
  }, [asked, setAsked, byKey, drawnOf, boxOf, range, setOpen, dialogFocus]);

  // A feature loading redraws the calendar; focus it held goes to the title rather than the page.
  useLayoutEffect(() => {
    const active = page.document?.activeElement;
    if (core.focusInside && (active === null || active === undefined || active === page.document?.body)) titleFocus.request();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount: a redraw of the drawing is what drops focus
  }, []);

  // The calendar's own width: compact under 42rem, which the features read and the rail lays out by.
  const { setCompact, setMeasured } = core;
  useLayoutEffect(() => {
    const measure = (): void => {
      const width = sectionRef.current?.getBoundingClientRect().width ?? 0;
      // An element not laid out measures 0: it is not a phone.
      setCompact(width > 0 && width < COMPACT_WIDTH);
      setMeasured(true);
    };
    measure();
    const observer = page.ResizeObserver === undefined ? undefined : new page.ResizeObserver(measure);
    observer?.observe(sectionRef.current);
    page.addEventListener?.("resize", measure);
    return () => {
      observer?.disconnect();
      page.removeEventListener?.("resize", measure);
    };
  }, [setCompact, setMeasured]);

  // Escape or Close hands focus back to the event, once the popup has gone.
  useLayoutEffect(() => {
    if (shownOpen !== null || returnTo.current === null) return;
    returnTo.current.focus();
    returnTo.current = null;
  }, [shownOpen]);

  // `aria-expanded` follows the popup on every element the calendar draws for an event.
  useEffect(() => {
    openKeyRef.current = shownOpen?.key ?? null;
    for (const element of Array.from(sectionRef.current?.querySelectorAll("[data-event-key][aria-haspopup]") ?? [])) {
      element.setAttribute("aria-expanded", String(element.getAttribute("data-event-key") === openKeyRef.current));
    }
  }, [shownOpen?.key]);

  // While the popup is open: Escape closes it, a press elsewhere closes it,
  // and it follows its event as the page scrolls or the window resizes,
  // closing once the event is no longer drawn. A scroll keeps its side; a
  // resize chooses it again, as the room beside the event has changed.
  useEffect(() => {
    if (shownOpen === null) return;
    const onKey = (event: { key: string; preventDefault(): void }): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close(true);
    };
    const onPointer = (event: { target: unknown }): void => {
      const target = event.target as Drawn | null;
      if (target === null || popupRef.current?.contains(target) === true) return;
      // The open event's own click toggles it closed.
      if (eventKeyOf(target) === shownOpen.key) return;
      close(false);
    };
    const follow = (realign: boolean): void => {
      const element = anchorOf(shownOpen);
      if (element === null) {
        setOpen(null);
        return;
      }
      const box = boxOf(element);
      const align = realign ? alignFor(element.getBoundingClientRect()) : undefined;
      setOpen((current) => (current === null ? null : { ...current, anchor: element, box, align: align ?? current.align }));
    };
    const onScroll = (): void => {
      follow(false);
    };
    const onResize = (): void => {
      follow(true);
    };
    page.document?.addEventListener("keydown", onKey);
    page.document?.addEventListener("pointerdown", onPointer);
    page.document?.addEventListener("scroll", onScroll, true);
    page.addEventListener?.("resize", onResize);
    return () => {
      page.document?.removeEventListener("keydown", onKey);
      page.document?.removeEventListener("pointerdown", onPointer);
      page.document?.removeEventListener("scroll", onScroll, true);
      page.removeEventListener?.("resize", onResize);
    };
  }, [shownOpen, close, anchorOf, boxOf, setOpen]);

  // A view key puts focus on the view's own control once the commit showing
  // that view has landed: the switcher's segment, or the select that stands
  // for it in a narrow calendar, whichever is drawn.
  useLayoutEffect(() => {
    const wanted = viewFocus.current;
    if (wanted === null || wanted !== view) return;
    viewFocus.current = null;
    const segment = sectionRef.current?.querySelectorAll(".as-ds-calendar__views [role='tab']")[offered.indexOf(view)];
    const select = sectionRef.current?.querySelectorAll(".as-ds-calendar__views-compact select")[0];
    const drawn = [segment, select].find((each) => each !== undefined && each.offsetParent !== null) ?? segment ?? select;
    drawn?.focus();
  });

  /** Moves the focused day; `alongside` updates in the same commit, so nothing commits before the new day takes focus. */
  const moveTo = (next: string, lead = "", alongside?: () => void): void => {
    navigate({ view, date: next }, lead, () => {
      alongside?.();
      focus.request();
    });
  };

  const onDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, at: string): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      if (anchor === null) {
        setAnchor(at);
        select({ start: at, end: at }, `Range starts ${dayLabel(at)}. Move to the last day and press Enter.`);
      } else {
        setAnchor(null);
        select(between(anchor, at), `Selected ${rangeLabel(between(anchor, at))}.`);
      }
      return;
    }
    if (event.key === "Escape" && anchor !== null) {
      event.preventDefault();
      event.stopPropagation();
      setAnchor(null);
      select(null, "Selection cleared.");
      return;
    }
    const next = stepFor(event.key, at, weekStart);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey && event.key.startsWith("Arrow")) {
      const from = anchor ?? (selection !== null && selection.end === at ? selection.start : at);
      // Said with the move, so a new month's title does not cut the selection off.
      moveTo(next, `Selected ${rangeLabel(between(from, next))}.`, () => {
        setAnchor(from);
        select(between(from, next), "");
      });
      return;
    }
    moveTo(next);
  };

  const viewKeys = pageWide ? VIEW_KEYS : SHIPPED_VIEW_KEYS;
  /** The view a view key goes to, when the calendar offers it. */
  const viewForKey = (key: string): CalendarView | null => {
    if (offered.length < 2) return null;
    return (Object.hasOwn(viewKeys, key) ? viewKeys[key] : undefined)?.find((each) => offered.includes(each)) ?? null;
  };
  const backKeys = pageWide ? ["[", "k", "p"] : ["["];
  const forwardKeys = pageWide ? ["]", "j", "n"] : ["]"];
  const ownKeys = new Set(["t", ...backKeys, ...forwardKeys, ...Object.keys(viewKeys), ...(pageWide ? ["?"] : [])]);
  const frameShortcuts = frame.shortcuts.filter((shortcut) => !ownKeys.has(shortcut.key));

  /** Acts on a key the calendar binds; `inside` says focus is in the calendar, which a move then puts on what changed. */
  const runKey = (key: string, inside: boolean): boolean => {
    const date = key === "t" ? today : backKeys.includes(key) ? stepView(view, day, -1) : forwardKeys.includes(key) ? stepView(view, day, 1) : undefined;
    const nextView = viewForKey(key);
    if (date !== undefined) {
      // Focus goes where the change shows: the title the move rewrote.
      navigate({ view, date }, "", inside ? titleFocus.request : undefined);
      return true;
    }
    if (nextView !== null) {
      navigate({ view: nextView, date: day });
      if (inside) viewFocus.current = nextView;
      return true;
    }
    if (pageWide && key === "?") {
      helpReturn.current = (page.document?.activeElement as Drawn | null | undefined) ?? null;
      setHelpOpen(true);
      return true;
    }
    const shortcut = frameShortcuts.find((each) => each.key === key);
    if (shortcut === undefined) return false;
    shortcut.run();
    return true;
  };

  const onRootKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    // Page-wide keys are the document listener's, which sees this press too.
    if (pageWide) return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target)) return;
    if (runKey(event.key, true)) event.preventDefault();
  };

  // With `shortcuts`, the keys answer anywhere on the page, left alone where the press belongs to something else.
  const runKeyRef = useRef(runKey);
  useLayoutEffect(() => {
    runKeyRef.current = runKey;
  });
  useEffect(() => {
    if (!pageWide) return;
    const onKey = (press: KeyPress): void => {
      if (ignoredPress(press)) return;
      const inside = sectionRef.current?.contains(press.target) === true;
      if (runKeyRef.current(press.key, inside)) press.preventDefault();
    };
    page.document?.addEventListener("keydown", onKey);
    return () => {
      page.document?.removeEventListener("keydown", onKey);
    };
  }, [pageWide]);

  const closeHelp = (): void => {
    setHelpOpen(false);
    const back = helpReturn.current;
    helpReturn.current = null;
    if (back !== null && back.isConnected) back.focus();
  };

  const focusedRef = useCallback(
    (element: HTMLButtonElement | null): void => {
      liftHidden(element);
      focus.ref(element);
    },
    [focus],
  );

  const inSelection = (at: string): boolean => selection !== null && at >= selection.start && at <= selection.end;

  const dayCellClass = (info: DayCellInfo): string => {
    const at = teamDate(info.date, timeZone);
    const classes: string[] = [];
    if (info.isOther) classes.push("as-ds-calendar__day--other");
    if (shadePast && at < today) classes.push("as-ds-calendar__day--past");
    if (at === day) classes.push("as-ds-calendar__day--chosen");
    if (inSelection(at)) classes.push("as-ds-calendar__day--selected");
    if (selection?.start === at) classes.push("as-ds-calendar__day--range-start");
    if (selection?.end === at) classes.push("as-ds-calendar__day--range-end");
    return classes.join(" ");
  };

  const dayCellTopContent = (info: DayCellInfo): ReactNode => {
    if (info.inPopover) return info.dayNumberText;
    const at = teamDate(info.date, timeZone);
    const count = counts.get(at) ?? 0;
    const parts = [dayLabel(at), countLabel(count)];
    if (at === today) parts.push("today");
    if (inSelection(at)) parts.push("selected");
    // The count sits beside the button, not in it: its visible text stays the
    // day number its label holds (WCAG 2.5.3).
    return (
      <>
        <button
          type="button"
          className="as-ds-calendar__day-button"
          data-date={at}
          tabIndex={at === day ? 0 : -1}
          aria-label={parts.join(", ")}
          ref={at === day ? focusedRef : liftHidden}
          onClick={() => {
            // The year's day numbers open the day: as a day if offered, else its week, else its month.
            const opens = view === "year" ? (YEAR_OPENS.find((each) => offered.includes(each)) ?? view) : view;
            if (opens !== view || at !== day) navigate({ view: opens, date: at });
          }}
          onKeyDown={(event) => {
            onDayKeyDown(event, at);
          }}
        >
          <span className="as-ds-calendar__day-number">{info.dayNumberText}</span>
        </button>
        <span className="as-ds-calendar__count" aria-hidden="true">
          {count === 0 ? "" : String(count)}
        </span>
      </>
    );
  };

  // The events nothing answers: no link, popup or listener, nor a move the app takes. Each is drawn as a note, never a button that does nothing.
  const inertKey =
    onEventSelect !== undefined || eventPanel !== undefined
      ? ""
      : events
          .filter((event) => event.href === undefined && !(props.onEventChange !== undefined && event.editable !== false) && !opensPopup(event))
          .map(keyOf)
          .join("\n");
  const inert = useMemo(() => new Set(inertKey === "" ? [] : inertKey.split("\n")), [inertKey]);
  const fcEvents = useMemo<EventInput[]>(
    () =>
      events.map((event) => ({
        id: keyOf(event),
        title: event.title,
        start: event.start,
        end: event.end,
        allDay: isAllDay(event),
        ...(event.href === undefined ? {} : { url: event.href }),
        ...(inert.has(keyOf(event)) ? { interactive: false } : {}),
        // An event that is not editable, or one that opens a link, never drags; every other leaves FullCalendar's own default.
        ...(event.editable === false || event.href !== undefined ? { editable: false } : {}),
        // A Carbon tag's pair, so the fill and its text hold their contrast in every theme.
        ...(event.color === undefined
          ? {}
          : { color: `var(--cds-tag-color-${event.color})`, textColor: `var(--cds-tag-background-${event.color})` }),
      })),
    [events, inert],
  );

  const startTime = (event: CalendarEvent): string =>
    formatInZone(new Date(event.start), { timeZone, locale: LOCALE, hour: "numeric", minute: "2-digit" });

  /** What an event says inside its block, sized to the block it has; it carries the event's key from the block's first render. */
  const eventContent = (info: EventDisplayInfo): ReactNode => {
    const event = byKey.get(info.event.id);
    if (event === undefined) return null;
    const allDay = isAllDay(event);
    const full = view !== "month" && !allDay && info.isShort !== true;
    // A note keeps its tab stop, so a hint a pointer sees is reached by keyboard too.
    const note = inert.has(info.event.id) ? { role: "note", tabIndex: 0 } : {};
    // The name is the words the block shows, then what it leaves unsaid: the
    // day and time, and the series its icon marks (WCAG 2.5.3).
    const unseen = [whenLabel(event, timeZone)];
    const mark = markOf(event);
    if (mark !== undefined) unseen.push(mark.label);
    if (event.repeats === true) unseen.push("Repeats");
    // The hint shown on hover and focus is said too, so a screen reader hears what a pointer sees.
    if (event.hint !== undefined && event.hint !== event.title) unseen.push(event.hint);
    const rest = (
      <span className="cds--visually-hidden">
        {`, ${unseen.join(", ")}`}
        {event.href !== undefined && event.newTab === true ? NEW_TAB : ""}
      </span>
    );
    const repeat = event.repeats === true ? <Repeat className="as-ds-calendar__event-icon" size={16} aria-hidden="true" /> : null;
    const dot = dotOf(event);
    // A piece of an event begun on an earlier day: FullCalendar marks its start "<", and the day it began stands where its start time would.
    const begun = info.isStart === false ? eventSpan(event, timeZone).start : null;
    if (!full) {
      return (
        <span className="as-ds-calendar__event as-ds-calendar__event--short" data-event-key={info.event.id} {...note}>
          {dot}
          {repeat}
          {begun !== null ? (
            <span className="as-ds-calendar__event-time">{continuedLabel(begun, days[0] ?? day)}</span>
          ) : allDay ? null : (
            <span className="as-ds-calendar__event-time">{startTime(event)}</span>
          )}
          <span className="as-ds-calendar__event-title">{event.title}</span>
          {event.secondary === undefined ? null : <span className="as-ds-calendar__event-secondary">{event.secondary}</span>}
          {rest}
        </span>
      );
    }
    return (
      <span className="as-ds-calendar__event as-ds-calendar__event--full" data-event-key={info.event.id} {...note}>
        {dot === null ? (
          <span className="as-ds-calendar__event-title">{event.title}</span>
        ) : (
          <span className="as-ds-calendar__event-line">
            {dot}
            <span className="as-ds-calendar__event-title">{event.title}</span>
          </span>
        )}
        <span className="as-ds-calendar__event-line">
          <span className="as-ds-calendar__event-time">{eventTime(event, timeZone)}</span>
          {repeat}
        </span>
        {event.secondary === undefined ? null : <span className="as-ds-calendar__event-secondary">{event.secondary}</span>}
        {rest}
      </span>
    );
  };

  // FullCalendar draws an event with a `url` as a link; one the app opens in a
  // new tab gets its target here, and one with no `url` is marked as opening its popup.
  const eventDidMount = (info: EventDisplayInfo & { el: unknown }): void => {
    const event = byKey.get(info.event.id);
    if (event === undefined) return;
    const element = info.el as Drawn;
    element.setAttribute("data-event-id", event.id);
    element.setAttribute("data-event-key", info.event.id);
    if (event.href === undefined && opensPopup(event)) {
      element.setAttribute("aria-haspopup", "dialog");
      element.setAttribute("aria-expanded", String(openKeyRef.current === info.event.id));
      return;
    }
    if (event.newTab !== true) return;
    const link = element.closest("a");
    link?.setAttribute("target", "_blank");
    link?.setAttribute("rel", "noopener noreferrer");
  };

  // Looked up by FullCalendar's own id for the event, never a mark set after it draws.
  const eventClick = (info: EventClickInfo): void => {
    const event = byKey.get(info.event.id);
    if (event === undefined || event.href !== undefined) return;
    info.jsEvent.preventDefault();
    choose(event, info.el as unknown as Drawn);
  };

  const onPointerSelect = (info: DateSelectInfo): void => {
    const start = info.startStr.slice(0, 10);
    const end = addCalendarDays(info.endStr.slice(0, 10), -1);
    info.view.calendar.unselect();
    setAnchor(null);
    select({ start, end }, `Selected ${rangeLabel({ start, end })}.`);
  };

  // Focus moving on to the rest of the page closes the popup. A pointer
  // leaving it is the pointer handler's, and its own event's click toggles it.
  const onPopupBlur = (event: FocusEvent<HTMLElement>): void => {
    const next = event.relatedTarget as unknown as Drawn | null;
    if (shownOpen === null || next === null || popupRef.current?.contains(next) === true) return;
    if (eventKeyOf(next) === shownOpen.key) return;
    close(false);
  };

  // A feature's event classes go beside the calendar's own, which a press before FullCalendar's mount callback is found by.
  const featureClass = frame.options.eventClass;
  const eventClass = (info: EventDisplayInfo): string => {
    const own = typeof featureClass === "function" ? featureClass(info) : featureClass;
    return typeof own === "string" && own !== "" ? `${EVENT_BOX} ${own}` : EVENT_BOX;
  };
  // A month's timed line is FullCalendar's list item: its own dot takes the category colour, so the calendar draws its dot only on a block.
  const featureListItemClass = frame.options.listItemEventClass;
  const listItemEventClass = (info: EventDisplayInfo): string => {
    const own = typeof featureListItemClass === "function" ? featureListItemClass(info) : featureListItemClass;
    return typeof own === "string" && own !== "" ? `${LIST_ITEM} ${own}` : LIST_ITEM;
  };
  const listItemEventBeforeClass = (info: EventDisplayInfo): string => {
    const event = byKey.get(info.event.id);
    const category = event === undefined ? null : (markOf(event)?.category ?? null);
    return category === null ? "" : `as-ds-calendar__category--${String(category)}`;
  };

  // A feature's plugins are fixed once it loads, so the list changes only with the loaded features.
  const plugins = useMemo(
    () => (frame.plugins.length === 0 ? PLUGINS : [...PLUGINS, ...frame.plugins]),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a feature's plugins are fixed once it loads (FEATURES.md "The chain"), so the loaded ids name the list
    [core.loadedKey],
  );

  const hours = visibleHours(events, days, workingHours, timeZone);
  const slots = halfHours(hours);
  const hiddenDays = view === "workWeek" ? ([0, 1, 2, 3, 4, 5, 6] as const).filter((each) => !workingHours.days.includes(each)) : [];
  const listed = eventsOn(events, day, timeZone);
  const unit = UNIT[view];
  const afterId = `${id}-after`;
  const listTitleId = `${id}-list`;
  const popupTitleId = `${id}-popup`;
  const gridShown = !loading && !held && failure === undefined;
  const keyedViews = Object.keys(viewKeys).filter((key) => viewForKey(key) !== null);
  const viewKeyText =
    keyedViews.length === 0
      ? ""
      : ` ${keyedViews.map((key) => key.toUpperCase()).join(", ")} switch to the ${keyedViews.map((key) => VIEW_LABELS[viewForKey(key) ?? "day"].toLowerCase()).join(", ")} view.`;
  const keysOf = (...keys: readonly string[]): string => keys.join(" ");
  const viewShortcut = (each: CalendarView): string | undefined => {
    if (!pageWide) return undefined;
    const keys = Object.keys(VIEW_KEYS).filter((key) => viewForKey(key) === each);
    return keys.length === 0 ? undefined : keysOf(...keys);
  };
  const helpRows: readonly { keys: string; label: string }[] = [
    { keys: "t", label: "Go to today" },
    { keys: keysOf(...forwardKeys), label: `Next ${unit}` },
    { keys: keysOf(...backKeys), label: `Previous ${unit}` },
    ...offered.flatMap((each) => {
      const keys = viewShortcut(each);
      return keys === undefined ? [] : [{ keys, label: `${VIEW_LABELS[each]} view` }];
    }),
    ...frameShortcuts.map((shortcut: CalendarShortcut) => ({ keys: shortcut.key, label: shortcut.label })),
    { keys: "?", label: "Show these shortcuts" },
  ];

  const grid = (
    <>
      {failure === undefined ? null : (
        <div className="as-ds-calendar__failure">
          <ScreenState state={failure} />
        </div>
      )}
      {(loading || held) && failure === undefined ? <CalendarSkeleton view={view} slots={slots} {...loadingShown} /> : null}
      {gridShown && !anyShown ? (
        <div className="as-ds-calendar__empty">
          <ScreenState state={{ kind: "empty", of: empty.of, firstStep: empty.firstStep }} />
        </div>
      ) : null}
      {gridShown ? (
        <a
          className="as-ds-calendar__skip"
          href={`#${afterId}`}
          onClick={(event) => {
            // The page's own fragment stays in the URL; focus moves instead.
            event.preventDefault();
            afterRef.current?.focus();
          }}
        >
          Skip past the calendar&apos;s events
        </a>
      ) : null}
      <ViewTransition default={{ [RANGE_STEP]: "as-ds-calendar-grid", default: "none" }}>
        {/* Laid out while it waits, unseen, so it shows measured and in place in the commit its events land in. */}
        <div ref={(element) => {
            gridRef.current = element as unknown as Holding | null;
          }} className="as-ds-calendar__grid" data-view={view} hidden={!gridShown} aria-busy={core.refetching ? true : undefined}>
          {held ? null : (
            <FullCalendar
              // A new range, a feature loading, or the calendar turning compact draws a new grid, closing "+N more".
              key={`${range}|${core.loadedKey}|${String(compact)}`}
              plugins={plugins}
              timeZone={timeZone}
              now={now.toISOString()}
              initialView={FC_VIEW[view]}
              initialDate={day}
              headerToolbar={false}
              firstDay={weekStart}
              fixedWeekCount
              hiddenDays={hiddenDays}
              height="auto"
              dayMaxEvents={dayMaxEvents}
              events={fcEvents}
              eventContent={eventContent}
              eventClick={eventClick}
              eventDidMount={eventDidMount}
              dayCellClass={dayCellClass}
              dayCellTopContent={dayCellTopContent}
              dayCellInnerClass="as-ds-calendar__day-events"
              moreLinkClass="as-ds-calendar__more"
              // No browser tooltip, which shows late and only to a pointer: the link says "+N more events" itself.
              // FullCalendar puts this result in the link's `title` as it is, and React leaves an undefined one off.
              moreLinkHint={NO_TITLE}
              moreLinkContent={moreLinkContent}
              // FullCalendar draws "+N more" at the end of the body, outside the app's theme: it carries the theme's class.
              popoverClass={`as-ds-calendar__popover cds--${theme ?? "white"}`}
              selectable={view === "month"}
              select={onPointerSelect}
              nowIndicator
              businessHours={{ daysOfWeek: [...workingHours.days], startTime: workingHours.start, endTime: workingHours.end }}
              slotMinTime={hours.slotMinTime}
              slotMaxTime={hours.slotMaxTime}
              slotDuration="00:30:00"
              slotMinHeight={SLOT_MIN_HEIGHT}
              eventShortHeight={EVENT_SHORT_HEIGHT}
              allDayText="All day"
              {...frame.options}
              eventClass={eventClass}
              listItemEventClass={listItemEventClass}
              listItemEventBeforeClass={listItemEventBeforeClass}
            />
          )}
        </div>
      </ViewTransition>
      {gridShown && view === "month" ? (
        <section className="as-ds-calendar__day-list" aria-labelledby={listTitleId}>
          <Heading id={listTitleId} className="as-ds-calendar__day-list-title">
            {dayLabel(day)}
          </Heading>
          {listed.length === 0 ? (
            <p className="as-ds-calendar__day-list-empty">Nothing on this day.</p>
          ) : (
            <ul className="as-ds-calendar__day-list-items">
              {listed.map((event) => (
                <li key={keyOf(event)} className="as-ds-calendar__day-list-item" data-hint-key={keyOf(event)}>
                  {dotOf(event)}
                  <span className="as-ds-calendar__event-time">{eventTime(event, timeZone)}</span>
                  {event.href !== undefined ? (
                    event.newTab === true ? (
                      <Link href={event.href} target="_blank" rel="noopener noreferrer">
                        {event.title}
                        <span className="cds--visually-hidden">{NEW_TAB}</span>
                      </Link>
                    ) : (
                      <Link href={event.href}>{event.title}</Link>
                    )
                  ) : opensPopup(event) || onEventSelect !== undefined ? (
                    <Button
                      kind="ghost"
                      size="sm"
                      data-event-id={event.id}
                      data-event-key={keyOf(event)}
                      aria-haspopup={opensPopup(event) ? "dialog" : undefined}
                      aria-expanded={opensPopup(event) ? shownOpen?.key === keyOf(event) : undefined}
                      onClick={(click) => {
                        choose(event, click.currentTarget as unknown as Drawn);
                      }}
                    >
                      {event.title}
                    </Button>
                  ) : (
                    <span className="as-ds-calendar__event-title">{event.title}</span>
                  )}
                  {event.secondary === undefined ? null : <span className="as-ds-calendar__event-secondary">{event.secondary}</span>}
                  {markOf(event) === undefined ? null : <span className="cds--visually-hidden">{`, ${markOf(event)?.label ?? ""}`}</span>}
                  {event.hint === undefined || event.hint === event.title ? null : <span className="cds--visually-hidden">{`, ${event.hint}`}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </>
  );

  const railPanels = frame.rail;
  return (
    <section
      ref={(element) => {
        sectionRef.current = element as unknown as Drawn | null;
      }}
      className="as-ds-calendar"
      data-view={view}
      aria-label={label}
      onKeyDown={onRootKeyDown}
      onFocus={(event) => {
        core.setFocusInside(true);
        // Shown for keyboard focus, as its ring is: focus a pointer put there (a click, a drop) has the pointer's hint.
        if ((event.target as unknown as { matches(selector: string): boolean }).matches(":focus-visible")) hintAt(event.target);
      }}
      onBlur={(event) => {
        const next = event.relatedTarget as unknown as Drawn | null;
        if (next === null || sectionRef.current?.contains(next) !== true) core.setFocusInside(false);
        hintAt(next);
      }}
      onPointerOver={(event) => {
        hintAt(event.target, event.buttons !== 0);
      }}
      onPointerDown={() => {
        showHintRef.current(null);
      }}
      onPointerLeave={() => {
        showHintRef.current(null);
      }}
      // The hint is laid where its event was: once the grid scrolls, it is put away.
      onScrollCapture={(event) => {
        if (!inHint(event.target as unknown as Drawn)) showHintRef.current(null);
      }}
    >
      <div className="as-ds-calendar__toolbar">
        <div className="as-ds-calendar__nav">
          <Tooltip description="Today (t)" align="bottom">
            <Button
              kind="tertiary"
              size="sm"
              aria-keyshortcuts="t"
              onClick={() => {
                navigate({ view, date: today });
              }}
            >
              Today
            </Button>
          </Tooltip>
          <IconButton
            kind="ghost"
            size="sm"
            label={`Previous ${unit} ([)`}
            aria-keyshortcuts={keysOf(...backKeys)}
            align="bottom"
            onClick={() => {
              navigate({ view, date: stepView(view, day, -1) });
            }}
          >
            <ChevronLeft />
          </IconButton>
          <IconButton
            kind="ghost"
            size="sm"
            label={`Next ${unit} (])`}
            aria-keyshortcuts={keysOf(...forwardKeys)}
            align="bottom"
            onClick={() => {
              navigate({ view, date: stepView(view, day, 1) });
            }}
          >
            <ChevronRight />
          </IconButton>
          <Heading
            ref={(element) => {
              titleFocus.ref(element as unknown as Drawn | null);
            }}
            tabIndex={-1}
            className="as-ds-calendar__title"
          >
            {title}
          </Heading>
        </div>
        {offered.length < 2 ? null : (
          <>
            <div className="as-ds-calendar__views">
              <ContentSwitcher
                size="sm"
                selectedIndex={Math.max(0, offered.indexOf(view))}
                onChange={({ index }) => {
                  const next = offered[index ?? 0] ?? view;
                  if (next !== view) navigate({ view: next, date: day });
                }}
              >
                {offered.map((each) => (
                  <Switch key={each} name={each} text={VIEW_LABELS[each]} aria-keyshortcuts={viewShortcut(each)} />
                ))}
              </ContentSwitcher>
            </div>
            <div className="as-ds-calendar__views-compact">
              <Select
                id={`${id}-view`}
                size="sm"
                labelText="View"
                hideLabel
                value={view}
                onChange={(event) => {
                  const { value } = event.target as unknown as { value: string };
                  const chosen = offered.find((each) => each === value);
                  if (chosen !== undefined && chosen !== view) navigate({ view: chosen, date: day });
                }}
              >
                {offered.map((each) => (
                  <SelectItem key={each} value={each} text={VIEW_LABELS[each]} />
                ))}
              </Select>
            </div>
          </>
        )}
        {props.toolbar === undefined ? null : <div className="as-ds-calendar__actions">{props.toolbar}</div>}
      </div>

      {railPanels.length === 0 ? (
        grid
      ) : compact ? (
        <>
          <Accordion className="as-ds-calendar__rail as-ds-calendar__rail--compact" size="sm">
            {railPanels.map((panel) => (
              <AccordionItem key={panel.id} title={panel.label}>
                {panel.content}
              </AccordionItem>
            ))}
          </Accordion>
          {grid}
        </>
      ) : (
        <div className="as-ds-calendar__body">
          <div className="as-ds-calendar__rail">
            {railPanels.map((panel) => (
              <section key={panel.id} className="as-ds-calendar__rail-panel" aria-label={panel.label}>
                {panel.content}
              </section>
            ))}
          </div>
          <div className="as-ds-calendar__main">{grid}</div>
        </div>
      )}
      {frame.overlay.map((node, index) => (
        // The overlay's order is the chain's, fixed for a set of loaded features.
        <Fragment key={index}>{node}</Fragment>
      ))}
      <div
        id={afterId}
        ref={(element) => {
          afterRef.current = element as unknown as Drawn | null;
        }}
        tabIndex={-1}
        className="as-ds-calendar__after"
      >
        {gridShown ? <p className="as-ds-calendar__zone">{zoneLine(timeZone, days)}</p> : null}
        <p className="as-ds-calendar__help">
          {view === "month"
            ? "Arrow keys move between days; Home and End go to the ends of the week, Page Up and Page Down by a " +
              "month. Enter on a first and a last day selects the days between; Shift with an arrow extends the " +
              "selection, and Escape clears it. "
            : ""}
          {`T goes to today, [ and ] to the previous and next ${unit}.${viewKeyText}`}
          {pageWide ? " ? lists every shortcut." : ""}
        </p>
      </div>
      {shownOpen === null ? <CalendarHint showRef={showHintRef} /> : null}
      {shownOpen === null || openEvent === undefined ? null : (
        <div
          className="as-ds-calendar__popup-anchor"
          // Measured from the event it is laid over, never a chosen size. Below
          // the event on a phone it spans the calendar's width, so it stays on
          // screen wherever the event sits, and a caret would point elsewhere.
          style={
            shownOpen.align === "bottom"
              ? { left: 0, top: shownOpen.box.top, width: "100%", height: shownOpen.box.height }
              : { left: shownOpen.box.left, top: shownOpen.box.top, width: shownOpen.box.width, height: shownOpen.box.height }
          }
        >
          <Popover className="as-ds-calendar__popup-box" open align={shownOpen.align} caret={shownOpen.align !== "bottom"} dropShadow>
            <span className="as-ds-calendar__popup-trigger" />
            <PopoverContent>
              <section
                ref={(element) => {
                  popupRef.current = element as unknown as Drawn | null;
                  dialogFocus.ref(element as unknown as Drawn | null);
                }}
                role="dialog"
                aria-labelledby={popupTitleId}
                tabIndex={-1}
                className="as-ds-calendar__popup"
                onBlur={onPopupBlur}
              >
                <div className="as-ds-calendar__popup-head">
                  <Heading id={popupTitleId} className="as-ds-calendar__popup-title">
                    {openEvent.title}
                  </Heading>
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Close"
                    align="left"
                    onClick={() => {
                      close(true);
                    }}
                  >
                    <Close />
                  </IconButton>
                </div>
                <p className="as-ds-calendar__popup-line">
                  <Time size={16} aria-hidden="true" />
                  <span>{whenLabel(openEvent, timeZone)}</span>
                </p>
                {markOf(openEvent) === undefined ? null : (
                  <p className="as-ds-calendar__popup-line">
                    {dotOf(openEvent)}
                    <span>{markOf(openEvent)?.label}</span>
                  </p>
                )}
                {openEvent.secondary === undefined ? null : (
                  <p className="as-ds-calendar__popup-line as-ds-calendar__popup-secondary">{openEvent.secondary}</p>
                )}
                {openEvent.repeats === true ? (
                  <p className="as-ds-calendar__popup-line">
                    <Repeat size={16} aria-hidden="true" />
                    <span>Repeats</span>
                  </p>
                ) : null}
                {eventPanel === undefined ? null : <div className="as-ds-calendar__popup-panel">{eventPanel(openEvent)}</div>}
                {openActions.length === 0 ? null : (
                  <div className="as-ds-calendar__popup-actions">
                    {openActions.map((action) => (
                      <Button
                        key={action.id}
                        kind="ghost"
                        size="sm"
                        onClick={() => {
                          close(false);
                          action.run(openEvent);
                        }}
                      >
                        {action.label}
                      </Button>
                    ))}
                  </div>
                )}
              </section>
            </PopoverContent>
          </Popover>
        </div>
      )}
      {pageWide && helpOpen ? (
        <Modal open passiveModal size="sm" modalHeading="Keyboard shortcuts" onRequestClose={closeHelp}>
          <dl className="as-ds-calendar__shortcuts">
            {helpRows.map((row) => (
              <div key={row.keys} className="as-ds-calendar__shortcut">
                <dt>
                  {row.keys.split(" ").map((each, index) => (
                    <Fragment key={each}>
                      {index === 0 ? null : " or "}
                      <kbd>{each}</kbd>
                    </Fragment>
                  ))}
                </dt>
                <dd>{row.label}</dd>
              </div>
            ))}
          </dl>
        </Modal>
      ) : null}
    </section>
  );
}

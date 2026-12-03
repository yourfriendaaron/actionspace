/**
 * `Calendar` with editing on (`research/calendar/FEATURES.md` "editing"):
 * events move and resize by pointer and by keyboard, a change to a series
 * asks which events, an accepted change offers Undo, and empty time creates.
 * Each story renders inside the app's announcer at a fixed instant in one
 * team zone, so its pixels hold; the keyboard stories drive the popup's Move
 * as a reader would.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { AnnouncerProvider } from "../announce.js";
import { Calendar, type CalendarEvent, type CalendarEventChange, type CalendarPlace, type CalendarProps, type CalendarSlot } from "../calendar/index.js";

const meta = {
  component: Calendar,
  title: "Data/Calendar editing",
} satisfies Meta<typeof Calendar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");

const EVENTS: CalendarEvent[] = [
  { id: "standup", title: "Standup", start: "2026-11-17T14:00:00Z", end: "2026-11-17T14:15:00Z" },
  { id: "plan", title: "Quarter planning", start: "2026-11-18T15:00:00Z", end: "2026-11-18T16:30:00Z", secondary: "Room 4" },
  { id: "sync", title: "Team sync", start: "2026-11-19T16:00:00Z", end: "2026-11-19T16:30:00Z", repeats: true },
  { id: "board", title: "Board meeting", start: "2026-11-20T18:00:00Z", end: "2026-11-20T19:00:00Z", editable: false, secondary: "Fixed" },
  { id: "offsite", title: "Team offsite", start: "2026-11-16", end: "2026-11-17", allDay: true },
];

/** Accepts every change at once; an app would store it and hand the calendar its new events. */
const accept = (): boolean => true;
/** Never answers, so the moved event stays busy. */
const pending = (): Promise<boolean> => new Promise<boolean>(() => {});

const BASE: CalendarProps = {
  label: "Team calendar",
  events: EVENTS,
  empty: { of: "meetings", firstStep: "Drag across empty time to add a meeting." },
  timeZone: "America/New_York",
  now: NOW,
  view: "week",
  date: "2026-11-18",
  onEventChange: accept,
  onCreate: () => {},
};

const PHONE_FRAME = { maxInlineSize: "375px" } as const;

const inProvider = (props: CalendarProps) => (
  <AnnouncerProvider>
    <Calendar {...props} />
  </AnnouncerProvider>
);

type Play = NonNullable<Story["play"]>;

/** Opens an event's popup and chooses one of its actions, then presses `keys` in the handle. */
const drive =
  (title: RegExp, action: string, keys: string): Play =>
  async ({ canvas, userEvent }) => {
    await document.fonts.ready;
    await userEvent.click(await canvas.findByRole("button", { name: title, expanded: false }));
    await userEvent.click(await canvas.findByRole("button", { name: action }));
    await canvas.findByRole("application");
    if (keys !== "") await userEvent.keyboard(keys);
  };

/** The week's events and one the week after, so a step to the next week lands on a drawn grid, not the empty state. */
const KEPT_EVENTS: CalendarEvent[] = [...EVENTS, { id: "retro", title: "Retro", start: "2026-11-24T15:00:00Z", end: "2026-11-24T16:00:00Z" }];

/** An app that stores each change, each new meeting and where the reader went, and hands them back, as a real one does. */
function KeptWeek() {
  const [events, setEvents] = useState<CalendarEvent[]>(KEPT_EVENTS);
  const [place, setPlace] = useState<CalendarPlace>({ view: "week", date: "2026-11-18" });
  const change = (next: CalendarEventChange): boolean => {
    setEvents((all) => all.map((event) => (event.id === next.id ? { ...event, start: next.start, end: next.end } : event)));
    return true;
  };
  const create = (slot: CalendarSlot): void => {
    setEvents((all) => [...all, { id: `new-${all.length}`, title: "New meeting", start: slot.start, end: slot.end }]);
  };
  return inProvider({ ...BASE, ...place, onNavigate: setPlace, events, onEventChange: change, onCreate: create });
}

/** The same week kept by an app: the browser checks drag, resize and create here and read the stored result back. */
export const Kept: Story = {
  args: BASE,
  render: () => <KeptWeek />,
};

/** A week whose events move and resize: the locked board meeting and the all-day offsite stay as the app set them. */
export const Week: Story = {
  args: BASE,
  render: () => inProvider(BASE),
};

/** Move from the popup: the keyboard's handle at the window's foot, the event previewed a quarter hour later. */
export const MoveHandle: Story = {
  args: BASE,
  render: () => inProvider(BASE),
  play: drive(/Standup/, "Move", "{ArrowDown}"),
};

/** Change duration from the popup: the end drawn half an hour later. */
export const DurationHandle: Story = {
  args: BASE,
  render: () => inProvider(BASE),
  play: drive(/Quarter planning/, "Change duration", "{ArrowDown}{ArrowDown}"),
};

/** An accepted move: the toast says where the event went and offers Undo for ten seconds. */
export const UndoToast: Story = {
  args: BASE,
  render: () => inProvider(BASE),
  play: drive(/Standup/, "Move", "{ArrowRight}{Enter}"),
};

/** A change waiting on the app: the event drawn at its new place, dimmed, until the app answers. */
export const Busy: Story = {
  args: { ...BASE, onEventChange: pending },
  render: () => inProvider({ ...BASE, onEventChange: pending }),
  play: drive(/Standup/, "Move", "{ArrowDown}{ArrowDown}{Enter}"),
};

/** A move of one event in a series asks whether it is this event or all of them. */
export const SeriesChoice: Story = {
  args: BASE,
  render: () => inProvider(BASE),
  play: async (context) => {
    await drive(/Team sync/, "Move", "{ArrowDown}{Enter}")(context);
    await context.canvas.findByRole("dialog", { name: /Move Team sync/ });
  },
};

/** On a phone: the handle spans the calendar's foot at the 375 px `DSN-21` names. */
export const Phone: Story = {
  args: { ...BASE, view: "day", date: "2026-11-17" },
  render: () => <div style={PHONE_FRAME}>{inProvider({ ...BASE, view: "day", date: "2026-11-17" })}</div>,
  play: drive(/Standup/, "Move", "{ArrowDown}"),
};

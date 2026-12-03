/**
 * The calendar's side rail (`research/calendar/FEATURES.md` "layers" and
 * "miniMonth"): the "Calendars" legend that shows or hides each layer, above
 * the small month that moves the calendar to the day chosen. Each story waits
 * for both features to load, since the calendar draws without them until
 * then. Beside the grid at 672 px and wider; at the 375 px `DSN-21` names,
 * each panel folds above the grid behind its own disclosure.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AnnouncerProvider } from "../announce.js";
import { Calendar, type CalendarEvent, type CalendarLayer, type CalendarProps } from "../calendar/index.js";

const meta = {
  component: Calendar,
  title: "Data/Calendar rail",
} satisfies Meta<typeof Calendar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");

const LAYERS: CalendarLayer[] = [
  { id: "team", label: "Team", color: "teal" },
  { id: "customers", label: "Customers", color: "purple" },
  { id: "holidays", label: "Public holidays", color: "magenta" },
  { id: "mine", label: "My calendar" },
];

const EVENTS: CalendarEvent[] = [
  { id: "standup-1", title: "Standup", start: "2026-11-16T14:00:00Z", end: "2026-11-16T14:30:00Z", layer: "team" },
  { id: "standup-2", title: "Standup", start: "2026-11-17T14:00:00Z", end: "2026-11-17T14:30:00Z", layer: "team" },
  { id: "standup-3", title: "Standup", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:30:00Z", layer: "team" },
  { id: "review", title: "Design review", start: "2026-11-18T19:00:00Z", end: "2026-11-18T20:00:00Z", layer: "team" },
  { id: "demo", title: "Customer demo", start: "2026-11-19T16:00:00Z", end: "2026-11-19T17:00:00Z", layer: "customers", secondary: "Video call" },
  { id: "renewal", title: "Renewal call", start: "2026-11-20T15:00:00Z", end: "2026-11-20T15:45:00Z", layer: "customers" },
  { id: "focus", title: "Focus time", start: "2026-11-17T17:00:00Z", end: "2026-11-17T19:00:00Z", layer: "mine" },
  { id: "dentist", title: "Dentist", start: "2026-11-20T19:00:00Z", end: "2026-11-20T20:00:00Z", layer: "mine", color: "red" },
  { id: "thanksgiving", title: "Thanksgiving", start: "2026-11-26", end: "2026-11-27", allDay: true, layer: "holidays" },
];

const BASE: CalendarProps = {
  label: "Team calendar",
  events: EVENTS,
  empty: { of: "meetings", firstStep: "Add a meeting to see it on the calendar." },
  timeZone: "America/New_York",
  now: NOW,
  layers: LAYERS,
  miniMonth: true,
};

const inProvider = (props: CalendarProps) => (
  <AnnouncerProvider>
    <Calendar {...props} />
  </AnnouncerProvider>
);

/** The rail beside a week: four layers, one hidden, the drawn week banded in the small month and today filled. */
export const Rail: Story = {
  args: { ...BASE, view: "week", date: "2026-11-18", hiddenLayers: ["customers"] },
  render: () => inProvider({ ...BASE, view: "week", date: "2026-11-18", hiddenLayers: ["customers"] }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByRole("group", { name: "Calendars" });
    await canvas.findByRole("grid", { name: "November 2026" });
  },
};

/** Every layer hidden: the grid's empty state, and the legend saying why with a way back. */
export const AllHidden: Story = {
  args: { ...BASE, hiddenLayers: LAYERS.map((layer) => layer.id) },
  render: () => inProvider({ ...BASE, hiddenLayers: LAYERS.map((layer) => layer.id) }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("All calendars hidden");
    await canvas.findByRole("grid", { name: "November 2026" });
  },
};

/** The phone width `DSN-21` names, as a frame: a story is a component in a frame, not a screen. */
const PHONE_FRAME = { maxInlineSize: "375px" } as const;

/** On a phone: each panel behind its own disclosure above the grid, the small month opened to show it fits the width. */
export const Phone: Story = {
  args: { ...BASE, view: "day", date: "2026-11-18" },
  render: () => <div style={PHONE_FRAME}>{inProvider({ ...BASE, view: "day", date: "2026-11-18" })}</div>,
  play: async ({ canvas, userEvent }) => {
    await document.fonts.ready;
    await canvas.findByRole("button", { name: "Calendars", expanded: false });
    await userEvent.click(await canvas.findByRole("button", { name: "Month", expanded: false }));
    await canvas.findByRole("grid", { name: "November 2026" });
  },
};

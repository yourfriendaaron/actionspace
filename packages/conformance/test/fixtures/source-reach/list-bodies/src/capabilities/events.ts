import { define, type Page } from "../../../kit.js";
import { presentEvent, type EventView } from "../domain/event.js";

const LIST_EVENTS = "list_events";

export const listEvents = define({
  name: LIST_EVENTS,
  summary: "List the events of one calendar.",
  side_effects: ["read"],
  handler: async (input: { page: number }, ctx): Promise<Page<EventView>> => {
    const rows = await ctx.query("SELECT id, subject, body FROM crm.events LIMIT 10");
    return { items: rows.map(presentEvent), page: input.page, page_size: 10, total_items: rows.length };
  },
});

export const readEvent = define({
  name: "read_event",
  summary: "Read one event.",
  side_effects: ["read"],
  handler: async (input: { id: string }, ctx) => {
    const rows = await ctx.query("SELECT id, subject, body FROM crm.events WHERE id = $1", [input.id]);
    return { event: presentEvent(rows[0] ?? {}) };
  },
});

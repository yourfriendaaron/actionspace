import { define, type Page } from "../../../kit.js";
import { presentBody, presentLine, type EventLine } from "../domain/event.js";

export const listEvents = define({
  name: "list_events",
  summary: "List the events of one calendar, without their bodies.",
  side_effects: ["read"],
  handler: async (input: { page: number }, ctx): Promise<Page<EventLine>> => {
    const rows = await ctx.query("SELECT id, subject FROM crm.events LIMIT 10");
    return { items: rows.map(presentLine), page: input.page, page_size: 10, total_items: rows.length };
  },
});

export const readEvent = define({
  name: "read_event",
  summary: "Read one event.",
  side_effects: ["read"],
  handler: async (input: { id: string }, ctx) => {
    const rows = await ctx.query("SELECT id, subject, body FROM crm.events WHERE id = $1", [input.id]);
    return { event: { ...presentLine(rows[0] ?? {}), ...presentBody(rows[0] ?? {}) } };
  },
});

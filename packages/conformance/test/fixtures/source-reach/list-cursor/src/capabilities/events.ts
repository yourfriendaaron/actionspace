import { define } from "../../../kit.js";
import { summarize } from "../domain/event.js";

export const listEvents = define({
  name: "list_events",
  summary: "List the events of one calendar.",
  side_effects: ["read"],
  handler: async (input: { cursor: string | null }, ctx) => {
    const rows = await ctx.query("SELECT id, subject, body FROM crm.events WHERE id > $1 LIMIT 10", [input.cursor]);
    return { items: rows.map(summarize), next_cursor: rows.at(-1)?.["id"] ?? null };
  },
});

export const readEvent = define({
  name: "read_event",
  summary: "Read one event.",
  side_effects: ["read"],
  handler: async (input: { id: string }, ctx) => {
    const rows = await ctx.query("SELECT id, subject, body FROM crm.events WHERE id = $1", [input.id]);
    return { event: summarize(rows[0] ?? {}) };
  },
});

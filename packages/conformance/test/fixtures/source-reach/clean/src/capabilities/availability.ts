import { define } from "../../../kit.js";
import { fetchBusy } from "../connectors/calendar.js";
import { freeHours } from "../domain/event.js";

export const checkAvailability = define({
  name: "check_availability",
  summary: "Read the busy blocks of one day from the calendar provider.",
  side_effects: ["read", "external"],
  handler: async (input: { day: string }) => ({ busy: await fetchBusy(input.day) }),
});

export const proposeMeetingTimes = define({
  name: "propose_meeting_times",
  summary: "Propose the free hours of one day.",
  side_effects: ["read", "external"],
  handler: async (input: { day: string }, ctx) => {
    const { busy } = await ctx.invoke(checkAvailability, { day: input.day });
    return { free: freeHours(busy) };
  },
});

export const suggestHours = define({
  name: "suggest_hours",
  summary: "Suggest the hours of an empty day.",
  side_effects: ["read"],
  handler: () => Promise.resolve({ free: freeHours([]) }),
});

import { define } from "../../../kit.js";
import { checkAvailability } from "./check-availability.js";

export const proposeMeetingTimes = define({
  name: "propose_meeting_times",
  summary: "Propose the free hours of one day.",
  side_effects: ["read"],
  handler: async (input: { day: string }, ctx) => {
    const { busy } = await ctx.invoke(checkAvailability, { day: input.day });
    return { free: busy.length === 0 ? ["09:00"] : ["11:00"] };
  },
});

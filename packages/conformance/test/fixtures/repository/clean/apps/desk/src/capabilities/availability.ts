import { define } from "../../../../../../source-reach/kit.js";
import { fetchBusy } from "../connectors/calendar.js";

export const checkAvailability = define({
  name: "check_availability",
  summary: "Read the busy blocks of one day from the calendar provider.",
  side_effects: ["read", "external"],
  handler: async (input: { day: string }) => ({ busy: await fetchBusy(input.day) }),
});

import { define } from "../../../../../../source-reach/kit.js";
import { fetchStatement } from "../connectors/bank.js";

export const listEntries = define({
  name: "list_entries",
  summary: "List the ledger entries of one account.",
  side_effects: ["read"],
  handler: async (input: { account: string }, ctx) => ({
    items: await ctx.query("select id from entries where account_id = $1", [input.account]),
  }),
});

export const syncEntries = define({
  name: "sync_entries",
  summary: "Pull one account's statement from the bank.",
  side_effects: ["read", "external"],
  handler: async (input: { account: string }) => ({ lines: await fetchStatement(input.account) }),
});

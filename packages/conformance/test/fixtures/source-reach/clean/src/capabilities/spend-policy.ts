import { define } from "../../../kit.js";
import { removePolicy, renamePolicy } from "../repositories/spend-policy.js";

export const eraseSpendPolicy = define({
  name: "erase_spend_policy",
  summary: "Erase one spend policy.",
  side_effects: ["write", "destructive"],
  handler: async (input: { id: string }, ctx) => {
    await removePolicy(ctx, input.id);
    return { erased: true };
  },
});

export const renameSpendPolicy = define({
  name: "rename_spend_policy",
  summary: "Rename one spend policy; a delete from the table is erase_spend_policy.",
  side_effects: ["write"],
  handler: async (input: { id: string; name: string }, ctx) => {
    await renamePolicy(ctx, input.id, input.name);
    return { renamed: true };
  },
});

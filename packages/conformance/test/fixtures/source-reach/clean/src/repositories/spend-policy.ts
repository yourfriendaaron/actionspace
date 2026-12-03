import type { Ctx } from "../../../kit.js";

export async function removePolicy(ctx: Ctx, id: string): Promise<void> {
  await ctx.query(`DELETE FROM spend.policies WHERE id = $1`, [id]);
}

export async function renamePolicy(ctx: Ctx, id: string, name: string): Promise<void> {
  await ctx.query("UPDATE spend.policies SET name = $2 WHERE id = $1", [id, name]);
}

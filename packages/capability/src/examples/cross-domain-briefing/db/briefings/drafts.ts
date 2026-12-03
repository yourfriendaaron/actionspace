/**
 * The briefings domain's persistence: `briefings.drafts`, on the unit of the
 * capability that calls it. Every statement is fixed text with each value
 * bound (`SEC-06`). A draft is reached by its id and its owner together, so
 * another user's draft is no draft to the caller; the table's row-level
 * security holds the same line behind this predicate (`DATA-21`).
 */
import { KEY_KINDS } from "../../../../index.js";
import type { DraftStore } from "../../../../index.js";
import { sqlOf } from "../sql.js";

const ADDRESS = /<([^<>\s]+@[^<>\s]+)>/;

/** The address a sender line carries, as the `email` key kind normalises it. */
function addressOf(sender: string): string | null {
  return KEY_KINDS.email.normalise((ADDRESS.exec(sender)?.[1] ?? sender).trim()) ?? null;
}

export const draftStore: DraftStore = {
  async stage(tx, draft) {
    // Letters and digits alone: the id leaves outside the wrapper (`EXTERNAL_ROW_ID_PATTERN`).
    const draft_id = `drf_${globalThis.crypto.randomUUID().replaceAll("-", "")}`;
    await sqlOf(tx.handle).query(
      `INSERT INTO briefings.drafts (id, owner_sub, briefing_type, reply_sender, reply_address, reply_subject, body, cites, staged_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        draft_id,
        draft.owner_sub,
        draft.briefing_type,
        draft.reply_to.sender,
        addressOf(draft.reply_to.sender),
        draft.reply_to.subject,
        draft.text,
        JSON.stringify(draft.cites),
        draft.staged_at,
      ],
    );
    return { draft_id };
  },
  async confirmSend(tx, { draft_id, owner_sub, confirmed_at }) {
    const db = sqlOf(tx.handle);
    // One statement stamps the confirmation once, whatever else runs beside it.
    const stamped = await db.query(
      `UPDATE briefings.drafts SET send_confirmed_at = $3
        WHERE id = $1 AND owner_sub = $2 AND send_confirmed_at IS NULL
        RETURNING id`,
      [draft_id, owner_sub, confirmed_at],
    );
    if (stamped.rows.length > 0) return "confirmed";
    const held = await db.query("SELECT id FROM briefings.drafts WHERE id = $1 AND owner_sub = $2", [draft_id, owner_sub]);
    return held.rows.length > 0 ? "already_confirmed" : "not_found";
  },
};

/**
 * The hard delete (`DATA-20`): removes every draft that cites the record or
 * answers the address, whoever owns it, and returns how many. The unit first
 * names what it erases in two transaction-local settings; the table's erasure
 * policies admit exactly the drafts that match them, so this unit reads and
 * removes those rows and no other user's draft besides.
 */
export async function eraseDraftsOf(handle: unknown, erased: { cite: string; address: string }): Promise<number> {
  const db = sqlOf(handle);
  await db.query("SELECT set_config('app.erased_cite', $1, true), set_config('app.erased_address', $2, true)", [erased.cite, erased.address]);
  const removed = await db.query("DELETE FROM briefings.drafts WHERE cites ? $1 OR reply_address = $2 RETURNING id", [erased.cite, erased.address]);
  return removed.rows.length;
}

/**
 * The briefings domain's table (`DATA-02`): its row type. Constraints live in
 * the migrations alone.
 */

/** `briefings.drafts`: a draft answer staged for one user. */
export interface DraftRow {
  id: string;
  /** The user the draft was staged for. */
  owner_sub: string;
  briefing_type: string | null;
  /** Ingested: the sender of the message the draft answers, as it arrived. */
  reply_sender: string;
  /** The one address inside `reply_sender`, as `KEY_KINDS.email` normalises it; `null` where it holds none, or several. What an erasure matches. */
  reply_address: string | null;
  /** Ingested. */
  reply_subject: string;
  /** Ingested: model output, or a host's argument. */
  body: string;
  /** The citation keys of the cards the draft rests on. */
  cites: string[];
  staged_at: Date;
  /** Stamped once, by the owner's confirmation. */
  send_confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * The briefings domain: the drafts the app stages for its users, and the
 * capability that writes one with the app's own model.
 *
 * `stage_draft` stores a draft for its caller and `send_draft` takes that
 * user's confirmation, once; both are the core's (`defineDrafts`) over this
 * app's draft table. A draft is no searchable resource type: it is the app's
 * answer, never a record a card is rendered from. It is visibility-bearing
 * (`AUTHZ-10`): its owner alone is related to it, so another user's
 * `send_draft` is a `404` before the handler, and the table's row-level
 * security holds the same line (`DATA-21`). `erase_drafts`
 * (`draft-erasure.ts`) is the domain's hard delete.
 *
 * `write_briefing` is defined where the composition root binds the two model
 * ports. It reads one inbound message, runs the playbook of its briefing type
 * as the caller, writes from the pack and stages the draft through
 * `stage_draft`. A host that writes with its own model takes `assemble_pack`
 * and `stage_draft` in its place: `write_briefing` and `send_draft` are on no
 * agent surface (`CAP-15`).
 */
import { defineBriefing, defineDrafts } from "../../../../index.js";
import type {
  BriefingCapabilityHandle,
  BudgetLedger,
  LargeModelPort,
  Playbooks,
  SendDraftHandle,
  SmallModelPort,
  SpendCap,
  StageDraftHandle,
} from "../../../../index.js";
import { DRAFT } from "../../authz/visibility.js";
import { draftStore } from "../../db/briefings/drafts.js";
import { SCOPES } from "../../scopes.js";

/** What one person's briefings may spend on model calls in a day, in cents (`CAP-18`). */
export const BRIEFING_SPEND_CAP: SpendCap = { currency: "USD", per_principal_per_day: 500 };

/** The name the app gives the integration a confirmed draft leaves through. The composition root's effects port sends it. */
export const SEND_PROVIDER = "outbound_mail";

/** What the app writes a briefing with, bound together: both model ports and the ledger its pipeline records on. */
export interface BriefingWriter {
  small: SmallModelPort;
  large: LargeModelPort;
  budget: Pick<BudgetLedger, "hasRoom">;
}

export interface DraftCapabilities {
  stageDraft: StageDraftHandle;
  sendDraft: SendDraftHandle;
}

export function defineDraftCapabilities(playbooks: Playbooks): DraftCapabilities {
  const { stage, send } = defineDrafts({
    store: draftStore,
    playbooks,
    resource_type: DRAFT,
    stage_scope: SCOPES.DRAFT_STAGE,
    send_scope: SCOPES.DRAFT_SEND,
    send_provider: SEND_PROVIDER,
    visibility: {
      relation: ["owner"],
      stage: { reason: "a draft has no owner before it is staged: it is staged for its caller alone", reattest_by: "2027-10-01" },
    },
  });
  return { stageDraft: stage, sendDraft: send };
}

/** Defined after search, the domains' lists and `stage_draft`: its descriptor reads what its playbooks reach. */
export function defineBriefingWriter(playbooks: Playbooks, stage: StageDraftHandle, writer: BriefingWriter): BriefingCapabilityHandle {
  return defineBriefing({
    playbooks,
    small: writer.small,
    large: writer.large,
    stage,
    required_scope: SCOPES.BRIEFING_WRITE,
    resource_type: "briefings.briefing",
    spend_cap: BRIEFING_SPEND_CAP,
    budget: writer.budget,
  });
}

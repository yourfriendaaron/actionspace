// SECURITY: the inbox page's decisions: step-up check, challenge spend and outcome delivery, `contracts/security.md` "Security-sensitive paths".
/**
 * What the inbox page (`surfaces/inbox.ts`) asks of the kernel (as-fsy.6,
 * `SEC-30`), as the consent page asks `protocol/authorize.ts`: one item as
 * its recipient sees it, a decision on a staged act with its outcome
 * delivered after commit, and the step-up check (`IDN-13a`). The page
 * renders; these decide.
 */

import type { HandoffRecord, Logger } from "@yourfriendaaron/capability";
import { errorLogFields } from "@yourfriendaaron/capability";
import { ConfirmationRefused, confirmationView, decideStagedAct, stepUpRefusal } from "../domain/confirmations.js";
import type { ConfirmationRefusal } from "../domain/confirmations.js";
import { appLabelOf, deliverOutcome } from "../domain/inbox.js";
import type { CloudAgentDirectory, InboxItemRow, InboxTransaction, KernelInboxItemKind, OutcomeDelivery } from "../domain/inbox.js";
import type { KernelUserStore } from "../db/identity/users.js";
import type { ProviderTokenVerifier } from "../identity/provider.js";

export type { ConfirmationRefusal } from "../domain/confirmations.js";

/** One item as the page shows it: labels, never identifiers but the path's. */
export interface InboxPageItem {
  id: string;
  kind: KernelInboxItemKind;
  appLabel: string;
  rendered: string;
  status: "open" | "confirmed" | "refused" | "lapsed";
  deadline: Date;
  /** When a staged act's challenge ends, capping the deadline at 24 h from the first post; other kinds carry none. */
  lapsesAt: Date | undefined;
  postedAt: Date;
  handoff: HandoffRecord | undefined;
}

export interface InboxItemView {
  item: InboxPageItem;
  /** The open staged act's challenge and the hash its forms carry; absent when nothing can be decided. */
  decide: { challengeId: string; payloadHash: string } | undefined;
}

export type DecisionResult = { ok: true; appLabel: string } | { ok: false; reason: ConfirmationRefusal };

export interface InboxConfirmation {
  view(subject: string, inboxItemId: string): Promise<InboxItemView | undefined>;
  decide(input: {
    itemId: string;
    challengeId: string;
    payloadHash: string;
    subject: string;
    decision: "confirmed" | "refused";
    correlationId: string;
  }): Promise<DecisionResult>;
  stepUp(idToken: string, expected: { nonce: string; startedAt: Date; subject: string }): Promise<ConfirmationRefusal | undefined>;
}

export interface InboxConfirmationDeps {
  transaction: InboxTransaction;
  directory: CloudAgentDirectory;
  delivery: OutcomeDelivery;
  verifyProviderToken: () => ProviderTokenVerifier;
  /** The provider's accepted `acr` values, read at each step-up; absent, every confirmation is refused. */
  acceptedAcr: () => readonly string[] | undefined;
  users: Pick<KernelUserStore, "findByExternalSubject">;
  app: string;
  build_stamp: string;
  logger: Logger;
  now: () => Date;
}

export function pageItemOf(row: InboxItemRow): InboxPageItem {
  return {
    id: row.id,
    kind: row.kind,
    appLabel: appLabelOf(row.app),
    rendered: row.rendered,
    status: row.status,
    deadline: row.deadline,
    lapsesAt: row.lapsesAt,
    postedAt: row.postedAt,
    handoff: row.handoff,
  };
}

export function createInboxConfirmation(deps: InboxConfirmationDeps): InboxConfirmation {
  return {
    async view(subject, inboxItemId) {
      const now = deps.now();
      const view = await deps.transaction(({ store }) => confirmationView(store, subject, inboxItemId, now));
      if (view === undefined) return undefined;
      const decide =
        view.challengeId === undefined || view.item.payloadHash === undefined
          ? undefined
          : { challengeId: view.challengeId, payloadHash: view.item.payloadHash };
      return { item: pageItemOf(view.item), decide };
    },
    async decide(input) {
      const now = deps.now();
      let resolved: InboxItemRow;
      try {
        resolved = await decideStagedAct(
          deps.transaction,
          deps.directory,
          {
            inboxItemId: input.itemId,
            challengeId: input.challengeId,
            displayedHash: input.payloadHash,
            subject: input.subject,
            decision: input.decision,
            now,
            correlationId: input.correlationId,
          },
          { app: deps.app, build_stamp: deps.build_stamp },
        );
      } catch (error) {
        if (error instanceof ConfirmationRefused) return { ok: false, reason: error.reason };
        throw error;
      }
      deps.logger.internal("inbox_confirmation_recorded", {
        inbox_item_id: resolved.id,
        outcome: resolved.status,
        correlation_id: input.correlationId,
      });
      // After commit: the decision stands whether or not the app takes it now, or
      // the kernel records that it did; the drain redelivers.
      try {
        await deliverOutcome({ transaction: deps.transaction, delivery: deps.delivery, logger: deps.logger }, resolved, now);
      // eslint-disable-next-line actionspace/no-empty-catch -- the decision is committed and is what this answers; the drain owes the delivery
      } catch (error) {
        deps.logger.internal("inbox_outcome_delivery_failed", {
          inbox_item_id: resolved.id,
          attempts: resolved.deliveryAttempts + 1,
          correlation_id: input.correlationId,
          ...errorLogFields(error),
        });
      }
      return { ok: true, appLabel: appLabelOf(resolved.app) };
    },
    stepUp(idToken, expected) {
      return stepUpRefusal(
        { verify: deps.verifyProviderToken(), acceptedAcr: deps.acceptedAcr(), users: deps.users, now: deps.now() },
        idToken,
        expected,
      );
    },
  };
}

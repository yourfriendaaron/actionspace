// SECURITY: decides who may confirm an agent's staged act and where a lapsed act's or an agent task's handoff goes, `contracts/security.md` "Security-sensitive paths".
/**
 * The inbox (as-fsy.6, `SEC-30`): each person's staged acts, handoffs, questions and
 * held effects, held by the kernel as pointers. A staged act stays the app's
 * own record; the kernel holds its app, id, payload hash, the change as the
 * person sees it, the confirmer and the deadline, and serves the
 * confirmation page (`domain/confirmations.ts`).
 *
 * - **Post.** An app posts under its service token; the item's app is the
 *   caller's bound app (`kernel.service_app_binding`), never its say. A
 *   staged act names the capability whose descriptor declares
 *   `confirmation`; the confirmer must be a person the kernel holds, hold
 *   the declared role on the app, not be the cloud agent, and under
 *   four-eyes not be the requester. A post is idempotent on (app, kind,
 *   ref_id); a repost of an open staged act with another payload replaces
 *   it and voids every challenge issued for the old one, so a confirmation
 *   binds the version the person saw (`SEC-21e`). Any other item goes to
 *   its named person while the kernel holds them; an agent's item whose
 *   person is gone goes to the agent's sponsor of the moment instead.
 * - **Challenge.** One per payload, single use, expiring 24 hours after the
 *   post (`INBOX_TIMING.challenge_seconds`) or at the item's own deadline,
 *   whichever is first: that is when the staged act lapses.
 * - **Lapse.** The inbox drain, an `ARCH-22` job on the kernel's `tick`,
 *   resolves each staged act past its lapse as `lapsed`, writes a handoff
 *   item carrying the app's handoff record to the person the task's path
 *   names (`handoffRecipient`, `CAP-30f`: the requester or grantor, demoted
 *   or not, falling back to the sponsor once they are gone), stages a notification to that
 *   kernel subject (`NTF-01`), and audits the lapse, all in one transaction.
 * - **Outcome.** A confirmed, refused or lapsed staged act's outcome is
 *   delivered to the app's `on_confirm` capability under the kernel's own
 *   service token, after commit, and retried by the drain until taken.
 *
 * Every name a director has not chosen is a placeholder in `INBOX_NAMES`.
 */

import { serviceApp } from "./caller-app.js";
import { z } from "zod";
import {
  AGENT_NAMES,
  Forbidden,
  InvalidInput,
  NOTIFICATION_DRAIN,
  NotFound,
  defineNotificationKind,
  fitNotificationLabel,
} from "@yourfriendaaron/capability";
import type {
  AuditEnvelope,
  ConfirmationDeclaration,
  ConfirmationOutcome,
  HandoffPath,
  HandoffRecord,
  InboxItemPost,
  Logger,
} from "@yourfriendaaron/capability";
import { prefixedId } from "../id/ulid.js";
import { newRequestId } from "../ids.js";
import { kernelIdentity } from "../identity/policy.js";
import { CONTACT_INBOX_KINDS } from "../db/inbox/inbox.js";
import type { InboxItemRow, InboxStore, KernelInboxItemKind } from "../db/inbox/inbox.js";

export type { ConfirmationChallengeRow, InboxItemRow, InboxItemStatus, InboxStore, KernelInboxItemKind } from "../db/inbox/inbox.js";
export { CONTACT_INBOX_KINDS, MONEY_INBOX_KINDS, createInboxStore } from "../db/inbox/inbox.js";

/** An item an app posts: the platform's post, of any kind the kernel holds. */
export type KernelInboxItemPost = Omit<InboxItemPost, "kind"> & { kind: KernelInboxItemKind };

/**
 * The kernel's placeholder names for the inbox (ask list: new scope or
 * capability names). Scopes are the capability package's `AGENT_NAMES`.
 */
export const INBOX_NAMES = {
  post_capability: "post_inbox_item",
  list_capability: "list_inbox_items",
  scope_post: AGENT_NAMES.scope_inbox_post,
  scope_read: AGENT_NAMES.scope_inbox_read,
  /** The subject of the kernel's own service token, on every `on_confirm` invocation. */
  kernel_service_sub: "svc_kernel_inbox",
  /** The tokenless identity the inbox drain audits a lapse under (`AUD-06` 6d). */
  lapse_operator: "operator:inbox",
  confirm_action: "kernel.confirm_staged_act",
  refuse_action: "kernel.refuse_staged_act",
  lapse_action: "kernel.lapse_staged_act",
  handoff_notification: "kernel_inbox.handoff_received",
} as const;

/**
 * `ARCH-22d`: the inbox drain's timing and the windows it closes, as named
 * constants a test holds the relations of (`inboxTimingHolds`).
 */
export const INBOX_TIMING = Object.freeze({
  /** A challenge lives this long from the post; the staged act lapses when it ends. */
  challenge_seconds: 24 * 3600,
  /** The host calls the drain on the kernel's `tick` this often. */
  drain_period_seconds: 300,
  /** How early or late one call may come. */
  drain_jitter_seconds: 60,
  /** The most items one run lapses, and the most outcomes it redelivers. */
  drain_batch: 50,
  /** How long a person is given to read a handoff's notification before the work is late. */
  reaction_seconds: 3600,
  /** The first redelivery's wait after the app refused or could not be reached; each doubles it. */
  delivery_backoff_base_seconds: 60,
  delivery_backoff_max_seconds: 3600,
  /** The handoff notification's time to live (`NTF-02`). */
  notification_ttl_seconds: 7 * 24 * 3600,
});

/**
 * `ARCH-22a`: a lapse acts for the user and ends their chance to confirm, so
 * the handoff that replaces it reaches them through the notification drain.
 * The worst case from a lapse to the person reading its notification (one
 * inbox drain period, its jitter and one missed run, then the notification
 * drain's, then the reaction time) fits inside one challenge's life, so the
 * handoff is never older news than the act it replaces. Each relation is a
 * line a test asserts.
 */
export function inboxTimingRelations(timing = INBOX_TIMING, notifications = NOTIFICATION_DRAIN): Record<string, boolean> {
  const lapseToHandoff = timing.drain_period_seconds * 2 + timing.drain_jitter_seconds;
  const handoffToNotice = notifications.period_seconds * 2 + notifications.jitter_seconds + timing.reaction_seconds;
  return {
    lapse_reaches_the_person_inside_a_challenge: lapseToHandoff + handoffToNotice <= timing.challenge_seconds,
    notification_outlives_its_retry_horizon: timing.notification_ttl_seconds >= notifications.retry_horizon_seconds,
    redelivery_backoff_is_bounded: timing.delivery_backoff_base_seconds <= timing.delivery_backoff_max_seconds,
  };
}

/**
 * What the kernel knows of cloud agents (as-fsy.3 builds the registry): a
 * confirmer is never one, and a lapsed act's handoff falls back to the
 * agent's sponsor.
 */
export interface CloudAgentDirectory {
  isCloudAgent(sub: string): Promise<boolean>;
  /** The agent's sponsor now; `undefined` when it has none or is unknown. */
  sponsorOf(agentSub: string): Promise<string | undefined>;
  /** Whether the person founded a request record with the agent, or grants it a mandate in effect at `at`: four-eyes reads the requester from the kernel, never the app's say. */
  requestedBy(agentSub: string, requesterSub: string, at: Date): Promise<boolean>;
  /**
   * A kernel admin the kernel holds now: the last fallback of an own-account
   * or mitigation handoff once the sponsor is gone (`CAP-30f`). Absent, there
   * is no fallback past the sponsor.
   */
  kernelAdmin?(): Promise<string | undefined>;
}

/** The app's `on_confirm` capability, invoked by the kernel under its own service token. Throws when not taken. */
export interface OutcomeDelivery {
  deliver(args: {
    app: string;
    on_confirm: string;
    outcome: ConfirmationOutcome;
    correlation_id: string;
  }): Promise<void>;
}

/** One unit of inbox work: the store on a transaction, and the audit door on the same one (`AUD-10`). */
export interface InboxUnit {
  store: InboxStore;
  audit(envelope: AuditEnvelope): Promise<void>;
}

/** Runs `work` in one transaction; a throw rolls back every write in it. */
export type InboxTransaction = <T>(work: (unit: InboxUnit) => Promise<T>) => Promise<T>;

/** Why a confirmer may not confirm; a fixed value, never a subject (`SEC-05`). */
export type ConfirmerRefusal =
  | "confirmer_is_agent"
  | "confirmer_not_a_person"
  | "confirmer_lacks_role"
  | "requester_under_four_eyes";

const CONFIRMER_REFUSAL_DETAIL: Record<ConfirmerRefusal, string> = {
  confirmer_is_agent: "A cloud agent never confirms a staged act.",
  confirmer_not_a_person: "The confirmer is not a person the kernel holds.",
  confirmer_lacks_role: "The confirmer does not hold the role the capability declares.",
  requester_under_four_eyes: "The capability requires a confirmer other than the requester.",
};

/** The capability's `confirmation` declaration, from the kernel's app definitions. */
export function confirmationOf(app: string, capability: string): ConfirmationDeclaration | undefined {
  return kernelIdentity().capability(`${app}.${capability}`)?.confirmation;
}

/** The checks a confirmer passes at post and again at confirmation; `undefined` when they may confirm. */
export async function confirmerRefusal(
  store: InboxStore,
  directory: CloudAgentDirectory,
  item: Pick<InboxItemRow, "app" | "agentSub" | "requesterSub" | "confirmerRole" | "fourEyes">,
  confirmerSub: string,
): Promise<ConfirmerRefusal | undefined> {
  if (confirmerSub === item.agentSub || (await directory.isCloudAgent(confirmerSub))) return "confirmer_is_agent";
  if (!(await store.isKernelUser(confirmerSub))) return "confirmer_not_a_person";
  if (item.fourEyes === true && confirmerSub === item.requesterSub) return "requester_under_four_eyes";
  const roles = await store.rolesOf(confirmerSub, item.app);
  if (item.confirmerRole === undefined || !roles.includes(item.confirmerRole)) return "confirmer_lacks_role";
  return undefined;
}

/** When a staged act posted at `postedAt` with `deadline` lapses: 24 hours on, or its deadline if sooner. */
export function lapseOf(postedAt: Date, deadline: Date): Date {
  const challengeEnd = postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000;
  return new Date(Math.min(challengeEnd, deadline.getTime()));
}

function isContactKind(kind: KernelInboxItemKind): kind is (typeof CONTACT_INBOX_KINDS)[number] {
  return (CONTACT_INBOX_KINDS as readonly string[]).includes(kind);
}

export interface PostInboxItemInput {
  /** The calling service principal; the item's app must be its bound app. */
  serviceId: string;
  item: KernelInboxItemPost;
  now: Date;
}

/**
 * Post one item. Throws `Forbidden` for an app that is not the caller's or a
 * confirmer who may not confirm, `InvalidInput` for a staged act missing what
 * it must carry or whose deadline is at or before the post or a contact
 * item carrying a payload hash or handoff record, and `NotFound` when the
 * kernel holds neither the recipient nor, for an agent's item, its sponsor.
 */
export async function postInboxItem(
  store: InboxStore,
  directory: CloudAgentDirectory,
  input: PostInboxItemInput,
): Promise<{ inbox_item_id: string }> {
  const { item, now } = input;
  // The app comes from the binding, never the caller's say: another app's `on_confirm` is not this caller's.
  await serviceApp(store, input.serviceId, { app: item.app });

  // A contact item is a pointer to the app's row: no address or body reaches the kernel (`ck_inbox_item_contact_pointer`).
  if (isContactKind(item.kind)) {
    const carried = (["payload_hash", "handoff"] as const).filter((field) => item[field] !== undefined);
    if (carried.length > 0) {
      throw new InvalidInput(
        carried.map((field) => ({ path: field, code: "not_allowed", message: "A contact item points at the app's row and carries only its id." })),
      );
    }
  }

  if (item.kind !== "staged_act") {
    if (item.recipient_sub === item.agent_sub || (await directory.isCloudAgent(item.recipient_sub))) {
      throw new Forbidden("business_rule", CONFIRMER_REFUSAL_DETAIL.confirmer_is_agent);
    }
    const recipient = await postedRecipient(store, directory, item);
    if (recipient === undefined) throw new NotFound("kernel.inbox_recipient");
    const { row: held } = await store.insert({
      id: prefixedId("ibx", now.getTime()),
      kind: item.kind,
      app: item.app,
      refId: item.ref_id,
      payloadHash: item.payload_hash,
      rendered: item.rendered,
      recipientSub: recipient,
      deadline: item.deadline,
      handoff: item.handoff,
      agentSub: item.agent_sub,
      requesterSub: item.requester_sub,
      capability: item.capability,
      confirmerRole: undefined,
      fourEyes: undefined,
      onConfirm: undefined,
      postedAt: now,
      lapsesAt: undefined,
      lapsedFrom: undefined,
      correlationId: item.correlation_id,
    });
    return { inbox_item_id: held.id };
  }

  const missing = (["payload_hash", "handoff", "agent_sub", "requester_sub", "capability"] as const).filter(
    (field) => item[field] === undefined,
  );
  if (missing.length > 0) {
    throw new InvalidInput(missing.map((field) => ({ path: field, code: "required", message: "A staged act carries it." })));
  }
  // A deadline at or before the post gives the challenge an expiry at or before
  // its issue, which the store refuses; the post is refused before any write.
  if (item.deadline.getTime() <= now.getTime()) {
    throw new InvalidInput([{ path: "deadline", code: "in_past", message: "A staged act's deadline is after its post." }]);
  }
  const payloadHash = item.payload_hash as string;
  const handoff = item.handoff as HandoffRecord;
  const declaration = confirmationOf(item.app, item.capability as string);
  if (declaration === undefined) {
    throw new InvalidInput([{ path: "capability", code: "no_confirmation", message: "The capability declares no confirmation." }]);
  }
  const shape = {
    app: item.app,
    agentSub: item.agent_sub,
    requesterSub: item.requester_sub,
    confirmerRole: declaration.confirmer_role,
    fourEyes: declaration.four_eyes,
  };
  if (!(await directory.requestedBy(item.agent_sub as string, item.requester_sub as string, now))) {
    throw new Forbidden("business_rule", "The named requester holds no request record or active mandate with the agent.");
  }
  const refused = await confirmerRefusal(store, directory, shape, item.recipient_sub);
  if (refused !== undefined) throw new Forbidden("business_rule", CONFIRMER_REFUSAL_DETAIL[refused]);

  const lapsesAt = lapseOf(now, item.deadline);
  const { row: held, inserted } = await store.insert({
    id: prefixedId("ibx", now.getTime()),
    kind: "staged_act",
    app: item.app,
    refId: item.ref_id,
    payloadHash,
    rendered: item.rendered,
    recipientSub: item.recipient_sub,
    deadline: item.deadline,
    handoff,
    agentSub: item.agent_sub,
    requesterSub: item.requester_sub,
    capability: item.capability,
    confirmerRole: declaration.confirmer_role,
    fourEyes: declaration.four_eyes,
    onConfirm: declaration.on_confirm,
    postedAt: now,
    lapsesAt,
    lapsedFrom: undefined,
    correlationId: item.correlation_id,
  });
  const issue = (hash: string, expiresAt: Date) =>
    store.issueChallenge({
      id: prefixedId("cfc", now.getTime()),
      inboxItemId: held.id,
      payloadHash: hash,
      issuedAt: now,
      expiresAt,
    });
  if (inserted) {
    await issue(payloadHash, lapsesAt);
    return { inbox_item_id: held.id };
  }
  // A repost of an open act with another payload replaces it; the old challenge can confirm nothing (`SEC-21e`).
  if (held.status === "open" && held.payloadHash !== payloadHash) {
    if (held.recipientSub !== item.recipient_sub) throw new Forbidden("business_rule", "A staged act keeps the confirmer it was posted to.");
    // The lapse still counts from the first post: a repost never keeps an act alive.
    const kept = lapseOf(held.postedAt, item.deadline);
    if (kept.getTime() <= now.getTime()) return { inbox_item_id: held.id };
    const change = { payloadHash, rendered: item.rendered, handoff, deadline: item.deadline, lapsesAt: kept };
    if (await store.replacePayload(held.id, change)) {
      await store.voidChallenges(held.id, now);
      await issue(payloadHash, kept);
    }
  }
  return { inbox_item_id: held.id };
}

/** One page of a person's own items, newest first. */
export async function listInbox(
  store: InboxStore,
  recipientSub: string,
  page: { page: number; page_size: number },
): Promise<{ items: InboxItemRow[]; total: number }> {
  return store.listFor(recipientSub, { limit: page.page_size, offset: (page.page - 1) * page.page_size });
}

/** The most the handoff notification's app label holds; a longer definition label is cut to it at staging. */
export const HANDOFF_APP_LABEL_MAX = 80;

/** The handoff's notification (`NTF-02`): a label and the link to the inbox item, never its content (`NTF-04`). */
export const HANDOFF_RECEIVED = defineNotificationKind({
  name: INBOX_NAMES.handoff_notification,
  channel: "email",
  data_class: "internal",
  required: { reason: "A lapsed staged act's work now waits on its recipient, who would not otherwise learn of it." },
  ttl_seconds: INBOX_TIMING.notification_ttl_seconds,
  parameters: z.strictObject({ app_label: z.string().min(1).max(HANDOFF_APP_LABEL_MAX) }),
  link_path: (recordId: string) => `/inbox/${recordId}`,
  render: ({ app_label }) => ({
    subject: `Work in ${app_label} was handed to you`,
    text: `A change in ${app_label} waited for confirmation and lapsed. The task and its recommended next step are in your inbox.`,
  }),
});

/**
 * `CAP-30f`. Who receives a handoff, by the agent task's path: on request
 * the requester and mandated the grantor (the item's `requesterSub`, the
 * accountable person) while the kernel holds them, demoted or not, else the
 * agent's sponsor now; in own account and for a mitigation, the sponsor now,
 * else a kernel admin. A lapsed staged act and a held effect follow the same
 * rule. `undefined` when the kernel holds none of them.
 */
export async function handoffRecipient(
  store: InboxStore,
  directory: CloudAgentDirectory,
  item: Pick<InboxItemRow, "agentSub" | "requesterSub"> & { path?: HandoffPath | undefined },
): Promise<string | undefined> {
  if (item.path === "own_account" || item.path === "mitigation") {
    const sponsor = await sponsorNow(store, directory, item.agentSub);
    if (sponsor !== undefined) return sponsor;
    const admin = await directory.kernelAdmin?.();
    return admin !== undefined && (await store.isKernelUser(admin)) ? admin : undefined;
  }
  const requester = item.requesterSub;
  if (requester !== undefined && (await store.isKernelUser(requester))) return requester;
  return sponsorNow(store, directory, item.agentSub);
}

/**
 * Who receives a posted handoff, question or held effect: the named person
 * by `handoffRecipient`'s rule, so the work never stops silently.
 */
async function postedRecipient(
  store: InboxStore,
  directory: CloudAgentDirectory,
  item: Pick<KernelInboxItemPost, "recipient_sub" | "agent_sub" | "path">,
): Promise<string | undefined> {
  return handoffRecipient(store, directory, { agentSub: item.agent_sub, requesterSub: item.recipient_sub, path: item.path });
}

/** The agent's sponsor of the moment while the kernel holds them: none between a departure and a nominee's acceptance. */
async function sponsorNow(store: InboxStore, directory: CloudAgentDirectory, agentSub: string | undefined): Promise<string | undefined> {
  if (agentSub === undefined) return undefined;
  const sponsor = await directory.sponsorOf(agentSub);
  return sponsor !== undefined && (await store.isKernelUser(sponsor)) ? sponsor : undefined;
}

/** A lapse's audit row (`AUD-03`): the tokenless inbox operator (`AUD-06` 6d), identifiers only. */
function lapseEnvelope(item: InboxItemRow, args: { at: Date; app: string; build_stamp: string; handoffTo: string | undefined }): AuditEnvelope {
  return {
    id: prefixedId("aud", args.at.getTime()),
    ts: args.at.toISOString(),
    app: args.app,
    build_stamp: args.build_stamp,
    action: INBOX_NAMES.lapse_action,
    result: "success",
    surface: "job",
    principal: { sub: INBOX_NAMES.lapse_operator, type: "service", jti: null },
    acting_for: { sub: INBOX_NAMES.lapse_operator, type: "service" },
    resource: { type: "kernel.inbox_item", id: item.id },
    request: { id: newRequestId(), correlation_id: item.correlationId },
    extra: {
      "kernel.app": item.app,
      "kernel.handoff": args.handoffTo === undefined ? "unrouted" : "routed",
      notifications_staged: args.handoffTo === undefined ? 0 : 1,
    },
  };
}

export interface InboxDrainDeps {
  transaction: InboxTransaction;
  directory: CloudAgentDirectory;
  delivery: OutcomeDelivery;
  logger: Logger;
  /** The deployment unit and build the audit rows name (`AUD-06`). */
  app: string;
  build_stamp: string;
}

export interface InboxDrainReport {
  lapsed: number;
  unrouted: number;
  delivered: number;
  delivery_failed: number;
}

/** The outcome an app's `on_confirm` receives for a resolved staged act. */
export function outcomeOf(item: InboxItemRow): ConfirmationOutcome {
  if (item.status === "open" || item.payloadHash === undefined) throw new Error("an open item has no outcome");
  return {
    staged_act_id: item.refId,
    outcome: item.status,
    ...(item.status === "lapsed" || item.resolvedBy === undefined ? {} : { confirmer_sub: item.resolvedBy }),
    payload_hash: item.payloadHash,
  };
}

/**
 * Delivers one resolved item's outcome and records it; a failure waits for the
 * drain's backoff. Never throws: a delivery the kernel could not record stays
 * owed, and the drain delivers it again.
 */
export async function deliverOutcome(
  deps: Pick<InboxDrainDeps, "transaction" | "delivery" | "logger">,
  item: InboxItemRow,
  now: Date,
): Promise<boolean> {
  if (item.onConfirm === undefined) return false;
  // Identifiers only (`SEC-05`): a refused delivery's cause may carry the app's answer.
  const failed = (cause: { error_name?: string }): false => {
    deps.logger.internal("inbox_outcome_delivery_failed", {
      inbox_item_id: item.id,
      attempts: item.deliveryAttempts + 1,
      correlation_id: item.correlationId,
      ...cause,
    });
    return false;
  };
  try {
    try {
      await deps.delivery.deliver({
        app: item.app,
        on_confirm: item.onConfirm,
        outcome: outcomeOf(item),
        correlation_id: item.correlationId,
      });
    } catch {
      const wait = Math.min(
        INBOX_TIMING.delivery_backoff_base_seconds * 2 ** item.deliveryAttempts,
        INBOX_TIMING.delivery_backoff_max_seconds,
      );
      await deps.transaction(({ store }) => store.markDeliveryFailed(item.id, new Date(now.getTime() + wait * 1000)));
      return failed({});
    }
    await deps.transaction(({ store }) => store.markDelivered(item.id, now));
    return true;
  } catch (error) {
    return failed({ error_name: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * The inbox drain (`ARCH-22`), one run: lapse each due staged act into a
 * handoff with its notification and audit row, one transaction per act, then
 * deliver every outcome the apps have not taken. One act's failure leaves the
 * rest to run, and leaves it owed to the next run.
 */
export async function runInboxDrain(deps: InboxDrainDeps, now: Date): Promise<InboxDrainReport> {
  const report: InboxDrainReport = { lapsed: 0, unrouted: 0, delivered: 0, delivery_failed: 0 };
  const due = await deps.transaction(({ store }) => store.dueToLapse(now, INBOX_TIMING.drain_batch));
  for (const item of due) {
    try {
      const lapsed = await deps.transaction(async ({ store, audit }) => {
        if (!(await store.resolve(item.id, "lapsed", INBOX_NAMES.lapse_operator, now))) return undefined;
        await store.voidChallenges(item.id, now);
        const to = await handoffRecipient(store, deps.directory, item);
        if (to !== undefined) {
          const { row: handoff } = await store.insert({
            id: prefixedId("ibx", now.getTime()),
            kind: "handoff",
            app: item.app,
            refId: item.refId,
            payloadHash: undefined,
            rendered: item.rendered,
            recipientSub: to,
            deadline: new Date(now.getTime() + INBOX_TIMING.notification_ttl_seconds * 1000),
            handoff: item.handoff,
            agentSub: item.agentSub,
            requesterSub: item.requesterSub,
            capability: item.capability,
            confirmerRole: undefined,
            fourEyes: undefined,
            onConfirm: undefined,
            postedAt: now,
            lapsesAt: undefined,
            lapsedFrom: item.id,
            correlationId: item.correlationId,
          });
          // `NTF-01`: the recipient is a subject this domain recorded, never input.
          await store.stageNotification({
            recipientSub: to,
            kind: HANDOFF_RECEIVED.name,
            stagingCapability: INBOX_NAMES.lapse_action,
            originSub: item.requesterSub ?? INBOX_NAMES.lapse_operator,
            principalSub: INBOX_NAMES.lapse_operator,
            correlationId: item.correlationId,
            recordType: "kernel.inbox_item",
            recordId: handoff.id,
            parameters: { app_label: fitNotificationLabel(appLabelOf(item.app), HANDOFF_APP_LABEL_MAX, item.app) },
            idempotencyKey: `handoff:${item.id}`,
            stagedAt: now,
            expiresAt: new Date(now.getTime() + HANDOFF_RECEIVED.ttl_seconds * 1000),
          });
        }
        await audit(lapseEnvelope(item, { at: now, app: deps.app, build_stamp: deps.build_stamp, handoffTo: to }));
        return { to };
      });
      if (lapsed === undefined) continue;
      report.lapsed += 1;
      if (lapsed.to === undefined) {
        report.unrouted += 1;
        // A handoff with nowhere to go is the alert (`OBS-07`).
        deps.logger.internal("inbox_handoff_unrouted", { inbox_item_id: item.id, correlation_id: item.correlationId });
      }
    // eslint-disable-next-line actionspace/no-empty-catch -- one act's failed lapse rolls back alone and stays owed to the next run; the line is the alert (`OBS-07`)
    } catch (error) {
      deps.logger.internal("inbox_lapse_failed", {
        inbox_item_id: item.id,
        correlation_id: item.correlationId,
        error_name: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  const owed = await deps.transaction(({ store }) => store.undelivered(now, INBOX_TIMING.drain_batch));
  for (const item of owed) {
    if (await deliverOutcome(deps, item, now)) report.delivered += 1;
    else report.delivery_failed += 1;
  }
  return report;
}

/** The app as the pages and notifications name it (`DSN-07`). */
export function appLabelOf(app: string): string {
  return kernelIdentity().apps.find((candidate) => candidate.name === app)?.label ?? app;
}

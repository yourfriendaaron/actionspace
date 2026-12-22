// SECURITY: sends the contact messages step 7b left unsent, behind the dispatch check, and posts a missed delivery to a person's inbox, `contracts/security.md` "Security-sensitive paths".
/**
 * The contact dispatch drain (`CNT-06c`, `CNT-07`, `CNT-09`, `ARCH-22`,
 * `ARCH-23`): `deliver_contact_messages`, once a minute under the app's
 * service principal, brings every contact message to a recorded outcome.
 * Each run, in order:
 *
 * 1. **expires** every owed row (`pending`, `held`, `indeterminate`) and
 *    every `awaiting_confirmation` row, past its `expires_at` that no dispatch
 *    holds: never sent late, and a row whose confirmation post never landed
 *    still reaches its outcome (`CNT-06`);
 * 2. **sends** the rows step 7b left unsent (`pending`, or `indeterminate`
 *    and due again), in turns by the person each was staged for (`ARCH-22k`):
 *    a cloud agent's row passes the live check first (`introspectForDispatch`,
 *    `CAP-30b`), unless its requester confirmed it, and a hold is kept in the
 *    app's `HeldEffectStore` for the
 *    held-effect drain; every send goes through `dispatchEffect`, the one
 *    send, into the contact effects adapter, whose claim on the row is one
 *    compare-and-set, so two runs never send a row twice under one key. An
 *    `indeterminate` row carrying a provider message id is first asked
 *    `ChannelProvider.status` (`CNT-07`); otherwise it is retried only under
 *    its key (`ERR-12`). The row is its own reconciliation queue
 *    (`keep: none`): step 7b already kept a mandated act's reservation;
 * 3. **closes** the receipt window of every `sent` row with no receipt 24
 *    hours on: `unconfirmed` (`CNT-06a`), with no inbox item, unless
 *    `ChannelProvider.status` names an outcome a receipt did not bring;
 * 4. **posts** one `undelivered_message` inbox item per `failed`, `expired`
 *    or `undelivered` row (`CNT-06b`) to the recipient its path names: the
 *    person who confirmed it; a cloud agent's, the handoff recipient of its
 *    task's path, as the held-effect drain routes a lapse (`CAP-30f`); a
 *    service's, `contacts.coordinator_sub`; anyone else's, the person who
 *    staged it. The item names ids only, never an address or body;
 * 5. **prunes** rows 30 days after their outcome, and inbound bodies through
 *    `prune_inbound` (`CNT-06c`).
 *
 * Every outcome logs `contact_message_<outcome>` with the message id, kind,
 * contact id and the run's `correlation_id` (the staging's rides as
 * `origin_correlation_id`). Nothing here throws for one row; a store whose
 * read fails fails the run, which the job records (`ARCH-24`).
 *
 * An app wires it in its `deliver_contact_messages` capability
 * (`defineDeliverContactMessages`), which its scheduled job invokes under the
 * app's service principal once a minute (`ARCH-23`):
 *
 * ```ts
 * const drain = createContactDispatchDrain({ messages, drain, effects, provider, envelope, held_effects, inbox, app, coordinator_sub, logger, now });
 * const report = await drain({ correlation_id: ctx.correlation_id, principal_sub: ctx.principal.sub });
 * ```
 *
 * `messages` and `drain` are the contacts runtime role's views of
 * `contact_messages` (`createPgContactMessages` and
 * `createPgContactDrainStore` in `@yourfriendaaron/runtime-pg`; a test binds
 * `createMemoryContacts`'s `messages` and `drain`), and `effects` the app's
 * `EffectsPort` with the contact effects adapter routed in
 * (`withContactEffects`). The run's statements commit on their own, outside
 * the capability's unit (`DATA-14`).
 */
import { z } from "zod";
import type { AdmissionRegistry } from "./agent-admission.js";
import { policiesOf } from "./agent-admission.js";
import type { EnvelopeIntrospection, EnvelopePort, HandoffPath, HeldEffectStore, InboxPort } from "./agent-ports.js";
import { accountableSubOf } from "./agent-ports.js";
import type { ChannelDeliveryStatus, ChannelProvider } from "./contact-channel.js";
import type { ContactKind, ContactMessageRow, ContactMessageStatus, ContactMessageStore, ContactSendAnswer } from "./contacts.js";
import {
  CONTACT_CLAIM_LEASE_SECONDS,
  CONTACT_MESSAGE_RESOURCE_TYPE,
  CONTACT_RETENTION_DAYS,
  RECEIPT_WINDOW_SECONDS,
  contactMessageEffect,
} from "./contacts.js";
import type { RegisteredCapability } from "./descriptor.js";
import { introspectForDispatch } from "./dispatch.js";
import type { HoldVerdict } from "./dispatch.js";
import { dispatchEffect } from "./dispatch-effect.js";
import type { EffectContext } from "./invocation-context.js";
import type { EffectsPort, Logger } from "./ports.js";
import { defineBuilt } from "./registry.js";
import type { Registry } from "./registry.js";

/**
 * `ARCH-22d`. The drain's timing and limits, the named constants the receipt
 * window, the claim's lease and a test hold their relations to. The spec's
 * tolerances may move the receipt window by a factor of two, recorded as a
 * decision.
 */
export const CONTACT_DISPATCH_DRAIN = Object.freeze({
  /** The capability the job invokes, and the job's name on its log lines. */
  job: "deliver_contact_messages",
  /** The host's schedule: one run a minute. */
  period_seconds: 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 15,
  /** The most rows one run sends, expires, closes or posts, each. */
  batch: 25,
  /** A run starts no new send past this (`ARCH-22e`); the rows left are owed to the next run. */
  run_budget_seconds: 40,
  /** One send's worst case: the channel adapter bounds its own call (`ERR-12`, `ARCH-21b`). */
  send_worst_case_seconds: 30,
  /** The contact effects adapter's claim (`CONTACT_CLAIM_LEASE_SECONDS`, `ARCH-22g`): longer than a run's budget plus one send. */
  lease_seconds: CONTACT_CLAIM_LEASE_SECONDS,
  /** `CNT-06a`. A `sent` row with no receipt this long on reads `unconfirmed`. */
  receipt_window_seconds: RECEIPT_WINDOW_SECONDS,
  /** `CNT-06c`. Days a row is kept after its outcome. */
  retention_days: CONTACT_RETENTION_DAYS,
  /** The `undelivered_message` item's deadline from its post. */
  inbox_deadline_seconds: 7 * 24 * 3600,
});

export type ContactDispatchDrainSettings = {
  -readonly [K in Exclude<keyof typeof CONTACT_DISPATCH_DRAIN, "job">]: number;
};

/**
 * `ARCH-22a`, `ARCH-22g`: each relation the drain's timing holds, a line a
 * test asserts. The claim outlasts a run's budget and one send, so an
 * overlapping run never sends a row twice; every kind's time to live covers
 * one period, its jitter and one missed run, so one late run never expires a
 * message; the retention outlasts the receipt window and one missed run, so
 * no row is pruned before its delivery outcome is written.
 */
export function contactDrainTimingRelations(
  settings: ContactDispatchDrainSettings = CONTACT_DISPATCH_DRAIN,
  kinds: readonly Pick<ContactKind, "name" | "ttl_seconds">[] = [],
): Record<string, boolean> {
  const missedRun = settings.period_seconds + settings.jitter_seconds + settings.period_seconds;
  return {
    lease_outlasts_a_run: settings.lease_seconds > settings.run_budget_seconds + settings.send_worst_case_seconds,
    retention_outlasts_the_receipt_window: settings.retention_days * 86_400 > settings.receipt_window_seconds + missedRun,
    ...Object.fromEntries(kinds.map((kind) => [`ttl_covers_a_missed_run:${kind.name}`, kind.ttl_seconds >= missedRun])),
  };
}

/** Why a row reached a person's inbox (`CNT-06b`). */
export type ContactMissedReason = "failed" | "expired" | "undelivered";

/**
 * The drain's reads and writes of `contact_messages` beside the
 * `ContactMessageStore`: each statement commits on its own, and none touches
 * a row a dispatch holds (a live `lease_until`).
 */
export interface ContactDrainStore {
  /**
   * The rows owed a send now: `pending` or `indeterminate`, due
   * (`next_attempt_at` passed), inside their time to live and held by no
   * dispatch; in turns by `origin_sub`, oldest first within each (`ARCH-22k`).
   * A read: the adapter's claim takes each.
   */
  due(args: { now: Date; limit: number }): Promise<readonly ContactMessageRow[]>;
  /** Ends `expired` every owed row past `expires_at` that no dispatch holds, and answers them. */
  expire(args: { now: Date; limit: number }): Promise<readonly ContactMessageRow[]>;
  /** Sets `unconfirmed` on every `sent` row with no delivery outcome whose `outcome_at` is at or before `closed_before`, and answers them. */
  closeReceiptWindows(args: { now: Date; closed_before: Date; limit: number }): Promise<readonly ContactMessageRow[]>;
  /** The `failed`, `expired` and `undelivered` rows whose inbox item is not yet posted, oldest first. */
  missed(args: { limit: number }): Promise<readonly ContactMessageRow[]>;
  markInboxPosted(args: { id: string; at: Date }): Promise<void>;
  /** Deletes rows whose `outcome_at` is at or before `before`; answers how many. */
  prune(args: { before: Date }): Promise<number>;
}

export interface ContactDispatchDrainDeps {
  /** The adapter's claim and settle, and receipts (`recordReceipt`) for a status read. */
  messages: Pick<ContactMessageStore, "claim" | "settle" | "recordReceipt">;
  drain: ContactDrainStore;
  /** The app's effects port, the contact effects adapter routed in (`withContactEffects`). */
  effects: EffectsPort;
  /** The channel provider: its name is the effects' `provider`, and `status` reconciles (`CNT-07`). */
  provider: Pick<ChannelProvider, "name" | "status">;
  /** Checks a cloud agent's row before it is sent; absent, such a row is held, failing closed. */
  envelope?: EnvelopePort;
  /** Keeps a held agent row for the held-effect drain; absent, the row stays owed and is checked again each run. */
  held_effects?: HeldEffectStore;
  inbox: InboxPort;
  /** The running app: the inbox item's app, the held row's, and the app a replaced mandate is judged for. */
  app: string;
  /** `contacts.coordinator_sub`: a service's missed delivery reaches them. */
  coordinator_sub: string;
  /** The service principals whose stagings are a service's; the run's own `principal_sub` is always one. */
  service_subs?: readonly string[];
  /** Prunes inbound bodies past their retention (`CNT-06c`), the inbound store's own prune. */
  prune_inbound?: (args: { before: Date }) => Promise<number>;
  /** The app's registry: a row under a replaced mandate is judged by its `mandate_policy` compares (`CAP-31b`). */
  registry?: AdmissionRegistry;
  logger: Logger;
  now: () => Date;
  newId?: () => string;
  /** Tests may shorten them; production keeps `CONTACT_DISPATCH_DRAIN`. */
  settings?: Partial<ContactDispatchDrainSettings>;
}

export interface ContactDispatchDrainRun {
  /** The run's own correlation id, on every line and the `correlation_id` of each send. */
  correlation_id: string;
  /** The service principal the job runs under: its stagings reach `coordinator_sub`. */
  principal_sub?: string;
  /** The capability's `ctx.auditExtra`: the run's counts land on its one audit row. */
  auditExtra?: (key: string, value: number) => void;
}

export interface ContactDispatchDrainReport {
  readonly expired: number;
  /** Rows the run took to send. */
  readonly due: number;
  readonly sent: number;
  /** Left owed under this run's claim: a path failure, a rate limit or quiet hours. */
  readonly waiting: number;
  /** Read as due, then held or settled by another dispatch before this run's claim: counted by that dispatch. */
  readonly taken: number;
  readonly indeterminate: number;
  readonly failed: number;
  readonly quarantined: number;
  readonly suppressed: number;
  readonly held: number;
  /** Settled by `ChannelProvider.status` (`CNT-07`). */
  readonly reconciled: number;
  /** Due but not started: the run budget ran out. */
  readonly deferred: number;
  readonly unconfirmed: number;
  readonly inbox_posted: number;
  readonly pruned: number;
}

const MISSED_TEXT: Record<ContactMissedReason, string> = {
  failed: "the provider refused it, or the contact has no address on that channel",
  expired: "it could not be sent before its time to live ran out",
  undelivered: "the provider reported it undelivered",
};

/** Plain text, identifiers only: what the person reads on the inbox page. Never an address or body (`CNT-01`). */
function renderMissed(row: ContactMessageRow, reason: ContactMissedReason): string {
  return `The ${row.kind} message ${row.id} to contact ${row.contact_id} by ${row.channel} was not delivered: ${MISSED_TEXT[reason]}. Choose another channel, or reach the contact yourself.`;
}

function missedReason(row: ContactMessageRow): ContactMissedReason | undefined {
  if (row.status === "failed" || row.status === "expired") return row.status;
  if (row.delivery_outcome === "undelivered") return "undelivered";
  return undefined;
}

/** A row a cloud agent staged: its envelope is checked before every send (`CAP-30b`). */
function agentRow(row: ContactMessageRow): row is ContactMessageRow & { envelope_id: string; agent_sub: string } {
  return row.envelope_id !== null && row.agent_sub !== null;
}

const SEND_STATUSES: readonly ContactMessageStatus[] = ["sent", "failed", "quarantined", "suppressed", "expired"];

export function createContactDispatchDrain(deps: ContactDispatchDrainDeps): (run: ContactDispatchDrainRun) => Promise<ContactDispatchDrainReport> {
  const settings: ContactDispatchDrainSettings = { ...CONTACT_DISPATCH_DRAIN, ...deps.settings };
  const { logger } = deps;
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());
  if (typeof deps.coordinator_sub !== "string" || deps.coordinator_sub.trim() === "") {
    throw new Error("createContactDispatchDrain: coordinator_sub is contacts.coordinator_sub, who a service's missed delivery reaches (CNT-06b).");
  }
  const policies = deps.registry === undefined ? undefined : policiesOf(deps.registry);

  return async (run) => {
    const { correlation_id } = run;
    const started = deps.now();
    const services = new Set([...(deps.service_subs ?? []), ...(run.principal_sub === undefined ? [] : [run.principal_sub])]);
    const counts = {
      expired: 0,
      due: 0,
      sent: 0,
      waiting: 0,
      taken: 0,
      indeterminate: 0,
      failed: 0,
      quarantined: 0,
      suppressed: 0,
      held: 0,
      reconciled: 0,
      deferred: 0,
      unconfirmed: 0,
      inbox_posted: 0,
      pruned: 0,
    };

    const log = (event: string, row: ContactMessageRow, extra: Record<string, string> = {}): void => {
      logger.internal(event, {
        contact_message_id: row.id,
        kind: row.kind,
        contact_id: row.contact_id,
        channel: row.channel,
        provider: deps.provider.name,
        correlation_id,
        origin_correlation_id: row.correlation_id,
        ...extra,
      });
    };
    const storeFailed = (row: ContactMessageRow, step: string): void => {
      logger.internal("contact_drain_store_failed", { correlation_id, contact_message_id: row.id, step });
    };

    // 1. `CNT-06`: past its time to live a message is never sent late.
    for (const row of await deps.drain.expire({ now: started, limit: settings.batch })) {
      counts.expired += 1;
      log("contact_message_expired", row, { reason: "past_ttl" });
    }

    /** `CAP-30b`: a held agent row is kept for the held-effect drain, which re-checks and sends it, and recorded `held` on the row. */
    const hold = async (row: ContactMessageRow & { envelope_id: string; agent_sub: string }, reason: HoldVerdict["reason"], introspection: EnvelopeIntrospection | undefined): Promise<void> => {
      counts.held += 1;
      log("contact_message_held", row, { reason });
      if (deps.held_effects === undefined) return;
      const effect = contactMessageEffect(deps.provider.name, row);
      try {
        await deps.held_effects.hold({
          held_id: newId(),
          app: deps.app,
          capability: row.staging_capability,
          effect,
          envelope_id: row.envelope_id,
          agent_sub: row.agent_sub,
          requester_sub: introspection?.envelope_id === row.envelope_id ? accountableSubOf(introspection) : row.origin_sub,
          reason,
          held_at: deps.now(),
          correlation_id: row.correlation_id,
        });
      } catch {
        storeFailed(row, "hold");
        return;
      }
      try {
        await deps.effects.record({ effect, outcome: "held" });
      } catch {
        storeFailed(row, "record_held");
      }
    };

    /** What the provider says of a message it named; `unknown` when it cannot say. */
    const statusOf = async (provider_message_id: string): Promise<ChannelDeliveryStatus> => {
      try {
        return await deps.provider.status(provider_message_id);
      } catch {
        return "unknown";
      }
    };

    /**
     * `CNT-07`: an indeterminate row that names its provider message id is
     * asked first. `delivered` or `undelivered` settles it `sent` with that
     * outcome, `pending` settles it `sent` awaiting a receipt; `unknown`
     * answers false, and the row is retried under its key.
     */
    const reconcile = async (row: ContactMessageRow & { provider_message_id: string }): Promise<boolean> => {
      const status = await statusOf(row.provider_message_id);
      if (status === "unknown") return false;
      const at = deps.now();
      const token = await deps.messages.claim({ id: row.id, idempotency_key: row.idempotency_key, at, lease_until: new Date(at.getTime() + settings.lease_seconds * 1000) });
      if (token === undefined) return true;
      // Written before the row settles: a write that fails leaves the row owed, and a later run asks again.
      if (status !== "pending") await deps.messages.recordReceipt({ provider_message_id: row.provider_message_id, status, at });
      const settled = await deps.messages.settle({ id: row.id, claim_token: token, patch: { status: "sent", outcome_at: at, provider_message_id: row.provider_message_id }, release: true });
      if (!settled) return true;
      counts.reconciled += 1;
      counts.sent += 1;
      log("contact_message_sent", row, { reason: "reconciled" });
      if (status !== "pending") log(`contact_message_${status}`, row, { reason: "status" });
      return true;
    };

    const send = async (row: ContactMessageRow): Promise<void> => {
      const effect = contactMessageEffect(deps.provider.name, row);
      const context: EffectContext = {
        correlation_id,
        // A contact send reports no spend; a vendor's per-message bill is the adopter's (`CONN-11`).
        reportSpend: () => undefined,
      };
      const dispatched = await dispatchEffect({
        effect,
        ports: { effects: deps.effects, logger },
        context,
        // The row is its own reconciliation queue (`CNT-07`): retried under its key while its time to live allows.
        keep: { kind: "none" },
        capability: CONTACT_DISPATCH_DRAIN.job,
        correlation_id,
      });
      if (dispatched.outcome === "indeterminate") {
        counts.indeterminate += 1;
        return;
      }
      if (dispatched.outcome === "failed") {
        // The adapter answers every observed result; a throw is a store or wiring failure, and the row stays owed.
        storeFailed(row, "send");
        counts.waiting += 1;
        return;
      }
      const produced = dispatched.produced as ContactSendAnswer | undefined;
      // Another run or step 7b held or settled it since `due` read it: its outcome is that dispatch's to count.
      if (produced !== undefined && !produced.claimed) {
        counts.taken += 1;
        return;
      }
      const status = produced?.status;
      if (status !== undefined && SEND_STATUSES.includes(status)) counts[status as "sent" | "failed" | "quarantined" | "suppressed" | "expired"] += 1;
      else if (status === "indeterminate") counts.indeterminate += 1;
      else counts.waiting += 1;
    };

    // 2. The rows step 7b left unsent.
    const due = await deps.drain.due({ now: started, limit: settings.batch });
    for (const row of due) {
      if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
        counts.deferred += 1;
        continue;
      }
      counts.due += 1;
      try {
        if (row.status === "indeterminate" && row.provider_message_id !== null && (await reconcile({ ...row, provider_message_id: row.provider_message_id }))) continue;
        // A confirmed draft is its confirmer's send, as step 7b sends it under the kernel's service (`CAP-30c`).
        if (agentRow(row) && row.confirmed_by_sub === null) {
          const { verdict, introspection } = await introspectForDispatch({
            envelope: deps.envelope,
            envelope_id: row.envelope_id,
            agent_sub: row.agent_sub,
            now: deps.now(),
            correlation_id: row.correlation_id,
            app: deps.app,
            ...(policies === undefined ? {} : { policies }),
          });
          if (verdict.kind === "hold") {
            await hold(row, verdict.reason, introspection);
            continue;
          }
        }
        await send(row);
      } catch {
        storeFailed(row, "dispatch");
      }
    }

    /**
     * A receipt that arrived before its send was recorded found no row and
     * changed nothing, and the vendor sends it once: the provider is asked
     * before its message is left `unconfirmed`.
     */
    const closeWindow = async (row: ContactMessageRow): Promise<void> => {
      const status = row.provider_message_id === null ? "unknown" : await statusOf(row.provider_message_id);
      if (row.provider_message_id !== null && (status === "delivered" || status === "undelivered")) {
        try {
          await deps.messages.recordReceipt({ provider_message_id: row.provider_message_id, status, at: deps.now() });
          log(`contact_message_${status}`, row, { reason: "status" });
          return;
        } catch {
          storeFailed(row, "record_status");
        }
      }
      counts.unconfirmed += 1;
      log("contact_message_unconfirmed", row);
    };

    // 3. `CNT-06a`: the receipt window closes with none.
    const closedBefore = new Date(deps.now().getTime() - settings.receipt_window_seconds * 1000);
    // Asked at once: the rows are closed already, so none may be left for a run whose budget is spent.
    await Promise.all((await deps.drain.closeReceiptWindows({ now: deps.now(), closed_before: closedBefore, limit: settings.batch })).map(closeWindow));

    /** `CAP-30f`, `CNT-06b`: who a missed delivery reaches. The kernel falls back to the agent's sponsor by `agent_sub` and `path`. */
    const recipientOf = async (row: ContactMessageRow): Promise<{ recipient_sub: string; agent_sub?: string; path?: HandoffPath }> => {
      if (row.confirmed_by_sub !== null) return { recipient_sub: row.confirmed_by_sub };
      if (agentRow(row)) {
        let introspection: EnvelopeIntrospection | undefined;
        try {
          introspection = await deps.envelope?.introspect({ envelope_id: row.envelope_id, correlation_id: row.correlation_id });
        } catch {
          introspection = undefined;
        }
        // As the held-effect drain routes a lapse: the task's path, when the kernel still names it.
        const path = introspection === undefined || introspection.envelope_id !== row.envelope_id || introspection.mode === "on_request" ? undefined : introspection.mode;
        return { recipient_sub: row.origin_sub, agent_sub: row.agent_sub, ...(path === undefined ? {} : { path }) };
      }
      if (services.has(row.origin_sub)) return { recipient_sub: deps.coordinator_sub };
      return { recipient_sub: row.origin_sub };
    };

    // 4. `CNT-06b`: one inbox item per missed delivery.
    for (const row of await deps.drain.missed({ limit: settings.batch })) {
      const reason = missedReason(row);
      if (reason === undefined) continue;
      const at = deps.now();
      try {
        const route = await recipientOf(row);
        await deps.inbox.post({
          kind: "undelivered_message",
          app: deps.app,
          ref_id: row.id,
          rendered: renderMissed(row, reason),
          deadline: new Date(at.getTime() + settings.inbox_deadline_seconds * 1000),
          correlation_id: row.correlation_id,
          ...route,
        });
      } catch {
        logger.internal("contact_message_inbox_failed", { correlation_id, contact_message_id: row.id, reason });
        continue;
      }
      counts.inbox_posted += 1;
      try {
        await deps.drain.markInboxPosted({ id: row.id, at });
      } catch {
        // The post is idempotent on (app, kind, ref_id): the next run posts it again harmlessly.
        storeFailed(row, "mark_inbox_posted");
      }
    }

    // 5. `CNT-06c`: kept 30 days after the outcome, then pruned.
    const before = new Date(deps.now().getTime() - settings.retention_days * 86_400_000);
    counts.pruned += await deps.drain.prune({ before });
    if (deps.prune_inbound !== undefined) counts.pruned += await deps.prune_inbound({ before });

    const report: ContactDispatchDrainReport = { ...counts };
    for (const [key, value] of Object.entries(report)) run.auditExtra?.(`contacts.drain_${key}`, value);
    logger.internal("contact_drain_finished", { correlation_id, ...report });
    return report;
  };
}

/** The scope the app's service principal holds for the drain, after `<app>:`. */
export const CONTACT_DELIVER_SCOPE = "contacts.deliver";

const Count = z.number().int().nonnegative();
const DeliverOutput = z.object({
  expired: Count,
  sent: Count,
  waiting: Count,
  failed: Count,
  held: Count,
  unconfirmed: Count,
  inbox_posted: Count,
  pruned: Count,
});

/**
 * Registers `deliver_contact_messages`, the capability the app's scheduled
 * job invokes once a minute under its service principal (`ARCH-23`), on the
 * job surface only. The run's counts land on its one audit row through
 * `ctx.auditExtra`; no address or body reaches a row or a line (`CNT-01`).
 */
export function defineDeliverContactMessages(
  options: ContactDispatchDrainDeps & { readonly registry: Registry },
): RegisteredCapability<z.ZodObject<Record<string, never>>, typeof DeliverOutput> {
  const { registry, ...deps } = options;
  const drain = createContactDispatchDrain(deps);
  return defineBuilt({
    name: CONTACT_DISPATCH_DRAIN.job,
    title: "Deliver contact messages",
    summary:
      "Send the contact messages that are due, expire those past their time to live, close receipt windows, post each missed delivery to a person's inbox and prune old messages.",
    required_scope: `${deps.app}:${CONTACT_DELIVER_SCOPE}`,
    side_effects: ["write", "external"],
    audit_action: `contacts.${CONTACT_DISPATCH_DRAIN.job}`,
    data_class: "internal",
    resource_type: CONTACT_MESSAGE_RESOURCE_TYPE,
    surfaces: ["job"],
    failure_states: [],
    input: z.strictObject({}),
    output: DeliverOutput,
    handler: async (_input, ctx) => {
      const report = await drain({
        correlation_id: ctx.correlation_id,
        principal_sub: ctx.principal.sub,
        auditExtra: (key, value) => {
          ctx.auditExtra(key, value);
        },
      });
      return {
        expired: report.expired,
        sent: report.sent,
        waiting: report.waiting,
        failed: report.failed,
        held: report.held,
        unconfirmed: report.unconfirmed,
        inbox_posted: report.inbox_posted,
        pruned: report.pruned,
      };
    },
  }, registry);
}

// SECURITY: the contacts domain: confidential addresses, consent, and the one adapter that sends a contact message to its channel provider behind the dispatch check, `contracts/security.md` "Security-sensitive paths".
/**
 * The contacts domain (`CNT-01` to `CNT-04`, `CNT-06`, `CNT-07`, `CNT-09`,
 * `CNT-10`): contacts with one confidential address per channel, consent per
 * channel and purpose, do-not-contact, erasure, the staging of a contact
 * message as an outward effect, and the adapter that sends it. The store's
 * inbound writes (`CNT-05`, `CNT-08`) are `record_inbound_delivery`'s, in
 * `webhooks.ts`.
 *
 * - A kind is declared once with `defineContactKind` and listed in the
 *   `contact_kinds` of every capability that stages it. A store's `stage`
 *   reports each staging through `recordContactMessageStaged`, which hands
 *   back what the pipeline says about who staged it; the pipeline refuses
 *   (`500`) and rolls back a run that staged a kind its descriptor does not
 *   list (`capability.md` "The pipeline", step 5).
 * - A staging writes one `contact_messages` row on the handler's unit, keyed
 *   by the business operation id (`CAP-23`) and channel, then calls
 *   `ctx.dispatch` with the effect `{ provider: <channel provider>, target:
 *   <row id>, idempotency_key: <row key> }`, so step 7b sends it through the
 *   one dispatch path after commit (`CAP-30b`). A cloud agent's send on
 *   request, or a mandated one outside the mandate's bounds, is staged for
 *   confirmation instead (`SEC-30`, `CAP-30c`): the row waits and a
 *   `kernel.inbox` effect posts it; `send_staged_contact_message` sends it.
 * - `createContactEffects` is the `EffectsPort` for those effects: it loads
 *   the row, claims it, expires it past its time to live, re-checks consent
 *   (`suppressed`), waits over a rate limit or inside quiet hours, renders
 *   in the contact's locale with the disclosure label, and calls
 *   `ChannelProvider.send` with `resolveAddress` bound to the row's contact
 *   and channel. No other module calls `ChannelProvider.send`
 *   (`checkDispatchReach`). An address is read only inside that call
 *   and reaches no row, log line, audit row, error or model (`CNT-03a`).
 *
 * `defineContacts` registers the six capabilities on the app's registry.
 */

import { z } from "zod";
import type { InboxItemPost, MandatePolicy } from "./agent-ports.js";
import { secretShapeIn } from "./audit.js";
import { canonicalize, sha256Hex } from "./canonical.js";
import { CONTACT_CHANNELS } from "./contact-channel.js";
import type { ChannelProvider, ChannelReceiptStatus, ChannelSendResult, ContactChannel, RenderedContactMessage } from "./contact-channel.js";
import { CONTACT_KIND_NAME_PATTERN, CONTACT_LOCALE_PATTERN, CONTACT_PURPOSE_PATTERN, contactKindProblem, defaultDisclosureLabel } from "./contact-kind.js";
import type { ContactKind, QuietHours } from "./contact-kind.js";
import { DATA_CLASS_ORDER, atLeast } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import type { QualifiedResourceType, RegisteredCapability } from "./descriptor.js";
import { reachedByAgent } from "./descriptor.js";
import { BadRequest, Conflict, DomainError, Forbidden, Indeterminate, InternalError, InvalidInput, NotFound } from "./errors.js";
import type { ProblemIssue } from "./errors.js";
import { stagingWatchOf } from "./unit-watch.js";
import { KERNEL_INBOX_PROVIDER } from "./inbox-effects.js";
import type { EffectContext, EffectResult, ExternalEffect, InvocationContext, VisibilityPredicate } from "./invocation-context.js";
import { isTimeZone } from "./metric.js";
import { inertText } from "./notification.js";
import type { EffectsPort, Logger, ReconcileAnswer, UnitHandle } from "./ports.js";
import type { Registry } from "./registry.js";
import { defineBuilt } from "./registry.js";

export {
  CONTACT_KIND_NAME_PATTERN,
  CONTACT_LOCALE_PATTERN,
  CONTACT_PURPOSE_PATTERN,
  DISCLOSURE_LABEL_MAX,
  assertContactKinds,
  contactKindLocales,
  contactKindNames,
  contactKindProblem,
  defaultDisclosureLabel,
  defineContactKind,
  localesWithoutLabel,
} from "./contact-kind.js";
export type { ContactKind, ContactKindDeclaration, ContactRenderResult, QuietHours } from "./contact-kind.js";

// --- Names ---------------------------------------------------------------------

/** The contacts domain's resource types (`CAP-05`). */
export const CONTACT_RESOURCE_TYPE: QualifiedResourceType = "contacts.contact";
export const CONTACT_MESSAGE_RESOURCE_TYPE: QualifiedResourceType = "contacts.contact_message";

/** The capabilities `defineContacts` registers. */
export const CONTACT_CAPABILITIES = Object.freeze({
  record_contact: "record_contact",
  erase_contact: "erase_contact",
  record_consent: "record_consent",
  stage_contact_message: "stage_contact_message",
  send_staged_contact_message: "send_staged_contact_message",
  read_contact_message_status: "read_contact_message_status",
});

/** `CNT-04`. The capability no agent definition offers (`checkConsentNotAgentReachable`). */
export const CONSENT_CAPABILITY = CONTACT_CAPABILITIES.record_consent;

/** The scopes, after `<app>:`. */
export const CONTACT_SCOPES = Object.freeze({
  read: "contacts.read",
  write: "contacts.write",
  consent: "contacts.consent",
  message: "contacts.message",
});

/** `CNT-09`. Over either, a row waits for the next clear window. */
export const CONTACT_RATE_LIMITS = Object.freeze({ per_contact_kind_per_hour: 5, per_contact_per_day: 20 });

/** `CNT-02`. How long after a contact's last inbound a free-form `whatsapp` send is allowed. */
export const WHATSAPP_WINDOW_SECONDS = 24 * 60 * 60;

/** `CNT-06a`. How long after `sent` a receipt is awaited before the row reads `unconfirmed`. */
export const RECEIPT_WINDOW_SECONDS = 24 * 60 * 60;

/** `CNT-06c`. Days a message and an inbound body are kept after their outcome. */
export const CONTACT_RETENTION_DAYS = 30;

/** A rendered message's bound, in UTF-16 code units. */
export const CONTACT_TEXT_MAX = 1600;

/** How long one dispatch holds a claimed row before another may take it. */
export const CONTACT_CLAIM_LEASE_SECONDS = 300;

/** The wait after a path failure that named no `retry_after`. */
export const CONTACT_RETRY_BACKOFF_SECONDS = 60;

/**
 * Every status a row holds. `awaiting_confirmation` waits for a cloud
 * agent's requester (`SEC-30`), and `declined` is one refused or lapsed;
 * `pending` is owed; the rest are `CNT-06`'s outcomes.
 */
export const CONTACT_MESSAGE_STATUSES = [
  "awaiting_confirmation",
  "declined",
  "pending",
  "held",
  "indeterminate",
  "sent",
  "failed",
  "suppressed",
  "expired",
  "quarantined",
] as const;

export type ContactMessageStatus = (typeof CONTACT_MESSAGE_STATUSES)[number];

/** The statuses a dispatch may still send from. */
export const CONTACT_MESSAGE_OWED: readonly ContactMessageStatus[] = Object.freeze(["pending", "held", "indeterminate"]);

/** The final outcomes: a row holding one carries `outcome_at` and is pruned once the retention passes. */
export const CONTACT_MESSAGE_FINAL: readonly ContactMessageStatus[] = Object.freeze(["declined", "sent", "failed", "suppressed", "expired", "quarantined"]);

/** `CNT-06a`. */
export const CONTACT_DELIVERY_OUTCOMES = ["delivered", "undelivered", "unconfirmed"] as const;

export type ContactDeliveryOutcome = (typeof CONTACT_DELIVERY_OUTCOMES)[number];

/** `CNT-04`. */
export const CONSENT_STATES = ["opted_in", "opted_out"] as const;

export type ConsentState = (typeof CONSENT_STATES)[number];

/** What a consent read answers: a recorded state, none (which refuses), or the contact-wide refusal. */
export type ConsentAnswer = ConsentState | "absent" | "do_not_contact";

// --- The staging watch ---------------------------------------------------------

/** `CNT-06`, `CNT-10`, `IDN-07`. What the pipeline, never the handler, says about a staging. */
export interface ContactMessageOrigin {
  readonly capability: string;
  /** `acting_for.sub`: who it was staged for. */
  readonly origin_sub: string;
  /** `principal.sub`. */
  readonly principal_sub: string;
  readonly correlation_id: string;
  /** A cloud agent staged it, or a token derived inside an agent's task did: its text is agent-produced (`CNT-10`). */
  readonly agent: boolean;
  /** The envelope of the agent invocation that staged it, which a recovery send checks. */
  readonly envelope_id?: string;
  readonly agent_sub?: string;
}

/**
 * Reports that a contact message of `kind` is being staged on `tx`, and
 * returns the origin its row records. Every `ContactMessageStore.stage` calls
 * it before its insert. Throws `InternalError` on a kind the running
 * capability's `contact_kinds` does not list, and the pipeline refuses the
 * run even when the handler catches it (`CNT-02a`); throws on a handle no
 * pipeline is watching, since that row would have no origin.
 */
export function recordContactMessageStaged(tx: UnitHandle, kind: Pick<ContactKind, "name">): ContactMessageOrigin {
  const watch = stagingWatchOf<ContactMessageOrigin>(tx.handle, "contact_messages");
  if (watch === undefined) {
    throw new InternalError("A contact message is staged only inside a capability's handler, on its own unit (CNT-06).");
  }
  watch.staged.push(kind.name);
  if (!watch.declared.has(kind.name)) {
    throw new InternalError(`${watch.origin.capability}: staged the contact message kind ${kind.name}, which its contact_kinds does not list (CNT-02).`);
  }
  return watch.origin;
}


// --- The stores ----------------------------------------------------------------

/** A contact as every reader but the address resolver sees it: the channels it has an address on, never the address. */
export interface ContactView {
  readonly contact_id: string;
  readonly display_name: string;
  readonly locale: string;
  readonly time_zone: string;
  readonly do_not_contact: boolean;
  readonly channels: readonly ContactChannel[];
  readonly version: number;
}

/** `record_contact`'s write. An address set to `null` is removed; one absent is left as it is. */
export interface ContactRecordWrite {
  readonly display_name: string;
  readonly locale: string;
  readonly time_zone: string;
  readonly do_not_contact: boolean;
  readonly addresses: Readonly<Partial<Record<ContactChannel, string | null>>>;
}

/** `CNT-04`. Evidence of an answer: where it came from, when, and who recorded it. */
export interface ConsentEvidence {
  readonly source: string;
  readonly at: string;
  readonly recorded_by: string;
}

export interface ConsentRecord {
  readonly contact_id: string;
  readonly channel: ContactChannel;
  readonly purpose: string;
  readonly state: ConsentState;
  readonly evidence: ConsentEvidence;
}

/** What an erasure removed: counts, never content. */
export interface ContactErasure {
  readonly addresses: number;
  readonly consent: number;
  readonly messages: number;
}

/** What a dispatch reads of a contact, outside any unit: no address. */
export interface ContactDispatchView {
  readonly locale: string;
  readonly time_zone: string;
  readonly consent: ConsentAnswer;
  /** `CNT-02`: the contact's last inbound on the channel, for the `whatsapp` window. */
  readonly last_inbound_at: Date | null;
}

/**
 * The contacts domain's store. The `tx` calls run on a capability's unit, as
 * the contacts domain's runtime role; the dispatch reads and `resolveAddress`
 * run outside any unit under the same role (`CNT-01`, `DATA-05`). A
 * `visible` predicate is `ctx.visible(CONTACT_RESOURCE_TYPE)`: relationship
 * rows decide who sees a contact (`AUTHZ-10`).
 */
export interface ContactsStore {
  /** Creates a contact and the caller's relationship row, so they see it. */
  create(tx: UnitHandle, args: { contact_id: string; write: ContactRecordWrite; relation: { relation: string; subject_sub: string } }): Promise<ContactView>;
  /** Updates a visible contact at `expected_version`; `stale` when it moved on. */
  update(tx: UnitHandle, visible: VisibilityPredicate | undefined, args: { contact_id: string; expected_version: number; write: ContactRecordWrite }): Promise<ContactView | "not_found" | "stale">;
  find(tx: UnitHandle, visible: VisibilityPredicate | undefined, contact_id: string): Promise<ContactView | undefined>;
  recordConsent(tx: UnitHandle, record: ConsentRecord): Promise<ConsentRecord>;
  consent(tx: UnitHandle, args: { contact_id: string; channel: ContactChannel; purpose: string }): Promise<ConsentAnswer>;
  /**
   * `CNT-01a`. Hard-deletes the contact, its addresses, consent and
   * relationship rows, and nulls the bodies of its inbound deliveries, at
   * `expected_version`; the id-only delivery rows stay for dedupe until the prune.
   */
  erase(tx: UnitHandle, visible: VisibilityPredicate | undefined, args: { contact_id: string; expected_version: number }): Promise<Omit<ContactErasure, "messages"> | "not_found" | "stale">;
  /** `CNT-02`. Records an inbound on the channel, for the `whatsapp` window. */
  noteInbound(tx: UnitHandle, args: { contact_id: string; channel: ContactChannel; at: Date }): Promise<void>;
  dispatchView(args: { contact_id: string; channel: ContactChannel; purpose: string }): Promise<ContactDispatchView | undefined>;
  /** `CNT-03a`. The address, read only inside the adapter call; `undefined` when none remains. */
  resolveAddress(contact_id: string, channel: ContactChannel): Promise<string | undefined>;
  /**
   * `CNT-08`. Whether (provider, delivery id) is already recorded, holding
   * that pair for the rest of `tx`, so a concurrent request with the same
   * delivery waits and then sees it.
   */
  inboundRecorded(tx: UnitHandle, args: { provider: string; delivery_id: string }): Promise<boolean>;
  /** `CNT-08`. The contacts holding `address` on `channel`, an email address in any letter case, under the contacts runtime role; never logged. */
  matchSender(tx: UnitHandle, args: { channel: ContactChannel; address: string }): Promise<readonly string[]>;
  /**
   * `CNT-05`. Records `opted_out` on the channel for every purpose in
   * `purposes` and every purpose the contact has an answer for there;
   * answers the purposes recorded.
   */
  recordOptOut(tx: UnitHandle, args: { contact_id: string; channel: ContactChannel; purposes: readonly string[]; evidence: ConsentEvidence }): Promise<readonly string[]>;
  /** `CNT-08`. Records a verified delivery once; answers its ref, `ind_<id>`. */
  recordInbound(tx: UnitHandle, write: InboundDeliveryWrite): Promise<string>;
  /** `CNT-08`. Records an inbound from no single recorded contact; answers its ref, `unm_<id>`. */
  recordUnmatched(tx: UnitHandle, write: UnmatchedInboundWrite): Promise<string>;
  /** What an inbox post reads of a recorded inbound by its ref, outside any unit: never its sender or body. */
  inboundByRef(ref: string): Promise<InboundRefView | undefined>;
  /**
   * `CNT-08`, `SEC-21f`. The newest message `contact_id` sent under the
   * provider message id `message_ref`, read on `tx`; `undefined` when none is
   * recorded or an erasure nulled its body.
   */
  inboundMessage(tx: UnitHandle, args: { contact_id: string; message_ref: string }): Promise<InboundMessageView | undefined>;
}

/** A matched contact's held inbound message: its body is ingested external text (`SEC-08`). */
export interface InboundMessageView {
  readonly channel: ContactChannel;
  readonly body: string;
  readonly received_at: Date;
}

/**
 * `CNT-08`. One `inbound_deliveries` row: the delivery's ids, its matched
 * contact, and the body of a matched contact's message as ingested external
 * text (`SEC-08`), which an erasure nulls (`CNT-01a`).
 */
export interface InboundDeliveryWrite {
  readonly provider: string;
  readonly delivery_id: string;
  readonly kind: "message" | "receipt" | "opt_out";
  readonly provider_message_id: string;
  readonly channel: ContactChannel | null;
  readonly contact_id: string | null;
  readonly body: string | null;
  readonly received_at: Date;
}

/** `CNT-08`. One `unmatched_inbound` row: linked to no contact; `sender` and `body` are confidential. */
export interface UnmatchedInboundWrite {
  readonly provider: string;
  readonly delivery_id: string;
  readonly channel: ContactChannel;
  readonly sender: string;
  readonly body: string;
  readonly received_at: Date;
}

/** A recorded inbound as its coordinator's inbox item points at it. */
export interface InboundRefView {
  readonly ref: string;
  readonly channel: ContactChannel;
  readonly received_at: Date;
  /** A matched contact's inbound that no agent task takes, rather than an unknown sender's. */
  readonly matched: boolean;
}

/** What a handler hands the message store. */
export interface StagedContactMessage {
  readonly kind: ContactKind;
  readonly contact_id: string;
  readonly channel: ContactChannel;
  /** Parsed against the kind's parameters before the row is written. */
  readonly parameters: unknown;
  /** `CAP-23`. With the channel, the row's key. */
  readonly business_operation_id: string;
  /** `CNT-06`. Hex sha-256 of the canonical (kind, contact id, channel, parameters): another payload under one key is `409`. */
  readonly payload_hash: string;
  /** `CNT-10`. A person's send of an agent's draft. */
  readonly drafted_by_agent: boolean;
  readonly status: Extract<ContactMessageStatus, "pending" | "awaiting_confirmation">;
  readonly staged_at: Date;
  /** The rendered change a confirmer reads (`SEC-30`); only with `awaiting_confirmation`. */
  readonly preview?: string;
}

/** One `contact_messages` row. Never an address (`CNT-03a`). */
export interface ContactMessageRow {
  readonly id: string;
  /** What the provider receives on every attempt (`ERR-12`). */
  readonly idempotency_key: string;
  readonly business_operation_id: string;
  readonly channel: ContactChannel;
  readonly kind: string;
  readonly contact_id: string;
  readonly purpose: string;
  readonly parameters: unknown;
  readonly payload_hash: string;
  readonly staging_capability: string;
  readonly origin_sub: string;
  readonly principal_sub: string;
  /** `CNT-10`: a cloud agent staged it. */
  readonly agent_staged: boolean;
  readonly envelope_id: string | null;
  readonly agent_sub: string | null;
  readonly drafted_by_agent: boolean;
  readonly correlation_id: string;
  readonly staged_at: Date;
  readonly expires_at: Date;
  readonly status: ContactMessageStatus;
  readonly attempt_count: number;
  readonly next_attempt_at: Date;
  readonly attempted_at: Date | null;
  readonly provider_message_id: string | null;
  readonly refusal_status: number | null;
  readonly outcome_at: Date | null;
  readonly delivery_outcome: ContactDeliveryOutcome | null;
  readonly delivery_at: Date | null;
  readonly confirmed_by_sub: string | null;
  readonly preview: string | null;
}

/** The row fields a dispatch may move. */
export interface ContactMessagePatch {
  readonly status?: ContactMessageStatus;
  readonly attempt_count?: number;
  readonly attempted_at?: Date;
  readonly next_attempt_at?: Date;
  readonly provider_message_id?: string;
  readonly refusal_status?: number;
  readonly outcome_at?: Date;
}

export type StageContactMessageResult =
  | { readonly outcome: "staged"; readonly row: ContactMessageRow }
  /** The same payload under the same key: the first row, nothing new. */
  | { readonly outcome: "repeat"; readonly row: ContactMessageRow }
  /** Another payload under the same key (`409`). */
  | { readonly outcome: "conflict" };

/** `CNT-06a`. What a receipt did to its message. */
export type ReceiptRecorded =
  | { readonly outcome: "recorded"; readonly contact_message_id: string; readonly delivery_outcome: ContactDeliveryOutcome }
  /** Its message already reads this outcome, or one a receipt does not overturn. */
  | { readonly outcome: "unchanged"; readonly contact_message_id: string }
  /** No row holds the provider message id: an erased or pruned message, or another app's. */
  | { readonly outcome: "unknown" };

/**
 * The `contact_messages` store. `stage`, `find`, `confirm` and `eraseContact`
 * run on a capability's unit; the rest run outside any unit, each statement
 * committing on its own, as the contact effects adapter and the drain call
 * them. `claim` is one compare-and-set: a row is sent by at most one claim
 * holder at a time, so two dispatches of one key never both reach the
 * provider (`CNT-06c`).
 */
export interface ContactMessageStore {
  /** Calls `recordContactMessageStaged` before its insert, and writes the origin that returns. */
  stage(tx: UnitHandle, message: StagedContactMessage): Promise<StageContactMessageResult>;
  find(tx: UnitHandle, id: string): Promise<ContactMessageRow | undefined>;
  /** `SEC-30`. Moves an `awaiting_confirmation` row to `pending` or `declined`; `undefined` when it does not wait. */
  confirm(tx: UnitHandle, args: { id: string; status: "pending" | "declined"; confirmed_by_sub: string | null; at: Date }): Promise<ContactMessageRow | undefined>;
  /** `CNT-01a`. Hard-deletes every message to the contact, whatever its status. */
  eraseContact(tx: UnitHandle, contact_id: string): Promise<number>;
  load(id: string): Promise<ContactMessageRow | undefined>;
  loadByKey(idempotency_key: string): Promise<ContactMessageRow | undefined>;
  /** Takes an owed, due row whose lease has passed; answers the claim token, or `undefined` when another holds it or it is not owed. */
  claim(args: { id: string; idempotency_key: string; at: Date; lease_until: Date }): Promise<string | undefined>;
  /** Writes `patch` under the claim; `release` ends the lease. False when the claim was lost. */
  settle(args: { id: string; claim_token: string; patch: ContactMessagePatch; release: boolean }): Promise<boolean>;
  /** `CAP-30b`. Step 7b held the effect: a `pending` row reads `held`. */
  markHeld(args: { id: string; idempotency_key: string }): Promise<void>;
  /** `CNT-09`. The attempts (`sent` and `indeterminate`) to a contact since `since`, oldest first. */
  attemptsSince(args: { contact_id: string; since: Date }): Promise<readonly { readonly kind: string; readonly at: Date }[]>;
  /** `CNT-06a`. A receipt's outcome on its message; see `ReceiptRecorded`. */
  recordReceipt(args: { provider_message_id: string; status: ChannelReceiptStatus; at: Date }): Promise<ReceiptRecorded>;
}

/**
 * `CNT-06a`, point 11: a receipt sets a message with no delivery outcome or
 * an `unconfirmed` one; `delivered` overturns `undelivered`, never the
 * reverse, and the same status twice changes nothing.
 */
export function receiptChanges(current: ContactMessageRow["delivery_outcome"], status: ChannelReceiptStatus): boolean {
  if (current === status || current === "delivered") return false;
  return current === null || current === "unconfirmed" || status === "delivered";
}

// --- Rendering -----------------------------------------------------------------

/** Why a contact message could not be rendered; the dispatch quarantines the row. */
export type ContactRenderRefusal = "parameters_invalid" | "text_invalid" | "template_params_invalid" | "body_carries_secret";

export class ContactRenderRefused extends Error {
  readonly code: ContactRenderRefusal;
  constructor(kind: string, code: ContactRenderRefusal) {
    // The code alone: the text is never in a message, a log line or a row.
    super(`contact message kind ${kind}: render refused (${code}).`);
    this.name = "ContactRenderRefused";
    this.code = code;
  }
}

/** Control characters but the line feed, and the bidirectional overrides. */
const UNSAFE_TEXT = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/;

function inertParameters(value: unknown): unknown {
  if (typeof value === "string") return inertText(value);
  if (Array.isArray(value)) return value.map(inertParameters);
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inertParameters(item)]));
  }
  return value;
}

/** The renderer locale for `wanted`: itself, else its language, else the fallback. */
export function contactLocaleFor(kind: Pick<ContactKind, "renderers" | "fallback_locale">, wanted: string): { locale: string; fell_back: boolean } {
  if (Object.hasOwn(kind.renderers, wanted)) return { locale: wanted, fell_back: false };
  const language = wanted.split("-")[0] ?? "";
  if (language !== "" && Object.hasOwn(kind.renderers, language)) return { locale: language, fell_back: false };
  return { locale: kind.fallback_locale, fell_back: true };
}

/** `CNT-10`. The label a message carries in `locale`: the kind's own, else the fallback locale's, else the core default. */
export function disclosureLabelFor(kind: Pick<ContactKind, "disclosure_labels" | "fallback_locale">, locale: string, organisation: string): string {
  return kind.disclosure_labels?.[locale] ?? kind.disclosure_labels?.[kind.fallback_locale] ?? defaultDisclosureLabel(organisation);
}

export interface RenderedContact {
  readonly rendered: RenderedContactMessage;
  /** The renderer locale used. */
  readonly locale: string;
  /** The contact's locale had no renderer (`contact_template_fallback`). */
  readonly fell_back: boolean;
}

/**
 * `CNT-02`, `CNT-10`. Renders one message of `kind` for a contact whose
 * locale is `locale`. An agent-produced message carries the label as its
 * last line, and a `voice` one speaks it first; a template send carries it
 * as the `disclosure_label` parameter too. Throws `ContactRenderRefused` on
 * parameters the kind refuses and on text that is empty, too long, carries a
 * control character or a secret shape.
 */
export function renderContactMessage(
  kind: ContactKind,
  args: {
    readonly locale: string;
    readonly parameters: unknown;
    readonly channel: ContactChannel;
    readonly agent_produced: boolean;
    readonly organisation: string;
    readonly template?: boolean;
  },
): RenderedContact {
  const refuse = (code: ContactRenderRefusal): never => {
    throw new ContactRenderRefused(kind.name, code);
  };
  const parsed = kind.parameters.safeParse(args.parameters);
  if (!parsed.success) refuse("parameters_invalid");
  const { locale, fell_back } = contactLocaleFor(kind, args.locale);
  const render = kind.renderers[locale]!;
  const body = render(inertParameters(parsed.data) as never);
  const text: unknown = body?.text;
  if (typeof text !== "string" || text.trim() === "" || UNSAFE_TEXT.test(text)) refuse("text_invalid");
  if (secretShapeIn(text as string) !== undefined) refuse("body_carries_secret");
  const params: Record<string, string> = {};
  if (body.template_params !== undefined) {
    if (typeof body.template_params !== "object" || body.template_params === null) refuse("template_params_invalid");
    for (const [name, value] of Object.entries(body.template_params)) {
      if (typeof value !== "string" || UNSAFE_TEXT.test(value) || value.length > CONTACT_TEXT_MAX) refuse("template_params_invalid");
      if (secretShapeIn(value) !== undefined) refuse("body_carries_secret");
      params[name] = value;
    }
  }
  let out = text as string;
  if (args.agent_produced) {
    const label = disclosureLabelFor(kind, locale, args.organisation);
    out = args.channel === "voice" ? `${label}\n${out}` : `${out}\n${label}`;
    if (args.template === true) params["disclosure_label"] = label;
  }
  if (out.length > CONTACT_TEXT_MAX) refuse("text_invalid");
  const hasParams = Object.keys(params).length > 0;
  return Object.freeze({
    rendered: Object.freeze({ text: out, ...(hasParams ? { template_params: Object.freeze(params) } : {}) }),
    locale,
    fell_back,
  });
}

// --- Waiting: rate limits and quiet hours -------------------------------------

function minutesOf(clock: string): number {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

/** Minutes past local midnight in `time_zone`. */
function localMinutes(at: Date, time_zone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: time_zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function insideQuiet(minutes: number, quiet: QuietHours): boolean {
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/** `CNT-09`. The first moment at or after `at` outside the kind's quiet hours in the contact's time zone. */
export function afterQuietHours(at: Date, quiet: QuietHours | undefined, time_zone: string): Date {
  if (quiet === undefined) return at;
  let candidate = at;
  // A daylight-saving shift can move the local clock; a second look settles it.
  for (let look = 0; look < 3 && insideQuiet(localMinutes(candidate, time_zone), quiet); look += 1) {
    const wait = (minutesOf(quiet.end) - localMinutes(candidate, time_zone) + 1440) % 1440;
    const minuteStart = Math.floor(candidate.getTime() / 60_000) * 60_000;
    candidate = new Date(minuteStart + Math.max(wait, 1) * 60_000);
  }
  return candidate;
}

/**
 * `CNT-09`. When a message of `kind` to a contact may next be sent, given
 * the attempts already made to the contact in the last day: `at` itself when
 * neither limit is reached.
 */
export function afterRateLimits(
  at: Date,
  kind: string,
  attempts: readonly { readonly kind: string; readonly at: Date }[],
  limits: { readonly per_contact_kind_per_hour: number; readonly per_contact_per_day: number } = CONTACT_RATE_LIMITS,
): Date {
  const hour = 3_600_000;
  const day = 24 * hour;
  let clear = at.getTime();
  const sameKind = attempts.filter((attempt) => attempt.kind === kind && attempt.at.getTime() > at.getTime() - hour);
  if (sameKind.length >= limits.per_contact_kind_per_hour) {
    clear = Math.max(clear, sameKind[sameKind.length - limits.per_contact_kind_per_hour]!.at.getTime() + hour);
  }
  const inDay = attempts.filter((attempt) => attempt.at.getTime() > at.getTime() - day);
  if (inDay.length >= limits.per_contact_per_day) {
    clear = Math.max(clear, inDay[inDay.length - limits.per_contact_per_day]!.at.getTime() + day);
  }
  return new Date(clear);
}

/**
 * The attempts that count against `row`'s own send: an `indeterminate` row's
 * last attempt is among those its store answers, and a retry under the same
 * key is that attempt again. It still counts against every other message.
 */
function attemptsOfOthers<Attempt extends { readonly kind: string; readonly at: Date }>(row: ContactMessageRow, attempts: readonly Attempt[]): readonly Attempt[] {
  if (row.status !== "indeterminate" || row.attempted_at === null) return attempts;
  const attempted = row.attempted_at.getTime();
  // Another message's attempt of the same kind at the same instant counts the same, so either may go.
  const own = attempts.findIndex((attempt) => attempt.kind === row.kind && attempt.at.getTime() === attempted);
  return own === -1 ? attempts : attempts.filter((_, index) => index !== own);
}

// --- The effect ---------------------------------------------------------------

/** `CNT-06`. The effect a staged row is dispatched as. */
export function contactMessageEffect(provider: string, row: Pick<ContactMessageRow, "id" | "idempotency_key">): ExternalEffect {
  return { provider, target: row.id, idempotency_key: row.idempotency_key };
}

/** The key a row is sent under on every attempt: derived from its business operation id and channel, so a repeat staging is the same key. */
export async function contactMessageKey(business_operation_id: string, channel: ContactChannel): Promise<string> {
  return `cm_${(await sha256Hex(canonicalize({ business_operation_id, channel }))).slice(0, 48)}`;
}

/** `CNT-06`, point 13. The conflict basis of a staging. */
export async function contactMessagePayloadHash(args: { kind: string; contact_id: string; channel: ContactChannel; parameters: unknown }): Promise<string> {
  return sha256Hex(canonicalize({ kind: args.kind, contact_id: args.contact_id, channel: args.channel, parameters: args.parameters ?? null }));
}

/** An effect names a row this app does not hold, or under another key. */
export class ContactMessageNotFound extends Error {
  constructor(readonly target: string) {
    super(`The contact message ${target} is not one this app holds under that key.`);
    this.name = "ContactMessageNotFound";
  }
}

export interface ContactEffectsConfig {
  readonly provider: ChannelProvider;
  readonly messages: ContactMessageStore;
  readonly contacts: Pick<ContactsStore, "dispatchView" | "resolveAddress">;
  /** Every kind the app declares; a row of another is quarantined. */
  readonly kinds: readonly ContactKind[];
  /** The `<organisation>` of the core's default label (`CNT-10`). */
  readonly organisation: string;
  readonly logger: Logger;
  readonly now?: () => Date;
  readonly rate_limits?: { readonly per_contact_kind_per_hour: number; readonly per_contact_per_day: number };
  readonly lease_seconds?: number;
  readonly retry_backoff_seconds?: number;
}

/** What a contact effect's send answers: the row's status after it. */
export interface ContactSendAnswer extends EffectResult {
  contact_message_id: string;
  status: ContactMessageStatus;
  provider_message_id?: string;
  /**
   * This call held the row's claim and settled `status` under it. False when
   * the row was no longer owed, or another dispatch held it: `status` is then
   * what this call read, and the outcome is that dispatch's to report.
   */
  claimed: boolean;
}

export interface ContactEffects extends EffectsPort {
  /** The provider name its effects carry. */
  readonly provider: string;
}

/**
 * `CNT-06`, `CNT-07`, `CNT-09`, `CNT-10`. The `EffectsPort` of an app's
 * contact messages, over its message store and one channel provider. `send`
 * answers the row's status for every observed result and throws only
 * `Indeterminate`, when the provider's answer went unobserved, so
 * `dispatchEffect` keeps it as it keeps any effect (`CONN-19`); a refusal is
 * the row's outcome and its `contact_message_<outcome>` line, never a second
 * error after a committed staging. `stage` writes nothing: the row is the
 * staged intent, written on the handler's unit. `record` marks a held row.
 * `reconcile` asks `ChannelProvider.status`, or answers `unknown` for a row
 * with no provider message id.
 */
export function createContactEffects(config: ContactEffectsConfig): ContactEffects {
  const { provider, messages, contacts, logger } = config;
  const now = config.now ?? (() => new Date());
  const kinds = new Map(config.kinds.map((kind) => [kind.name, kind]));
  const limits = config.rate_limits ?? CONTACT_RATE_LIMITS;
  const lease = (config.lease_seconds ?? CONTACT_CLAIM_LEASE_SECONDS) * 1000;
  const backoff = (config.retry_backoff_seconds ?? CONTACT_RETRY_BACKOFF_SECONDS) * 1000;
  if (typeof config.organisation !== "string" || config.organisation.trim() === "") {
    throw new Error("createContactEffects: organisation names who the default disclosure label speaks for (CNT-10).");
  }

  const log = (event: string, row: ContactMessageRow, correlation_id: string, extra: Record<string, string> = {}): void => {
    logger.internal(event, {
      contact_message_id: row.id,
      kind: row.kind,
      contact_id: row.contact_id,
      channel: row.channel,
      provider: provider.name,
      correlation_id,
      origin_correlation_id: row.correlation_id,
      ...extra,
    });
  };
  const answer = (row: Pick<ContactMessageRow, "id">, status: ContactMessageStatus, claimed: boolean, provider_message_id?: string): ContactSendAnswer => ({
    contact_message_id: row.id,
    status,
    claimed,
    ...(provider_message_id === undefined ? {} : { provider_message_id }),
  });

  async function send(effect: ExternalEffect, ctx: EffectContext): Promise<ContactSendAnswer> {
    if (effect.provider !== provider.name) throw new ContactMessageNotFound(effect.target);
    const seen = await messages.load(effect.target);
    // The row vouches for the key (`SEC-21a`): an effect naming another is not this message.
    if (seen === undefined || seen.idempotency_key !== effect.idempotency_key) throw new ContactMessageNotFound(effect.target);
    if (!CONTACT_MESSAGE_OWED.includes(seen.status)) return answer(seen, seen.status, false, seen.provider_message_id ?? undefined);
    const at = now();
    // The claim is one compare-and-set on a row still owed, due and held by no one: only its holder sends.
    const token = await messages.claim({ id: seen.id, idempotency_key: seen.idempotency_key, at, lease_until: new Date(at.getTime() + lease) });
    // Another dispatch holds it or settled it, or it waits for a later window: that holder or the drain sends it.
    if (token === undefined) return answer(seen, seen.status, false);
    // Read again under the claim: what another dispatch settled between the read and the claim (an attempt, a wait) is what this one acts on.
    const row = (await messages.load(seen.id)) ?? seen;
    const settle = async (status: ContactMessageStatus, patch: ContactMessagePatch = {}, event?: string, extra: Record<string, string> = {}): Promise<ContactSendAnswer> => {
      const final = CONTACT_MESSAGE_FINAL.includes(status);
      const held = await messages.settle({ id: row.id, claim_token: token, patch: { status, ...(final ? { outcome_at: at } : {}), ...patch }, release: true });
      if (event !== undefined) log(event, row, ctx.correlation_id, extra);
      return answer(row, status, held, patch.provider_message_id);
    };

    // `CNT-06`: past its time to live a message is never sent late.
    if (at.getTime() >= row.expires_at.getTime()) return settle("expired", {}, "contact_message_expired");
    const kind = kinds.get(row.kind);
    if (kind === undefined) return settle("quarantined", {}, "contact_message_quarantined", { reason: "kind_undeclared" });
    const view = await contacts.dispatchView({ contact_id: row.contact_id, channel: row.channel, purpose: row.purpose });
    if (view === undefined) return settle("failed", {}, "contact_message_failed", { reason: "contact_gone" });
    // `CNT-04`: checked again at dispatch, where a refusal ends the message suppressed.
    if (view.consent !== "opted_in") return settle("suppressed", {}, "contact_message_suppressed", { reason: view.consent });

    // `CNT-09`: over a limit or inside quiet hours it waits, never dropped, while its time to live allows.
    const attempts = await messages.attemptsSince({ contact_id: row.contact_id, since: new Date(at.getTime() - 24 * 3_600_000) });
    let clear = afterRateLimits(at, row.kind, attemptsOfOthers(row, attempts), limits);
    clear = afterQuietHours(clear, kind.quiet_hours, view.time_zone);
    if (clear.getTime() > at.getTime()) {
      if (clear.getTime() >= row.expires_at.getTime()) return settle("expired", {}, "contact_message_expired", { reason: "waited_past_ttl" });
      return settle(row.status === "indeterminate" ? "indeterminate" : "pending", { next_attempt_at: clear }, "contact_message_waiting");
    }

    // `CNT-02`: outside the vendor's 24-hour window a `whatsapp` send goes only through the kind's template.
    const outsideWindow =
      row.channel === "whatsapp" &&
      (view.last_inbound_at === null || at.getTime() - view.last_inbound_at.getTime() > WHATSAPP_WINDOW_SECONDS * 1000);
    if (outsideWindow && kind.whatsapp_template_id === undefined) {
      return settle("failed", {}, "contact_message_failed", { reason: "whatsapp_window" });
    }
    const agent_produced = row.agent_staged || row.drafted_by_agent;
    let rendered: RenderedContact;
    try {
      rendered = renderContactMessage(kind, {
        locale: view.locale,
        parameters: row.parameters,
        channel: row.channel,
        agent_produced,
        organisation: config.organisation,
        template: outsideWindow,
      });
    } catch (err) {
      return settle("quarantined", {}, "contact_message_quarantined", { reason: err instanceof ContactRenderRefused ? err.code : "render_threw" });
    }
    if (rendered.fell_back) log("contact_template_fallback", row, ctx.correlation_id, { locale: rendered.locale });

    // The attempt is recorded before the call: a crash after it leaves the row indeterminate, retried only under its key (`CNT-07`).
    await messages.settle({
      id: row.id,
      claim_token: token,
      patch: { status: "indeterminate", attempt_count: row.attempt_count + 1, attempted_at: at },
      release: false,
    });
    let addressGone = false;
    // `CNT-03a`: bound to the row's own contact and channel, read inside the call, and returned to the provider alone.
    const resolveAddress = async (contact_id: string, channel: ContactChannel): Promise<string | undefined> => {
      if (contact_id !== row.contact_id || channel !== row.channel) return undefined;
      const address = await contacts.resolveAddress(row.contact_id, row.channel);
      if (address === undefined) addressGone = true;
      return address;
    };
    let result: ChannelSendResult;
    try {
      result = await provider.send(
        {
          contact_id: row.contact_id,
          channel: row.channel,
          kind: row.kind,
          rendered: rendered.rendered,
          ...(outsideWindow && kind.whatsapp_template_id !== undefined ? { template_id: kind.whatsapp_template_id } : {}),
        },
        row.idempotency_key,
        { resolveAddress },
      );
    } catch {
      // A throw is a result unobserved; its message may quote what the vendor saw, so it goes nowhere.
      result = { outcome: "timeout" };
    }
    if (addressGone && result.outcome !== "sent") return settle("failed", {}, "contact_message_failed", { reason: "no_address" });
    switch (result.outcome) {
      case "sent":
        return settle("sent", { provider_message_id: result.provider_message_id }, "contact_message_sent");
      case "refused":
        return result.reason === "content"
          ? settle("quarantined", result.status === undefined ? {} : { refusal_status: result.status }, "contact_message_quarantined", { reason: "content_refused" })
          : settle("failed", result.status === undefined ? {} : { refusal_status: result.status }, "contact_message_failed", { reason: "refused" });
      case "unavailable": {
        const wait = result.retry_after_seconds === undefined ? backoff : Math.max(1, result.retry_after_seconds) * 1000;
        // `CNT-06`: a path failure leaves the row owed, backing off; an unanswered attempt is not counted against the limits.
        return settle("pending", { next_attempt_at: new Date(at.getTime() + wait) }, "contact_message_retry");
      }
      default:
        await settle(
          "indeterminate",
          { next_attempt_at: new Date(at.getTime() + backoff), ...(result.provider_message_id === undefined ? {} : { provider_message_id: result.provider_message_id }) },
          "contact_message_indeterminate",
        );
        throw new Indeterminate({ provider: provider.name, idempotency_key: row.idempotency_key });
    }
  }

  return {
    provider: provider.name,
    // The row is the staged intent, written on the handler's unit before `ctx.dispatch`.
    stage: async () => undefined,
    send,
    async record({ effect, outcome }) {
      if (outcome === "held" && effect.provider === provider.name) {
        await messages.markHeld({ id: effect.target, idempotency_key: effect.idempotency_key });
      }
    },
    async reconcile(idempotency_key: string): Promise<ReconcileAnswer> {
      const row = await messages.loadByKey(idempotency_key);
      if (row === undefined) return "unknown";
      if (row.status === "sent") return "sent";
      if (row.provider_message_id === null) return "unknown";
      const status = await provider.status(row.provider_message_id);
      return status === "unknown" ? "unknown" : "sent";
    },
  };
}

/** An app's effects port with its contact effects routed to their adapter, and every other provider to `other`. */
export function withContactEffects(contact: ContactEffects, other?: EffectsPort): EffectsPort {
  const route = (effect: ExternalEffect): EffectsPort | undefined => (effect.provider === contact.provider ? contact : other);
  const missing = (effect: ExternalEffect): never => {
    throw new Error(`No effects port is wired for provider ${effect.provider}.`);
  };
  return {
    stage: (args) => (route(args.effect) ?? missing(args.effect)).stage(args),
    send: (effect, ctx) => (route(effect) ?? missing(effect)).send(effect, ctx),
    record: (args) => (route(args.effect) ?? missing(args.effect)).record(args),
    reconcile: async (idempotency_key) => {
      const ours = await contact.reconcile!(idempotency_key);
      if (ours !== "unknown" || other?.reconcile === undefined) return ours;
      return other.reconcile(idempotency_key);
    },
  };
}

/**
 * `CAP-30c`, `SEC-30`. The inbox post for a contact message staged for
 * confirmation, read from its row, for `withInboxEffects`'s `load`: the
 * requester confirms it. It names the contact by display name, never an
 * address.
 */
export async function contactMessageInboxPost(
  messages: Pick<ContactMessageStore, "load">,
  args: { readonly app: string; readonly target: string; readonly correlation_id: string },
): Promise<InboxItemPost | undefined> {
  const row = await messages.load(args.target);
  if (row === undefined || row.status !== "awaiting_confirmation" || row.preview === null) return undefined;
  return {
    kind: "staged_act",
    app: args.app,
    ref_id: row.id,
    payload_hash: row.payload_hash,
    rendered: row.preview,
    recipient_sub: row.origin_sub,
    deadline: row.expires_at,
    handoff: {
      ask: `Send the ${row.kind} message by ${row.channel}.`,
      collected: "The message as rendered for the contact, with its disclosure label.",
      found: "The contact is recorded and consents on this channel and purpose.",
      why_stopped: "A cloud agent's message to a contact waits for its requester's confirmation.",
      recommended_step: "Confirm it, or send the contact another message yourself.",
    },
    ...(row.agent_sub === null ? {} : { agent_sub: row.agent_sub }),
    requester_sub: row.origin_sub,
    capability: CONTACT_CAPABILITIES.stage_contact_message,
    correlation_id: args.correlation_id,
  };
}

// --- The capabilities ------------------------------------------------------------

/** `CNT-08`. The app setting naming who an unmatched inbound and a service's missed delivery reach. */
export const CONTACTS_COORDINATOR_SETTING = "contacts.coordinator_sub";

/**
 * Reads `contacts.coordinator_sub` through the app's own settings accessor
 * (`SEC-04`), at start: an app that declares contact message kinds refuses to
 * start without it.
 */
export function contactsCoordinatorSub(read: (name: typeof CONTACTS_COORDINATOR_SETTING) => string | undefined): string {
  const value = read(CONTACTS_COORDINATOR_SETTING);
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`An app that declares contact message kinds sets ${CONTACTS_COORDINATOR_SETTING} (CNT-08).`);
  }
  return value;
}

export interface DefineContactsOptions {
  readonly registry: Registry;
  readonly app: string;
  /** Every contact message kind the app declares. */
  readonly kinds: readonly ContactKind[];
  readonly contacts: ContactsStore;
  readonly messages: ContactMessageStore;
  /** The channel provider's name: the `provider` its effects carry. */
  readonly channel_provider: string;
  /** `AUTHZ-10`. The relations that see a contact; the first is the one a creator is given. */
  readonly relations: readonly [string, ...string[]];
  /** `CAP-30c`. The role a confirmer of a cloud agent's staged message holds; the requester confirms (no four-eyes). */
  readonly confirmer_role: string;
  /** The opt-out attestation `send_staged_contact_message` carries: the kernel's service delivers the outcome (`CAP-19`). */
  readonly confirm_reattest_by: string;
  /** `contacts.coordinator_sub`: who an unmatched inbound and a service's missed delivery reach. Required with kinds. */
  readonly coordinator_sub: string;
  /** `CNT-10`, for the confirmation preview. */
  readonly organisation: string;
  /**
   * `CAP-31`: what makes `stage_contact_message` mandatable, so a mandated
   * cloud agent sends inside its mandate's bounds without confirmation.
   * Absent, it never runs mandated.
   */
  readonly stage_mandate_policy?: MandatePolicy<z.infer<StageContactMessageInput>>;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const ID = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
/** An address is one line with no whitespace, and never a character `UNSAFE_TEXT` refuses (bidi and control characters). */
const ADDRESS = z.string()
  .min(3)
  .max(320)
  .regex(/^[^\s]+$/)
  .refine((value: string) => !UNSAFE_TEXT.test(value), { message: "unsafe_text" });
const ChannelSchema = z.enum(CONTACT_CHANNELS);
const StatusSchema = z.enum(CONTACT_MESSAGE_STATUSES);

const ContactOutput = z.object({
  contact_id: z.string(),
  display_name: z.string(),
  locale: z.string(),
  time_zone: z.string(),
  do_not_contact: z.boolean(),
  channels: z.array(ChannelSchema),
  version: z.number().int(),
});

const MessageOutput = z.object({
  contact_message_id: z.string(),
  contact_id: z.string(),
  kind: z.string(),
  channel: ChannelSchema,
  status: StatusSchema,
});

const MessageStatusOutput = MessageOutput.extend({
  delivery_outcome: z.enum(CONTACT_DELIVERY_OUTCOMES).nullable(),
  attempt_count: z.number().int(),
  staged_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  outcome_at: z.iso.datetime().nullable(),
});

const RecordContactInput = z.strictObject({
  contact_id: ID.optional(),
  expected_version: z.number().int().min(1).optional(),
  display_name: z.string().min(1).max(200),
  locale: z.string().max(16).regex(CONTACT_LOCALE_PATTERN),
  time_zone: z.string().max(64).refine(isTimeZone, "Must be an IANA time zone name, such as Europe/Warsaw or UTC."),
  do_not_contact: z.boolean(),
  addresses: z.strictObject({
    sms: ADDRESS.nullable().optional(),
    whatsapp: ADDRESS.nullable().optional(),
    voice: ADDRESS.nullable().optional(),
    email: ADDRESS.nullable().optional(),
  }),
});

const EraseContactInput = z.strictObject({ contact_id: ID, expected_version: z.number().int().min(1) });
const EraseContactOutput = z.object({ contact_id: z.string(), addresses: z.number().int(), consent: z.number().int(), messages: z.number().int() });

const RecordConsentInput = z.strictObject({
  contact_id: ID,
  channel: ChannelSchema,
  purpose: z.string().max(64).regex(CONTACT_PURPOSE_PATTERN),
  state: z.enum(CONSENT_STATES),
  evidence: z.strictObject({ source: z.string().min(1).max(200), at: z.iso.datetime().max(40) }),
});
const RecordConsentOutput = z.object({
  contact_id: z.string(),
  channel: ChannelSchema,
  purpose: z.string(),
  state: z.enum(CONSENT_STATES),
  recorded_by: z.string(),
});

/**
 * Parameters some declared kind takes, handed on as they were sent: a union
 * would answer the first match's own reading of them, its defaults filled
 * in, which the named kind may refuse. The handler reads them with the named
 * kind's schema (`CNT-02`).
 */
function parametersOfAnyKind(schemas: readonly z.ZodType[]): z.ZodType {
  const union = z.union(schemas as unknown as readonly [z.ZodType, z.ZodType, ...z.ZodType[]]);
  const read = union._zod.run;
  union._zod.run = (payload, ctx) => {
    const sent = payload.value;
    const asSent = (done: typeof payload): typeof payload => (done.issues.length === 0 ? Object.assign(done, { value: sent }) : done);
    const done = read(payload, ctx);
    return done instanceof Promise ? done.then(asSent) : asSent(done);
  };
  return union;
}

/** The staging input: `parameters` is the declared kinds' own parameter schemas, each bounded as `define()` requires (`SEC-23`). */
function stageInput(parameters: z.ZodType) {
  return z.strictObject({
    contact_id: ID,
    kind: z.string().max(128).regex(CONTACT_KIND_NAME_PATTERN),
    channel: ChannelSchema,
    parameters,
    drafted_by_agent: z.boolean().optional(),
  });
}
type StageContactMessageInput = ReturnType<typeof stageInput>;

const SendStagedInput = z.strictObject({
  staged_act_id: ID,
  outcome: z.enum(["confirmed", "refused", "lapsed"]),
  confirmer_sub: z.string().max(64).optional(),
  payload_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/),
});

const ReadStatusInput = z.strictObject({ contact_message_id: ID });

export interface ContactsCapabilities {
  readonly recordContact: RegisteredCapability<typeof RecordContactInput, typeof ContactOutput>;
  readonly eraseContact: RegisteredCapability<typeof EraseContactInput, typeof EraseContactOutput>;
  readonly recordConsent: RegisteredCapability<typeof RecordConsentInput, typeof RecordConsentOutput>;
  readonly stageContactMessage: RegisteredCapability<StageContactMessageInput, typeof MessageOutput>;
  readonly sendStagedContactMessage: RegisteredCapability<typeof SendStagedInput, typeof MessageOutput>;
  readonly readContactMessageStatus: RegisteredCapability<typeof ReadStatusInput, typeof MessageStatusOutput>;
}

function contactView(view: ContactView): z.infer<typeof ContactOutput> {
  return { ...view, channels: [...view.channels] };
}

function messageView(row: ContactMessageRow): z.infer<typeof MessageOutput> {
  return { contact_message_id: row.id, contact_id: row.contact_id, kind: row.kind, channel: row.channel, status: row.status };
}

/** `CNT-03`, point 17: a cloud agent names a contact only from a record its task read, never from text or model output. */
function agentReadContact(ctx: InvocationContext, contact_id: string): boolean {
  return ctx.lineage.some((entry) => entry.resource_type === CONTACT_RESOURCE_TYPE && entry.id === contact_id);
}

/** `SEC-21f`, `SEC-30`: on request every outward act of a cloud agent is staged; mandated, one outside the bounds. */
function needsConfirmation(ctx: InvocationContext): boolean {
  return reachedByAgent(ctx) && ctx.mandate?.within !== true;
}

/** The highest class among the parameter fields a staging fills (`CAP-16`). */
function stagingClass(kind: ContactKind, parameters: unknown): DataClass {
  let highest: DataClass = DATA_CLASS_ORDER[0];
  if (typeof parameters !== "object" || parameters === null) return highest;
  for (const [field, value] of Object.entries(parameters)) {
    if (value === undefined || value === null) continue;
    const cls = kind.parameter_classes?.[field] ?? "internal";
    if (atLeast(cls, highest)) highest = cls;
  }
  return highest;
}

/**
 * Registers the six capabilities of the contacts domain on the app's
 * registry: `record_contact`, `erase_contact`, `record_consent`,
 * `stage_contact_message`, `send_staged_contact_message` and
 * `read_contact_message_status`. Throws at module load on a kind that is not
 * one, a kind declared twice, and an app with kinds and no
 * `coordinator_sub`.
 */
export function defineContacts(options: DefineContactsOptions): ContactsCapabilities {
  const { registry, app, contacts, messages } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const scope = (name: keyof typeof CONTACT_SCOPES): string => `${app}:${CONTACT_SCOPES[name]}`;
  const code = (name: string): string => `${app}.${name}`;
  const kinds = new Map<string, ContactKind>();
  for (const kind of options.kinds) {
    const problem = contactKindProblem(kind);
    if (problem !== undefined) throw new Error(`defineContacts: ${problem}`);
    if (kinds.has(kind.name)) throw new Error(`defineContacts: the contact message kind ${kind.name} is declared twice (CNT-02).`);
    kinds.set(kind.name, kind);
  }
  const names = [...kinds.keys()];
  if (names.length === 0) throw new Error("defineContacts: kinds declares at least one contact message kind (CNT-02).");
  if (typeof options.coordinator_sub !== "string" || options.coordinator_sub.trim() === "") {
    throw new Error("defineContacts: an app that declares contact message kinds sets contacts.coordinator_sub (CNT-08).");
  }
  if (typeof options.channel_provider !== "string" || options.channel_provider === "" || options.channel_provider === KERNEL_INBOX_PROVIDER) {
    throw new Error("defineContacts: channel_provider is the channel provider's name (CNT-06).");
  }
  const declaredKinds = [...kinds.values()];
  // The staging input carries the kind's parameters, so it is as sensitive as the highest ceiling (`CAP-16`).
  const messageClass = declaredKinds
    .flatMap((kind) => Object.values(kind.data_class_ceiling))
    .reduce<DataClass>((highest, cls) => (cls !== undefined && atLeast(cls, highest) ? cls : highest), "internal");
  const visibility = { resource: CONTACT_RESOURCE_TYPE, relation: options.relations, list: true as const };
  const kindSchemas = declaredKinds.map((kind) => kind.parameters);
  const parametersSchema = kindSchemas.length === 1 ? kindSchemas[0]! : parametersOfAnyKind(kindSchemas);
  const unit = (ctx: InvocationContext): UnitHandle => ({ handle: ctx.db });
  const visible = (ctx: InvocationContext): VisibilityPredicate | undefined => ctx.visible(CONTACT_RESOURCE_TYPE);
  const stale = (): Conflict => new Conflict("stale_version", "The contact changed since you read it; read it again.");
  const NOT_FOUND = { code: "not_found", status: 404, when: "no contact the caller can see carries that id" } as const;

  const writeOf = (input: { display_name: string; locale: string; time_zone: string; do_not_contact: boolean; addresses: Partial<Record<ContactChannel, string | null | undefined>> }): ContactRecordWrite => ({
    display_name: input.display_name,
    locale: input.locale,
    time_zone: input.time_zone,
    do_not_contact: input.do_not_contact,
    addresses: Object.fromEntries(Object.entries(input.addresses).filter(([, value]) => value !== undefined)) as ContactRecordWrite["addresses"],
  });

  const recordContact = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.record_contact,
      title: "Record a contact",
      summary:
        "Record a person the app reaches outside the kernel: name, locale, time zone, one address per channel and do-not-contact. " +
        "Without contact_id it creates one; with it, it updates that contact at expected_version.",
      required_scope: scope("write"),
      visibility,
      side_effects: ["write"],
      data_class: "confidential",
      resource_type: CONTACT_RESOURCE_TYPE,
      resource_id: ({ output }) => output.contact_id,
      surfaces: ["rest", "ui", "job", "cli"],
      rest: { method: "POST", path: "/v1/contacts" },
      concurrency: { none: true, reason: "a create has no prior version; an update checks expected_version against the contact" },
      failure_states: [NOT_FOUND, { code: "conflict", status: 409, when: "the contact changed since the caller read its version" }],
      input: RecordContactInput,
      output: ContactOutput,
      handler: async (input, ctx) => {
        const write = writeOf(input);
        if (input.contact_id === undefined) {
          const created = await contacts.create(unit(ctx), {
            contact_id: newId(),
            write,
            relation: { relation: options.relations[0], subject_sub: ctx.acting_for.sub },
          });
          return contactView(created);
        }
        if (input.expected_version === undefined) {
          throw new InvalidInput([{ path: "expected_version", code: "invalid_type", message: "An update names the version the caller read." }]);
        }
        const updated = await contacts.update(unit(ctx), visible(ctx), { contact_id: input.contact_id, expected_version: input.expected_version, write });
        if (updated === "not_found") throw new NotFound(CONTACT_RESOURCE_TYPE, input.contact_id);
        if (updated === "stale") throw stale();
        return contactView(updated);
      },
    },
    registry,
  );

  const eraseContact = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.erase_contact,
      title: "Erase a contact",
      summary:
        "Erase a contact: its addresses, consent, contact messages and the text of its inbound messages are deleted for good. " +
        "Audit keeps the contact id alone.",
      required_scope: scope("write"),
      visibility,
      side_effects: ["destructive"],
      data_class: "confidential",
      resource_type: CONTACT_RESOURCE_TYPE,
      resource_id_path: "contact_id",
      concurrency: { expected_version: "expected_version" },
      reversal: { none: true, reason: "erasure" },
      surfaces: ["rest", "ui", "cli"],
      rest: { method: "POST", path: "/v1/contacts/{contact_id}/erase", success: 200 },
      failure_states: [NOT_FOUND, { code: "conflict", status: 409, when: "the contact changed since the caller read its version" }],
      input: EraseContactInput,
      output: EraseContactOutput,
      handler: async (input, ctx) => {
        const erased = await contacts.erase(unit(ctx), visible(ctx), { contact_id: input.contact_id, expected_version: input.expected_version });
        if (erased === "not_found") throw new NotFound(CONTACT_RESOURCE_TYPE, input.contact_id);
        if (erased === "stale") throw stale();
        const removed = await messages.eraseContact(unit(ctx), input.contact_id);
        return { contact_id: input.contact_id, addresses: erased.addresses, consent: erased.consent, messages: removed };
      },
    },
    registry,
  );

  const recordConsent = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.record_consent,
      title: "Record a contact's consent",
      summary:
        "Record a contact's answer for one channel and purpose: opted in, with where and when they gave it, or opted out. " +
        "A person records it; no cloud agent does.",
      required_scope: scope("consent"),
      visibility,
      side_effects: ["write"],
      data_class: "confidential",
      resource_type: CONTACT_RESOURCE_TYPE,
      resource_id_path: "contact_id",
      // `CNT-04`: consent is a person's record; no agent definition offers it.
      agent_reachable: false,
      surfaces: ["rest", "ui", "cli"],
      rest: { method: "POST", path: "/v1/contacts/{contact_id}/consent", success: 200 },
      concurrency: { none: true, reason: "each answer is a new record per channel and purpose; the latest stands" },
      failure_states: [NOT_FOUND],
      input: RecordConsentInput,
      output: RecordConsentOutput,
      handler: async (input, ctx) => {
        if (reachedByAgent(ctx)) throw new Forbidden("out_of_scope", "A cloud agent records no consent (CNT-04).");
        const contact = await contacts.find(unit(ctx), visible(ctx), input.contact_id);
        if (contact === undefined) throw new NotFound(CONTACT_RESOURCE_TYPE, input.contact_id);
        const recorded = await contacts.recordConsent(unit(ctx), {
          contact_id: input.contact_id,
          channel: input.channel,
          purpose: input.purpose,
          state: input.state,
          evidence: { source: input.evidence.source, at: input.evidence.at, recorded_by: ctx.acting_for.sub },
        });
        return { contact_id: recorded.contact_id, channel: recorded.channel, purpose: recorded.purpose, state: recorded.state, recorded_by: recorded.evidence.recorded_by };
      },
    },
    registry,
  );

  const stageContactMessage = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.stage_contact_message,
      title: "Send a contact a message",
      summary:
        "Send a recorded contact one message of a declared kind on one channel, under their consent. A cloud agent's message " +
        "on request waits for its requester's confirmation. The message goes after this call commits.",
      required_scope: scope("message"),
      visibility,
      side_effects: ["write", "external"],
      contact_kinds: declaredKinds,
      data_class: messageClass,
      resource_type: CONTACT_MESSAGE_RESOURCE_TYPE,
      resource_id: ({ output }) => output.contact_message_id,
      idempotency: "key",
      ...(options.stage_mandate_policy === undefined ? {} : { mandate_policy: options.stage_mandate_policy }),
      // `CAP-30c`: the requester confirms a cloud agent's staged message.
      confirmation: { confirmer_role: options.confirmer_role, four_eyes: false, on_confirm: CONTACT_CAPABILITIES.send_staged_contact_message },
      surfaces: ["rest", "mcp", "ui", "job", "cli"],
      rest: { method: "POST", path: "/v1/contact-messages" },
      concurrency: { none: true, reason: "a staging creates one message under its business operation id and channel" },
      reversal: { none: true, reason: "a message sent to a contact cannot be recalled" },
      failure_states: [
        NOT_FOUND,
        { code: "bad_request", status: 400, when: "the request carries no Idempotency-Key, the message's business operation id" },
        { code: "conflict", status: 409, when: "this business operation already staged another message on this channel" },
        { code: code("no_consent"), status: 403, when: "the contact has not opted in on this channel and purpose, or is do-not-contact" },
        { code: code("no_address"), status: 422, when: "the contact has no address on this channel" },
        { code: code("above_class"), status: 422, when: "a parameter is above the class the channel carries" },
        { code: code("render_refused"), status: 422, when: "a cloud agent's on-request message cannot be rendered for its confirmation preview" },
      ],
      input: stageInput(parametersSchema),
      output: MessageOutput,
      handler: async (input, ctx) => {
        const tx = unit(ctx);
        const kind = kinds.get(input.kind);
        if (kind === undefined) {
          throw new InvalidInput([{ path: "kind", code: "invalid_value", message: `The kind is one of ${names.join(", ")}.` }]);
        }
        const contact = await contacts.find(tx, visible(ctx), input.contact_id);
        // `CNT-03`: a recorded contact the caller sees; a cloud agent's, one its task read. Either way absent is 404.
        if (contact === undefined || (reachedByAgent(ctx) && !agentReadContact(ctx, input.contact_id))) {
          throw new NotFound(CONTACT_RESOURCE_TYPE, input.contact_id);
        }
        if (!kind.channels.includes(input.channel)) {
          throw new InvalidInput([{ path: "channel", code: "invalid_value", message: `The kind ${kind.name} sends on ${kind.channels.join(", ")}.` }]);
        }
        const parsed = kind.parameters.safeParse(input.parameters);
        if (!parsed.success) {
          throw new InvalidInput(
            parsed.error.issues.map((issue): ProblemIssue => ({ path: ["parameters", ...issue.path.map(String)].join("."), code: issue.code, message: issue.message })),
          );
        }
        const ceiling = kind.data_class_ceiling[input.channel]!;
        if (!atLeast(ceiling, stagingClass(kind, parsed.data))) {
          throw new DomainError({ code: code("above_class"), status: 422, detail: `A parameter is above the ${ceiling} class ${input.channel} carries.` });
        }
        if (!contact.channels.includes(input.channel)) {
          throw new DomainError({ code: code("no_address"), status: 422, detail: `The contact has no ${input.channel} address.` });
        }
        const consent = await contacts.consent(tx, { contact_id: contact.contact_id, channel: input.channel, purpose: kind.purpose });
        if (consent !== "opted_in") {
          // `CNT-04`, point 21: the contact id and kind alone, so a cloud agent's task hands off with reason no_consent.
          throw new DomainError({
            code: code("no_consent"),
            status: 403,
            detail: `The contact has not opted in to ${kind.purpose} messages on ${input.channel}.`,
            extensions: { reason: "no_consent", contact_id: contact.contact_id, kind: kind.name },
          });
        }
        const operation = ctx.idempotency_key;
        if (operation === undefined) throw new BadRequest("A contact message is staged under an Idempotency-Key, its business operation id (CAP-23).");
        const confirm = needsConfirmation(ctx);
        const staged_at = now();
        let preview: string | undefined;
        if (confirm) {
          let shown: RenderedContact;
          try {
            shown = renderContactMessage(kind, {
              locale: contact.locale,
              parameters: parsed.data,
              channel: input.channel,
              agent_produced: true,
              organisation: options.organisation,
            });
          } catch (err) {
            if (!(err instanceof ContactRenderRefused)) throw err;
            // The kind and the refusal reason alone: the rendered text never reaches the answer (`CNT-01`).
            throw new DomainError({
              code: code("render_refused"),
              status: 422,
              detail: `The ${kind.name} message cannot be rendered for the requester's confirmation.`,
              extensions: { kind: kind.name, reason: err.code },
            });
          }
          preview = `To ${inertText(contact.display_name)} by ${input.channel}:\n${shown.rendered.text}`;
        }
        const result = await messages.stage(tx, {
          kind,
          contact_id: contact.contact_id,
          channel: input.channel,
          parameters: parsed.data,
          business_operation_id: operation,
          payload_hash: await contactMessagePayloadHash({ kind: kind.name, contact_id: contact.contact_id, channel: input.channel, parameters: parsed.data }),
          drafted_by_agent: input.drafted_by_agent === true,
          status: confirm ? "awaiting_confirmation" : "pending",
          staged_at,
          ...(preview === undefined ? {} : { preview }),
        });
        if (result.outcome === "conflict") {
          throw new Conflict("contact_message_payload_changed", "This business operation already staged another message on this channel.");
        }
        if (result.outcome === "staged") {
          await ctx.dispatch(
            confirm
              ? { provider: KERNEL_INBOX_PROVIDER, target: result.row.id, idempotency_key: `inbox:${result.row.id}` }
              : contactMessageEffect(options.channel_provider, result.row),
          );
        }
        return messageView(result.row);
      },
    },
    registry,
  );

  const sendStagedContactMessage = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.send_staged_contact_message,
      title: "Send a confirmed contact message",
      summary: "Records the requester's decision on a cloud agent's staged contact message, or its lapse, as the kernel delivers it, and sends it when confirmed.",
      required_scope: scope("message"),
      visibility: {
        none: true,
        reason: "the kernel's own service delivers the outcome of a message this app staged; the message id and payload hash are checked against the app's record",
        reattest_by: options.confirm_reattest_by,
      },
      side_effects: ["write", "external"],
      contact_kinds: declaredKinds,
      data_class: messageClass,
      resource_type: CONTACT_MESSAGE_RESOURCE_TYPE,
      resource_id: ({ output }) => output.contact_message_id,
      surfaces: ["rest"],
      rest: { method: "POST", path: "/v1/contact-messages/confirm", success: 200 },
      concurrency: { none: true, reason: "a staged message settles once; a repeat answers the first outcome" },
      reversal: { none: true, reason: "a confirmation is the requester's record, and a sent message cannot be recalled" },
      failure_states: [
        { code: "not_found", status: 404, when: "no staged contact message carries that id" },
        { code: "conflict", status: 409, when: "the outcome names another payload than the message staged" },
      ],
      input: SendStagedInput,
      output: MessageOutput,
      handler: async (input, ctx) => {
        const tx = unit(ctx);
        const row = await messages.find(tx, input.staged_act_id);
        if (row === undefined) throw new NotFound(CONTACT_MESSAGE_RESOURCE_TYPE, input.staged_act_id);
        if (row.payload_hash !== input.payload_hash) throw new Conflict("contact_message_payload_changed", "The outcome names another payload than the message staged.");
        if (row.status !== "awaiting_confirmation") return messageView(row);
        const confirmed = input.outcome === "confirmed";
        const settled = await messages.confirm(tx, {
          id: row.id,
          status: confirmed ? "pending" : "declined",
          confirmed_by_sub: confirmed ? (input.confirmer_sub ?? null) : null,
          at: now(),
        });
        if (settled === undefined) return messageView(row);
        // The kernel's service confirms; the row still records the agent's staging, so the label goes with it (`CNT-10`).
        if (confirmed) await ctx.dispatch(contactMessageEffect(options.channel_provider, settled));
        return messageView(settled);
      },
    },
    registry,
  );

  const readContactMessageStatus = defineBuilt(
    {
      name: CONTACT_CAPABILITIES.read_contact_message_status,
      title: "Read a contact message's status",
      summary: "Read where one contact message stands: owed, sent, delivered or not, and when. Never its text or the address.",
      required_scope: scope("read"),
      visibility,
      side_effects: ["read"],
      data_class: "internal",
      resource_type: CONTACT_MESSAGE_RESOURCE_TYPE,
      resource_id_path: "contact_message_id",
      surfaces: ["rest", "mcp", "ui", "job", "cli"],
      rest: { method: "GET", path: "/v1/contact-messages/{contact_message_id}" },
      failure_states: [{ code: "not_found", status: 404, when: "no contact message the caller can see carries that id" }],
      input: ReadStatusInput,
      output: MessageStatusOutput,
      handler: async (input, ctx) => {
        const tx = unit(ctx);
        const row = await messages.find(tx, input.contact_message_id);
        const contact = row === undefined ? undefined : await contacts.find(tx, visible(ctx), row.contact_id);
        if (row === undefined || contact === undefined) throw new NotFound(CONTACT_MESSAGE_RESOURCE_TYPE, input.contact_message_id);
        return {
          ...messageView(row),
          delivery_outcome: row.delivery_outcome,
          attempt_count: row.attempt_count,
          staged_at: row.staged_at.toISOString(),
          expires_at: row.expires_at.toISOString(),
          outcome_at: row.outcome_at === null ? null : row.outcome_at.toISOString(),
        };
      },
    },
    registry,
  );

  return { recordContact, eraseContact, recordConsent, stageContactMessage, sendStagedContactMessage, readContactMessageStatus };
}

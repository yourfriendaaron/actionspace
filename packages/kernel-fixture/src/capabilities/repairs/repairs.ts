/**
 * The fixture's `repairs` app (as-snp.8, journey J3): tenants are contacts
 * of its contacts domain, and the `tenant_repair` cloud agent answers a
 * tenant's message by booking a contractor through a scripted vendor inside
 * its mandate's repair cap, then replying under the tenant's consent.
 *
 * - The contacts domain is the core's (`defineContacts`, `CNT-01` to
 *   `CNT-10`): one kind, `repairs.visit_booked`, on SMS and WhatsApp, in
 *   English and Polish, each with its disclosure label (`CNT-10`).
 * - `read_inbound_contact_message` is the core's: it reads one inbound
 *   message of the tenant whose message started the task, and no other
 *   (`SEC-21f`), wrapped as ingested external text (`SEC-08`). It reads a
 *   `contacts.contact`, so the agent's read set then holds that contact and
 *   its reply may name it (`CNT-03`, point 17).
 * - `book_contractor` is mandatable (`CAP-31`): a booking whose vendor quote
 *   passes the entry's repair cap, or a second open booking for one contact,
 *   is outside the mandate and refused `403`, never run. The booking leaves
 *   as the contractor vendor's effect after commit, through the dispatch
 *   check (`CAP-30b`).
 * - `stage_contact_message` is mandatable on the entry's channels and kinds.
 *
 * Fixture-local: the booking is a plain capability over a scripted vendor,
 * not a bookings feature.
 */
import { z } from "zod";
import {
  Forbidden,
  NotFound,
  READ_INBOUND_CONTACT_MESSAGE,
  READ_INBOUND_MANDATE_BOUNDS,
  defineContactKind,
  defineContacts,
  defineReadInboundContactMessage,
} from "@yourfriendaaron/capability";
import type {
  BoundsComparison,
  ContactChannel,
  ContactKind,
  ContactMessageStore,
  ContactsCapabilities,
  ContactsStore,
  ExternalEffect,
  MandatePolicy,
  Registry,
} from "@yourfriendaaron/capability";
import { compareCaps, numberAt } from "../lab/policies.js";
import { REPAIRS_NAMES as N, repairsQualified } from "./names.js";

/** The vendor's quote per trade, in minor units of USD: what a booking costs, read from the app's own table. */
export const TRADE_QUOTES = { heating: 18_000, hot_water: 15_000, boiler_replacement: 240_000 } as const;
export type Trade = keyof typeof TRADE_QUOTES;

/** The visit the scripted vendor offers every booking. */
export const VISIT_TIME = "09:00 tomorrow";

/** The organisation the disclosure label names (`CNT-10`). */
export const REPAIRS_ORGANISATION = "Acme Lettings";

/** A tenant's booked repair visit: SMS and WhatsApp, English and Polish, a label in each (`CNT-02`, `CNT-10`). */
export const visitBooked: ContactKind = defineContactKind({
  name: N.kind_visit_booked,
  channels: ["sms", "whatsapp"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal", whatsapp: "internal" },
  ttl_seconds: 6 * 3600,
  whatsapp_template_id: "visit_booked_v1",
  parameters: z.strictObject({ visit_time: z.string().min(1).max(40) }),
  fallback_locale: "en",
  renderers: {
    en: (p) => ({ text: `A contractor visits at ${p.visit_time}.`, template_params: { visit_time: p.visit_time } }),
    pl: (p) => ({ text: `Fachowiec przyjdzie: ${p.visit_time}.`, template_params: { visit_time: p.visit_time } }),
  },
  disclosure_labels: {
    en: `Sent by an automated assistant for ${REPAIRS_ORGANISATION}`,
    pl: `Wysłane przez automatycznego asystenta ${REPAIRS_ORGANISATION}`,
  },
});

export const REPAIRS_KINDS: readonly ContactKind[] = [visitBooked];

export interface BookingRow {
  readonly id: string;
  readonly contact_id: string;
  readonly trade: Trade;
  readonly amount_minor: number;
  readonly visit_time: string;
  readonly booked_by_sub: string;
  readonly acting_for_sub: string;
}

export interface RepairsStore {
  readonly bookings: Map<string, BookingRow>;
}

export function createRepairsStore(): RepairsStore {
  return { bookings: new Map() };
}

// --- Mandate policies (`CAP-31`) ---------------------------------------------

const integer = { type: "integer", minimum: 0 } as const;
const names = { type: "array", items: { type: "string", minLength: 1, maxLength: 128 }, maxItems: 16 } as const;

/** The bounds schemas the definition registers, by qualified capability (`IDN-15`). */
export const REPAIRS_MANDATE_BOUNDS: Readonly<Record<string, Record<string, unknown>>> = {
  [repairsQualified(READ_INBOUND_CONTACT_MESSAGE)]: READ_INBOUND_MANDATE_BOUNDS,
  [repairsQualified(N.book_contractor)]: {
    type: "object",
    properties: { max_amount_minor: integer, max_open_per_contact: { type: "integer", minimum: 1 } },
    required: ["max_amount_minor", "max_open_per_contact"],
    additionalProperties: false,
  },
  [repairsQualified("stage_contact_message")]: {
    type: "object",
    properties: { channels: names, kinds: names },
    required: ["channels", "kinds"],
    additionalProperties: false,
  },
};

function namesAt(bounds: Readonly<Record<string, unknown>>, key: string): readonly string[] | undefined {
  const value = bounds[key];
  return Array.isArray(value) && value.every((one) => typeof one === "string") ? (value as string[]) : undefined;
}

/** Fewer channels and kinds is narrower; one gaining what the other lacks is wider or incomparable. */
function compareSets(keys: readonly string[]): (old: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>) => BoundsComparison {
  return (old, next) => {
    let narrower = false;
    let wider = false;
    for (const key of keys) {
      const [a, b] = [namesAt(old, key), namesAt(next, key)];
      if (a === undefined || b === undefined) return "incomparable";
      if (a.some((one) => !b.includes(one))) narrower = true;
      if (b.some((one) => !a.includes(one))) wider = true;
    }
    if (narrower && wider) return "incomparable";
    return wider ? "wider" : narrower ? "narrower" : "equal";
  };
}

const NOTHING = { amounts: [], count: 0, exposure_micro: 0 } as const;

export interface RepairsPolicies {
  readonly book_contractor: MandatePolicy<{ contact_id: string; trade: Trade }>;
  readonly stage_contact_message: MandatePolicy<{ channel: ContactChannel; kind: string }>;
}

/** Each mandatable capability's evaluator, reading the app's own records. */
export function repairsPolicies(store: RepairsStore): RepairsPolicies {
  return {
    book_contractor: {
      bounds: REPAIRS_MANDATE_BOUNDS[repairsQualified(N.book_contractor)]!,
      evaluate: (input, entry) => {
        const cap = numberAt(entry.bounds, "max_amount_minor");
        const perContact = numberAt(entry.bounds, "max_open_per_contact");
        const quote = TRADE_QUOTES[input.trade];
        if (cap === undefined || perContact === undefined) return { within: false, reason: "the entry's bounds are unreadable" };
        // The repair cap: the vendor's quote for the trade, from the app's own table, never the caller's figure.
        if (quote > cap) return { within: false, reason: "the vendor's quote passes the entry's repair cap" };
        const open = [...store.bookings.values()].filter((row) => row.contact_id === input.contact_id).length;
        if (open >= perContact) return { within: false, reason: "the contact already has the open bookings the entry allows" };
        const micro = quote * 10_000;
        return { within: true, reserve: { amounts: [{ currency: "USD", amount_micro: micro }], count: 1, exposure_micro: micro } };
      },
      compare: compareCaps(["max_amount_minor", "max_open_per_contact"]),
    },
    stage_contact_message: {
      bounds: REPAIRS_MANDATE_BOUNDS[repairsQualified("stage_contact_message")]!,
      evaluate: (input, entry) => {
        const channels = namesAt(entry.bounds, "channels") ?? [];
        const kinds = namesAt(entry.bounds, "kinds") ?? [];
        if (!channels.includes(input.channel)) return { within: false, reason: "the channel is not one the entry names" };
        if (!kinds.includes(input.kind)) return { within: false, reason: "the kind is not one the entry names" };
        return { within: true, reserve: NOTHING };
      },
      compare: compareSets(["channels", "kinds"]),
    },
  };
}

// --- The scripted contractor vendor ------------------------------------------

/** The contractor vendor's stand-in: it captures each booking it receives, once per key, and reaches no network. */
export interface ScriptedContractorVendor {
  readonly provider: string;
  /** Every booking received, under its key; a repeat of a key is answered and not captured again. */
  readonly bookings: readonly { readonly booking_id: string; readonly idempotency_key: string }[];
  send(effect: ExternalEffect): Promise<void>;
}

export function createScriptedContractorVendor(): ScriptedContractorVendor {
  const bookings: { booking_id: string; idempotency_key: string }[] = [];
  return {
    provider: N.contractor_provider,
    bookings,
    async send(effect) {
      if (effect.provider !== N.contractor_provider) throw new Error(`the contractor vendor takes no ${effect.provider} effect`);
      if (bookings.some((one) => one.idempotency_key === effect.idempotency_key)) return;
      bookings.push({ booking_id: effect.target, idempotency_key: effect.idempotency_key });
    },
  };
}

// --- The registry ------------------------------------------------------------

export interface RepairsRegistryDeps {
  readonly registry: Registry;
  readonly store: RepairsStore;
  readonly contacts: ContactsStore;
  readonly messages: ContactMessageStore;
  /** The channel provider's name: the `provider` contact effects carry. */
  readonly channel_provider: string;
  /** `contacts.coordinator_sub`. */
  readonly coordinator_sub: string;
  readonly now: () => Date;
  readonly newId: (prefix: string) => string;
}

export interface RepairsCapabilities {
  readonly contacts: ContactsCapabilities;
  readonly policies: RepairsPolicies;
}

const ID = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const TRADES = Object.keys(TRADE_QUOTES) as [Trade, ...Trade[]];

/** The contact the caller sees, as the contacts domain's own capabilities read it (`AUTHZ-10`). */
const onContact = { resource: N.resource_contact, relation: [N.relation_manager], list: true } as const;

/** Registers the contacts domain, `read_inbound_contact_message` and `book_contractor` on `registry`. */
export function defineRepairs(deps: RepairsRegistryDeps): RepairsCapabilities {
  const { registry, store } = deps;
  const policies = repairsPolicies(store);
  const contacts = defineContacts({
    registry,
    app: N.app,
    kinds: REPAIRS_KINDS,
    contacts: deps.contacts,
    messages: deps.messages,
    channel_provider: deps.channel_provider,
    relations: [N.relation_manager],
    confirmer_role: N.role_coordinator,
    confirm_reattest_by: "2027-06-01",
    coordinator_sub: deps.coordinator_sub,
    organisation: REPAIRS_ORGANISATION,
    stage_mandate_policy: policies.stage_contact_message as MandatePolicy<unknown>,
    now: deps.now,
    newId: () => deps.newId("cmsg"),
  });

  // `SEC-21f`: the core read, bound to the tenant whose message started the task.
  defineReadInboundContactMessage({ registry, app: N.app, contacts: deps.contacts, relations: [N.relation_manager] });

  registry.define({
    name: N.book_contractor,
    title: "Book a contractor",
    summary: "Books the contractor vendor for a tenant's repair at the vendor's quote for the trade, and answers the visit time.",
    required_scope: N.scope_book,
    audit_action: `${N.app}.${N.book_contractor}`,
    side_effects: ["write", "external"],
    data_class: "internal",
    resource_type: N.resource_booking,
    resource_id: ({ output }: { output: { booking_id: string } }) => output.booking_id,
    visibility: onContact,
    idempotency: "key",
    mandate_policy: policies.book_contractor,
    concurrency: { none: true, reason: "a booking is created once under its business operation id" },
    reversal: { none: true, reason: "a booked visit is cancelled with the vendor, outside this app" },
    failure_states: [
      { code: "not_found", status: 404, when: "no contact the caller sees carries that id" },
      { code: "forbidden", status: 403, when: "the booking is outside the mandate's repair cap" },
    ],
    input: z.strictObject({ contact_id: ID, trade: z.enum(TRADES) }),
    output: z.strictObject({ booking_id: z.string(), contact_id: z.string(), trade: z.enum(TRADES), amount_minor: z.number().int(), visit_time: z.string() }),
    handler: async (input, ctx) => {
      const contact = await deps.contacts.find({ handle: ctx.db }, ctx.visible(N.resource_contact), input.contact_id);
      if (contact === undefined) throw new NotFound(N.resource_contact, input.contact_id);
      // A cloud agent books only under a mandate whose bounds hold it (`CAP-31`); the pipeline refuses one outside them.
      if (ctx.principal.type === "agent" && ctx.mandate?.within !== true) {
        throw new Forbidden("out_of_scope", "A cloud agent books a contractor only inside its mandate's repair cap.");
      }
      const row: BookingRow = {
        id: deps.newId("bkg"),
        contact_id: contact.contact_id,
        trade: input.trade,
        amount_minor: TRADE_QUOTES[input.trade],
        visit_time: VISIT_TIME,
        booked_by_sub: ctx.principal.sub,
        acting_for_sub: ctx.acting_for.sub,
      };
      store.bookings.set(row.id, row);
      // After commit, through the dispatch check, to the vendor (`CAP-30b`).
      await ctx.dispatch({ provider: N.contractor_provider, target: row.id, idempotency_key: `booking:${row.id}` });
      return { booking_id: row.id, contact_id: row.contact_id, trade: row.trade, amount_minor: row.amount_minor, visit_time: row.visit_time };
    },
  });

  return { contacts, policies };
}

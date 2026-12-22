/**
 * The contacts domain's stores in memory, for tests: the `ContactsStore` and
 * `ContactMessageStore` runtime-pg implements over its two templates, with
 * the same rules. A write on a unit `createMemoryDomainHandles` issued is
 * undone when that unit rolls back; a staging reports itself through
 * `recordContactMessageStaged`; relationship rows decide what a visibility
 * predicate sees (`AUTHZ-10`); a claim is a compare-and-set.
 */

import type { ContactChannel } from "./contact-channel.js";
import { contactMessageKey, receiptChanges, recordContactMessageStaged } from "./contacts.js";
import type {
  ConsentAnswer,
  ConsentRecord,
  ContactMessageRow,
  ContactMessageStore,
  ContactRecordWrite,
  ContactView,
  ContactsStore,
  InboundDeliveryWrite,
  ReceiptRecorded,
  UnmatchedInboundWrite,
} from "./contacts.js";
import type { ContactDrainStore } from "./contact-drain.js";
import type { VisibilityPredicate } from "./invocation-context.js";
import { onMemoryHandleCommit } from "./memory-ports.js";
import type { UnitHandle } from "./ports.js";
import { storedText } from "./stored-text.js";

interface ContactRow {
  contact_id: string;
  display_name: string;
  locale: string;
  time_zone: string;
  do_not_contact: boolean;
  version: number;
}

export interface MemoryContacts {
  readonly contacts: ContactsStore;
  readonly messages: ContactMessageStore;
  /** The contact dispatch drain's reads and writes of the same rows (`createContactDispatchDrain`). */
  readonly drain: ContactDrainStore;
  /** What the stores hold, for a test to read: addresses are here and nowhere else. */
  readonly state: {
    readonly contacts: Map<string, ContactRow>;
    readonly addresses: Map<string, Map<ContactChannel, string>>;
    readonly consent: ConsentRecord[];
    readonly relations: { contact_id: string; relation: string; subject_sub: string }[];
    readonly last_inbound: Map<string, Date>;
    readonly messages: Map<string, ContactMessageRow>;
    /** `inbound_deliveries`, by ref. */
    readonly inbound: Map<string, InboundDeliveryWrite>;
    /** `unmatched_inbound`, by ref. */
    readonly unmatched: Map<string, UnmatchedInboundWrite>;
  };
}

function undoable(tx: UnitHandle, apply: () => void, undo: () => void): void {
  apply();
  onMemoryHandleCommit(tx.handle, () => undefined, undo);
}

export function createMemoryContacts(options: { readonly newId?: () => string } = {}): MemoryContacts {
  let ids = 0;
  const newId = options.newId ?? (() => `cmsg_${String((ids += 1)).padStart(6, "0")}`);
  const contacts = new Map<string, ContactRow>();
  const addresses = new Map<string, Map<ContactChannel, string>>();
  const consent: ConsentRecord[] = [];
  const relations: { contact_id: string; relation: string; subject_sub: string }[] = [];
  const last_inbound = new Map<string, Date>();
  const messages = new Map<string, ContactMessageRow>();
  const inbound = new Map<string, InboundDeliveryWrite>();
  const unmatched = new Map<string, UnmatchedInboundWrite>();
  let inboundIds = 0;
  const claims = new Map<string, { token: string; until: Date }>();
  let tokens = 0;

  const sees = (visible: VisibilityPredicate | undefined, contact_id: string): boolean =>
    visible === undefined ||
    visible.bypass ||
    relations.some((row) => row.contact_id === contact_id && row.subject_sub === visible.subject && visible.relations.includes(row.relation));

  const view = (row: ContactRow): ContactView => ({
    ...row,
    channels: [...(addresses.get(row.contact_id)?.keys() ?? [])].sort(),
  });

  const writeAddresses = (tx: UnitHandle, contact_id: string, write: ContactRecordWrite): void => {
    const before = new Map(addresses.get(contact_id) ?? []);
    const next = new Map(before);
    for (const [channel, address] of Object.entries(write.addresses) as [ContactChannel, string | null][]) {
      if (address === null) next.delete(channel);
      else next.set(channel, address);
    }
    undoable(tx, () => addresses.set(contact_id, next), () => addresses.set(contact_id, before));
  };

  const consentAnswer = (contact_id: string, channel: ContactChannel, purpose: string): ConsentAnswer => {
    const contact = contacts.get(contact_id);
    if (contact === undefined) return "absent";
    if (contact.do_not_contact) return "do_not_contact";
    const latest = consent.filter((row) => row.contact_id === contact_id && row.channel === channel && row.purpose === purpose).at(-1);
    return latest?.state ?? "absent";
  };

  const contactsStore: ContactsStore = {
    async create(tx, { contact_id, write, relation }) {
      const row: ContactRow = {
        contact_id,
        display_name: write.display_name,
        locale: write.locale,
        time_zone: write.time_zone,
        do_not_contact: write.do_not_contact,
        version: 1,
      };
      const rel = { contact_id, ...relation };
      undoable(
        tx,
        () => {
          contacts.set(contact_id, row);
          relations.push(rel);
        },
        () => {
          contacts.delete(contact_id);
          relations.splice(relations.indexOf(rel), 1);
        },
      );
      writeAddresses(tx, contact_id, write);
      return view(row);
    },
    async update(tx, visible, { contact_id, expected_version, write }) {
      const found = contacts.get(contact_id);
      if (found === undefined || !sees(visible, contact_id)) return "not_found";
      if (found.version !== expected_version) return "stale";
      const next: ContactRow = { ...found, display_name: write.display_name, locale: write.locale, time_zone: write.time_zone, do_not_contact: write.do_not_contact, version: found.version + 1 };
      undoable(tx, () => contacts.set(contact_id, next), () => contacts.set(contact_id, found));
      writeAddresses(tx, contact_id, write);
      return view(next);
    },
    async find(_tx, visible, contact_id) {
      const found = contacts.get(contact_id);
      return found === undefined || !sees(visible, contact_id) ? undefined : view(found);
    },
    async recordConsent(tx, record) {
      const copy = structuredClone(record);
      undoable(tx, () => consent.push(copy), () => consent.splice(consent.indexOf(copy), 1));
      return copy;
    },
    async consent(_tx, { contact_id, channel, purpose }) {
      return consentAnswer(contact_id, channel, purpose);
    },
    async erase(tx, visible, { contact_id, expected_version }) {
      const found = contacts.get(contact_id);
      if (found === undefined || !sees(visible, contact_id)) return "not_found";
      if (found.version !== expected_version) return "stale";
      const heldAddresses = addresses.get(contact_id);
      const heldConsent = consent.filter((row) => row.contact_id === contact_id);
      const heldRelations = relations.filter((row) => row.contact_id === contact_id);
      const heldInbound = [...inbound.entries()].filter(([, row]) => row.contact_id === contact_id);
      undoable(
        tx,
        () => {
          contacts.delete(contact_id);
          addresses.delete(contact_id);
          for (const row of heldConsent) consent.splice(consent.indexOf(row), 1);
          for (const row of heldRelations) relations.splice(relations.indexOf(row), 1);
          for (const key of [...last_inbound.keys()]) if (key.startsWith(`${contact_id}:`)) last_inbound.delete(key);
          // The id-only rows stay for dedupe until the prune (`CNT-01a`).
          for (const [ref, row] of heldInbound) inbound.set(ref, { ...row, body: null });
        },
        () => {
          contacts.set(contact_id, found);
          if (heldAddresses !== undefined) addresses.set(contact_id, heldAddresses);
          consent.push(...heldConsent);
          relations.push(...heldRelations);
          for (const [ref, row] of heldInbound) inbound.set(ref, row);
        },
      );
      return { addresses: heldAddresses?.size ?? 0, consent: heldConsent.length };
    },
    async noteInbound(tx, { contact_id, channel, at }) {
      const key = `${contact_id}:${channel}`;
      const before = last_inbound.get(key);
      undoable(tx, () => last_inbound.set(key, at), () => (before === undefined ? last_inbound.delete(key) : last_inbound.set(key, before)));
    },
    async dispatchView({ contact_id, channel, purpose }) {
      const found = contacts.get(contact_id);
      if (found === undefined) return undefined;
      return {
        locale: found.locale,
        time_zone: found.time_zone,
        consent: consentAnswer(contact_id, channel, purpose),
        last_inbound_at: last_inbound.get(`${contact_id}:${channel}`) ?? null,
      };
    },
    async resolveAddress(contact_id, channel) {
      return addresses.get(contact_id)?.get(channel);
    },
    async inboundRecorded(_tx, { provider, delivery_id }) {
      return [...inbound.values()].some((row) => row.provider === provider && row.delivery_id === delivery_id);
    },
    async matchSender(_tx, { channel, address }) {
      const same = (held: string | undefined): boolean => held === address || (channel === "email" && held?.toLowerCase() === address.toLowerCase());
      return [...addresses.entries()].filter(([, held]) => same(held.get(channel))).map(([contact_id]) => contact_id).sort();
    },
    async recordOptOut(tx, { contact_id, channel, purposes, evidence }) {
      const recordedPurposes = consent.filter((row) => row.contact_id === contact_id && row.channel === channel).map((row) => row.purpose);
      const every = [...new Set([...purposes, ...recordedPurposes])].sort();
      for (const purpose of every) await contactsStore.recordConsent(tx, { contact_id, channel, purpose, state: "opted_out", evidence });
      return every;
    },
    async recordInbound(tx, write) {
      if (await contactsStore.inboundRecorded(tx, write)) throw new Error("memory contacts: inbound_deliveries is unique on (provider, delivery_id).");
      const ref = `ind_${String((inboundIds += 1))}`;
      const row = structuredClone(write);
      undoable(tx, () => inbound.set(ref, row), () => inbound.delete(ref));
      return ref;
    },
    async recordUnmatched(tx, write) {
      const ref = `unm_${String((inboundIds += 1))}`;
      const row = structuredClone(write);
      undoable(tx, () => unmatched.set(ref, row), () => unmatched.delete(ref));
      return ref;
    },
    async inboundByRef(ref) {
      const matched = inbound.get(ref);
      if (matched !== undefined && matched.contact_id !== null && matched.channel !== null) {
        return { ref, channel: matched.channel, received_at: matched.received_at, matched: true };
      }
      const other = unmatched.get(ref);
      return other === undefined ? undefined : { ref, channel: other.channel, received_at: other.received_at, matched: false };
    },
    async inboundMessage(_tx, { contact_id, message_ref }) {
      let newest: { channel: ContactChannel; body: string; received_at: Date } | undefined;
      for (const row of inbound.values()) {
        if (row.kind !== "message" || row.contact_id !== contact_id || row.provider_message_id !== message_ref) continue;
        if (row.channel === null || row.body === null) continue;
        if (newest === undefined || row.received_at.getTime() > newest.received_at.getTime()) {
          newest = { channel: row.channel, body: row.body, received_at: new Date(row.received_at) };
        }
      }
      return newest;
    },
  };

  const set = (row: ContactMessageRow, patch: Partial<ContactMessageRow>): ContactMessageRow => {
    const next = { ...row, ...patch };
    messages.set(row.id, next);
    return next;
  };

  const messageStore: ContactMessageStore = {
    async stage(tx, message) {
      const origin = recordContactMessageStaged(tx, message.kind);
      const parsed = message.kind.parameters.safeParse(message.parameters);
      if (!parsed.success) throw new Error(`memory contacts: the parameters staged for ${message.kind.name} do not match the kind (CNT-02).`);
      const existing = [...messages.values()].find(
        (row) => row.business_operation_id === message.business_operation_id && row.channel === message.channel,
      );
      if (existing !== undefined) return existing.payload_hash === message.payload_hash ? { outcome: "repeat", row: existing } : { outcome: "conflict" };
      const row: ContactMessageRow = {
        id: newId(),
        idempotency_key: await contactMessageKey(message.business_operation_id, message.channel),
        business_operation_id: message.business_operation_id,
        channel: message.channel,
        kind: message.kind.name,
        contact_id: message.contact_id,
        purpose: message.kind.purpose,
        parameters: storedText(parsed.data),
        payload_hash: message.payload_hash,
        staging_capability: origin.capability,
        origin_sub: origin.origin_sub,
        principal_sub: origin.principal_sub,
        agent_staged: origin.agent,
        envelope_id: origin.envelope_id ?? null,
        agent_sub: origin.agent_sub ?? null,
        drafted_by_agent: message.drafted_by_agent,
        correlation_id: origin.correlation_id,
        staged_at: message.staged_at,
        expires_at: new Date(message.staged_at.getTime() + message.kind.ttl_seconds * 1000),
        status: message.status,
        attempt_count: 0,
        next_attempt_at: message.staged_at,
        attempted_at: null,
        provider_message_id: null,
        refusal_status: null,
        outcome_at: null,
        delivery_outcome: null,
        delivery_at: null,
        confirmed_by_sub: null,
        preview: storedText(message.preview ?? null),
      };
      undoable(tx, () => messages.set(row.id, row), () => messages.delete(row.id));
      return { outcome: "staged", row };
    },
    async find(_tx, id) {
      return messages.get(id);
    },
    async confirm(tx, { id, status, confirmed_by_sub, at }) {
      const row = messages.get(id);
      if (row === undefined || row.status !== "awaiting_confirmation") return undefined;
      let next: ContactMessageRow = row;
      undoable(
        tx,
        () => {
          next = set(row, { status, confirmed_by_sub, ...(status === "declined" ? { outcome_at: at } : {}) });
        },
        () => messages.set(id, row),
      );
      return next;
    },
    async eraseContact(tx, contact_id) {
      const gone = [...messages.values()].filter((row) => row.contact_id === contact_id);
      undoable(
        tx,
        () => {
          for (const row of gone) messages.delete(row.id);
        },
        () => {
          for (const row of gone) messages.set(row.id, row);
        },
      );
      return gone.length;
    },
    async load(id) {
      return messages.get(id);
    },
    async loadByKey(idempotency_key) {
      return [...messages.values()].find((row) => row.idempotency_key === idempotency_key);
    },
    async claim({ id, idempotency_key, at, lease_until }) {
      const row = messages.get(id);
      if (row === undefined || row.idempotency_key !== idempotency_key) return undefined;
      if (!["pending", "held", "indeterminate"].includes(row.status) || row.next_attempt_at.getTime() > at.getTime()) return undefined;
      const held = claims.get(id);
      if (held !== undefined && held.until.getTime() > at.getTime()) return undefined;
      tokens += 1;
      const token = `clm_${String(tokens)}`;
      claims.set(id, { token, until: lease_until });
      return token;
    },
    async settle({ id, claim_token, patch, release }) {
      const row = messages.get(id);
      if (row === undefined || claims.get(id)?.token !== claim_token) return false;
      set(row, patch);
      if (release) claims.delete(id);
      return true;
    },
    async markHeld({ id, idempotency_key }) {
      const row = messages.get(id);
      if (row !== undefined && row.idempotency_key === idempotency_key && row.status === "pending") set(row, { status: "held" });
    },
    async attemptsSince({ contact_id, since }) {
      return [...messages.values()]
        .filter((row) => row.contact_id === contact_id && (row.status === "sent" || row.status === "indeterminate") && row.attempted_at !== null && row.attempted_at.getTime() >= since.getTime())
        .map((row) => ({ kind: row.kind, at: row.attempted_at! }))
        .sort((a, b) => a.at.getTime() - b.at.getTime());
    },
    async recordReceipt({ provider_message_id, status, at }): Promise<ReceiptRecorded> {
      const row = [...messages.values()].find((candidate) => candidate.provider_message_id === provider_message_id);
      if (row === undefined) return { outcome: "unknown" };
      if (!receiptChanges(row.delivery_outcome, status)) return { outcome: "unchanged", contact_message_id: row.id };
      set(row, { delivery_outcome: status, delivery_at: at });
      return { outcome: "recorded", contact_message_id: row.id, delivery_outcome: status };
    },
  };

  const OWED = ["pending", "held", "indeterminate"];
  // `CNT-06`: an `awaiting_confirmation` row whose inbox post never landed ends expired like any other past its time to live.
  const EXPIRING = [...OWED, "awaiting_confirmation"];
  const inboxPosted = new Map<string, Date>();
  const unheld = (row: ContactMessageRow, at: Date): boolean => {
    const held = claims.get(row.id);
    return held === undefined || held.until.getTime() <= at.getTime();
  };
  const oldest = (a: ContactMessageRow, b: ContactMessageRow): number => a.staged_at.getTime() - b.staged_at.getTime() || a.id.localeCompare(b.id);
  const drainStore: ContactDrainStore = {
    async due({ now, limit }) {
      const owed = [...messages.values()]
        .filter((row) => (row.status === "pending" || row.status === "indeterminate") && row.next_attempt_at.getTime() <= now.getTime() && row.expires_at.getTime() > now.getTime() && unheld(row, now))
        .sort((a, b) => a.next_attempt_at.getTime() - b.next_attempt_at.getTime() || a.id.localeCompare(b.id));
      // `ARCH-22k`: in turns by the person each row was staged for, oldest first within each.
      const turn = new Map<string, number>();
      const ranked = owed.map((row) => {
        const rank = turn.get(row.origin_sub) ?? 0;
        turn.set(row.origin_sub, rank + 1);
        return { row, rank };
      });
      return ranked
        .sort((a, b) => a.rank - b.rank || a.row.next_attempt_at.getTime() - b.row.next_attempt_at.getTime() || a.row.id.localeCompare(b.row.id))
        .slice(0, limit)
        .map(({ row }) => row);
    },
    async expire({ now, limit }) {
      const stale = [...messages.values()]
        .filter((row) => EXPIRING.includes(row.status) && row.expires_at.getTime() <= now.getTime() && unheld(row, now))
        .sort(oldest)
        .slice(0, limit);
      return stale.map((row) => {
        claims.delete(row.id);
        return set(row, { status: "expired", outcome_at: now });
      });
    },
    async closeReceiptWindows({ now, closed_before, limit }) {
      const open = [...messages.values()]
        .filter((row) => row.status === "sent" && row.delivery_outcome === null && row.outcome_at !== null && row.outcome_at.getTime() <= closed_before.getTime())
        .sort(oldest)
        .slice(0, limit);
      return open.map((row) => set(row, { delivery_outcome: "unconfirmed", delivery_at: now }));
    },
    async missed({ limit }) {
      return [...messages.values()]
        .filter((row) => !inboxPosted.has(row.id) && (row.status === "failed" || row.status === "expired" || row.delivery_outcome === "undelivered"))
        .sort(oldest)
        .slice(0, limit);
    },
    async markInboxPosted({ id, at }) {
      if (messages.has(id)) inboxPosted.set(id, at);
    },
    async prune({ before }) {
      const gone = [...messages.values()].filter((row) => row.outcome_at !== null && row.outcome_at.getTime() <= before.getTime());
      for (const row of gone) {
        messages.delete(row.id);
        claims.delete(row.id);
        inboxPosted.delete(row.id);
      }
      return gone.length;
    },
  };

  return {
    contacts: contactsStore,
    messages: messageStore,
    drain: drainStore,
    state: { contacts, addresses, consent, relations, last_inbound, messages, inbound, unmatched },
  };
}

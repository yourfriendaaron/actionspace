/**
 * Vendor down is visible and safe (`CNT-06`, `CNT-06a`, `CNT-06b`,
 * `CNT-06c`, `CNT-07`, `ERR-12`, acceptance 4): the contact dispatch drain
 * over the contacts world in memory. A send that times out is indeterminate,
 * kept and held through the one dispatch path, retried only under its key
 * and reconciled; a provider down past the kind's time to live ends the
 * message expired with an `undelivered_message` item to the recipient its
 * path names, never a late send; a content refusal ends quarantined; an
 * undelivered receipt posts the same item; a closed receipt window ends
 * unconfirmed with none; and rows 30 days past their outcome are pruned.
 */
import { describe, expect, it } from "vitest";
import {
  CONTACT_DELIVER_SCOPE,
  CONTACT_DISPATCH_DRAIN,
  contactDrainTimingRelations,
  contactMessageKey,
  createContactDispatchDrain,
  createHeldEffectDrain,
  createInvoker,
  createMemoryHeldEffectStore,
  createReconciliationDrain,
  defineDeliverContactMessages,
} from "../src/index.js";
import type { ContactDispatchDrainDeps, ContactDispatchDrainReport, ContactMessageRow, InboxItemPost } from "../src/index.js";
import { ADDRESSES, AGENT, APP, COORDINATOR, ENVELOPE, PERSON, contactsWorld, leakSurface, reminder, visitBooked } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";
import { captureLogger } from "../src/testing.js";
import { testContext } from "./helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SERVICE = "svc_crm";

function drainOf(world: ContactsWorld, overrides: Partial<ContactDispatchDrainDeps> = {}) {
  const held_effects = createMemoryHeldEffectStore();
  const deps: ContactDispatchDrainDeps = {
    messages: world.memory.messages,
    drain: world.memory.drain,
    effects: world.ports.effects!,
    provider: world.provider,
    envelope: world.envelope,
    held_effects,
    inbox: world.inbox,
    app: APP,
    coordinator_sub: COORDINATOR,
    logger: world.logger,
    now: () => new Date(world.clock.now),
    ...overrides,
  };
  const run = createContactDispatchDrain(deps);
  return {
    held_effects,
    run: (): Promise<ContactDispatchDrainReport> => run({ correlation_id: "cor_drain", principal_sub: SERVICE }),
  };
}

const rowOf = (world: ContactsWorld, id: string): ContactMessageRow => world.memory.state.messages.get(id)!;
const missedItems = (world: ContactsWorld): InboxItemPost[] => world.inbox.items.filter((item) => item.kind === "undelivered_message");
const advance = (world: ContactsWorld, ms: number): void => {
  world.clock.now = new Date(world.clock.now.getTime() + ms);
};

/**
 * A row as a staging writes it, put straight into the store: a cloud agent's
 * mandated send step 7b never reached (a crash after commit), a confirmed
 * draft, or a service's.
 */
async function insertRow(world: ContactsWorld, contact_id: string, over: Partial<ContactMessageRow> & { id: string }): Promise<ContactMessageRow> {
  const at = new Date(world.clock.now);
  const row: ContactMessageRow = {
    idempotency_key: await contactMessageKey(`op_${over.id}`, "sms"),
    business_operation_id: `op_${over.id}`,
    channel: "sms",
    kind: visitBooked.name,
    contact_id,
    purpose: visitBooked.purpose,
    parameters: { visit_time: "14:00" },
    payload_hash: "0".repeat(64),
    staging_capability: "stage_contact_message",
    origin_sub: PERSON,
    principal_sub: PERSON,
    agent_staged: false,
    envelope_id: null,
    agent_sub: null,
    drafted_by_agent: false,
    correlation_id: `cor_${over.id}`,
    staged_at: at,
    expires_at: new Date(at.getTime() + visitBooked.ttl_seconds * 1000),
    status: "pending",
    attempt_count: 0,
    next_attempt_at: at,
    attempted_at: null,
    provider_message_id: null,
    refusal_status: null,
    outcome_at: null,
    delivery_outcome: null,
    delivery_at: null,
    confirmed_by_sub: null,
    preview: null,
    ...over,
  };
  world.memory.state.messages.set(row.id, row);
  return row;
}

const agentStaged = { origin_sub: PERSON, principal_sub: AGENT, agent_staged: true, envelope_id: ENVELOPE, agent_sub: AGENT } as const;

function mandated(world: ContactsWorld): void {
  world.envelope.state = { ...world.envelope.state, mode: "mandated", accountable_sub: PERSON, mandate: { id: "mdt_01", state: "active", not_before: 0, not_after: 4_102_444_800 } };
}

describe("a send that times out (CNT-07, ERR-12)", () => {
  it("is indeterminate after step 7b, owed again only after its backoff, and retried only under its key", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    world.provider.respond("timeout");
    await world.stage(contact_id).catch(() => undefined);
    const [staged] = [...world.memory.state.messages.values()];
    expect(staged?.status).toBe("indeterminate");

    expect(await run()).toMatchObject({ due: 0, sent: 0 });
    expect(world.provider.sends).toHaveLength(1);
    advance(world, 2 * MINUTE);
    expect(await run()).toMatchObject({ due: 1, sent: 1 });
    expect(world.provider.sends.map((send) => send.idempotency_key)).toEqual([staged!.idempotency_key, staged!.idempotency_key]);
    // The vendor took it once under that key: the retry answers the message it already held.
    expect(rowOf(world, staged!.id)).toMatchObject({ status: "sent", provider_message_id: "scm_000001", attempt_count: 2 });
    expect(world.provider.sends.map((send) => send.result)).toEqual([{ outcome: "timeout" }, { outcome: "sent", provider_message_id: "scm_000001" }]);
    advance(world, 2 * MINUTE);
    expect(await run()).toMatchObject({ due: 0, sent: 0 });
    expect(world.provider.sends).toHaveLength(2);
  });

  it("keeps the message id a timed-out send came back with, so the next run asks for its status and never sends again", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    const row = await insertRow(world, contact_id, { id: "cmsg_timeout_1" });
    let sends = 0;
    Object.assign(world.provider, {
      send: async () => {
        sends += 1;
        return { outcome: "timeout", provider_message_id: "scm_vendor_9" };
      },
    });
    world.provider.setStatus("scm_vendor_9", "delivered");
    await run();
    expect(rowOf(world, row.id)).toMatchObject({ status: "indeterminate", provider_message_id: "scm_vendor_9" });
    advance(world, 2 * MINUTE);
    expect(await run()).toMatchObject({ reconciled: 1 });
    expect(rowOf(world, row.id)).toMatchObject({ status: "sent", delivery_outcome: "delivered" });
    expect(sends).toBe(1);
  });

  it("asks ChannelProvider.status first for one naming its provider message id, and settles it without a send", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    const sent = await insertRow(world, contact_id, { id: "cmsg_status_1", status: "indeterminate", provider_message_id: "scm_vendor_1", attempt_count: 1 });
    const pending = await insertRow(world, contact_id, { id: "cmsg_status_2", status: "indeterminate", provider_message_id: "scm_vendor_2", attempt_count: 1 });
    const unknown = await insertRow(world, contact_id, { id: "cmsg_status_3", status: "indeterminate", provider_message_id: "scm_vendor_3", attempt_count: 1 });
    world.provider.setStatus("scm_vendor_1", "undelivered");
    world.provider.setStatus("scm_vendor_2", "pending");
    const report = await run();
    expect(report).toMatchObject({ reconciled: 2 });
    expect(rowOf(world, sent.id)).toMatchObject({ status: "sent", delivery_outcome: "undelivered" });
    expect(rowOf(world, pending.id)).toMatchObject({ status: "sent", delivery_outcome: null });
    // `unknown` keeps it owed: it is retried under its own key.
    expect(world.provider.sends.map((send) => send.idempotency_key)).toEqual([unknown.idempotency_key]);
    expect(missedItems(world).map((item) => item.ref_id)).toEqual([sent.id]);
  });

  it("asks for the status again on a later run when its delivery outcome could not be written, and settles nothing until it is", async () => {
    const world = contactsWorld();
    const { recordReceipt } = world.memory.messages;
    let down = true;
    const { run } = drainOf(world, {
      messages: {
        ...world.memory.messages,
        recordReceipt: async (args) => {
          if (down) throw new Error("the message store is unavailable");
          return recordReceipt(args);
        },
      },
    });
    const contact_id = await world.tenant();
    const row = await insertRow(world, contact_id, { id: "cmsg_status_4", status: "indeterminate", provider_message_id: "scm_vendor_4", attempt_count: 1 });
    world.provider.setStatus("scm_vendor_4", "undelivered");
    expect(await run()).toMatchObject({ reconciled: 0, inbox_posted: 0 });
    expect(rowOf(world, row.id)).toMatchObject({ status: "indeterminate", delivery_outcome: null });
    world.logger.expectEvent("contact_drain_store_failed", { contact_message_id: row.id });

    down = false;
    advance(world, CONTACT_DISPATCH_DRAIN.lease_seconds * 1000);
    expect(await run()).toMatchObject({ reconciled: 1, inbox_posted: 1 });
    expect(rowOf(world, row.id)).toMatchObject({ status: "sent", delivery_outcome: "undelivered" });
    expect(missedItems(world).map((item) => item.ref_id)).toEqual([row.id]);
    expect(world.provider.sends).toEqual([]);
  });

  it("holds a cloud agent's send through the dispatch check, and the held-effect, contact and reconciliation drains send it once under its key", async () => {
    const world = contactsWorld();
    mandated(world);
    const { run, held_effects } = drainOf(world);
    const contact_id = await world.tenant();
    const row = await insertRow(world, contact_id, { id: "cmsg_agent_1", ...agentStaged });

    world.envelope.pause();
    expect(await run()).toMatchObject({ held: 1, sent: 0 });
    expect(world.provider.sends).toEqual([]);
    expect(rowOf(world, row.id).status).toBe("held");
    expect(held_effects.rows.map((held) => held.effect.effect)).toEqual([{ provider: world.provider.name, target: row.id, idempotency_key: row.idempotency_key }]);

    // The held-effect drain re-checks and sends it through `dispatchEffect`; the vendor's answer goes unobserved.
    world.envelope.restore();
    world.provider.respond("timeout");
    const heldDrain = createHeldEffectDrain({
      store: held_effects,
      effects: world.ports.effects!,
      envelope: world.envelope,
      inbox: world.inbox,
      budget: { hasRoom: async () => true, record: async () => undefined },
      logger: world.logger,
      now: () => new Date(world.clock.now),
    });
    expect(await heldDrain({ correlation_id: "cor_held" })).toMatchObject({ indeterminate: 1 });
    expect(rowOf(world, row.id).status).toBe("indeterminate");

    const reconcile = createReconciliationDrain({ store: held_effects, effects: world.ports.effects!, inbox: world.inbox, logger: world.logger, now: () => new Date(world.clock.now) });
    expect(await reconcile({ correlation_id: "cor_reconcile" })).toMatchObject({ unknown: 1 });

    // The contact drain retries it under its key once the backoff passes; the reconciliation drain then reads it sent.
    advance(world, 2 * MINUTE);
    expect(await run()).toMatchObject({ sent: 1 });
    advance(world, 2 * HOUR);
    expect(await reconcile({ correlation_id: "cor_reconcile" })).toMatchObject({ sent: 1 });
    expect(world.provider.sends.map((send) => send.idempotency_key)).toEqual([row.idempotency_key, row.idempotency_key]);
    expect(rowOf(world, row.id)).toMatchObject({ status: "sent", provider_message_id: "scm_000001" });
  });

  it("logs contact_drain_store_failed when a held row cannot be kept, sends nothing, and leaves it owed (OBS-10)", async () => {
    const world = contactsWorld({ logger: captureLogger() });
    mandated(world);
    const failing = createMemoryHeldEffectStore();
    failing.hold = async () => {
      throw new Error(`store down for ${ADDRESSES.sms}`);
    };
    const { run } = drainOf(world, { held_effects: failing });
    const contact_id = await world.tenant();
    const row = await insertRow(world, contact_id, { id: "cmsg_unkept", ...agentStaged });
    world.envelope.pause();
    expect(await run()).toMatchObject({ held: 1, sent: 0 });
    world.logger.expectEvent("contact_drain_store_failed", { contact_message_id: row.id, step: "hold", correlation_id: "cor_drain" });
    expect(world.provider.sends).toEqual([]);
    expect(rowOf(world, row.id).status).toBe("pending");
    expect(JSON.stringify(world.logger.lines)).not.toContain(ADDRESSES.sms);
  });

  it("sends a requester's confirmed draft without the agent's check, as step 7b sends it", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    await insertRow(world, contact_id, { id: "cmsg_confirmed", ...agentStaged, confirmed_by_sub: PERSON });
    world.envelope.pause();
    expect(await run()).toMatchObject({ sent: 1, held: 0 });
  });
});

describe("two runs that read the same due rows (CNT-06c)", () => {
  it("sends a row once, and the run whose read went stale counts it taken, not sent", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    await world.stage(contact_id);
    advance(world, MINUTE);
    // Both runs read the row as due; the first sends and settles it before the second claims.
    const stale = await world.memory.drain.due({ now: world.clock.now, limit: 25 });
    expect(stale).toHaveLength(1);
    const first = drainOf(world);
    const second = drainOf(world, { drain: { ...world.memory.drain, due: async () => stale } });
    expect(await first.run()).toMatchObject({ sent: 1, taken: 0 });
    expect(await second.run()).toMatchObject({ due: 1, sent: 0, taken: 1 });
    expect(world.provider.sends.map((send) => send.answer)).toEqual(["unavailable", "sent"]);
    expect(rowOf(world, stale[0]!.id)).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("acts on the row as it reads under the claim, not as the stale read had it", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    await world.stage(contact_id);
    advance(world, MINUTE);
    const [row] = [...world.memory.state.messages.values()];
    // Another dispatch's attempt lands between the adapter's read and its claim.
    const load = world.memory.messages.load.bind(world.memory.messages);
    let reads = 0;
    world.memory.messages.load = async (id) => {
      const seen = await load(id);
      reads += 1;
      if (reads === 1 && seen !== undefined) world.memory.state.messages.set(id, { ...seen, attempt_count: 3 });
      return seen;
    };
    expect(await run()).toMatchObject({ sent: 1 });
    expect(rowOf(world, row!.id).attempt_count).toBe(4);
  });
});

describe("a provider down past the time to live (CNT-06, CNT-06b)", () => {
  it("ends expired with an undelivered_message item to the person who staged it, never a late send", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    world.provider.respond(...Array.from({ length: 400 }, () => "unavailable" as const));
    await world.stage(contact_id);
    const [row] = [...world.memory.state.messages.values()];
    expect(row?.status).toBe("pending");
    for (let minute = 0; minute < 6 * 60; minute += 30) {
      advance(world, 30 * MINUTE);
      await run();
    }
    const attempts = world.provider.sends.length;
    expect(rowOf(world, row!.id).status).toBe("expired");
    advance(world, HOUR);
    world.provider.respond();
    await run();
    expect(world.provider.sends).toHaveLength(attempts);
    expect(missedItems(world)).toEqual([
      expect.objectContaining({ kind: "undelivered_message", app: APP, ref_id: row!.id, recipient_sub: PERSON, correlation_id: row!.correlation_id }),
    ]);
    expect(missedItems(world)[0]?.agent_sub).toBeUndefined();
    world.logger.expectEvent("contact_message_expired", { contact_message_id: row!.id, correlation_id: "cor_drain" });
    expect(leakSurface(world)).not.toContain(ADDRESSES.sms);
  });

  it("ends an agent's on-request staging past its time to live expired when its confirmation post never landed", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    const row = await insertRow(world, contact_id, { id: "cmsg_unconfirmed", ...agentStaged, status: "awaiting_confirmation" });
    advance(world, visitBooked.ttl_seconds * 1000);
    expect(await run()).toMatchObject({ expired: 1, inbox_posted: 1 });
    expect(rowOf(world, row.id)).toMatchObject({ status: "expired", outcome_at: expect.any(Date) });
    expect(missedItems(world).map((item) => item.ref_id)).toEqual([row.id]);
    expect(world.provider.sends).toEqual([]);
  });

  it("posts a cloud agent's to the handoff recipient of its task's path, a service's to the coordinator, and a confirmed draft's to its confirmer", async () => {
    const world = contactsWorld();
    mandated(world);
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    const agent = await insertRow(world, contact_id, { id: "cmsg_agent", ...agentStaged });
    const service = await insertRow(world, contact_id, { id: "cmsg_service", origin_sub: SERVICE, principal_sub: SERVICE });
    const confirmed = await insertRow(world, contact_id, { id: "cmsg_confirmed", ...agentStaged, confirmed_by_sub: "usr_bob" });
    for (const row of [agent, service, confirmed]) world.memory.state.messages.set(row.id, { ...row, status: "held", next_attempt_at: new Date(world.clock.now.getTime() + DAY) });
    advance(world, visitBooked.ttl_seconds * 1000);
    expect(await run()).toMatchObject({ expired: 3, inbox_posted: 3 });
    const byRef = new Map(missedItems(world).map((item) => [item.ref_id, item]));
    expect(byRef.get(agent.id)).toMatchObject({ recipient_sub: PERSON, agent_sub: AGENT, path: "mandated" });
    expect(byRef.get(service.id)).toMatchObject({ recipient_sub: COORDINATOR });
    expect(byRef.get(confirmed.id)).toMatchObject({ recipient_sub: "usr_bob" });
    expect(byRef.get(confirmed.id)?.agent_sub).toBeUndefined();
    expect(world.provider.sends).toEqual([]);
    // Posted once: the next run owes none.
    expect(await run()).toMatchObject({ inbox_posted: 0 });
  });
});

describe("a content refusal and a failure (CNT-06)", () => {
  it("ends a content refusal quarantined with no inbox item, and a refusal for another reason failed with one", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    world.provider.respond("unavailable", "unavailable");
    await world.stage(contact_id, { channel: "sms" });
    await world.stage(contact_id, { channel: "email" });
    const [refused, other] = [...world.memory.state.messages.values()];
    advance(world, MINUTE);
    world.provider.respond("refused", "refused_other");
    expect(await run()).toMatchObject({ quarantined: 1, failed: 1, inbox_posted: 1 });
    expect(rowOf(world, refused!.id)).toMatchObject({ status: "quarantined", refusal_status: 422 });
    expect(rowOf(world, other!.id)).toMatchObject({ status: "failed", refusal_status: 403 });
    expect(missedItems(world).map((item) => item.ref_id)).toEqual([other!.id]);
    world.logger.expectEvent("contact_message_quarantined", { contact_message_id: refused!.id });
  });
});

describe("receipts and the receipt window (CNT-06a)", () => {
  it("posts one item for an undelivered receipt", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    await world.stage(contact_id);
    const [row] = [...world.memory.state.messages.values()];
    expect(await world.memory.messages.recordReceipt({ provider_message_id: row!.provider_message_id!, status: "undelivered", at: world.clock.now })).toMatchObject({ outcome: "recorded" });
    expect(await run()).toMatchObject({ inbox_posted: 1 });
    expect(missedItems(world)).toEqual([expect.objectContaining({ ref_id: row!.id, recipient_sub: PERSON })]);
    expect(missedItems(world)[0]?.rendered).toContain("undelivered");
    expect(await run()).toMatchObject({ inbox_posted: 0 });
  });

  it("asks for the status of a message whose receipt came before its send was recorded, and posts the undelivered one when its window closes", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    await world.stage(contact_id);
    await world.stage(contact_id, { channel: "email" });
    const [lost, arrived] = [...world.memory.state.messages.values()];
    // The receipt reached the app first, so no row held its message id and it changed nothing; the vendor sends it once.
    world.provider.setStatus(lost!.provider_message_id!, "undelivered");
    world.provider.setStatus(arrived!.provider_message_id!, "delivered");
    advance(world, DAY + MINUTE);
    expect(await run()).toMatchObject({ unconfirmed: 0, inbox_posted: 1 });
    expect(rowOf(world, lost!.id).delivery_outcome).toBe("undelivered");
    expect(rowOf(world, arrived!.id).delivery_outcome).toBe("delivered");
    expect(missedItems(world).map((item) => item.ref_id)).toEqual([lost!.id]);
    expect(await run()).toMatchObject({ inbox_posted: 0 });
  });

  it("ends a sent message with no receipt unconfirmed when the provider cannot say", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world, {
      provider: { name: world.provider.name, status: async () => Promise.reject(new Error("the vendor is down")) },
    });
    await world.stage(await world.tenant());
    const [quiet] = [...world.memory.state.messages.values()];
    advance(world, DAY + MINUTE);
    expect(await run()).toMatchObject({ unconfirmed: 1, inbox_posted: 0 });
    expect(rowOf(world, quiet!.id).delivery_outcome).toBe("unconfirmed");
  });

  it("ends a sent message with no receipt unconfirmed once 24 hours pass, with no item, and a later delivered receipt still sets delivered", async () => {
    const world = contactsWorld();
    const { run } = drainOf(world);
    const contact_id = await world.tenant();
    await world.stage(contact_id);
    await world.stage(contact_id, { channel: "email" });
    const [quiet, delivered] = [...world.memory.state.messages.values()];
    await world.memory.messages.recordReceipt({ provider_message_id: delivered!.provider_message_id!, status: "delivered", at: world.clock.now });
    advance(world, DAY - MINUTE);
    expect(await run()).toMatchObject({ unconfirmed: 0 });
    advance(world, 2 * MINUTE);
    expect(await run()).toMatchObject({ unconfirmed: 1, inbox_posted: 0 });
    expect(rowOf(world, quiet!.id).delivery_outcome).toBe("unconfirmed");
    expect(rowOf(world, delivered!.id).delivery_outcome).toBe("delivered");
    expect(missedItems(world)).toEqual([]);
    world.logger.expectEvent("contact_message_unconfirmed", { contact_message_id: quiet!.id, kind: visitBooked.name, contact_id, correlation_id: "cor_drain" });
    await world.memory.messages.recordReceipt({ provider_message_id: quiet!.provider_message_id!, status: "delivered", at: world.clock.now });
    expect(rowOf(world, quiet!.id).delivery_outcome).toBe("delivered");
  });
});

describe("the prune (CNT-06c)", () => {
  it("removes rows 30 days after their outcome and keeps younger and owed ones", async () => {
    const world = contactsWorld();
    const inboundCutoffs: Date[] = [];
    const { run } = drainOf(world, {
      prune_inbound: async ({ before }) => {
        inboundCutoffs.push(before);
        return 2;
      },
    });
    const contact_id = await world.tenant();
    await world.stage(contact_id);
    const [old] = [...world.memory.state.messages.values()];
    advance(world, 5 * DAY);
    await world.stage(contact_id, { channel: "email" });
    const owed = await insertRow(world, contact_id, { id: "cmsg_owed", next_attempt_at: new Date(world.clock.now.getTime() + 400 * DAY), expires_at: new Date(world.clock.now.getTime() + 400 * DAY) });
    advance(world, 25 * DAY + MINUTE);
    expect(await run()).toMatchObject({ pruned: 3 });
    expect(world.memory.state.messages.has(old!.id)).toBe(false);
    expect(world.memory.state.messages.size).toBe(2);
    expect(world.memory.state.messages.has(owed.id)).toBe(true);
    // Inbound bodies share the retention.
    expect(inboundCutoffs).toEqual([new Date(world.clock.now.getTime() - 30 * DAY)]);
  });
});

describe("the drain's timing (ARCH-22d)", () => {
  it("holds every relation for the shipped settings and kinds, and a test fails one that breaks", () => {
    expect(Object.values(contactDrainTimingRelations(CONTACT_DISPATCH_DRAIN, [visitBooked, reminder])).every(Boolean)).toBe(true);
    expect(contactDrainTimingRelations({ ...CONTACT_DISPATCH_DRAIN, lease_seconds: 60 })["lease_outlasts_a_run"]).toBe(false);
    expect(contactDrainTimingRelations(CONTACT_DISPATCH_DRAIN, [{ name: "x.too_short", ttl_seconds: 60 }])["ttl_covers_a_missed_run:x.too_short"]).toBe(false);
  });
});

describe("deliver_contact_messages (ARCH-23)", () => {
  it("is a job-only capability the app's service principal invokes, its counts on its one audit row", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    await world.stage(contact_id);
    const held_effects = createMemoryHeldEffectStore();
    const cap = defineDeliverContactMessages({
      registry: world.registry,
      messages: world.memory.messages,
      drain: world.memory.drain,
      effects: world.ports.effects!,
      provider: world.provider,
      envelope: world.envelope,
      held_effects,
      inbox: world.inbox,
      app: APP,
      coordinator_sub: COORDINATOR,
      logger: world.logger,
      now: () => new Date(world.clock.now),
    });
    expect(cap.surfaces).toEqual(["job"]);
    expect(cap.name).toBe(CONTACT_DISPATCH_DRAIN.job);
    advance(world, MINUTE);
    const service = testContext({ principal: { sub: SERVICE, type: "service" }, acting_for: { sub: SERVICE, type: "service" }, scopes: [`${APP}:${CONTACT_DELIVER_SCOPE}`] });
    const out = await createInvoker(world.ports, { registry: world.registry })(cap, {}, service, { correlation_id: "cor_job", request_id: "req_job", surface: "job", idempotency_key: "run_1" });
    expect(out).toMatchObject({ sent: 1 });
    expect(world.provider.sends).toHaveLength(2);
    expect(world.rec.rows.at(-1)).toMatchObject({ result: "success" });
  });

  it("refuses a drain with no coordinator", () => {
    const world = contactsWorld();
    expect(() => drainOf(world, { coordinator_sub: " " })).toThrow(/coordinator_sub/);
  });
});

/**
 * Consent holds (`CNT-04`): no contact message is staged or sent on a
 * channel or purpose the contact has not opted in to, or under
 * do-not-contact; the dispatch checks again, so a consent change between
 * staging and dispatch is honoured and ends the message `suppressed`; and no
 * cloud agent records consent.
 */
import { describe, expect, it } from "vitest";
import { CONSENT_CAPABILITY, contactMessageEffect, dispatchEffect } from "../src/index.js";
import type { DomainError } from "../src/index.js";
import { ADDRESSES, contactsWorld } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";

async function redispatch(world: ContactsWorld, id: string) {
  const row = world.memory.state.messages.get(id)!;
  return dispatchEffect({
    effect: contactMessageEffect(world.provider.name, row),
    ports: { effects: world.ports.effects!, logger: world.ports.logger },
    context: { correlation_id: "cor_drain", reportSpend: () => undefined },
    keep: { kind: "none" },
    capability: "deliver_contact_messages",
    correlation_id: "cor_drain",
  });
}

async function refusedStaging(world: ContactsWorld, contact_id: string, channel: "sms" | "email" = "sms"): Promise<DomainError> {
  return (await world.stage(contact_id, { channel }).catch((err: unknown) => err)) as DomainError;
}

describe("consent at staging (CNT-04)", () => {
  it("refuses a channel with no consent recorded, as no_consent naming only the contact id and kind", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ consent: ["email"] });
    const refused = await refusedStaging(world, contact_id, "sms");
    expect([refused.status, refused.code]).toEqual([403, "crm.no_consent"]);
    expect(refused.extensions).toEqual({ reason: "no_consent", contact_id, kind: "repairs.visit_booked" });
    expect(JSON.stringify(refused)).not.toContain(ADDRESSES.sms);
    expect(world.memory.state.messages.size).toBe(0);
    expect(world.provider.sends).toEqual([]);
  });

  it("refuses a channel the contact opted out of, and another purpose than the one consented to", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ consent: [] });
    await world.consent(contact_id, "sms", "opted_in", "marketing");
    expect((await refusedStaging(world, contact_id)).code).toBe("crm.no_consent");
    await world.consent(contact_id, "sms", "opted_in");
    await world.consent(contact_id, "sms", "opted_out");
    expect((await refusedStaging(world, contact_id)).code).toBe("crm.no_consent");
    expect(world.provider.sends).toEqual([]);
  });

  it("refuses every channel and purpose under do-not-contact, whatever was opted in", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ do_not_contact: true });
    for (const channel of ["sms", "email"] as const) expect((await refusedStaging(world, contact_id, channel)).code).toBe("crm.no_consent");
    expect(world.memory.state.messages.size).toBe(0);
  });

  it("sends again after a re-opt-in, which is a new record with new evidence", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    await world.consent(contact_id, "sms", "opted_out");
    expect((await refusedStaging(world, contact_id)).code).toBe("crm.no_consent");
    await world.consent(contact_id, "sms", "opted_in");
    await world.stage(contact_id);
    expect(world.provider.accepted).toHaveLength(1);
    expect(world.memory.state.consent.filter((row) => row.contact_id === contact_id && row.channel === "sms").map((row) => row.state)).toEqual([
      "opted_in",
      "opted_out",
      "opted_in",
    ]);
  });
});

describe("consent at dispatch (CNT-04)", () => {
  it("suppresses an owed message whose channel was opted out after staging, and sends nothing", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    const staged = await world.stage(contact_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("pending");
    await world.consent(contact_id, "sms", "opted_out");
    world.clock.now = new Date(world.clock.now.getTime() + 60_000);
    await redispatch(world, staged.contact_message_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("suppressed");
    expect(world.provider.accepted).toEqual([]);
    expect(world.logger.events("contact_message_suppressed")[0]?.fields).toMatchObject({ contact_message_id: staged.contact_message_id, contact_id, reason: "opted_out" });
  });

  it("suppresses an owed message once the contact becomes do-not-contact", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    const staged = await world.stage(contact_id);
    await world.invoke(world.caps.recordContact, {
      contact_id,
      expected_version: 1,
      display_name: "Tenant",
      locale: "en",
      time_zone: "Europe/London",
      do_not_contact: true,
      addresses: {},
    });
    world.clock.now = new Date(world.clock.now.getTime() + 60_000);
    await redispatch(world, staged.contact_message_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("suppressed");
    expect(world.provider.accepted).toEqual([]);
  });

  it("honours a consent change between a cloud agent's staging and its requester's confirmation", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const staged = await world.stage(contact_id, { ctx: world.agent(), meta: world.agentMeta([contact_id]) });
    expect(staged.status).toBe("awaiting_confirmation");
    const [item] = world.inbox.items;
    await world.consent(contact_id, "sms", "opted_out");
    const confirmed = await world.invoke(
      world.caps.sendStagedContactMessage,
      { staged_act_id: item!.ref_id, outcome: "confirmed", confirmer_sub: "usr_alice", payload_hash: item!.payload_hash },
      { ctx: world.kernel() },
    );
    expect(confirmed.status).toBe("pending");
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("suppressed");
    expect(world.provider.sends).toEqual([]);
  });
});

describe("no cloud agent records consent (CNT-04)", () => {
  it("declares record_consent unreachable by an agent and off mcp, and refuses an agent's call", async () => {
    const world = contactsWorld();
    expect(world.caps.recordConsent.name).toBe(CONSENT_CAPABILITY);
    expect(world.caps.recordConsent.agent_reachable).toBe(false);
    expect(world.caps.recordConsent.surfaces).not.toContain("mcp");
    const contact_id = await world.tenant({ consent: [] });
    const refused = (await world.attempt(
      world.caps.recordConsent,
      { contact_id, channel: "sms", purpose: "repair_updates", state: "opted_in", evidence: { source: "agent_said_so", at: world.clock.now.toISOString() } },
      { ctx: world.agent() },
    )) as DomainError;
    // Denied out_of_scope before the handler runs (`IDN-15d`).
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
    expect(world.rec.rows.filter((row) => row.result === "denied").map((row) => [row.action, row.denied_reason])).toEqual([["contacts.record_consent", "out_of_scope"]]);
    expect(world.memory.state.consent).toEqual([]);
  });
});

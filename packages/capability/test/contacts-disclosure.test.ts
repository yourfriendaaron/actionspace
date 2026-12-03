/**
 * The disclosure label (`CNT-10`, `CNT-02`): a contact message a cloud agent
 * staged, or a person's send of an agent's draft, carries its kind's label
 * in the contact's locale on `sms`, `whatsapp`, `email` and `voice`, as the
 * last line, and a `voice` message speaks it first; a kind with no label of
 * its own carries the core default; a person's own message carries none; and
 * a locale the kind does not render falls back, logging
 * `contact_template_fallback`.
 */
import { describe, expect, it } from "vitest";
import { defaultDisclosureLabel, renderContactMessage } from "../src/index.js";
import type { ContactChannel } from "../src/index.js";
import { contactsWorld, reminder, visitBooked } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";

const EN = "Sent by an automated assistant for Acme Lettings";
const PL = "Wysłane przez automatycznego asystenta Acme Lettings";

/** A cloud agent's message on request, confirmed by its requester through the kernel, then sent. */
async function agentSend(world: ContactsWorld, contact_id: string, channel: ContactChannel): Promise<string> {
  const before = world.inbox.items.length;
  await world.stage(contact_id, { channel, ctx: world.agent(), meta: world.agentMeta([contact_id]) });
  const item = world.inbox.items[before]!;
  await world.invoke(
    world.caps.sendStagedContactMessage,
    { staged_act_id: item.ref_id, outcome: "confirmed", confirmer_sub: "usr_alice", payload_hash: item.payload_hash },
    { ctx: world.kernel() },
  );
  const sent = world.provider.sends.at(-1)!;
  expect(sent.request.channel).toBe(channel);
  return sent.request.rendered.text;
}

/** Opens the vendor's 24-hour window, as an inbound from the contact does. */
async function inboundFrom(world: ContactsWorld, contact_id: string): Promise<void> {
  await world.memory.contacts.noteInbound({ handle: {} }, { contact_id, channel: "whatsapp", at: world.clock.now });
}

describe("an agent-produced message carries its kind's label (CNT-10)", () => {
  it("as the last line on sms, whatsapp and email, and first on voice, in the contact's locale", async () => {
    for (const [locale, label, text] of [
      ["en", EN, "A contractor visits at 14:00."],
      ["pl", PL, "Fachowiec przyjdzie o 14:00."],
    ] as const) {
      const world = contactsWorld();
      const contact_id = await world.tenant({ locale });
      await inboundFrom(world, contact_id);
      for (const channel of ["sms", "whatsapp", "email"] as const) {
        expect(await agentSend(world, contact_id, channel)).toBe(`${text}\n${label}`);
      }
      expect(await agentSend(world, contact_id, "voice")).toBe(`${label}\n${text}`);
      expect(world.logger.events("contact_template_fallback")).toEqual([]);
    }
  });

  it("on a whatsapp send outside the vendor's window: through the kind's template, the label a parameter and the last line", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ locale: "pl" });
    await agentSend(world, contact_id, "whatsapp");
    const sent = world.provider.sends.at(-1)!;
    expect(sent.request.template_id).toBe("visit_booked_v1");
    expect(sent.request.rendered.template_params).toEqual({ visit_time: "14:00", disclosure_label: PL });
    expect(sent.request.rendered.text.split("\n").at(-1)).toBe(PL);
  });

  it("on a person's send of an agent's draft, and not on a person's own message", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    await world.stage(contact_id, { drafted_by_agent: true });
    expect(world.provider.sends.at(-1)?.request.rendered.text).toBe(`A contractor visits at 14:00.\n${EN}`);
    await world.stage(contact_id, { channel: "email" });
    expect(world.provider.sends.at(-1)?.request.rendered.text).toBe("A contractor visits at 14:00.");
    const row = [...world.memory.state.messages.values()].find((message) => message.drafted_by_agent);
    expect(row?.agent_staged).toBe(false);
  });

  it("carries the core default for a kind with no label of its own", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.clock.now = new Date("2026-11-03T12:00:00.000Z");
    await world.stage(contact_id, { kind: reminder.name, drafted_by_agent: true });
    expect(world.provider.sends.at(-1)?.request.rendered.text).toBe(`Reminder: your visit is at 14:00.\n${defaultDisclosureLabel("Acme Lettings")}`);
  });
});

describe("a locale the kind does not render (CNT-02)", () => {
  it("renders the fallback locale, its label, and logs contact_template_fallback with ids alone", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ locale: "de" });
    expect(await agentSend(world, contact_id, "sms")).toBe(`A contractor visits at 14:00.\n${EN}`);
    const [line] = world.logger.events("contact_template_fallback");
    expect(line?.fields).toMatchObject({ contact_id, kind: visitBooked.name, channel: "sms", locale: "en" });
    expect(line?.uncatalogued).toBe(false);
  });

  it("matches a regional locale to its language before falling back", () => {
    const rendered = renderContactMessage(visitBooked, {
      locale: "pl-PL",
      parameters: { visit_time: "9:00" },
      channel: "sms",
      agent_produced: true,
      organisation: "Acme Lettings",
    });
    expect([rendered.locale, rendered.fell_back, rendered.rendered.text]).toEqual(["pl", false, `Fachowiec przyjdzie o 9:00.\n${PL}`]);
  });
});

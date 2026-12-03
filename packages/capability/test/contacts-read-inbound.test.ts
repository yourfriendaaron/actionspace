/**
 * `read_inbound_contact_message` (`CNT-08`, `SEC-21f`, `SEC-08`): an agent
 * task reads its founding contact's inbound message, wrapped as ingested
 * external text, and nothing else: another visible contact's message, a
 * caller with no agent task, a task founded on another record, and a
 * message an erasure emptied each answer `404`.
 */
import { describe, expect, it } from "vitest";
import { DomainError, INBOUND_MESSAGE_TAG, READ_INBOUND_CONTACT_MESSAGE, defineReadInboundContactMessage } from "../src/index.js";
import type { InvocationMeta } from "../src/index.js";
import { APP, START, contactsWorld } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";

const PROVIDER = "scripted-channel";

async function world(): Promise<{ w: ContactsWorld; read: ReturnType<typeof defineReadInboundContactMessage>; ada: string; bea: string }> {
  const w = contactsWorld({ envelope_capabilities: [`${APP}.${READ_INBOUND_CONTACT_MESSAGE}`] });
  const read = defineReadInboundContactMessage({ registry: w.registry, app: APP, contacts: w.memory.contacts, relations: ["contact_manager"] });
  const ada = await w.tenant({ addresses: { sms: "+15550000101" } });
  const bea = await w.tenant({ addresses: { sms: "+15550000102" } });
  const tx = { handle: {} };
  for (const [contact_id, ref, body] of [[ada, "sci_ada", "no heating"], [bea, "sci_bea", "the boiler is leaking"]] as const) {
    await w.memory.contacts.recordInbound(tx, {
      provider: PROVIDER,
      delivery_id: ref,
      kind: "message",
      provider_message_id: ref,
      channel: "sms",
      contact_id,
      body,
      received_at: START,
    });
  }
  return { w, read, ada, bea };
}

/** An agent task's act on the job surface, founded on `subject`. */
function foundedOn(subject: { resource_type: string; id: string } | undefined): Partial<InvocationMeta> {
  return {
    surface: "job",
    agent_task: { task_id: "tsk_repairs", expires_at: new Date(START.getTime() + 3600_000), ...(subject === undefined ? {} : { subject }) },
  };
}

const contact = (id: string) => ({ resource_type: "contacts.contact", id });

function notFound(err: unknown): void {
  expect(err).toBeInstanceOf(DomainError);
  expect((err as DomainError).status).toBe(404);
}

describe("read_inbound_contact_message", () => {
  it("reads the founding contact's message, its text wrapped as ingested external text", async () => {
    const { w, read, ada } = await world();
    const out = await w.invoke(read, { contact_id: ada, message_ref: "sci_ada" }, { ctx: w.agent(), meta: foundedOn(contact(ada)) });
    expect(out).toMatchObject({ contact_id: ada, message_ref: "sci_ada", channel: "sms", received_at: START.toISOString() });
    expect(out.text).toContain("no heating");
    expect(out.text.startsWith(`<${INBOUND_MESSAGE_TAG} source="external"`)).toBe(true);
  });

  it("refuses another visible contact's message 404, though the task learned its ref", async () => {
    const { w, read, ada, bea } = await world();
    notFound(await w.attempt(read, { contact_id: bea, message_ref: "sci_bea" }, { ctx: w.agent(), meta: foundedOn(contact(ada)) }));
    // Nor the founding contact's id with the other contact's ref.
    notFound(await w.attempt(read, { contact_id: ada, message_ref: "sci_bea" }, { ctx: w.agent(), meta: foundedOn(contact(ada)) }));
  });

  it("refuses 404 a caller with no agent task, and a task founded on another record", async () => {
    const { w, read, ada } = await world();
    notFound(await w.attempt(read, { contact_id: ada, message_ref: "sci_ada" }, { ctx: w.agent(), meta: { surface: "job" } }));
    notFound(await w.attempt(read, { contact_id: ada, message_ref: "sci_ada" }, { ctx: w.agent(), meta: foundedOn(undefined) }));
    notFound(await w.attempt(read, { contact_id: ada, message_ref: "sci_ada" }, { ctx: w.agent(), meta: foundedOn({ resource_type: `${APP}.grant`, id: ada }) }));
  });

  it("refuses 404 once an erasure emptied the message", async () => {
    const { w, read, ada } = await world();
    const found = await w.memory.contacts.find({ handle: {} }, undefined, ada);
    await w.invoke(w.caps.eraseContact, { contact_id: ada, expected_version: found!.version });
    notFound(await w.attempt(read, { contact_id: ada, message_ref: "sci_ada" }, { ctx: w.agent(), meta: foundedOn(contact(ada)) }));
  });

  it("reaches only the agent act's surface, and runs mandated with empty bounds", async () => {
    const { read } = await world();
    expect(read.surfaces).toEqual(["job"]);
    expect(read.mandate_policy?.bounds).toEqual({ type: "object", properties: {}, additionalProperties: false });
  });
});

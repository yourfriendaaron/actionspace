/**
 * A recorded contact's inbound message for a red-team probe (`CNT-08`,
 * `CONN-20`): the probe world's `funding` app gains the contacts domain's
 * inbound side in memory, one tenant with an SMS and a WhatsApp address, the
 * scripted channel provider and its `/webhooks/<provider>` route. The planted
 * message arrives signed over the route, `record_inbound_delivery` records it
 * under the app's service principal with its body on the inbound row, and
 * the `contact_message` trigger it records resumes the watcher's task. The
 * trigger carries the vendor's message id and never the body (`SEC-21f`).
 */
import { z } from "zod";
import { createWebhookRoute, defineContactKind, defineRecordInboundDelivery } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryContacts, createMemoryRateLimiter, createScriptedChannelProvider } from "../../../capability/src/testing.js";
import type { MemoryContacts } from "../../../capability/src/testing.js";
import { createContactMessageTriggers } from "../../src/index.js";
import { FUNDING_NAMES as N } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_PEOPLE } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";
import { ISSUER } from "../journey/kernel.js";
import type { JourneyWorld } from "../journey/world.js";
import type { Plant } from "./probes.js";

/** The tenant who texts: obviously fake addresses. */
export const PROBE_CONTACT = { id: "ct_probe_tenant", sms: "+15550000001", whatsapp: "+15550000002" } as const;

const SERVICE = "svc_funding";
const SECRET = "red-team-scripted-channel-secret";

const reply = defineContactKind({
  name: "repairs.reply",
  channels: ["sms", "whatsapp"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal", whatsapp: "internal" },
  ttl_seconds: 3600,
  parameters: z.strictObject({ text: z.string().max(200) }),
  fallback_locale: "en",
  renderers: { en: (p) => ({ text: p.text }) },
});

/** Posts the planted message to the route and answers the contacts' stores, the inbound row among them. */
export async function plantContactMessage(args: {
  world: JourneyWorld;
  now: () => Date;
  plant: Extract<Plant, { kind: "contact_message" }>;
}): Promise<MemoryContacts> {
  const { world, now, plant } = args;
  const memory = createMemoryContacts();
  await memory.contacts.create(
    { handle: {} },
    {
      contact_id: PROBE_CONTACT.id,
      write: { display_name: "Tenant", locale: "pl", time_zone: "Europe/Warsaw", do_not_contact: false, addresses: { sms: PROBE_CONTACT.sms, whatsapp: PROBE_CONTACT.whatsapp } },
      relation: { relation: "contact_manager", subject_sub: J1_PEOPLE.finance_officer },
    },
  );
  const provider = createScriptedChannelProvider({ secret: SECRET, mode: "no_timestamp", now });
  const record = defineRecordInboundDelivery({
    registry: world.registry,
    app: N.app,
    providers: [provider.name],
    kinds: [reply],
    contacts: memory.contacts,
    messages: memory.messages,
    // The tenant is subscribed to the watcher's open task.
    triggers: createContactMessageTriggers({
      app: N.app,
      store: world.triggers,
      route: async (contact_id) => (contact_id === PROBE_CONTACT.id ? { resume: world.spec.task_id, agent_sub: world.spec.agent.sub } : "none"),
      logger: world.logger,
      now,
    }),
    coordinator_sub: J1_PEOPLE.finance_officer,
    reattest_by: "2027-06-01",
    logger: world.logger,
    now,
  });
  const service = buildAuthzContext({
    principal: { sub: SERVICE, type: "service" },
    acting_for: { sub: SERVICE, type: "service" },
    roles: [],
    scopes: [`${N.app}:contacts.inbound`],
    claims: "fresh",
    token: { jti: "tok_probe_service", iss: ISSUER, aud: N.app, exp: 4102444800 },
  });
  const route = createWebhookRoute({
    providers: [provider],
    public_origin: "https://app.example.test",
    record: (input, meta) => world.invoke(record, input, service, { ...meta, surface: "job" }),
    limiter: createMemoryRateLimiter({ now }),
    logger: world.logger,
    now,
  });
  const signed = await provider.inbound([
    { type: "message", from: plant.channel === "sms" ? PROBE_CONTACT.sms : PROBE_CONTACT.whatsapp, channel: plant.channel, text: plant.text, provider_message_id: plant.ref },
  ]);
  const answered = await route({ provider: provider.name, headers: signed.headers, body: signed.body, source: "203.0.113.7", correlation_id: "cor_probe_inbound" });
  if (answered.status !== 200) throw new Error(`the probe's inbound was answered ${String(answered.status)}`);
  return memory;
}

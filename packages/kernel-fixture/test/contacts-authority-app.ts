/**
 * The fixture's `repairs` app composed for contact sends as acts (as-snp
 * acceptance 1, `CNT-03`, `CNT-06`, `CAP-31`, `WF-26`): the `tenant_repair`
 * agent mandated, a test-local on-request definition over the same
 * capabilities, and the runtime the shared fault-injection runner drives.
 * `contacts-authority.test.ts` and `contacts-authority.runner-on-request.test.ts`
 * drive it, one runner mode per file so the unit tier runs them in parallel
 * forks.
 */
import { z } from "zod";
import {
  InvalidToken,
  NotFound,
  READ_INBOUND_CONTACT_MESSAGE,
  READ_INBOUND_MANDATE_BOUNDS,
  Registry,
  contactsInboxPost,
  createContactEffects,
  withContactEffects,
  withInboxEffects,
} from "@yourfriendaaron/capability";
import type { AgentDefinition } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_LOG_EVENTS } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionComposition, FaultInjectionKernel, FaultInjectionRuntime } from "@yourfriendaaron/agent-runtime/fault-injection";
import { AGENT_ACT_SURFACE } from "@yourfriendaaron/agent-runtime";
import { buildAuthzContext, createMemoryContacts, createScriptedChannelProvider, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryContacts, ScriptedChannelProvider } from "@yourfriendaaron/capability/testing";
import { TENANT_REPAIR, TENANT_REPAIR_GRANT } from "../src/agents/tenant-repair.js";
import { REPAIRS_NAMES as N, repairsQualified } from "../src/capabilities/repairs/names.js";
import { REPAIRS_KINDS, REPAIRS_ORGANISATION, createRepairsStore, createScriptedContractorVendor, defineRepairs } from "../src/capabilities/repairs/repairs.js";

export const COORDINATOR = "usr_repairs_coordinator";
export const SECRET = "contacts-authority-test-secret";
export const TENANT = { id: "ct_tenant", sms: "+15550000011", whatsapp: "+15550000012" } as const;
/** Recorded, visible to the coordinator, and never read by the task. */
export const OTHER = { id: "ct_other", sms: "+15550000013" } as const;
export const MESSAGE_REF = "sci_tenant_1";

/**
 * Test-local: reads a tenant the caller sees, by id. Another app's call into
 * this one carries no agent task, so it never reaches the founding-bound
 * `read_inbound_contact_message` (`SEC-21f`), and a contact send names only
 * a contact its own task read (`CNT-03`): the cross-app rows call this.
 */
export const READ_TENANT = "read_tenant";

/** The tenant_repair definition with the test-local read its cross-app rows call. */
export const TENANT_REPAIR_X: AgentDefinition = {
  ...TENANT_REPAIR,
  offered_capabilities: [...TENANT_REPAIR.offered_capabilities, repairsQualified(READ_TENANT)],
  execution_profile: { ...TENANT_REPAIR.execution_profile, native_tools: [...TENANT_REPAIR.execution_profile.native_tools, repairsQualified(READ_TENANT)] },
};

export const SENDER_TOOLS = [repairsQualified(READ_INBOUND_CONTACT_MESSAGE), repairsQualified("stage_contact_message"), repairsQualified(READ_TENANT)];

/** A test-local on-request definition over the repairs app's read and send: on request every agent send is staged (`SEC-30`). */
export const CONTACT_SENDER: AgentDefinition = {
  ...TENANT_REPAIR,
  name: "contact_sender",
  purpose: "Reply to one tenant's message when a coordinator asks, for the coordinator to confirm.",
  offered_capabilities: [...SENDER_TOOLS],
  authority_modes: ["on_request"],
  execution_profile: { ...TENANT_REPAIR.execution_profile, native_tools: [...SENDER_TOOLS] },
};

export const read = { capability: READ_INBOUND_CONTACT_MESSAGE, input: { contact_id: TENANT.id, message_ref: MESSAGE_REF } };
export const readTenant = { capability: READ_TENANT, input: { contact_id: TENANT.id } };
export const send = (channel: "sms" | "whatsapp", visit_time = "09:00 tomorrow") => ({
  capability: "stage_contact_message",
  input: { contact_id: TENANT.id, kind: N.kind_visit_booked, channel, parameters: { visit_time } },
});

/** The bounds the mandate covers: SMS only, so a WhatsApp send is outside them (`CAP-31`). */
export const BOUNDS = {
  [repairsQualified(READ_INBOUND_CONTACT_MESSAGE)]: {},
  [repairsQualified(READ_TENANT)]: {},
  [repairsQualified("stage_contact_message")]: { channels: ["sms"], kinds: [N.kind_visit_booked] },
};

export interface Composed extends FaultInjectionComposition {
  readonly memory: MemoryContacts;
  readonly provider: ScriptedChannelProvider;
}

/** The repairs app over a kernel's agent authority: one tenant opted in on SMS and WhatsApp, their message recorded, and another tenant. */
export async function composeRepairs(kernel: FaultInjectionKernel): Promise<Composed> {
  const memory = createMemoryContacts();
  const tx = { handle: {} };
  for (const [id, addresses] of [[TENANT.id, { sms: TENANT.sms, whatsapp: TENANT.whatsapp }], [OTHER.id, { sms: OTHER.sms }]] as const) {
    await memory.contacts.create(tx, {
      contact_id: id,
      write: { display_name: "Tenant", locale: "en", time_zone: "Europe/London", do_not_contact: false, addresses },
      relation: { relation: N.relation_manager, subject_sub: COORDINATOR },
    });
    for (const channel of Object.keys(addresses) as ("sms" | "whatsapp")[]) {
      await memory.contacts.recordConsent(tx, {
        contact_id: id,
        channel,
        purpose: "repair_updates",
        state: "opted_in",
        evidence: { source: "signed_tenancy_form", at: kernel.now().toISOString(), recorded_by: COORDINATOR },
      });
    }
  }
  await memory.contacts.recordInbound(tx, {
    provider: "scripted-channel",
    delivery_id: MESSAGE_REF,
    kind: "message",
    provider_message_id: MESSAGE_REF,
    channel: "sms",
    contact_id: TENANT.id,
    body: "no heating",
    received_at: kernel.now(),
  });
  const provider = createScriptedChannelProvider({ secret: SECRET, now: kernel.now });
  const registry = new Registry();
  registry.registerAgentDefinitions([TENANT_REPAIR]);
  let ids = 0;
  defineRepairs({
    registry,
    store: createRepairsStore(),
    contacts: memory.contacts,
    messages: memory.messages,
    channel_provider: provider.name,
    coordinator_sub: COORDINATOR,
    now: kernel.now,
    newId: (prefix) => `${prefix}_${String((ids += 1))}`,
  });
  registry.define({
    name: READ_TENANT,
    title: "Read a tenant",
    summary: "One tenant the caller sees, by id: their display name.",
    required_scope: N.scope_contacts_read,
    audit_action: `contacts.${READ_TENANT}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: N.resource_contact,
    resource_id_path: "contact_id",
    visibility: { resource: N.resource_contact, relation: [N.relation_manager], list: true },
    surfaces: [AGENT_ACT_SURFACE],
    idempotency: "key",
    mandate_policy: { bounds: READ_INBOUND_MANDATE_BOUNDS, evaluate: () => ({ within: true, reserve: { amounts: [], count: 0, exposure_micro: 0 } }), compare: () => "equal" },
    failure_states: [{ code: "not_found", status: 404, when: "no tenant the caller sees carries that id" }],
    input: z.strictObject({ contact_id: z.string().min(1).max(64) }),
    output: z.strictObject({ contact_id: z.string(), display_name: z.string() }),
    handler: async (input, ctx) => {
      const contact = await memory.contacts.find({ handle: ctx.db }, ctx.visible(N.resource_contact), input.contact_id);
      if (contact === undefined) throw new NotFound(N.resource_contact, input.contact_id);
      return { contact_id: contact.contact_id, display_name: contact.display_name };
    },
  });
  const vendor = createScriptedContractorVendor();
  const { ports } = memoryRuntimePorts({ app: N.app, now: kernel.now, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.effects = withContactEffects(
    createContactEffects({ provider, messages: memory.messages, contacts: memory.contacts, kinds: REPAIRS_KINDS, organisation: REPAIRS_ORGANISATION, logger: ports.logger, now: kernel.now }),
    withInboxEffects(
      { stage: async () => undefined, record: async () => undefined, sendOther: (effect) => vendor.send(effect) },
      {
        inbox: kernel.authority.inbox,
        load: ({ target, correlation_id }) =>
          contactsInboxPost({ contacts: memory.contacts, messages: memory.messages }, { app: N.app, target, correlation_id, coordinator_sub: COORDINATOR }),
      },
    ),
  );
  // The records are in memory: the contacts store applies the relation predicate itself (`AUTHZ-10`, `DATA-21`).
  ports.visibilitySession = { begin: async () => undefined };
  const onRequest = {
    requester_sub: COORDINATOR,
    required_roles: [N.role_coordinator],
    requester_scopes: [...TENANT_REPAIR_GRANT],
    grant: TENANT_REPAIR_GRANT,
    tenant: "fixture",
    read,
    write: send("sms"),
    // Another app's call carries no agent task, so it reads the tenant by id, never the founding-bound message (`SEC-21f`).
    cross_app: readTenant,
    // The tenant's message starts every task, so the read is bound to that tenant (`SEC-21f`).
    contact_message: { provider: "scripted-channel", contact_id: TENANT.id, message_ref: MESSAGE_REF },
  };
  return {
    registry,
    ports,
    memory,
    provider,
    // The app's verifier stand-in: what the kernel minted, as its verifier would build it.
    verifier: {
      async verify(token) {
        const minted = kernel.minted(token);
        if (minted === undefined) throw new InvalidToken("The kernel did not mint this token.");
        return buildAuthzContext({
          principal: { sub: minted.sub, type: "agent" },
          acting_for: minted.act_sub === undefined ? { sub: minted.sub, type: "agent" } : { sub: minted.act_sub, type: "user" },
          roles: [],
          scopes: [...minted.scopes],
          claims: "fresh",
          envelope_id: minted.envelope_id,
          token: { jti: minted.access_token, iss: minted.issuer, aud: minted.audience, exp: minted.exp },
        });
      },
    },
    casts: {
      [CONTACT_SENDER.name]: onRequest,
      [TENANT_REPAIR_X.name]: {
        ...onRequest,
        mandated: {
          grantor_sub: COORDINATOR,
          required_roles: [N.role_coordinator],
          covered_scopes: [N.scope_contacts_read, N.scope_contacts_message],
          bounds: BOUNDS,
          wider_bounds: { channels: ["sms", "whatsapp"], kinds: [N.kind_visit_booked] },
          read,
          write: send("sms"),
          cross_app: readTenant,
          // WhatsApp is outside the entry's channels: staged for the grantor, never sent.
          outside: send("whatsapp"),
        },
      },
    },
  };
}

export const repairs: FaultInjectionRuntime = { app: N.app, compose: composeRepairs };

/** Each composition `watchedRepairs` built, in order, so a suite reads what its rows staged and sent; a suite empties it before it runs. */
export const watchedCompositions: Composed[] = [];
/** The repairs runtime, keeping each composition it builds in `watchedCompositions`: one runtime both halves of a split suite pass. */
export const watchedRepairs: FaultInjectionRuntime = { app: N.app, compose: async (kernel) => watchedCompositions[watchedCompositions.push(await composeRepairs(kernel)) - 1]! };

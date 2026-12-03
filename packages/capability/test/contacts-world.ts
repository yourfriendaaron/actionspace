/**
 * The contacts domain wired end to end in memory, for the contacts suites:
 * `defineContacts` on a registry, the memory stores, the scripted channel
 * provider behind `createContactEffects`, the kernel inbox routed by
 * `withInboxEffects`, and the real pipeline, admission and dispatch check.
 * Addresses are obviously fake (`+1555…`, `…@example.test`).
 */
import { z } from "zod";
import {
  Registry,
  createContactEffects,
  createInvoker,
  contactMessageInboxPost,
  defineContactKind,
  defineContacts,
  withContactEffects,
  withInboxEffects,
} from "../src/index.js";
import type {
  AgentAuthorityPorts,
  AuthzContext,
  CapabilityRuntimePorts,
  ContactChannel,
  ContactKind,
  ContactsCapabilities,
  DefineContactsOptions,
  InvocationMeta,
  RegisteredCapability,
} from "../src/index.js";
import { captureLogger, createMemoryContacts, createScriptedChannelProvider } from "../src/testing.js";
import type { CaptureLogger, MemoryContacts, ScriptedChannelProvider } from "../src/testing.js";
import { memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";
import type { MemoryEnvelope, MemoryInbox } from "./agent-dispatch-helpers.js";
import { testContext, testPorts } from "./helpers.js";
import type { Recorder } from "./helpers.js";

export const APP = "crm";
export const START = new Date("2026-11-03T10:00:00.000Z");
export const PERSON = "usr_alice";
export const AGENT = "agt_repairs";
export const ENVELOPE = "env_contacts";
export const KERNEL = "svc_kernel";
export const COORDINATOR = "usr_coordinator";
export const SECRET = "scripted-channel-test-secret";

export const ADDRESSES = {
  sms: "+15550000001",
  whatsapp: "+15550000002",
  voice: "+15550000003",
  email: "tenant@example.test",
} as const;

export const SCOPES = ["contacts.read", "contacts.write", "contacts.consent", "contacts.message"].map((scope) => `${APP}:${scope}`);

/** A booked repair visit: four channels, English and Polish, a label in each, and a WhatsApp template. */
export const visitBooked: ContactKind = defineContactKind({
  name: "repairs.visit_booked",
  channels: ["sms", "whatsapp", "email", "voice"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal", whatsapp: "internal", email: "confidential", voice: "internal" },
  parameter_classes: { access_notes: "confidential" },
  ttl_seconds: 6 * 3600,
  whatsapp_template_id: "visit_booked_v1",
  parameters: z.strictObject({ visit_time: z.string().max(40), access_notes: z.string().max(200).optional() }),
  fallback_locale: "en",
  renderers: {
    en: (p) => ({ text: `A contractor visits at ${p.visit_time}.`, template_params: { visit_time: p.visit_time } }),
    pl: (p) => ({ text: `Fachowiec przyjdzie o ${p.visit_time}.`, template_params: { visit_time: p.visit_time } }),
  },
  disclosure_labels: {
    en: "Sent by an automated assistant for Acme Lettings",
    pl: "Wysłane przez automatycznego asystenta Acme Lettings",
  },
});

/** A reminder with quiet hours and no label of its own, so the core default speaks. */
export const reminder: ContactKind = defineContactKind({
  name: "repairs.visit_reminder",
  channels: ["sms"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal" },
  ttl_seconds: 24 * 3600,
  quiet_hours: { start: "21:00", end: "08:00" },
  parameters: z.strictObject({ visit_time: z.string().max(40) }),
  fallback_locale: "en",
  renderers: { en: (p) => ({ text: `Reminder: your visit is at ${p.visit_time}.` }) },
});

export interface ContactsWorld {
  clock: { now: Date };
  registry: Registry;
  caps: ContactsCapabilities;
  memory: MemoryContacts;
  provider: ScriptedChannelProvider;
  logger: CaptureLogger;
  ports: CapabilityRuntimePorts;
  rec: Recorder;
  envelope: MemoryEnvelope;
  inbox: MemoryInbox;
  person(overrides?: Partial<Parameters<typeof testContext>[0]>): AuthzContext;
  agent(): AuthzContext;
  kernel(): AuthzContext;
  invoke<I extends z.ZodType, O extends z.ZodType>(
    cap: RegisteredCapability<I, O>,
    input: unknown,
    options?: { ctx?: AuthzContext; key?: string; meta?: Partial<InvocationMeta> },
  ): Promise<z.infer<O>>;
  /** As `invoke`, answering the thrown error instead of throwing. */
  attempt<I extends z.ZodType, O extends z.ZodType>(cap: RegisteredCapability<I, O>, input: unknown, options?: { ctx?: AuthzContext; key?: string; meta?: Partial<InvocationMeta> }): Promise<unknown>;
  /** A cloud agent's act on the job surface for its task, which read `contact_ids`. */
  agentMeta(contact_ids: readonly string[]): Partial<InvocationMeta>;
  /** Records a contact with the given addresses, opted in on `consent` channels for `repair_updates`. */
  tenant(args?: { locale?: string; addresses?: Partial<Record<ContactChannel, string>>; consent?: readonly ContactChannel[]; do_not_contact?: boolean }): Promise<string>;
  consent(contact_id: string, channel: ContactChannel, state: "opted_in" | "opted_out", purpose?: string): Promise<unknown>;
  stage(contact_id: string, args?: { channel?: ContactChannel; kind?: string; key?: string; parameters?: Record<string, unknown>; ctx?: AuthzContext; drafted_by_agent?: boolean; meta?: Partial<InvocationMeta> }): Promise<{ contact_message_id: string; status: string }>;
}

let keys = 0;

export function contactsWorld(options: { kinds?: readonly ContactKind[]; envelope_capabilities?: readonly string[]; logger?: CaptureLogger; stage_mandate_policy?: DefineContactsOptions["stage_mandate_policy"] } = {}): ContactsWorld {
  const clock = { now: new Date(START) };
  const now = () => new Date(clock.now);
  const registry = new Registry();
  const memory = createMemoryContacts();
  const provider = createScriptedChannelProvider({ secret: SECRET, now });
  const logger = options.logger ?? captureLogger();
  const kinds = options.kinds ?? [visitBooked, reminder];
  const caps = defineContacts({
    registry,
    app: APP,
    kinds,
    contacts: memory.contacts,
    messages: memory.messages,
    channel_provider: provider.name,
    relations: ["contact_manager"],
    confirmer_role: "crm.user",
    confirm_reattest_by: "2027-06-01",
    coordinator_sub: COORDINATOR,
    organisation: "Acme Lettings",
    ...(options.stage_mandate_policy === undefined ? {} : { stage_mandate_policy: options.stage_mandate_policy }),
    now,
  });
  const envelope = memoryEnvelope({
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    requester_sub: PERSON,
    capabilities: [...(options.envelope_capabilities ?? [`${APP}.stage_contact_message`, `${APP}.read_contact_message_status`, `${APP}.record_consent`])],
    read_set: { resource_types: ["contacts.contact", "contacts.contact_message"], data_classes: ["internal", "confidential"] },
  });
  const inbox = memoryInbox();
  const contactEffects = createContactEffects({
    provider,
    messages: memory.messages,
    contacts: memory.contacts,
    kinds,
    organisation: "Acme Lettings",
    logger,
    now,
  });
  const effects = withContactEffects(
    contactEffects,
    withInboxEffects(
      {
        stage: async () => undefined,
        record: async () => undefined,
        sendOther: async (effect) => {
          throw new Error(`no provider ${effect.provider} in this world`);
        },
      },
      { inbox, load: ({ target, correlation_id }) => contactMessageInboxPost(memory.messages, { app: APP, target, correlation_id }) },
    ),
  );
  const unused = (): never => {
    throw new Error("not used by the contacts suites");
  };
  const authority: AgentAuthorityPorts = {
    envelope,
    ledger: { reserve: unused, settle: unused, release: unused },
    inbox,
    token: { exchange: unused },
  };
  const { ports, rec } = testPorts({ effects, logger, agent_authority: authority, visibilitySession: { begin: async () => undefined } });
  ports.now = now;

  const person = (overrides: Partial<Parameters<typeof testContext>[0]> = {}): AuthzContext =>
    testContext({ principal: { sub: PERSON, type: "user" }, acting_for: { sub: PERSON, type: "user" }, scopes: SCOPES, ...overrides });
  const agent = (): AuthzContext =>
    testContext({ principal: { sub: AGENT, type: "agent" }, acting_for: { sub: PERSON, type: "user" }, scopes: SCOPES, envelope_id: ENVELOPE });
  const kernel = (): AuthzContext =>
    testContext({ principal: { sub: KERNEL, type: "service" }, acting_for: { sub: KERNEL, type: "service" }, scopes: [`${APP}:contacts.message`] });

  const invoker = createInvoker(ports, { registry });
  const invoke: ContactsWorld["invoke"] = (cap, input, opts = {}) => {
    keys += 1;
    return invoker(cap, input, opts.ctx ?? person(), {
      correlation_id: `cor_${String(keys)}`,
      request_id: `req_${String(keys)}`,
      surface: "rest",
      idempotency_key: opts.key ?? `op_${String(keys)}`,
      ...opts.meta,
    });
  };
  const attempt: ContactsWorld["attempt"] = (cap, input, opts) => invoke(cap, input, opts).catch((err: unknown) => err);

  const consent: ContactsWorld["consent"] = (contact_id, channel, state, purpose = "repair_updates") =>
    invoke(caps.recordConsent, { contact_id, channel, purpose, state, evidence: { source: "signed_tenancy_form", at: clock.now.toISOString() } });

  const world: ContactsWorld = {
    clock,
    registry,
    caps,
    memory,
    provider,
    logger,
    ports,
    rec,
    envelope,
    inbox,
    person,
    agent,
    kernel,
    invoke,
    attempt,
    agentMeta: (contact_ids) => ({
      surface: "job",
      agent_task: { task_id: "tsk_repairs", expires_at: new Date(START.getTime() + 24 * 3600_000) },
      lineage: contact_ids.map((id) => ({ resource_type: "contacts.contact", id })),
    }),
    async tenant(args = {}) {
      const addresses = args.addresses ?? ADDRESSES;
      const created = await invoke(caps.recordContact, {
        display_name: "Tenant",
        locale: args.locale ?? "en",
        time_zone: "Europe/London",
        do_not_contact: args.do_not_contact ?? false,
        addresses,
      });
      for (const channel of args.consent ?? (Object.keys(addresses) as ContactChannel[])) await consent(created.contact_id, channel, "opted_in");
      return created.contact_id;
    },
    consent,
    stage(contact_id, args = {}) {
      return invoke(
        caps.stageContactMessage,
        {
          contact_id,
          kind: args.kind ?? visitBooked.name,
          channel: args.channel ?? "sms",
          parameters: args.parameters ?? { visit_time: "14:00" },
          ...(args.drafted_by_agent === undefined ? {} : { drafted_by_agent: args.drafted_by_agent }),
        },
        { ...(args.ctx === undefined ? {} : { ctx: args.ctx }), ...(args.key === undefined ? {} : { key: args.key }), ...(args.meta === undefined ? {} : { meta: args.meta }) },
      );
    },
  };
  return world;
}

/** Every text a send can leak through, joined: log lines, audit rows, the rendered messages and inbox items. */
export function leakSurface(world: ContactsWorld, extra: readonly unknown[] = []): string {
  return JSON.stringify([
    world.logger.lines,
    world.rec.rows,
    world.provider.sends.map((send) => send.request),
    world.inbox.items,
    [...world.memory.state.messages.values()],
    extra.map((value) => (value instanceof Error ? { ...value, message: value.message } : value)),
  ]);
}

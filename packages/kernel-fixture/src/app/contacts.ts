/**
 * The fixture app's contacts domain (`CNT-01` to `CNT-10`, `CONN-20`): the
 * contacts and contact-message stores on its own PostgreSQL schema, one
 * declared kind, the scripted channel provider behind the one dispatch path,
 * `record_inbound_delivery` behind `/webhooks/scripted-channel`, and the
 * contact dispatch drain's job, `deliver_contact_messages`.
 *
 * No cloud agent of the app subscribes to a contact, so every verified
 * message is handled as an unknown sender's: an `unmatched_inbound` row and
 * an inbox item for `contacts.coordinator_sub`, and no reply (`CNT-08`,
 * point 8). Local and test send through the scripted channel provider only
 * (`SEC-20g`); the secret it verifies inbound with arrives from the stack.
 */
import { z } from "zod";
import {
  KernelUnreachable,
  contactsInboxPost,
  createWebhookRoute,
  defineContactKind,
  defineContacts,
  defineDeliverContactMessages,
  defineRecordInboundDelivery,
  withContactEffects,
  withInboxEffects,
} from "@yourfriendaaron/capability";
import type {
  ChannelProvider,
  ContactKind,
  ContactsCapabilities,
  EffectsPort,
  InboxPort,
  Logger,
  RateLimiter,
  RegisteredCapability,
  Registry,
  WebhookAnswer,
  WebhookRequest,
  WebhookRouteConfig,
} from "@yourfriendaaron/capability";
import { createPgContactMessages, createPgContacts, pgHandleOf } from "@yourfriendaaron/runtime-pg";
import type { Queryable } from "@yourfriendaaron/runtime-pg";

/** The organisation the disclosure label names (`CNT-10`). */
export const FIXTURE_ORGANISATION = "Fixture Billing";

/** The relation a contact's rows hold for the people who manage it (`AUTHZ-10`). */
export const CONTACT_MANAGER_RELATION = "contact_manager";

/** The fixture app's one kind: an invoice falling due, by SMS or email, in English with its label. */
export const invoiceDue: ContactKind = defineContactKind({
  name: "billing.invoice_due",
  channels: ["sms", "email"],
  purpose: "billing_updates",
  data_class_ceiling: { sms: "internal", email: "internal" },
  ttl_seconds: 24 * 3600,
  parameters: z.strictObject({ reference: z.string().min(1).max(40) }),
  fallback_locale: "en",
  renderers: { en: (p) => ({ text: `Invoice ${p.reference} falls due this week.` }) },
  disclosure_labels: { en: `Sent by an automated assistant for ${FIXTURE_ORGANISATION}` },
});

export const FIXTURE_CONTACT_KINDS: readonly ContactKind[] = [invoiceDue];

/** What the app's composition hands the contacts domain. */
export interface AppContactsOptions {
  /** The scripted channel provider in local and test (`SEC-20g`); a vendor adapter passing the kit elsewhere. */
  readonly provider: ChannelProvider;
  /** `contacts.coordinator_sub`: who an unmatched inbound and a service's missed delivery reach. */
  readonly coordinator_sub: string;
  /** The kernel's inbox; absent, a post fails closed as unreachable and the drain posts it again. */
  readonly inbox?: InboxPort;
  /** The app's public origin, `https://<host>`: the URL the vendor signs. */
  readonly public_origin: string;
}

export interface AppContacts {
  readonly capabilities: ContactsCapabilities;
  /** The effects port with contact messages routed to the channel provider and inbox posts to the kernel. */
  readonly effects: EffectsPort;
  /** `record_inbound_delivery`, which the route invokes under the app's service principal. */
  readonly record: RegisteredCapability;
  /** `/webhooks/<provider>`'s thin handler over `invokeRecord`, once the registry has its invoker. */
  route(invokeRecord: WebhookRouteConfig["record"]): (request: WebhookRequest) => Promise<WebhookAnswer>;
}

/** No inbox wired: every post is the kernel's to take later, so it fails closed (`CAP-30`). */
const unwiredInbox: InboxPort = {
  post: () => Promise.reject(new KernelUnreachable("inbox")),
};

/** Registers the contacts domain, `record_inbound_delivery` and `deliver_contact_messages` on `registry`. */
export function defineAppContacts(args: {
  registry: Registry;
  app: string;
  client: () => Promise<Queryable>;
  options: AppContactsOptions;
  limiter: RateLimiter;
  logger: Logger;
  now: () => Date;
}): AppContacts {
  const { registry, app, options, logger, now } = args;
  const inbox = options.inbox ?? unwiredInbox;
  const contacts = createPgContacts({ handleOf: pgHandleOf, client: args.client });
  const messages = createPgContactMessages({
    handleOf: pgHandleOf,
    client: args.client,
    provider: options.provider,
    contacts,
    kinds: FIXTURE_CONTACT_KINDS,
    organisation: FIXTURE_ORGANISATION,
    logger,
    now,
  });
  const capabilities = defineContacts({
    registry,
    app,
    kinds: FIXTURE_CONTACT_KINDS,
    contacts,
    messages,
    channel_provider: options.provider.name,
    relations: [CONTACT_MANAGER_RELATION],
    confirmer_role: `${app}.user`,
    confirm_reattest_by: "2027-06-01",
    coordinator_sub: options.coordinator_sub,
    organisation: FIXTURE_ORGANISATION,
    now,
  });
  const record = defineRecordInboundDelivery({
    registry,
    app,
    providers: [options.provider.name],
    kinds: FIXTURE_CONTACT_KINDS,
    contacts,
    messages,
    // No agent task subscribes to a contact of this app.
    triggers: { trigger: async () => "none" },
    coordinator_sub: options.coordinator_sub,
    reattest_by: "2027-06-01",
    logger,
    now,
  });
  const effects = withContactEffects(
    messages.effects,
    withInboxEffects(
      {
        stage: async () => undefined,
        record: async () => undefined,
        sendOther: (effect) => Promise.reject(new Error(`the fixture app sends no ${effect.provider} effect`)),
      },
      { inbox, load: ({ target, correlation_id }) => contactsInboxPost({ contacts, messages }, { app, target, correlation_id, coordinator_sub: options.coordinator_sub }) },
    ),
  );
  defineDeliverContactMessages({
    registry,
    messages,
    drain: messages.drain,
    effects,
    provider: options.provider,
    inbox,
    app,
    coordinator_sub: options.coordinator_sub,
    logger,
    now,
  });
  return {
    capabilities,
    effects,
    record: record as unknown as RegisteredCapability,
    route: (invokeRecord) =>
      createWebhookRoute({ providers: [options.provider], public_origin: options.public_origin, record: invokeRecord, limiter: args.limiter, logger, now }),
  };
}

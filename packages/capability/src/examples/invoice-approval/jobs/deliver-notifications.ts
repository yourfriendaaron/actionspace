/**
 * The scheduled notification drain (`NTF-08`, `ARCH-21`, `ARCH-23`): the
 * host calls the `deliver_notifications` job once a period, under the app's
 * service principal, and each run delivers the notices `submit_invoice`
 * staged. Its period and jitter are `NOTIFICATION_DRAIN`'s; the approval
 * window that depends on them is `APPROVAL_WINDOW` in `../notifications.ts`.
 *
 * The composition root binds the drain's parts. The example and its tests
 * bind the capture provider and the seeded kernel lookup (`NTF-11`), so no
 * real address is reached; an app over PostgreSQL binds
 * `createPgNotificationDrainStore` of `@yourfriendaaron/runtime-pg` on the
 * drain role's connection, its provider's service integration (`CONN-12`)
 * and the kernel's address lookup (`IDN-12`).
 */
import { z } from "zod";
import { NOTIFICATION_DRAIN, createNotificationDrain, resourceTypes } from "../../../index.js";
import type {
  AddressLookup,
  Logger,
  MessageProvider,
  NotificationDrainSettings,
  NotificationDrainStore,
  RegisteredCapability,
  Registry,
} from "../../../index.js";
import { INVOICE_NOTIFICATION_KINDS } from "../notifications.js";

/** The scope the app's service principal holds for the drain. */
export const DELIVER_SCOPE = "notifications:notification.deliver";

export interface DeliverNotificationsDeps {
  store: NotificationDrainStore;
  provider: MessageProvider;
  addresses: AddressLookup;
  /** The app's configured origin, the base of every link (`NTF-05`). */
  origin: string;
  logger: Logger;
  now: () => Date;
  /** Tests may shorten them (`NTF-11`). */
  settings?: Partial<NotificationDrainSettings>;
}

const Output = z.object({
  sent: z.number().int().nonnegative(),
  oldest_owed_seconds: z.number().nonnegative(),
});

/**
 * Registers `deliver_notifications`, the capability the drain job invokes.
 * The run's counts land on its one audit row through `ctx.auditExtra`
 * (`CONN-07`); no address or body reaches a row or a line (`NTF-10`).
 */
export function defineDeliverNotifications(
  registry: Registry,
  deps: DeliverNotificationsDeps,
): RegisteredCapability<z.ZodObject<Record<string, never>>, typeof Output> {
  const drain = createNotificationDrain({ ...deps, kinds: INVOICE_NOTIFICATION_KINDS });
  return registry.define({
    name: NOTIFICATION_DRAIN.job,
    title: "Deliver notifications",
    summary: "Deliver the staged notifications that are due.",
    required_scope: DELIVER_SCOPE,
    side_effects: ["write", "external"],
    audit_action: "notifications.deliver_notifications",
    data_class: "internal",
    resource_type: resourceTypes("notifications", "notification").notification,
    surfaces: ["job"],
    failure_states: [],
    input: z.strictObject({}),
    output: Output,
    handler: async (_input, ctx) => {
      const report = await drain({
        correlation_id: ctx.correlation_id,
        auditExtra: (key, value) => {
          ctx.auditExtra(key, value);
        },
      });
      return { sent: report.sent, oldest_owed_seconds: report.oldest_owed_seconds };
    },
  });
}

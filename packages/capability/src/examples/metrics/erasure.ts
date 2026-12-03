/**
 * The metric domain's declared erasure path (`DATA-20`): `erase_metric_subject`
 * hard-deletes a person's every metric subscription, ended ones included, every
 * notification staged for them, sent or not, and their notification
 * preferences, in one unit, so all go or none does. With no subscription row
 * left, the evaluation job exchanges for no one and stages nothing (`NTF-09`).
 *
 * The caller holds the erasure scope beside the visibility bypass
 * (`AUTHZ-13`): the subscriptions' row-level security binds each subscriber to
 * their own rows, so no lesser caller may remove another person's. Off `mcp`
 * (`CAP-15`(b)): a hard delete keeps nothing to restore from.
 */
import { z } from "zod";
import { Forbidden, METRIC_SUBSCRIPTION_RESOURCE_TYPE } from "../../index.js";
import type { RegisteredCapability, Registry, UnitHandle } from "../../index.js";
import { METRIC_SUBJECT_ERASE_SCOPE } from "./capability.js";

/** The audit row's entry counting the erased subject's subscriptions. */
export const SUBSCRIPTIONS_ERASED_KEY = "metric.subscriptions_erased";
/** The audit row's entry counting the erased subject's staged notifications. */
export const NOTIFICATIONS_ERASED_KEY = "metric.notifications_erased";
/** The audit row's entry counting the erased subject's notification preferences. */
export const PREFERENCES_ERASED_KEY = "metric.notification_preferences_erased";

/**
 * The erasure's two deletes, on the capability's own unit: the composition
 * root binds `eraseMetricSubscriptionSubject` and `eraseNotificationSubject`
 * of `@yourfriendaaron/runtime-pg`; this module names neither, so the registry
 * builds under any binding.
 */
export interface MetricSubjectErasurePorts {
  /** Hard-deletes every subscription `sub` holds, ended ones included; returns the rows removed. */
  readonly subscriptions: (tx: UnitHandle, sub: string) => Promise<number>;
  /** Hard-deletes every notification addressed to `sub` and every preference `sub` set; returns both counts. */
  readonly notifications: (
    tx: UnitHandle,
    sub: string,
  ) => Promise<{ readonly notifications: number; readonly preferences: number }>;
}

const EraseInput = z.strictObject({
  /** The person erased from the metric domain. */
  sub: z.string().min(1).max(128),
});
const EraseOutput = z.object({
  erased: z.object({
    subscriptions: z.number().int().min(0),
    notifications: z.number().int().min(0),
    preferences: z.number().int().min(0),
  }),
});

export function defineMetricSubjectErasure(registry: Registry, ports: MetricSubjectErasurePorts): RegisteredCapability {
  const eraseMetricSubject = registry.define({
    name: "erase_metric_subject",
    title: "Erase a person from the metric domain",
    summary:
      "Erase a person for good from the metric domain: every subscription they hold and every notification staged for them, " +
      "sent or not, and their notification preferences. Nothing is evaluated or sent for them again.",
    required_scope: METRIC_SUBJECT_ERASE_SCOPE,
    visibility: { owner: "subscriber_sub", list: true },
    side_effects: ["write", "destructive"],
    data_class: "confidential",
    resource_type: METRIC_SUBSCRIPTION_RESOURCE_TYPE,
    resource_id_path: "sub",
    concurrency: { none: true, reason: "an erasure removes the rows whatever version they hold" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/metric-subscriptions/erasure", success: 200 },
    failure_states: [{ code: "forbidden", status: 403, when: "the caller does not hold the visibility bypass" }],
    input: EraseInput,
    output: EraseOutput,
    handler: async (input, ctx) => {
      // The subscriptions' owner policy (`DATA-21`) binds each subscriber to their own rows, so only
      // the bypass an erasure path holds may remove another person's (`AUTHZ-13`).
      if (ctx.visible(METRIC_SUBSCRIPTION_RESOURCE_TYPE)?.bypass !== true) {
        throw new Forbidden("missing_scope", "Only an erasure path holding the visibility bypass removes a person's rows.");
      }
      const tx = { handle: ctx.db };
      const subscriptions = await ports.subscriptions(tx, input.sub);
      const notifications = await ports.notifications(tx, input.sub);
      ctx.auditExtra(SUBSCRIPTIONS_ERASED_KEY, subscriptions);
      ctx.auditExtra(NOTIFICATIONS_ERASED_KEY, notifications.notifications);
      ctx.auditExtra(PREFERENCES_ERASED_KEY, notifications.preferences);
      return { erased: { subscriptions, notifications: notifications.notifications, preferences: notifications.preferences } };
    },
  });
  return eraseMetricSubject as unknown as RegisteredCapability;
}

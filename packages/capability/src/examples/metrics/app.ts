/**
 * The example's registry: the overdue-invoices and attached-files metrics,
 * the billing overview dashboard over both, the five metric subscription
 * capabilities over the overdue count, the evaluation job's due read, the
 * notification drain and a person's erasure path, over the ports its
 * composition root binds. `@yourfriendaaron/runtime-pg` gives every binding
 * (`queryMetric` over `overdueQuery` and `attachedFilesQuery`,
 * `createPgMetricSubscriptions`, `createPgNotificationStaging`,
 * `readDueMetricSubscriptions`, `createPgNotificationDrainStore`,
 * `eraseMetricSubscriptionSubject`, `eraseNotificationSubject`); this module
 * names none, so the registry builds under any binding, a stub of the unit
 * tests included.
 */
import { Registry, defineDashboards, defineDueMetricSubscriptions, defineMetricSubscriptions } from "../../index.js";
import type {
  Dashboard,
  DescribeDashboard,
  MetricSubscriptionCapabilities,
  MetricSubscriptionStore,
  NotificationStagingPort,
  ReadDueMetricSubscriptions,
  RegisteredCapability,
} from "../../index.js";
import { APP } from "../invoice-approval/capability.js";
import { METRIC_SUBSCRIPTION_SCOPE, defineAttachedFilesCapability, defineMetricsCapabilities } from "./capability.js";
import type { AttachedFilesCapabilities, CountAttachedFiles, CountOverdue, MetricsCapabilities } from "./capability.js";
import { defineMetricSubjectErasure } from "./erasure.js";
import type { MetricSubjectErasurePorts } from "./erasure.js";
import { defineDeliverMetricNotifications } from "./jobs.js";
import type { DeliverMetricNotificationsDeps } from "./jobs.js";

export interface MetricsPorts {
  count: CountOverdue;
  /** The attached-files count (`queryMetric` over `attachedFilesQuery`). */
  countAttachedFiles: CountAttachedFiles;
  /** The subscriptions table (`createPgMetricSubscriptions`). */
  subscriptions: MetricSubscriptionStore;
  /** The notifications table, staged on the capability's own unit (`NTF-03`). */
  staging: NotificationStagingPort;
  /** The evaluation job's due read (`readDueMetricSubscriptions`). */
  due: ReadDueMetricSubscriptions;
  /** The drain's parts: the capture provider and a seeded lookup locally (`NTF-11`). */
  notifications: DeliverMetricNotificationsDeps;
  /** The erasure path's two deletes, on the erasure capability's unit (`DATA-20`). */
  erasure: MetricSubjectErasurePorts;
  /** The clock the subscriptions and the dashboard's presets read; tests move it. */
  now?: () => Date;
}

export interface MetricsApp {
  registry: Registry;
  capabilities: MetricsCapabilities &
    AttachedFilesCapabilities &
    MetricSubscriptionCapabilities & {
      describeDashboard: DescribeDashboard;
      listDue: RegisteredCapability;
      deliverNotifications: RegisteredCapability;
      eraseMetricSubject: RegisteredCapability;
    };
}

/**
 * The billing overview: overdue invoices as a tile, a chart and a table by
 * region, and attached files as a tile and a chart, all this quarter. A
 * reader without `billing:file.read` is shown the three overdue panels.
 */
export function billingOverview(metrics: MetricsCapabilities & AttachedFilesCapabilities): Dashboard {
  const overdue = metrics.countOverdueInvoices as unknown as RegisteredCapability;
  const files = metrics.countAttachedFiles as unknown as RegisteredCapability;
  return {
    name: "billing_overview",
    title: "Billing overview",
    summary: "Overdue invoices this quarter, by region, and the files attached to invoices.",
    panels: [
      { metric: overdue, view: "tile", period: "this_quarter", grain: "quarter" },
      { metric: overdue, view: "chart", period: "this_quarter", grain: "week", dimension: "region" },
      { metric: overdue, view: "table", period: "this_quarter", grain: "month", dimension: "region" },
      { metric: files, view: "tile", period: "this_quarter", grain: "quarter" },
      { metric: files, view: "chart", period: "this_quarter", grain: "week" },
    ],
  };
}

export function createMetricsApp(ports: MetricsPorts): MetricsApp {
  const registry = new Registry();
  const now = ports.now === undefined ? {} : { now: ports.now };
  const metrics = {
    ...defineMetricsCapabilities(registry, ports.count),
    ...defineAttachedFilesCapability(registry, ports.countAttachedFiles),
  };
  const describeDashboard = defineDashboards(registry, [billingOverview(metrics)], { app: APP, ...now })!;
  const subscriptions = defineMetricSubscriptions({
    registry,
    app: "billing",
    scope: METRIC_SUBSCRIPTION_SCOPE,
    metrics: [metrics.countOverdueInvoices as unknown as RegisteredCapability],
    store: ports.subscriptions,
    staging: ports.staging,
    ...now,
  });
  const listDue = defineDueMetricSubscriptions({ registry, scope: METRIC_SUBSCRIPTION_SCOPE, read: ports.due, ...now });
  const deliverNotifications = defineDeliverMetricNotifications(registry, ports.notifications);
  const eraseMetricSubject = defineMetricSubjectErasure(registry, ports.erasure);
  registry.assertReferencesResolve();
  return {
    registry,
    capabilities: {
      ...metrics,
      ...subscriptions,
      describeDashboard,
      listDue: listDue as unknown as RegisteredCapability,
      deliverNotifications: deliverNotifications as unknown as RegisteredCapability,
      eraseMetricSubject,
    },
  };
}

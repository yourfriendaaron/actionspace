// SECURITY: sends email to people through a service integration; a wrong send or a leaked address reaches outside the platform, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's own notification drain (`NTF-08`, `ARCH-22`): the tick's
 * `drain_kernel_notifications` step, which delivers what the kernel stages in
 * `kernel.notifications` (a lapsed act's handoff, a mandate's overdue review
 * and daily digest, an access change's opt-in welcome and alert) through
 * the `message_provider` setting and the kernel's own address lookup, then
 * prunes rows 30 days past their outcome
 * (`NTF-09`). It is `@yourfriendaaron/capability`'s `createNotificationDrain`
 * over runtime-pg's drain store on the kernel schema, so every row ends in
 * one of the `NTF-08` outcomes under the same limits, backoff and horizon an
 * app's drain keeps.
 *
 * With no `message_provider` the step sends nothing and claims nothing: the
 * rows stay owed, the step logs `kernel_notification_drain_tick` as skipped,
 * and `notification_drain_finished` still reports the oldest owed row's age
 * and the backlogs, so the drain-lag alert fires while nothing is sent
 * (`OBS-11`). A run that claimed or settled a row writes one audit row
 * with its counts under the tokenless notifications operator, as the inbox
 * lapse and the mandate expiry do (`NTF-10`, `CONN-07`). Each run's lines and
 * its row carry identifiers and counts alone (`OBS-09`, `AUD-09`).
 */

import { createNotificationDrain } from "@yourfriendaaron/capability";
import type {
  AddressLookup,
  AuditEnvelope,
  JobStep,
  Logger,
  MessageProvider,
  NotificationDrainReport,
  NotificationDrainSettings,
  NotificationDrainStore,
  NotificationKind,
} from "@yourfriendaaron/capability";
import { ACCESS_GRANTED, ROLE_CHANGED } from "./access-notifications.js";
import { HANDOFF_RECEIVED } from "./inbox.js";
import { MANDATE_DIGEST, MANDATE_REVIEW_OVERDUE } from "./mandates.js";
import { prefixedId } from "../id/ulid.js";
import { newRequestId } from "../ids.js";

/** The tick step's name (ask list), and the one drain's job name on its lines. */
export const KERNEL_NOTIFICATION_STEP = "drain_kernel_notifications";

/**
 * The kernel's names for the drain's audit row: the tokenless identity it is
 * written under (`AUD-06` 6d), as the inbox lapse and mandate expiry are, and
 * its action.
 */
export const KERNEL_NOTIFICATION_NAMES = {
  operator: "operator:notifications",
  audit_action: "kernel.drain_kernel_notifications",
} as const;

/** Every kind the kernel stages; a row of any other kind is quarantined. */
export const KERNEL_NOTIFICATION_KINDS: readonly NotificationKind[] = Object.freeze([
  HANDOFF_RECEIVED,
  MANDATE_REVIEW_OVERDUE,
  MANDATE_DIGEST,
  ACCESS_GRANTED,
  ROLE_CHANGED,
]);

/** What one tick's step came to, on the tick's `RotationReport`. */
export type KernelNotificationDrainTick =
  | (NotificationDrainReport & { skipped: false; pruned: number })
  | {
      skipped: true;
      reason: "no_message_provider";
      pruned: number;
      oldest_owed_seconds: number;
      quarantine_backlog: number;
      undeliverable_backlog: number;
    };

export interface KernelNotificationDrainDeps {
  /** The drain role's view of `kernel.notifications`. */
  store: NotificationDrainStore;
  /** The `message_provider` setting; absent, the step is skipped. */
  provider: MessageProvider | undefined;
  addresses: AddressLookup;
  /** The kernel's origin, the base of every link (`NTF-05`). */
  origin: string;
  logger: Logger;
  now: () => Date;
  /** `NTF-09`: removes rows 30 days past their outcome; returns rows removed. */
  prune: () => Promise<number>;
  /**
   * `NTF-10`, `CONN-07`: writes the run's one audit row through the kernel's
   * door, in its own transaction, for a run that claimed or settled a row.
   */
  audit: (envelope: AuditEnvelope) => Promise<void>;
  /** The deployment unit and build the audit row names (`AUD-06`). */
  app: string;
  build_stamp: string;
  /** Tests may shorten them (`NTF-11`); production keeps `NOTIFICATION_DRAIN`. */
  settings?: Partial<NotificationDrainSettings>;
}

/**
 * The run's audit row (`NTF-10`, `CONN-07`, `CONN-16`): the tokenless
 * notifications operator, the run's correlation id, and the count of each
 * outcome. No recipient, address, subject or body (`OBS-09`, `AUD-09`).
 */
function drainEnvelope(
  deps: Pick<KernelNotificationDrainDeps, "app" | "build_stamp">,
  at: Date,
  correlation_id: string,
  counts: Readonly<Record<string, number>>,
  failure: string | undefined,
): AuditEnvelope {
  return {
    id: prefixedId("aud", at.getTime()),
    ts: at.toISOString(),
    app: deps.app,
    build_stamp: deps.build_stamp,
    action: KERNEL_NOTIFICATION_NAMES.audit_action,
    result: failure === undefined ? "success" : "error",
    ...(failure === undefined ? {} : { error_code: "notification_drain_failed" }),
    surface: "job",
    principal: { sub: KERNEL_NOTIFICATION_NAMES.operator, type: "service", jti: null },
    acting_for: { sub: KERNEL_NOTIFICATION_NAMES.operator, type: "service" },
    resource: { type: "kernel.notifications" },
    request: { id: newRequestId(), correlation_id },
    extra: Object.fromEntries(Object.entries(counts).map(([key, value]) => [`kernel.${key}`, value])),
  };
}

/** A skipped run claimed nothing (`NTF-10` names the counts). */
const ZERO_COUNTS = Object.freeze({
  sent: 0,
  indeterminate: 0,
  quarantined: 0,
  suppressed: 0,
  undeliverable: 0,
  expired: 0,
  failed: 0,
  deferred: 0,
  retried: 0,
  released: 0,
  held: 0,
});

/** One run of the step. A store or lookup failure rejects, by name alone, and fails the step. */
export async function drainKernelNotifications(
  deps: KernelNotificationDrainDeps,
  run: { correlation_id: string },
): Promise<KernelNotificationDrainTick> {
  let tick: KernelNotificationDrainTick;
  if (deps.provider === undefined) {
    const backlog = await deps.store.backlog();
    const oldest =
      backlog.oldest_owed_staged_at === null ? 0 : Math.max(0, (deps.now().getTime() - backlog.oldest_owed_staged_at.getTime()) / 1000);
    const pruned = await deps.prune();
    tick = {
      skipped: true,
      reason: "no_message_provider",
      pruned,
      oldest_owed_seconds: oldest,
      quarantine_backlog: backlog.quarantined,
      undeliverable_backlog: backlog.undeliverable,
    };
    // The drain-lag and backlog alerts key on this line (`NTF-10`, `OBS-11`): nothing was claimed, so every count is 0.
    deps.logger.internal("notification_drain_finished", {
      correlation_id: run.correlation_id,
      ...ZERO_COUNTS,
      oldest_owed_seconds: Math.round(oldest),
      quarantine_backlog: backlog.quarantined,
      undeliverable_backlog: backlog.undeliverable,
    });
  } else {
    const drain = createNotificationDrain({
      store: deps.store,
      provider: deps.provider,
      addresses: deps.addresses,
      kinds: KERNEL_NOTIFICATION_KINDS,
      origin: deps.origin,
      logger: deps.logger,
      now: deps.now,
      ...(deps.settings === undefined ? {} : { settings: deps.settings }),
    });
    // The drain hands each count to `auditExtra` on success and on failure alike.
    const counts: Record<string, number> = {};
    let failure: string | undefined;
    let report: NotificationDrainReport | undefined;
    let drainError: unknown;
    try {
      report = await drain({
        correlation_id: run.correlation_id,
        audit_domain: "kernel",
        auditExtra: (key, value) => {
          counts[key.slice("kernel.".length)] = value;
        },
      });
    } catch (err) {
      failure = err instanceof Error ? err.name : "unknown";
      drainError = err;
    }
    // `NTF-10`: the drain audits once per run, a run that failed after claiming included, its counts zero-padded.
    let auditError: unknown;
    if (failure !== undefined || Object.values(counts).some((value) => value > 0)) {
      try {
        await deps.audit(drainEnvelope(deps, deps.now(), run.correlation_id, { ...ZERO_COUNTS, ...counts }, failure));
      } catch (err) {
        auditError = err;
      }
    }
    if (auditError !== undefined) {
      deps.logger.internal("kernel_notification_audit_failed", { correlation_id: run.correlation_id, error_name: auditError instanceof Error ? auditError.name : "unknown" });
    }
    // The drain's own failure is the step's cause; a failed audit write fails a drain that succeeded (`ERR-11`).
    if (failure !== undefined || report === undefined) throw drainError;
    if (auditError !== undefined) throw auditError;
    tick = { ...report, skipped: false, pruned: await deps.prune() };
  }
  const { skipped, ...counts } = tick;
  deps.logger.internal("kernel_notification_drain_tick", {
    correlation_id: run.correlation_id,
    skipped,
    ...counts,
    oldest_owed_seconds: Math.round(tick.oldest_owed_seconds),
  });
  return tick;
}

/** The step's counts for `job_step_finished`: numbers alone. */
function tickCounts(tick: KernelNotificationDrainTick): Record<string, number> {
  const counts: Record<string, number> = { skipped: tick.skipped ? 1 : 0 };
  for (const [key, value] of Object.entries(tick)) if (typeof value === "number") counts[key] = Math.round(value);
  return counts;
}

/** The tick's `drain_kernel_notifications` step: one run under a fresh correlation id, its outcome reported. */
export function kernelNotificationStep(deps: KernelNotificationDrainDeps, newCorrelationId: () => string): JobStep {
  return {
    name: KERNEL_NOTIFICATION_STEP,
    run: async (report) => {
      const drained = await drainKernelNotifications(deps, { correlation_id: newCorrelationId() });
      report(drained);
      return tickCounts(drained);
    },
  };
}

/**
 * The tick's report from its steps' outcomes: the rotation step's, with the
 * notification step's on it. `runSteps` resolves only when every step did,
 * so both reported.
 */
export function kernelTickReport<R extends object>(results: Record<string, unknown>): R & { kernel_notifications?: KernelNotificationDrainTick } {
  const rotation = results["signing_key_rotation"] as R;
  const notifications = results[KERNEL_NOTIFICATION_STEP] as KernelNotificationDrainTick | undefined;
  return notifications === undefined ? rotation : { ...rotation, kernel_notifications: notifications };
}

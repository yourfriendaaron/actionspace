/**
 * The example's one notification kind (`NTF-02`) and the held window it
 * serves (`ARCH-22a`, `ARCH-22d`). `submit_invoice` stages the kind for the
 * approver the submitter named; the scheduled drain
 * (`jobs/deliver-notifications.ts`) delivers it.
 *
 * The approval window is how long a submitted invoice's notice may wait to
 * reach its approver. The drain closes it: past it the notice is `expired`,
 * never sent late, and the invoice's page says the approver was not told.
 * It names the kind that tells the approver, and covers the drain's period,
 * its jitter, one missed run and the approver's stated reaction time; the
 * example's test holds that relation.
 */
import { z } from "zod";
import { NOTIFICATION_DRAIN, defineNotificationKind } from "../../index.js";
import type { NotificationKind } from "../../index.js";

const DAY_SECONDS = 24 * 60 * 60;

/** `ARCH-22a`. The approval window and what it depends on. */
export const APPROVAL_WINDOW = Object.freeze({
  /** The notification kind that tells the approver. */
  notifies: "billing.invoice_awaits_approval",
  /** How long the notice may wait to reach the approver: the kind's time to live. */
  window_seconds: 7 * DAY_SECONDS,
  /** The approver's stated reaction time once told: two working days. */
  reaction_seconds: 2 * DAY_SECONDS,
  /** The scheduler the window depends on: the notification drain's period and jitter. */
  drain_period_seconds: NOTIFICATION_DRAIN.period_seconds,
  drain_jitter_seconds: NOTIFICATION_DRAIN.jitter_seconds,
});

/** The window's timing, as `approvalWindowHolds` reads it. */
export interface ApprovalWindowTiming {
  window_seconds: number;
  reaction_seconds: number;
  drain_period_seconds: number;
  drain_jitter_seconds: number;
}

/**
 * The longest a staged notice can wait for a drain run: one period to the
 * next run, late by the jitter, and one missed run.
 */
export function approvalNoticeLagSeconds(timing: ApprovalWindowTiming = APPROVAL_WINDOW): number {
  return 2 * timing.drain_period_seconds + timing.drain_jitter_seconds;
}

/** `ARCH-22a`. The window covers the drain's lag and the approver's reaction time. */
export function approvalWindowHolds(timing: ApprovalWindowTiming = APPROVAL_WINDOW): boolean {
  return timing.window_seconds >= approvalNoticeLagSeconds(timing) + timing.reaction_seconds;
}

/** The most of a submitter's name the notice carries; the user record sets no bound of its own. */
export const SUBMITTER_NAME_MAX = 200;

const NoticeParameters = z.strictObject({
  /** The submitter's name from the app's user record: a label, never an id (`DSN-07`). */
  submitter_name: z.string().min(1).max(SUBMITTER_NAME_MAX),
});

/** `NTF-02`. Tells the approver a submitter named that an invoice waits for them. */
export const invoiceAwaitsApproval: NotificationKind<typeof NoticeParameters> = defineNotificationKind({
  name: APPROVAL_WINDOW.notifies,
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: APPROVAL_WINDOW.window_seconds,
  parameters: NoticeParameters,
  // `NTF-05`: the invoice's own page; opening it signs in through the kernel.
  link_path: (invoice_id) => `/invoices/${invoice_id}`,
  render: (p) => ({
    subject: `An invoice from ${p.submitter_name} waits for your approval`,
    text: `You were named to approve an invoice from ${p.submitter_name}. Open it to read it and approve it.`,
  }),
});

/** Every kind the app declares, which the drain renders. */
export const INVOICE_NOTIFICATION_KINDS: readonly NotificationKind[] = Object.freeze([invoiceAwaitsApproval]);

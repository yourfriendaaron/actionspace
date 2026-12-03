/**
 * The kernel's own notification drain, the tick's `drain_kernel_notifications`
 * step (`NTF-08`, `NTF-11`, `OBS-10`), over the memory drain store and the
 * capture provider:
 *
 * - a lapsed staged act's handoff notification is sent once, on the next
 *   tick, to the address the kernel holds for its recipient, with the link to
 *   the handoff item, and the step's outcome rides on the tick's
 *   `RotationReport` and its `kernel_notification_drain_tick` line;
 * - every other row ends in an `NTF-08` outcome: undeliverable with no
 *   address, suppressed for an opted-out optional kind, expired past its time
 *   to live, quarantined on a content refusal, indeterminate on an unobserved
 *   send, and failed at the retry horizon;
 * - with no `message_provider` the step claims nothing, logs itself skipped,
 *   and `notification_drain_finished` still carries the oldest owed row's age,
 *   the event the drain-lag alert keys on;
 * - a run that claimed or settled a row writes one audit row with its
 *   counts under the tokenless notifications operator, and so does a run
 *   that failed, zero counts included; only a run that touched nothing
 *   and succeeded writes none, and a failed audit write never masks the
 *   drain's own error;
 * - no line or row carries an address, subject or body.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOTIFICATION_DRAIN, runSteps } from "@yourfriendaaron/capability";
import type { AuditEnvelope, HandoffRecord, NotificationKind } from "@yourfriendaaron/capability";
import {
  captureLogger,
  createCaptureMessageProvider,
  createMemoryNotificationDrainStore,
  createTestAddressLookup,
} from "@yourfriendaaron/capability/testing";
import type { CaptureLogger, MemoryNotificationDrainStore } from "@yourfriendaaron/capability/testing";
import { ACCESS_GRANTED, ROLE_CHANGED } from "../src/domain/access-notifications.js";
import { HANDOFF_RECEIVED, INBOX_NAMES, INBOX_TIMING, runInboxDrain } from "../src/domain/inbox.js";
import type { CloudAgentDirectory, InboxTransaction } from "../src/domain/inbox.js";
import {
  KERNEL_NOTIFICATION_KINDS,
  KERNEL_NOTIFICATION_NAMES,
  KERNEL_NOTIFICATION_STEP,
  drainKernelNotifications,
  kernelNotificationStep,
  kernelTickReport,
} from "../src/domain/kernel-notifications.js";
import type { KernelNotificationDrainDeps } from "../src/domain/kernel-notifications.js";
import type { RotationReport } from "../src/db/identity/keys.js";
import { MANDATE_DIGEST, MANDATE_REVIEW_OVERDUE } from "../src/domain/mandates.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { fitOwnRow, validateEnvelope } from "../src/domain/audit.js";
import { memoryKernelInbox } from "./agent-fixture.js";
import { NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const REQUESTER = "usr_01K9REQVESTER00000000000";
const NO_ADDRESS = "usr_01K9N0ADDRESS00000000000";
const AGENT = "agt_01K9WATCHER000000000000";
const ORIGIN = "https://kernel.example.test";
/** The canary: an address no log line may carry (`OBS-10`). */
const ADDRESS = "requester.canary@example.test";
const HANDOFF: HandoffRecord = {
  ask: "Publish the weekly note.",
  collected: "The draft.",
  found: "Nothing blocking.",
  why_stopped: "The approver did not confirm in time.",
  recommended_step: "Confirm the publish.",
};

let logger: CaptureLogger;
let audits: AuditEnvelope[];
let clock: { now: Date };

beforeEach(() => {
  configureFixtureIdentity();
  logger = captureLogger({ events: KERNEL_LOG_EVENTS });
  audits = [];
  clock = { now: new Date("2026-11-03T09:00:00.000Z") };
});
afterEach(() => resetKernelIdentity());

function deps(store: MemoryNotificationDrainStore, overrides: Partial<KernelNotificationDrainDeps> = {}): KernelNotificationDrainDeps {
  return {
    store,
    provider: createCaptureMessageProvider(),
    addresses: createTestAddressLookup({ [REQUESTER]: ADDRESS }),
    origin: ORIGIN,
    logger,
    now: () => clock.now,
    prune: async () => 0,
    // Through the kernel's door's own validation (`AUD-13`), as the runtime appends it.
    audit: async (envelope) => {
      validateEnvelope(await fitOwnRow(envelope));
      audits.push(envelope);
    },
    app: "kernel",
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    ...overrides,
  };
}

function stage(store: MemoryNotificationDrainStore, kind: NotificationKind, recipient: string, key: string, parameters: unknown): string {
  return store.stage({ kind, recipient_sub: recipient, record_id: `ibx_${key}`, parameters, idempotency_key: key, staged_at: clock.now });
}

/**
 * The inbox drain lapsing one open staged act, its notification staged into
 * `store` as `kernel.notifications` takes it on the same unit.
 */
async function lapseOne(store: MemoryNotificationDrainStore): Promise<string> {
  const inbox = memoryKernelInbox([REQUESTER]);
  const { row } = await inbox.insert({
    id: "ibx_01K9STAGED0000000000000",
    kind: "staged_act",
    app: "notes",
    refId: "note_1",
    payloadHash: "a".repeat(64),
    rendered: "Publish the weekly note.",
    recipientSub: "usr_01K9APPROVER0000000000",
    deadline: clock.now,
    handoff: HANDOFF,
    agentSub: AGENT,
    requesterSub: REQUESTER,
    capability: "publish_note",
    confirmerRole: "notes.approver",
    fourEyes: true,
    onConfirm: "settle_publish",
    postedAt: new Date(clock.now.getTime() - INBOX_TIMING.challenge_seconds * 1000),
    lapsesAt: clock.now,
    lapsedFrom: undefined,
    correlationId: "cor_staged_01",
  });
  const kinds = new Map(KERNEL_NOTIFICATION_KINDS.map((kind) => [kind.name, kind]));
  Object.assign(inbox, {
    dueToLapse: async () => [row],
    voidChallenges: async () => undefined,
    stageNotification: async (n: Parameters<typeof inbox.stageNotification>[0]) => {
      store.stage({
        kind: kinds.get(n.kind)!,
        recipient_sub: n.recipientSub,
        record_id: n.recordId,
        parameters: n.parameters,
        idempotency_key: n.idempotencyKey,
        staged_at: n.stagedAt,
        correlation_id: n.correlationId,
      });
    },
  });
  const transaction: InboxTransaction = (work) => work({ store: inbox, audit: async () => undefined });
  const directory: CloudAgentDirectory = { isCloudAgent: async () => false, sponsorOf: async () => undefined, requestedBy: async () => true };
  const report = await runInboxDrain(
    { transaction, directory, delivery: { deliver: async () => undefined }, logger, app: "kernel", build_stamp: "test" },
    clock.now,
  );
  expect(report.lapsed).toBe(1);
  const handoff = [...inbox.items.values()].find((item) => item.kind === "handoff");
  return handoff!.id;
}

/** One tick of the step, as `runtime.tick` runs it: through `runSteps`, its outcome on the `RotationReport`. */
async function tick(drainDeps: KernelNotificationDrainDeps) {
  const { results } = await runSteps(
    "kernel_tick",
    [
      {
        name: "signing_key_rotation",
        run: async (report) => {
          report({ rotated: false, reason: "interval_not_elapsed", retiredKeyIds: [] });
          return {};
        },
      },
      kernelNotificationStep(drainDeps, () => "cor_tick_01"),
    ],
    { logger, newRunId: () => "run_01", now: () => clock.now },
  );
  return kernelTickReport<RotationReport>(results);
}

function expectNoAddressLogged(): void {
  for (const row of audits) expect(JSON.stringify(row)).not.toContain(ADDRESS);
  for (const row of audits) expect(JSON.stringify(row)).not.toContain(REQUESTER);
  for (const line of logger.lines) expect(JSON.stringify(line)).not.toContain(ADDRESS);
  for (const line of logger.lines) expect(JSON.stringify(line)).not.toMatch(/was handed to you|waited for confirmation/);
}

describe("drain_kernel_notifications", () => {
  it("audits once per run that claimed or settled a row, counts only, under the kernel's notifications operator", async () => {
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    stage(store, HANDOFF_RECEIVED, NO_ADDRESS, "no_address", { app_label: "Notes" });
    clock.now = new Date(clock.now.getTime() + 60_000);

    await tick(deps(store));
    expect(audits).toHaveLength(1);
    const [row] = audits;
    expect(row).toMatchObject({
      action: KERNEL_NOTIFICATION_NAMES.audit_action,
      result: "success",
      surface: "job",
      app: "kernel",
      principal: { sub: KERNEL_NOTIFICATION_NAMES.operator, type: "service", jti: null },
      acting_for: { sub: KERNEL_NOTIFICATION_NAMES.operator, type: "service" },
      resource: { type: "kernel.notifications" },
      request: { correlation_id: "cor_tick_01" },
    });
    expect(row!.resource.id).toBeUndefined();
    expect(row!.extra).toEqual({
      "kernel.sent": 1,
      "kernel.undeliverable": 1,
      "kernel.indeterminate": 0,
      "kernel.quarantined": 0,
      "kernel.suppressed": 0,
      "kernel.expired": 0,
      "kernel.failed": 0,
      "kernel.deferred": 0,
      "kernel.retried": 0,
      "kernel.released": 0,
      "kernel.held": 0,
    });
    expect(JSON.stringify(row)).not.toContain(NO_ADDRESS);

    // A run with nothing owed, and a skipped run, write none.
    await tick(deps(store));
    await tick(deps(store, { provider: undefined }));
    expect(audits).toHaveLength(1);

    // A run that settled a row and then failed is audited as an error, with the counts it reached.
    stage(store, HANDOFF_RECEIVED, REQUESTER, "late", { app_label: "Notes" });
    const failingStore = { ...store, sendsSince: () => Promise.reject(new Error(`store failed for ${ADDRESS}`)) };
    stage(store, HANDOFF_RECEIVED, REQUESTER, "expired", { app_label: "Notes" });
    store.row(store.rows[store.rows.length - 1]!.id).expires_at = new Date(clock.now.getTime() - 1000);
    await expect(drainKernelNotifications(deps(failingStore), { correlation_id: "cor_run_fail" })).rejects.toMatchObject({
      name: "NotificationDrainFailed",
    });
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      result: "error",
      error_code: "notification_drain_failed",
      request: { correlation_id: "cor_run_fail" },
      extra: { "kernel.expired": 1, "kernel.sent": 0 },
    });
    expectNoAddressLogged();
  });

  it("declares every kind the kernel stages", () => {
    expect(KERNEL_NOTIFICATION_KINDS.map((kind) => kind.name).sort()).toEqual(
      [INBOX_NAMES.handoff_notification, MANDATE_REVIEW_OVERDUE.name, MANDATE_DIGEST.name, ACCESS_GRANTED.name, ROLE_CHANGED.name].sort(),
    );
    expect(KERNEL_NOTIFICATION_STEP).toBe("drain_kernel_notifications");
  });

  it("sends a lapse's handoff notification once on the next tick, reported on the RotationReport and logged", async () => {
    const store = createMemoryNotificationDrainStore();
    const handoffId = await lapseOne(store);
    const provider = createCaptureMessageProvider();
    clock.now = new Date(clock.now.getTime() + 60_000);

    const report = await tick(deps(store, { provider }));
    expect(provider.delivered).toHaveLength(1);
    const [sent] = provider.delivered;
    expect(sent!.message.to).toBe(ADDRESS);
    expect(sent!.message.subject).toBe("Work in Notes was handed to you");
    expect(sent!.message.text).toContain(`${ORIGIN}/inbox/${handoffId}`);
    expect(sent!.idempotency_key).toMatch(/^ntf_[0-9a-f]{40}$/);
    expect(store.rows[0]).toMatchObject({ kind: HANDOFF_RECEIVED.name, recipient_sub: REQUESTER, status: "sent", attempt_count: 1 });
    expect(report).toMatchObject({
      rotated: false,
      kernel_notifications: { skipped: false, sent: 1, undeliverable: 0, failed: 0, pruned: 0, oldest_owed_seconds: 0 },
    });
    logger.expectEvent("kernel_notification_drain_tick", { skipped: false, sent: 1, correlation_id: "cor_tick_01" });
    logger.expectEvent("notification_sent", { kind: HANDOFF_RECEIVED.name, recipient_sub: REQUESTER, origin_correlation_id: "cor_staged_01" });
    logger.expectEvent("job_step_finished", { step: KERNEL_NOTIFICATION_STEP, sent: 1, skipped: 0 });

    // The next tick owes nothing: the row is sent once.
    const again = await tick(deps(store, { provider }));
    expect(provider.calls).toHaveLength(1);
    expect(again.kernel_notifications).toMatchObject({ skipped: false, sent: 0 });
    expectNoAddressLogged();
  });

  it("sends a lapse's handoff notification for an app whose label is one over the kind's cap, the label cut to fit", async () => {
    configureFixtureIdentity({ apps: [{ ...NOTES_APP, label: `Notes${"s".repeat(76)}` }] });
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    const provider = createCaptureMessageProvider();
    clock.now = new Date(clock.now.getTime() + 60_000);
    const report = await tick(deps(store, { provider }));
    expect(report.kernel_notifications).toMatchObject({ sent: 1, quarantined: 0 });
    expect((store.rows[0]?.parameters as { app_label: string }).app_label).toHaveLength(80);
  });

  it("ends every other row in its NTF-08 outcome", async () => {
    const store = createMemoryNotificationDrainStore();
    const provider = createCaptureMessageProvider();
    const label = { app_label: "Notes" };
    const undeliverable = stage(store, HANDOFF_RECEIVED, NO_ADDRESS, "no_address", label);
    store.optOut(REQUESTER, MANDATE_DIGEST.name);
    const suppressed = stage(store, MANDATE_DIGEST, REQUESTER, "digest", { definition_name: "watcher" });
    const expired = store.stage({
      kind: HANDOFF_RECEIVED,
      recipient_sub: REQUESTER,
      record_id: "ibx_old",
      parameters: label,
      idempotency_key: "old",
      staged_at: new Date(clock.now.getTime() - (HANDOFF_RECEIVED.ttl_seconds + 60) * 1000),
    });
    const quarantined = stage(store, HANDOFF_RECEIVED, REQUESTER, "refused", label);
    const indeterminate = stage(store, MANDATE_REVIEW_OVERDUE, REQUESTER, "unobserved", { definition_name: "watcher" });
    const retried = stage(store, HANDOFF_RECEIVED, REQUESTER, "outage", label);
    // Staging order: the refused row is sent first, the unobserved one next, the outage last.
    provider.respond({ outcome: "refused", status: 422 }, "throw", { outcome: "unavailable", status: 503 });

    const first = await drainKernelNotifications(deps(store, { provider }), { correlation_id: "cor_run_01" });
    expect(store.row(undeliverable).status).toBe("undeliverable");
    expect(store.row(suppressed).status).toBe("suppressed");
    expect(store.row(expired).status).toBe("expired");
    expect(store.row(quarantined)).toMatchObject({ status: "quarantined", refusal_status: 422 });
    expect(store.row(indeterminate).status).toBe("indeterminate");
    expect(store.row(retried)).toMatchObject({ status: "pending", attempt_count: 1 });
    expect(first).toMatchObject({ skipped: false, undeliverable: 1, suppressed: 1, expired: 1, quarantined: 1, indeterminate: 1, retried: 1 });

    // Still unsent at the retry horizon: failed, never sent late.
    clock.now = new Date(clock.now.getTime() + NOTIFICATION_DRAIN.retry_horizon_seconds * 1000);
    provider.respond({ outcome: "unavailable", status: 503 }, { outcome: "unavailable", status: 503 });
    const last = await drainKernelNotifications(deps(store, { provider }), { correlation_id: "cor_run_02" });
    expect(store.row(retried).status).toBe("failed");
    expect(store.row(indeterminate).status).toBe("failed");
    expect(last).toMatchObject({ failed: 2, sent: 0 });
    logger.expectEvent("notification_undeliverable", { recipient_sub: NO_ADDRESS });
    logger.expectEvent("notification_quarantined", { reason: "provider_refused" });
    logger.expectEvent("notification_failed", { reason: "retry_horizon" });
    expectNoAddressLogged();
  });

  it("skips and logs with no message_provider, claiming nothing, and the drain-lag alert's event still fires", async () => {
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    clock.now = new Date(clock.now.getTime() + 3_600_000);
    const lookups = createTestAddressLookup({ [REQUESTER]: ADDRESS });
    let pruned = 0;

    const report = await tick(deps(store, { provider: undefined, addresses: lookups, prune: async () => ((pruned += 1), 2) }));
    expect(store.rows[0]).toMatchObject({ status: "pending", attempt_count: 0 });
    expect(lookups.calls).toHaveLength(0);
    expect(pruned).toBe(1);
    expect(report.kernel_notifications).toEqual({
      skipped: true,
      reason: "no_message_provider",
      pruned: 2,
      oldest_owed_seconds: 3600,
      quarantine_backlog: 0,
      undeliverable_backlog: 0,
    });
    logger.expectEvent("kernel_notification_drain_tick", { skipped: true, reason: "no_message_provider", oldest_owed_seconds: 3600 });
    logger.expectEvent("notification_drain_finished", { sent: 0, oldest_owed_seconds: 3600, correlation_id: "cor_tick_01" });
    logger.expectEvent("job_step_finished", { step: KERNEL_NOTIFICATION_STEP, skipped: 1 });
    expectNoAddressLogged();
  });

  it("fails the step by the cause's name alone when the lookup fails, leaving the row owed", async () => {
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    const failing = { lookup: () => Promise.reject(new Error(`lookup failed for ${ADDRESS}`)) };
    await expect(tick(deps(store, { addresses: failing }))).rejects.toMatchObject({ name: "JobStepsFailed" });
    expect(store.rows[0]).toMatchObject({ status: "pending", attempt_count: 0 });
    logger.expectEvent("notification_drain_failed", { error_name: "Error" });
    // A run that failed after claiming still audits once: an error row with zero counts (`NTF-10`).
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ result: "error", error_code: "notification_drain_failed", request: { correlation_id: "cor_tick_01" } });
    const extra: Record<string, unknown> = audits[0]?.extra ?? {};
    expect(Object.keys(extra).length).toBeGreaterThan(0);
    for (const value of Object.values(extra)) expect(value).toBe(0);
    expectNoAddressLogged();
  });

  it("lets the drain's own error stand when the audit write fails too, logged by name alone", async () => {
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    const failing = { lookup: () => Promise.reject(new Error(`lookup failed for ${ADDRESS}`)) };
    await expect(
      drainKernelNotifications(deps(store, { addresses: failing, audit: async () => Promise.reject(new TypeError("audit write failed")) }), {
        correlation_id: "cor_audit_fail",
      }),
    ).rejects.toMatchObject({ name: "NotificationDrainFailed" });
    logger.expectEvent("kernel_notification_audit_failed", { error_name: "TypeError", correlation_id: "cor_audit_fail" });
    expect(audits).toHaveLength(0);
    expectNoAddressLogged();
  });

  it("fails a run that sent when its audit write fails, so the missing row is never silent (ERR-11)", async () => {
    const store = createMemoryNotificationDrainStore();
    await lapseOne(store);
    await expect(
      drainKernelNotifications(deps(store, { audit: async () => Promise.reject(new TypeError("audit write failed")) }), {
        correlation_id: "cor_audit_fail_sent",
      }),
    ).rejects.toMatchObject({ name: "TypeError" });
    logger.expectEvent("kernel_notification_audit_failed", { error_name: "TypeError", correlation_id: "cor_audit_fail_sent" });
    expectNoAddressLogged();
  });
});

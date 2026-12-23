/**
 * The notification drain (`NTF-07`, `NTF-08`, `NTF-10`, `NTF-11`, `ARCH-22d`)
 * against the capture provider, the seeded kernel lookup and the memory
 * store: one send per row; a path failure retried under the same key; a
 * content refusal quarantined; an unobserved result indeterminate; opt-out,
 * the required kind, the per-recipient limits, expiry, a missing address and
 * the retry horizon; and a run's audit row and log lines carrying no address,
 * subject line or body.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ADDRESS_LOOKUP_BATCH_LIMIT,
  NOTIFICATION_DRAIN,
  heldNotificationTimingRelations,
  NotificationDrainFailed,
  Registry,
  createInvoker,
  createNotificationDrain,
  defineNotificationKind,
  notificationBackoffSeconds,
  notificationProviderKey,
} from "../src/index.js";
import type { NotificationDrainDeps, NotificationDrainSettings } from "../src/index.js";
import {
  captureLogger,
  createCaptureMessageProvider,
  createMemoryNotificationDrainStore,
  createTestAddressLookup,
} from "../src/testing.js";
import type { CaptureLogger, MemoryStaging } from "../src/testing.js";
import { AGENT_SUB, ENVELOPE_ID, REQUESTER_SUB, memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const ORIGIN = "https://billing.example.com";
const T0 = new Date("2026-03-02T09:00:00Z");
const HOUR = 3600_000;
const ADDRESS = "bob.approver@example.test";
const SUBMITTER = "Ada Lovelace";

const awaits = defineNotificationKind({
  name: "billing.invoice_awaits_approval",
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: 7 * 24 * 3600,
  parameters: z.strictObject({ submitter_name: z.string().max(200) }),
  link_path: (id) => `/invoices/${id}`,
  render: (p) => ({
    subject: `An invoice from ${p.submitter_name} waits for your approval`,
    text: `${p.submitter_name} submitted an invoice, and it waits for your approval.`,
  }),
});

const rejected = defineNotificationKind({
  ...awaits,
  name: "billing.invoice_rejected",
  required: { reason: "the submitter must learn the invoice will not be paid" },
  render: (p) => ({ subject: "Your invoice was rejected", text: `${p.submitter_name}, your invoice was rejected.` }),
});

function harness(
  settings: Partial<NotificationDrainSettings> = {},
  addresses: Record<string, string> = { usr_bob: ADDRESS },
  agent: Pick<NotificationDrainDeps, "envelope" | "inbox" | "app"> & { kinds?: NotificationDrainDeps["kinds"] } = {},
) {
  let now = T0;
  const store = createMemoryNotificationDrainStore();
  const provider = createCaptureMessageProvider();
  const lookup = createTestAddressLookup(addresses);
  const logger = captureLogger();
  const drain = createNotificationDrain({
    store,
    provider,
    addresses: lookup,
    kinds: [awaits, rejected],
    origin: ORIGIN,
    logger,
    now: () => now,
    settings,
    ...agent,
  });
  let seq = 0;
  const stage = (over: Partial<MemoryStaging> = {}): string => {
    seq += 1;
    return store.stage({
      kind: awaits,
      recipient_sub: "usr_bob",
      record_id: `inv_${String(seq)}`,
      parameters: { submitter_name: SUBMITTER },
      idempotency_key: `billing.invoice:inv_${String(seq)}:submitted`,
      staged_at: now,
      ...over,
    });
  };
  return {
    store,
    provider,
    lookup,
    logger,
    stage,
    run: (auditExtra?: (key: string, value: number) => void) =>
      drain({ correlation_id: "cor_drain", ...(auditExtra === undefined ? {} : { auditExtra }) }),
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    at: (): Date => now,
  };
}

/** No line carries the address, a subject line or a body (`NTF-10`). */
function expectNoContent(logger: CaptureLogger, extra = ""): void {
  const seen = JSON.stringify(logger.lines) + extra;
  for (const needle of [ADDRESS, SUBMITTER, "waits for your approval", "was rejected", ORIGIN]) {
    expect(seen, needle).not.toContain(needle);
  }
}

describe("delivery (NTF-08)", () => {
  it("sends each row once, to the looked-up address, with its text and one link, and records it sent", async () => {
    const h = harness();
    const id = h.stage();
    const report = await h.run();
    expect(report).toMatchObject({ sent: 1, deferred: 0, retried: 0 });
    expect(h.provider.calls).toHaveLength(1);
    const [call] = h.provider.calls;
    expect(call?.message).toEqual({
      to: ADDRESS,
      subject: `An invoice from ${SUBMITTER} waits for your approval`,
      text: `${SUBMITTER} submitted an invoice, and it waits for your approval.\n\n${ORIGIN}/invoices/inv_1`,
    });
    expect(call?.idempotency_key).toBe(await notificationProviderKey(awaits.name, "billing.invoice:inv_1:submitted"));
    expect(h.store.row(id)).toMatchObject({ status: "sent", attempt_count: 1, outcome_at: T0 });
    h.logger.expectEvent("notification_sent", {
      notification_id: id,
      kind: awaits.name,
      recipient_sub: "usr_bob",
      origin_correlation_id: "cor_staging_1",
      correlation_id: "cor_drain",
    });

    h.advance(10 * 60_000);
    await h.run();
    expect(h.provider.calls).toHaveLength(1);
    expectNoContent(h.logger);
  });

  it("retries a 5xx under the same key after backoff, then sends", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond({ outcome: "unavailable", status: 503 });
    expect(await h.run()).toMatchObject({ retried: 1, sent: 0 });
    expect(h.store.row(id)).toMatchObject({ status: "pending", attempt_count: 1, outcome_at: null });
    expect(h.store.row(id).next_attempt_at).toEqual(new Date(T0.getTime() + notificationBackoffSeconds(1) * 1000));
    h.logger.expectEvent("connector_call_failed", { provider: "capture", operation: "send", error_code: "unavailable", status: 503, attempt: 1, will_retry: true });
    h.logger.expectEvent("notification_send_retried", { notification_id: id, status: 503 });

    await h.run();
    expect(h.provider.calls).toHaveLength(1);
    h.advance(notificationBackoffSeconds(1) * 1000);
    expect(await h.run()).toMatchObject({ sent: 1 });
    expect(h.provider.calls.map((call) => call.idempotency_key)).toEqual([
      h.provider.calls[0]?.idempotency_key,
      h.provider.calls[0]?.idempotency_key,
    ]);
    expect(h.store.row(id)).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("waits out a 429's Retry-After when it is longer than the backoff", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond({ outcome: "unavailable", status: 429, retry_after_seconds: 900 });
    await h.run();
    expect(h.store.row(id).next_attempt_at).toEqual(new Date(T0.getTime() + 900_000));
    h.logger.expectEvent("connector_call_failed", { status: 429, retry_after_seconds: 900, will_retry: true });
  });

  it("waits out the vendor's wait on an unobserved send's retry too, under the same key, and never past the horizon", async () => {
    const h = harness({ send_timeout_seconds: 0.02 });
    const id = h.stage();
    h.provider.respond("hang", { outcome: "unavailable", status: 429, retry_after_seconds: 7200 }, { outcome: "unavailable", status: 429, retry_after_seconds: 30 * 24 * 3600 });
    await h.run();
    h.advance(notificationBackoffSeconds(1) * 1000);
    expect(await h.run()).toMatchObject({ indeterminate: 1 });
    expect(h.store.row(id)).toMatchObject({ status: "indeterminate", next_attempt_at: new Date(h.at().getTime() + 7200_000) });

    h.advance(7200_000);
    await h.run();
    expect(h.store.row(id).next_attempt_at).toEqual(new Date(T0.getTime() + NOTIFICATION_DRAIN.retry_horizon_seconds * 1000));
    expect(h.provider.calls).toHaveLength(3);
    expect(new Set(h.provider.calls.map((call) => call.idempotency_key)).size).toBe(1);
  });

  it("quarantines a 422, keeps the row, and never sends it again", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond({ outcome: "refused", status: 422 });
    expect(await h.run()).toMatchObject({ quarantined: 1, quarantine_backlog: 1 });
    expect(h.store.row(id)).toMatchObject({ status: "quarantined", refusal_status: 422, outcome_at: null });
    h.logger.expectEvent("connector_call_failed", { status: 422, attempt: 1, will_retry: false });
    const line = h.logger.expectEvent("notification_quarantined", { notification_id: id, reason: "provider_refused", status: 422 });
    expect(line.level).toBe("error");
    h.advance(2 * HOUR);
    await h.run();
    expect(h.provider.calls).toHaveLength(1);
    h.logger.expectEvent("notification_drain_finished", { quarantine_backlog: 1 });
  });

  it("marks a timeout indeterminate and retries it only under the same key", async () => {
    const h = harness({ send_timeout_seconds: 0.02 });
    const id = h.stage();
    h.provider.respond("hang");
    expect(await h.run()).toMatchObject({ indeterminate: 1 });
    expect(h.store.row(id)).toMatchObject({ status: "indeterminate", attempt_count: 1, outcome_at: null });
    h.logger.expectEvent("notification_indeterminate", { notification_id: id, reason: "timeout" });

    h.advance(notificationBackoffSeconds(1) * 1000);
    expect(await h.run()).toMatchObject({ sent: 1 });
    expect(new Set(h.provider.calls.map((call) => call.idempotency_key)).size).toBe(1);
    expect(h.store.row(id)).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("marks a provider throw indeterminate, and logs its name alone", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond("throw");
    expect(await h.run()).toMatchObject({ indeterminate: 1 });
    expect(h.store.row(id).status).toBe("indeterminate");
    h.logger.expectEvent("connector_call_failed", { error_name: "Error" });
    expect(JSON.stringify(h.logger.lines)).not.toContain("scripted failure");
  });

  it("suppresses an opted-out recipient, and sends a required kind anyway", async () => {
    const h = harness();
    h.store.optOut("usr_bob", awaits.name);
    h.store.optOut("usr_bob", rejected.name);
    const quiet = h.stage();
    const required = h.stage({ kind: rejected });
    const report = await h.run();
    expect(report).toMatchObject({ suppressed: 1, sent: 1 });
    expect(h.store.row(quiet)).toMatchObject({ status: "suppressed", attempt_count: 0, outcome_at: T0 });
    expect(h.store.row(required).status).toBe("sent");
    expect(h.provider.calls.map((call) => call.message.subject)).toEqual(["Your invoice was rejected"]);
  });

  it("expires a row past expires_at unsent", async () => {
    const h = harness();
    const id = h.stage({ kind: { name: awaits.name, ttl_seconds: 60 } });
    h.advance(61_000);
    expect(await h.run()).toMatchObject({ expired: 1, sent: 0 });
    expect(h.store.row(id).status).toBe("expired");
    expect(h.provider.calls).toEqual([]);
  });

  it("marks a subject with no address undeliverable", async () => {
    const h = harness();
    const id = h.stage({ recipient_sub: "usr_nomail" });
    expect(await h.run()).toMatchObject({ undeliverable: 1, undeliverable_backlog: 1 });
    expect(h.store.row(id).status).toBe("undeliverable");
    expect(h.provider.calls).toEqual([]);
    h.logger.expectEvent("notification_undeliverable", { recipient_sub: "usr_nomail" });
  });

  it("fails a retry past the 24-hour horizon without sending it", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond({ outcome: "unavailable", status: 502 });
    await h.run();
    h.advance(NOTIFICATION_DRAIN.retry_horizon_seconds * 1000 + 1000);
    expect(await h.run()).toMatchObject({ failed: 1 });
    expect(h.store.row(id)).toMatchObject({ status: "failed", attempt_count: 1 });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.logger.expectEvent("notification_failed", { notification_id: id, reason: "retry_horizon" }).level).toBe("error");
  });

  it("restarts the horizon on an operator's re-drive, so a refused row re-driven a day later is sent", async () => {
    const h = harness();
    const id = h.stage();
    h.provider.respond({ outcome: "refused", status: 422 });
    await h.run();
    h.advance(NOTIFICATION_DRAIN.retry_horizon_seconds * 1000 + HOUR);
    h.store.redrive(id, h.at());
    expect(await h.run()).toMatchObject({ sent: 1 });
    expect(h.store.row(id)).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("fails a path failure that lands past the horizon", async () => {
    const h = harness();
    const id = h.stage();
    h.advance(NOTIFICATION_DRAIN.retry_horizon_seconds * 1000);
    h.provider.respond({ outcome: "unavailable", status: 503 });
    expect(await h.run()).toMatchObject({ failed: 1 });
    expect(h.store.row(id).status).toBe("failed");
  });

  it("quarantines a row whose kind the app no longer declares, and one its renderer refuses", async () => {
    const h = harness();
    const gone = h.stage({ kind: { name: "billing.invoice_paid", ttl_seconds: 3600 } });
    const bad = h.stage({ parameters: { submitter_name: 7 } });
    expect(await h.run()).toMatchObject({ quarantined: 2 });
    h.logger.expectEvent("notification_quarantined", { notification_id: gone, reason: "kind_undeclared" });
    h.logger.expectEvent("notification_quarantined", { notification_id: bad, reason: "parameters_invalid" });
    expect(h.provider.calls).toEqual([]);
  });

  it("quarantines a row whose kind's own code throws, and sends the rows after it (NTF-08a)", async () => {
    const broken = defineNotificationKind({
      ...awaits,
      name: "billing.invoice_disputed",
      render: (p) => {
        throw new TypeError(`cannot read ${p.submitter_name}`);
      },
    });
    const h = harness({}, { usr_bob: ADDRESS }, { kinds: [awaits, broken] });
    const bad = h.stage({ kind: broken });
    const good = h.stage();
    expect(await h.run()).toMatchObject({ quarantined: 1, sent: 1 });
    expect(h.store.row(good).status).toBe("sent");
    expect(h.store.row(bad).status).toBe("quarantined");
    h.logger.expectEvent("notification_quarantined", { notification_id: bad, reason: "render_threw" });
    expectNoContent(h.logger);
  });

  it("takes due rows in turns by the person each was staged for, so one person's backlog holds no one else's (ARCH-22k)", async () => {
    const h = harness({ batch: 4 }, { usr_bob: ADDRESS, usr_carol: "carol@example.test" });
    const backlog = Array.from({ length: 6 }, () => h.stage({ origin_sub: "usr_ada" }));
    h.advance(1000);
    const other = h.stage({ origin_sub: "usr_bea", recipient_sub: "usr_carol" });
    expect(await h.run()).toMatchObject({ sent: 4 });
    expect(h.store.row(other).status).toBe("sent");
    expect(backlog.map((id) => h.store.row(id).status)).toEqual(["sent", "sent", "sent", "pending", "pending", "pending"]);
  });

  it("resolves addresses in batches of at most the lookup's limit", async () => {
    const recipients = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`usr_${String(i)}`, `p${String(i)}@example.test`]));
    const h = harness({ batch: 200 }, recipients);
    for (const sub of Object.keys(recipients)) h.stage({ recipient_sub: sub });
    expect(await h.run()).toMatchObject({ sent: 150 });
    expect(h.lookup.calls.map((call) => call.length)).toEqual([ADDRESS_LOOKUP_BATCH_LIMIT, 50]);
  });
});

describe("the per-recipient limits (NTF-07)", () => {
  it("defers the eleventh row in an hour for one (recipient, kind), and sends it in the next clear window", async () => {
    const h = harness();
    const ids = Array.from({ length: 11 }, () => h.stage());
    expect(await h.run()).toMatchObject({ sent: 10, deferred: 1 });
    const eleventh = ids[10] as string;
    expect(h.store.row(eleventh)).toMatchObject({ status: "pending", attempt_count: 0 });
    expect(h.store.row(eleventh).next_attempt_at).toEqual(new Date(T0.getTime() + HOUR));
    h.logger.expectEvent("notification_deferred", { notification_id: eleventh, reason: "limit_per_kind" });

    h.advance(HOUR - 60_000);
    await h.run();
    expect(h.provider.calls).toHaveLength(10);
    h.advance(60_000);
    expect(await h.run()).toMatchObject({ sent: 1 });
    expect(h.store.row(eleventh).status).toBe("sent");
  });

  it("defers past the limit across kinds, never dropping the row", async () => {
    const h = harness({ limit_per_kind: 10, limit_per_recipient: 3 });
    h.stage();
    h.stage();
    h.stage({ kind: rejected });
    const fourth = h.stage({ kind: rejected });
    expect(await h.run()).toMatchObject({ sent: 3, deferred: 1 });
    h.logger.expectEvent("notification_deferred", { notification_id: fourth, reason: "limit_per_recipient" });
    h.advance(HOUR);
    expect(await h.run()).toMatchObject({ sent: 1 });
  });

  it("buckets on the recipient's subject, so another recipient is not held", async () => {
    const h = harness({}, { usr_bob: ADDRESS, usr_cy: "cy@example.test" });
    for (let i = 0; i < 11; i += 1) h.stage();
    h.stage({ recipient_sub: "usr_cy" });
    expect(await h.run()).toMatchObject({ sent: 11, deferred: 1 });
  });
});

describe("the run budget and the lease (ARCH-22e, ARCH-22g)", () => {
  it("releases the rows it did not start once the budget is spent", async () => {
    const h = harness({ run_budget_seconds: 0 });
    const id = h.stage();
    expect(await h.run()).toMatchObject({ released: 1, sent: 0 });
    expect(h.store.row(id)).toMatchObject({ status: "pending", attempt_count: 0 });
    expect(h.store.row(id).next_attempt_at).toEqual(T0);
  });

  it("holds the timing relations a held window and a test rely on (ARCH-22d)", () => {
    const d = NOTIFICATION_DRAIN;
    // A claimed row outlives its run: the budget, then one send started at its edge.
    expect(d.lease_seconds).toBeGreaterThan(d.run_budget_seconds + d.send_timeout_seconds + d.jitter_seconds);
    // A run ends inside its period, so the next run's claim rarely meets a held row.
    expect(d.run_budget_seconds + d.send_timeout_seconds).toBeLessThanOrEqual(d.period_seconds);
    expect(d.jitter_seconds).toBeLessThan(d.period_seconds);
    // The spec's tolerances, each within a factor of two of the approved default.
    expect(d.period_seconds).toBe(60);
    expect([d.limit_per_kind, d.limit_per_recipient, d.limit_window_seconds]).toEqual([10, 60, 3600]);
    expect(d.retry_horizon_seconds).toBe(24 * 3600);
    // Backoff reaches the horizon in a bounded number of tries and never waits past its cap.
    expect(notificationBackoffSeconds(1)).toBe(d.backoff_base_seconds);
    expect(notificationBackoffSeconds(40)).toBe(d.backoff_max_seconds);
    expect(d.backoff_max_seconds).toBeLessThan(d.retry_horizon_seconds);
  });
});

describe("audit and logs (NTF-10, CONN-07)", () => {
  it("audits once per run with counts, and no row or line carries an address, subject line or body", async () => {
    const h = harness();
    h.stage();
    h.stage({ recipient_sub: "usr_nomail" });
    h.store.optOut("usr_carol", awaits.name);
    h.stage({ recipient_sub: "usr_carol" });
    const {
      idempotency: _idempotency,
      concurrency: _concurrency,
      reversal: _reversal,
      rest: _rest,
      ...base
    } = descriptor({
        name: NOTIFICATION_DRAIN.job,
        title: "Deliver notifications",
        summary: "Deliver the staged notifications that are due.",
        required_scope: "notifications:deliver",
        audit_action: "notifications.deliver_notifications",
        resource_type: "notifications.notification",
        side_effects: ["write", "external"],
        surfaces: ["job"],
        input: z.strictObject({}),
        output: z.strictObject({ sent: z.number() }),
        handler: async (_input: unknown, ctx) => {
          const report = await h.run((key, value) => ctx.auditExtra(key, value));
          return { sent: report.sent };
        },
      });
    const deliver = new Registry().define(base as never);
    const { ports, rec } = testPorts({ logger: h.logger });
    const context = testContext({ scopes: ["notifications:deliver"] });
    await createInvoker(ports)(deliver, {}, context, { ...meta, surface: "job" });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.extra).toMatchObject({
      "notifications.sent": 1,
      "notifications.undeliverable": 1,
      "notifications.suppressed": 1,
      "notifications.quarantined": 0,
    });
    expectNoContent(h.logger, JSON.stringify(rec.rows));
  });

  it("audits the counts and logs the failure when the lookup fails, and rethrows", async () => {
    const h = harness();
    h.stage({ expires_at: undefined, kind: { name: awaits.name, ttl_seconds: 1 } } as never);
    h.stage();
    h.advance(2000);
    const failing = createNotificationDrain({
      store: h.store,
      provider: h.provider,
      addresses: { lookup: () => Promise.reject(new Error(`kernel down for ${ADDRESS}`)) },
      kinds: [awaits],
      origin: ORIGIN,
      logger: h.logger,
      now: h.at,
    });
    const extra: Record<string, number> = {};
    const thrown: unknown = await failing({ correlation_id: "cor_drain", auditExtra: (key, value) => (extra[key] = value) }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(NotificationDrainFailed);
    expect(String((thrown as Error).message)).not.toContain(ADDRESS);
    expect(extra).toMatchObject({ "notifications.expired": 1, "notifications.sent": 0 });
    const line = h.logger.expectEvent("notification_drain_failed", { expired: 1, error_name: "Error" });
    expect(line.level).toBe("error");
    expectNoContent(h.logger);
  });

  it("keeps a failing lookup's message, which may quote an address, out of the pipeline's log line", async () => {
    const h = harness();
    h.stage();
    const failing = createNotificationDrain({
      store: h.store,
      provider: h.provider,
      addresses: { lookup: () => Promise.reject(new Error(`no such mailbox ${ADDRESS}`)) },
      kinds: [awaits],
      origin: ORIGIN,
      logger: h.logger,
      now: h.at,
    });
    const {
      idempotency: _idempotency,
      concurrency: _concurrency,
      reversal: _reversal,
      rest: _rest,
      ...base
    } = descriptor({
      name: NOTIFICATION_DRAIN.job,
      title: "Deliver notifications",
      summary: "Deliver the staged notifications that are due.",
      required_scope: "notifications:deliver",
      audit_action: "notifications.deliver_notifications",
      resource_type: "notifications.notification",
      side_effects: ["write", "external"],
      surfaces: ["job"],
      input: z.strictObject({}),
      output: z.strictObject({ sent: z.number() }),
      handler: async (_input: unknown, ctx) => {
        const report = await failing({ correlation_id: ctx.correlation_id, auditExtra: (key, value) => ctx.auditExtra(key, value) });
        return { sent: report.sent };
      },
    });
    const deliver = new Registry().define(base as never);
    const { ports, rec } = testPorts({ logger: h.logger });
    const outcome: unknown = await createInvoker(ports)(deliver, {}, testContext({ scopes: ["notifications:deliver"] }), {
      ...meta,
      surface: "job",
    }).catch((err: unknown) => err);
    expect(outcome).toBeDefined();
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.result).toBe("error");
    expect(h.logger.lines.some((line) => line.event === "handler_error")).toBe(true);
    expectNoContent(h.logger, JSON.stringify(rec.rows) + JSON.stringify(outcome));
  });
});

describe("an agent-staged notification passes the live check before it is sent (NTF-08b, CAP-30b)", () => {
  const AGENT = { envelope_id: ENVELOPE_ID, principal_sub: AGENT_SUB, origin_sub: REQUESTER_SUB } as const;

  it("is held, not sent, after a pause; re-checked, it is sent once the pause lifts", async () => {
    const envelope = memoryEnvelope();
    const inbox = memoryInbox();
    const h = harness({}, undefined, { envelope, inbox, app: "billing" });
    const id = h.stage({ agent: AGENT });
    const human = h.stage();
    envelope.pause();

    const first = await h.run();
    expect(first).toMatchObject({ held: 1, sent: 1 });
    // The person's own notification left; the agent's did not.
    expect(h.provider.calls).toHaveLength(1);
    expect(h.store.row(id)).toMatchObject({ status: "held", outcome_at: null });
    expect(h.store.row(human).status).toBe("sent");
    expect(envelope.introspections).toEqual([ENVELOPE_ID]);
    h.logger.expectEvent("notification_held", { notification_id: id, reason: "agent_paused" });

    // Not due again until its re-check, and still held while paused.
    expect(await h.run()).toMatchObject({ held: 0, sent: 0 });
    h.advance(NOTIFICATION_DRAIN.held_recheck_seconds * 1000);
    expect(await h.run()).toMatchObject({ held: 1, sent: 0 });
    expect(inbox.items).toEqual([]);

    envelope.restore();
    h.advance(NOTIFICATION_DRAIN.held_recheck_seconds * 1000);
    expect(await h.run()).toMatchObject({ held: 0, sent: 1 });
    expect(h.store.row(id).status).toBe("sent");
    expect(h.provider.calls).toHaveLength(2);
  });

  it("reaches the accountable person's inbox after an hour, and an ended envelope's row fails, never sent", async () => {
    const envelope = memoryEnvelope();
    const inbox = memoryInbox();
    const h = harness({}, undefined, { envelope, inbox, app: "billing" });
    const id = h.stage({ agent: AGENT });
    await envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "cor_revoke" });

    expect(await h.run()).toMatchObject({ held: 1 });
    h.advance(NOTIFICATION_DRAIN.held_inbox_after_seconds * 1000);
    expect(await h.run()).toMatchObject({ failed: 1, held: 0 });
    expect(h.store.row(id).status).toBe("failed");
    expect(h.provider.calls).toEqual([]);
    expect(inbox.items).toEqual([
      expect.objectContaining({ kind: "held_effect", app: "billing", ref_id: `notification:${id}:refused`, recipient_sub: REQUESTER_SUB, agent_sub: AGENT_SUB }),
    ]);
    expectNoContent(h.logger, JSON.stringify(inbox.items));
  });

  it("tells a person who was told a notification is held, once more, when its envelope ends or it expires unsent", async () => {
    const HELD = "A billing.invoice_awaits_approval notification is held: the cloud agent is paused.";
    for (const ending of ["envelope", "expiry"] as const) {
      const envelope = memoryEnvelope();
      const inbox = memoryInbox();
      const h = harness({}, undefined, { envelope, inbox, app: "billing" });
      const id = h.stage({ agent: AGENT });
      envelope.pause();
      await h.run();
      for (let check = 0; check < 2; check += 1) {
        h.advance(NOTIFICATION_DRAIN.held_inbox_after_seconds * 1000);
        await h.run();
      }
      expect(inbox.items.map((item) => [item.ref_id, item.rendered])).toEqual([[`notification:${id}`, HELD]]);

      if (ending === "envelope") {
        await envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "cor_revoke" });
        h.advance(NOTIFICATION_DRAIN.held_recheck_seconds * 1000);
      } else h.advance(7 * 24 * 3600 * 1000);
      inbox.unreachable = true;
      expect(await h.run()).toMatchObject({ held: 1, failed: 0, expired: 0 });
      inbox.unreachable = false;
      h.advance(NOTIFICATION_DRAIN.held_recheck_seconds * 1000);
      expect(await h.run()).toMatchObject(ending === "envelope" ? { failed: 1 } : { expired: 1 });
      expect(await h.run()).toMatchObject({ failed: 0, expired: 0 });
      expect(inbox.items.slice(1).map((item) => [item.ref_id, item.recipient_sub, item.rendered])).toEqual([
        [
          `notification:${id}:refused`,
          REQUESTER_SUB,
          ending === "envelope"
            ? "A billing.invoice_awaits_approval notification is held: the agent's authority for it has ended, so it will not be sent."
            : "A billing.invoice_awaits_approval notification that was held ran out of time. It will not be sent.",
        ],
      ]);
      expect(inbox.items[1]!.deadline.getTime()).toBeGreaterThan(h.at().getTime());
      expect(h.provider.calls).toEqual([]);
    }
  });

  it("tells nobody that a notification ran out of time when nobody was told it was held", async () => {
    const envelope = memoryEnvelope();
    const inbox = memoryInbox();
    const h = harness({}, undefined, { envelope, inbox, app: "billing" });
    h.stage({ agent: AGENT, kind: { name: awaits.name, ttl_seconds: 60 } });
    envelope.pause();
    expect(await h.run()).toMatchObject({ held: 1 });
    h.advance(61_000);
    expect(await h.run()).toMatchObject({ expired: 1 });
    expect(inbox.items).toEqual([]);
  });

  it("holds an agent-staged row when no envelope port is wired or the kernel cannot be reached", async () => {
    const unwired = harness();
    const id = unwired.stage({ agent: AGENT });
    expect(await unwired.run()).toMatchObject({ held: 1, sent: 0 });
    expect(unwired.store.row(id).status).toBe("held");

    const envelope = memoryEnvelope();
    envelope.unreachable = true;
    const down = harness({}, undefined, { envelope });
    down.stage({ agent: AGENT });
    expect(await down.run()).toMatchObject({ held: 1, sent: 0 });
    down.logger.expectEvent("notification_held", { reason: "kernel_unreachable" });
  });
});

describe("an HTML body and route-built links (NTF-02, NTF-04, NTF-05, NTF-10, NTF-11)", () => {
  const GRACE_ID = "0f8e2c4a-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
  const ITEMS = [
    { id: "cand_ada", name: "Ada Lovelace", role: "Analyst" },
    { id: GRACE_ID, name: "Grace Hopper", role: "Rear admiral" },
  ];
  const item = z.strictObject({ id: z.string(), name: z.string().max(200), role: z.string().max(200) });
  const digest = defineNotificationKind({
    name: "talent.daily_digest",
    channel: "email",
    data_class: "internal",
    required: false,
    ttl_seconds: 24 * 3600,
    parameters: z.strictObject({ items: z.array(item).max(80), note: z.string().optional() }),
    link_path: (id) => `/digests/${id}`,
    routes: { candidate: "/candidates/{id}" },
    render: (p) => ({
      subject: "Your daily candidates",
      text: p.items.flatMap((c) => [`${c.name}, ${c.role}: `, { route: "candidate", id: c.id }, "\n"]),
    }),
    render_html: (p) => [
      { heading: "Your daily candidates", level: 1 },
      { paragraph: ["Today's ", { strong: "shortlist" }, ", ", { em: "newest first" }, "."] },
      { table: { head: ["Name", "Role"], rows: p.items.map((c) => [{ route: "candidate", id: c.id, label: c.name }, c.role]) } },
      { list: p.items.map((c) => c.role), ordered: true },
      ...(p.note === undefined ? [] : [{ paragraph: p.note }]),
      ...(p.items[0] === undefined ? [] : [{ button: { route: "candidate", id: p.items[0].id, label: "Review the first" } }]),
    ],
  });
  const harnessed = () => harness({}, undefined, { kinds: [awaits, digest] });
  const stageDigest = (h: ReturnType<typeof harness>, parameters: unknown, record_id = "dig_1"): string =>
    h.stage({ kind: digest, record_id, parameters, idempotency_key: `talent.digest:${record_id}` });

  /** The element names and attribute names an HTML body's tags use. */
  const markup = (html: string) => {
    const tags = [...html.matchAll(/<\/?([A-Za-z][A-Za-z0-9]*)([^>]*)>/g)];
    return {
      elements: new Set(tags.map((tag) => (tag[1] ?? "").toLowerCase())),
      attributes: new Set(tags.flatMap((tag) => [...(tag[2] ?? "").matchAll(/\s([A-Za-z-]+)=/g)].map((a) => (a[1] ?? "").toLowerCase()))),
      hrefs: [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1]),
    };
  };
  const ALLOWED = new Set(["html", "body", "h1", "h2", "h3", "p", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "strong", "em", "a"]);

  it("sends { subject, text, html } with one route-built link per item, and the capture records the html and the links (1, 3, 6)", async () => {
    const h = harnessed();
    const id = stageDigest(h, { items: ITEMS });
    expect(await h.run()).toMatchObject({ sent: 1 });
    const [call] = h.provider.calls;
    expect(call?.message.subject).toBe("Your daily candidates");
    expect(call?.message.text).toBe(
      `Ada Lovelace, Analyst: ${ORIGIN}/candidates/cand_ada\n` +
        `Grace Hopper, Rear admiral: ${ORIGIN}/candidates/${GRACE_ID}\n` +
        `\n\n${ORIGIN}/digests/dig_1`,
    );
    const html = call?.message.html ?? "";
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain(`<a href="${ORIGIN}/candidates/cand_ada" style="color:#0b57d0">Ada Lovelace</a>`);
    expect(html).toContain("<strong>shortlist</strong>");
    expect(html).toContain("<em>newest first</em>");
    expect(html).toContain("<th");
    expect(html).toContain("<ol");
    expect(markup(html).hrefs).toEqual([
      `${ORIGIN}/candidates/cand_ada`,
      `${ORIGIN}/candidates/${GRACE_ID}`,
      `${ORIGIN}/candidates/cand_ada`,
      `${ORIGIN}/digests/dig_1`,
    ]);
    expect(call?.links).toEqual([`${ORIGIN}/candidates/cand_ada`, `${ORIGIN}/candidates/${GRACE_ID}`, `${ORIGIN}/digests/dig_1`]);
    expect(h.store.row(id).status).toBe("sent");
  });

  it("leaves a kind that declares neither as plain text with its one link and no html part (1)", async () => {
    const h = harnessed();
    h.stage();
    await h.run();
    const [call] = h.provider.calls;
    expect(Object.keys(call?.message ?? {}).sort()).toEqual(["subject", "text", "to"]);
    expect(call?.links).toEqual([`${ORIGIN}/invoices/inv_1`]);
  });

  it("writes only allowlisted elements, href and style attributes, and renders hostile parameters inert (2)", async () => {
    const h = harnessed();
    const hostile = [
      { id: "cand_x", name: "<script>alert(1)</script>", role: "javascript:alert(2)" },
      { id: "cand_y", name: '"><img src=x onerror=alert(3)>', role: "<style>body{}</style><link rel=stylesheet href=//evil.test/a.css>" },
    ];
    stageDigest(h, { items: hostile, note: "<form action=//evil.test><input name=p></form> see https://evil.test/login" });
    expect(await h.run()).toMatchObject({ sent: 1 });
    const html = h.provider.calls[0]?.message.html ?? "";
    const { elements, attributes, hrefs } = markup(html);
    expect([...elements].filter((name) => !ALLOWED.has(name))).toEqual([]);
    expect([...attributes].sort()).toEqual(["href", "style"]);
    expect(hrefs.every((href) => href?.startsWith(`${ORIGIN}/`))).toBe(true);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(3)&gt;");
    expect(html).toContain("javascript:alert(2)");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("https[:]//evil.test/login");
    for (const tag of ["<script", "<img", "<form", "<input", "<style", "<link"]) expect(html, tag).not.toContain(tag);
  });

  it("builds a link only from a declared route and an id-shaped string the parameters carry, never free input (3)", async () => {
    const withLink = (link: { route: string; id?: string }) =>
      defineNotificationKind({
        ...digest,
        name: "talent.one_link",
        routes: { candidate: "/candidates/{id}", to_dos: "/to-dos" },
        render_html: () => [{ button: { ...link, label: "Open" } }],
      });
    const cases = [
      withLink({ route: "candidate", id: "cand_not_in_parameters" }),
      withLink({ route: "profile", id: "cand_ada" }),
      // A route that takes an id, given none; a fixed route, given one.
      withLink({ route: "candidate" }),
      withLink({ route: "to_dos", id: "cand_ada" }),
      defineNotificationKind({ ...digest, name: "talent.hostile_id" }),
    ];
    for (const kind of cases) {
      const h = harness({}, undefined, { kinds: [kind] });
      const id = h.stage({
        kind,
        record_id: "dig_1",
        parameters: { items: kind.name === "talent.hostile_id" ? [{ id: "javascript:alert(1)", name: "X", role: "Y" }] : ITEMS },
      });
      expect(await h.run(), kind.name).toMatchObject({ quarantined: 1, sent: 0 });
      h.logger.expectEvent("notification_quarantined", { notification_id: id, reason: "link_invalid" });
      expect(h.provider.calls).toEqual([]);
    }
    expect(() => defineNotificationKind({ ...digest, routes: { candidate: "/candidates/{id}?token=abc" } })).toThrow(/route candidate/);
    expect(() => defineNotificationKind({ ...digest, routes: { candidate: "//evil.test/{id}" } })).toThrow(/route candidate/);
    expect(() => defineNotificationKind({ ...digest, routes: { candidate: "/candidates/{id}/{id}" } })).toThrow(/holding \{id\} at most once/);
    expect(() => defineNotificationKind({ ...digest, routes: { to_dos: "/to-dos?mine=1" } })).toThrow(/route to_dos/);
    expect(() => defineNotificationKind({ ...digest, routes: { to_dos: "/to-dos/../admin" } })).toThrow(/route to_dos/);
    expect(() => defineNotificationKind({ ...digest, routes: { candidate: "/./candidates/{id}" } })).toThrow(/route candidate/);
  });

  it("links a list page through a fixed route with no record id, in the text and as a button (3)", async () => {
    // Catches a digest item that points at a list page (to-dos, inbound applicants) having no link of its own.
    const daily = defineNotificationKind({
      ...digest,
      name: "talent.daily_lists",
      routes: { to_dos: "/to-dos", applicants: "/applicants/inbound/" },
      render: () => ({ subject: "Your day", text: ["Overdue to-dos: ", { route: "to_dos" }, ".\n"] }),
      render_html: () => [
        { paragraph: ["New applicants: ", { route: "applicants", label: "screen them" }] },
        { button: { route: "to_dos", label: "Open your to-dos" } },
      ],
    });
    const h = harness({}, undefined, { kinds: [daily] });
    h.stage({ kind: daily, record_id: "dig_1", parameters: { items: [] } });
    expect(await h.run()).toMatchObject({ sent: 1 });
    const [call] = h.provider.calls;
    // The full stop after the link is prose; the capture records the link without it.
    expect(call?.message.text).toBe(`Overdue to-dos: ${ORIGIN}/to-dos.\n\n\n${ORIGIN}/digests/dig_1`);
    expect(markup(call?.message.html ?? "").hrefs).toEqual([`${ORIGIN}/applicants/inbound/`, `${ORIGIN}/to-dos`, `${ORIGIN}/digests/dig_1`]);
    expect(call?.links).toEqual([`${ORIGIN}/to-dos`, `${ORIGIN}/digests/dig_1`, `${ORIGIN}/applicants/inbound/`]);
  });

  it("refuses a URL or an identifier anywhere but a route-built link, in the text and the html (4)", async () => {
    const quarantinedFor = async (kind: ReturnType<typeof defineNotificationKind>): Promise<string> => {
      const h = harness({}, undefined, { kinds: [kind] });
      h.stage({ kind, record_id: "dig_1", parameters: { items: ITEMS } });
      await h.run();
      expect(h.provider.calls).toEqual([]);
      return String(h.logger.expectEvent("notification_quarantined", {}).fields["reason"]);
    };
    const htmlSays = (text: string) => defineNotificationKind({ ...digest, name: "talent.html_says", render_html: () => [{ paragraph: text }] });
    const textSays = (text: string) =>
      defineNotificationKind({ ...digest, name: "talent.text_says", render: () => ({ subject: "Candidates", text: [text, { route: "candidate", id: "cand_ada" }] }) });
    expect(await quarantinedFor(htmlSays(`Candidate ${GRACE_ID} is new.`))).toBe("body_carries_identifier");
    expect(await quarantinedFor(htmlSays("Open https://crm.example.com/x"))).toBe("body_carries_link");
    expect(await quarantinedFor(defineNotificationKind({ ...digest, name: "talent.split", render_html: () => [{ paragraph: ["https:", { strong: "//crm.example.com" }] }] }))).toBe(
      "body_carries_link",
    );
    // Text in two cells is two runs a reader sees apart, never one URL.
    const cellsApart = defineNotificationKind({ ...digest, name: "talent.cells", render_html: () => [{ table: { rows: [["Scheme https:", "//crm path"]] } }] });
    const apart = harness({}, undefined, { kinds: [cellsApart] });
    apart.stage({ kind: cellsApart, record_id: "dig_1", parameters: { items: ITEMS } });
    expect(await apart.run()).toMatchObject({ sent: 1 });
    expect(await quarantinedFor(textSays(`Candidate ${GRACE_ID}: `))).toBe("body_carries_identifier");
    expect(await quarantinedFor(textSays("Also see https://crm.example.com: "))).toBe("body_carries_link");
  });

  it("sends 50 route-built links, refuses a 51st, refuses an html body past 100 KB, and bounds the prose at 4,000 characters (5)", async () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `cand_${String(i)}_${"q".repeat(40)}`, name: `Person ${String(i)}`, role: "Analyst" }));

    const fifty = harnessed();
    stageDigest(fifty, { items: many(50) });
    expect(await fifty.run()).toMatchObject({ sent: 1 });
    // The text runs past 4,000 characters with its URLs; its prose does not.
    expect(fifty.provider.calls[0]?.message.text.length).toBeGreaterThan(4000);
    expect(fifty.provider.calls[0]?.links).toHaveLength(51);

    const fiftyOne = harnessed();
    const over = stageDigest(fiftyOne, { items: many(51) });
    expect(await fiftyOne.run()).toMatchObject({ quarantined: 1, sent: 0 });
    fiftyOne.logger.expectEvent("notification_quarantined", { notification_id: over, reason: "links_over_cap" });

    const big = harnessed();
    const heavy = stageDigest(big, { items: ITEMS, note: "a".repeat(100_000) });
    expect(await big.run()).toMatchObject({ quarantined: 1 });
    big.logger.expectEvent("notification_quarantined", { notification_id: heavy, reason: "html_over_cap" });

    // A renderer repeating one link without end is held to the body bound, not only its prose.
    const repeating = defineNotificationKind({
      ...digest,
      name: "talent.repeating",
      render: () => ({ subject: "Candidates", text: ["Open ", ...Array.from({ length: 5000 }, () => ({ route: "candidate", id: "cand_ada" }))] }),
    });
    const repeats = harness({}, undefined, { kinds: [repeating] });
    const looped = repeats.stage({ kind: repeating, record_id: "dig_1", parameters: { items: ITEMS } });
    expect(await repeats.run()).toMatchObject({ quarantined: 1, sent: 0 });
    repeats.logger.expectEvent("notification_quarantined", { notification_id: looped, reason: "text_invalid" });

    const wordy = defineNotificationKind({ ...digest, name: "talent.wordy", render: () => ({ subject: "Candidates", text: ["a".repeat(4001), { route: "candidate", id: "cand_ada" }] }) });
    const long = harness({}, undefined, { kinds: [wordy] });
    const tooLong = long.stage({ kind: wordy, record_id: "dig_1", parameters: { items: ITEMS } });
    await long.run();
    long.logger.expectEvent("notification_quarantined", { notification_id: tooLong, reason: "text_invalid" });
  });

  it("logs no html, link or parameter text on a send or a refusal (8)", async () => {
    const h = harnessed();
    stageDigest(h, { items: ITEMS });
    stageDigest(h, { items: [...ITEMS, { id: "cand_z", name: "Zed Shaw", role: "Analyst" }], note: "x".repeat(100_000) }, "dig_2");
    expect(await h.run()).toMatchObject({ sent: 1, quarantined: 1 });
    const seen = JSON.stringify(h.logger.lines);
    for (const needle of ["Ada Lovelace", "Grace Hopper", "Zed Shaw", "Rear admiral", "candidates/", "cand_ada", GRACE_ID, "<p", "shortlist", ORIGIN, "xxxxxxxx"]) {
      expect(seen, needle).not.toContain(needle);
    }
  });
});

describe("the held-notification inbox window (ARCH-22d, NTF-08b)", () => {
  it("holds every relation at its settings, and each fails when its setting breaks it", () => {
    const { job: _job, ...settings } = NOTIFICATION_DRAIN;
    expect(heldNotificationTimingRelations(settings)).toEqual({ inbox_after_many_rechecks: true, inbox_inside_the_horizon: true });
    expect(heldNotificationTimingRelations({ ...settings, held_inbox_after_seconds: settings.held_recheck_seconds * 2 }).inbox_after_many_rechecks).toBe(false);
    expect(heldNotificationTimingRelations({ ...settings, held_inbox_after_seconds: settings.retry_horizon_seconds }).inbox_inside_the_horizon).toBe(false);
  });
});

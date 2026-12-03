/**
 * The reconciliation and mitigation drains on memory ports (`CONN-19`,
 * `CAP-31c`, `OBS-10`): an indeterminate effect still unknown past its window
 * logs `agent_reconcile_unresolved` and reaches the grantor; a mitigation whose
 * target moved logs `agent_mitigation_handed_off` and is never overwritten.
 * Neither line carries a canary the provider or the step saw.
 */
import { describe, expect, it } from "vitest";
import {
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  Forbidden,
  NotFound,
  createMitigationDrain,
  createReconciliationDrain,
} from "../src/index.js";
import type { EffectsPort, HeldEffect, MitigationKernelPort } from "../src/index.js";
import { captureLogger } from "../src/testing.js";

const T0 = new Date("2026-11-03T09:00:00.000Z");
const CANARY = "canary-secret-7f3a";

describe("the reconciliation drain (CONN-19)", () => {
  it("asks within the window, then posts an effect still unknown to the grantor and logs agent_reconcile_unresolved", async () => {
    let now = T0;
    const store = createMemoryHeldEffectStore();
    const held: HeldEffect = {
      held_id: "hld_01",
      app: "crm",
      capability: "send_offer",
      effect: { provider: "vendor", target: "msg_01", idempotency_key: "key_01" },
      envelope_id: "env_01",
      agent_sub: "agt_01",
      requester_sub: "usr_grantor",
      reason: "indeterminate",
      held_at: T0,
      correlation_id: "cor_01",
      reconcile_until: new Date(T0.getTime() + 24 * 3600_000),
      reservation_id: "rsv_01",
    };
    await store.hold(held);
    const effects: EffectsPort = {
      stage: async () => undefined,
      send: async () => undefined,
      record: async () => undefined,
      reconcile: async () => {
        throw new Error(`vendor down ${CANARY}`);
      },
    };
    const inbox = createMemoryInboxPort();
    const logger = captureLogger();
    const drain = createReconciliationDrain({ store, effects, inbox, logger, now: () => now });
    expect(await drain({ correlation_id: "cor_run" })).toMatchObject({ claimed: 1, unknown: 1, unresolved: 0 });
    now = new Date(T0.getTime() + 25 * 3600_000);
    expect(await drain({ correlation_id: "cor_run" })).toMatchObject({ claimed: 1, unresolved: 1 });
    expect(inbox.items).toEqual([expect.objectContaining({ kind: "reconcile_unresolved", recipient_sub: "usr_grantor", agent_sub: "agt_01", ref_id: "hld_01" })]);
    const line = logger.expectEvent("agent_reconcile_unresolved", { held_id: "hld_01", reservation_id: "rsv_01" });
    expect(line.level).toBe("error");
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
    expect(store.rows[0]?.resolved?.outcome).toBe("indeterminate");
  });
});

describe("the mitigation drain (CAP-31c)", () => {
  it("hands a moved target to the sponsor, logs agent_mitigation_handed_off and closes the envelope", async () => {
    const envelope = createMemoryEnvelopePort();
    const inbox = createMemoryInboxPort();
    const logger = captureLogger();
    const kernel: MitigationKernelPort = {
      listMandates: async () => ({
        items: [
          {
            id: "mdt_01",
            grantor_sub: "usr_grantor",
            state: "revoked",
            open_mitigations: [{ reservation_id: "rsv_01", agent_id: "agt_01", capabilities: ["crm.release_slot"], target: { resource_type: "crm.slot", id: "slot_1" } }],
          },
        ],
        total_items: 1,
      }),
      openMitigationEnvelope: async () => ({ envelope_id: "env_mit", expires_at: T0.toISOString() }),
    };
    const drain = createMitigationDrain({
      kernel,
      envelope,
      inbox,
      app: "crm",
      logger,
      now: () => T0,
      steps: [
        {
          capability: "crm.release_slot",
          readVersion: async () => CANARY,
          run: async () => "version_mismatch",

        },
      ],
    });
    expect(await drain({ correlation_id: "cor_run" })).toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1 });
    expect(inbox.items).toEqual([expect.objectContaining({ kind: "handoff", path: "mitigation", agent_sub: "agt_01", recipient_sub: "usr_grantor" })]);
    const line = logger.expectEvent("agent_mitigation_handed_off", { reservation_id: "rsv_01", reason: "version_mismatch" });
    expect(line.level).toBe("warn");
    expect(envelope.revocations).toEqual([expect.objectContaining({ envelope_id: "env_mit", reason: "revoked" })]);
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  const mandateWith = (n: number) => ({
    id: `mdt_${String(n).padStart(2, "0")}`,
    grantor_sub: "usr_grantor",
    state: "expired" as const,
    open_mitigations: [{ reservation_id: `rsv_${String(n)}`, agent_id: "agt_01", capabilities: ["crm.release_slot"], target: { resource_type: "crm.slot", id: `slot_${String(n)}` } }],
  });

  it("reads every mandate with a due mitigation, logging a run that stops at its page cap, and hands a refused one off instead of retrying it", async () => {
    const envelope = createMemoryEnvelopePort();
    const inbox = createMemoryInboxPort();
    const logger = captureLogger();
    const asked: unknown[] = [];
    const kernel: MitigationKernelPort = {
      listMandates: async (args) => {
        asked.push(args.mitigations);
        return { items: [mandateWith(args.page)], total_items: 3 };
      },
      openMitigationEnvelope: async () => {
        throw new NotFound("kernel.agent_ledger_reservation", "rsv");
      },
    };
    const drain = createMitigationDrain({ kernel, envelope, inbox, app: "crm", logger, now: () => T0, steps: [], settings: { page_size: 1, max_pages: 2 } });
    expect(await drain({ correlation_id: "cor_run" })).toMatchObject({ open: 2, handed_off: 2, retry: 0 });
    expect(asked).toEqual(["due", "due"]);
    logger.expectEvent("mitigation_drain_truncated", { pages: 2, total_items: 3 });
    expect(inbox.items).toHaveLength(2);
    logger.expectEvent("agent_mitigation_handed_off", { reservation_id: "rsv_1", reason: "refused" });
  });

  it("logs a failing mitigation step's error name and leaves it for the next run", async () => {
    const logger = captureLogger();
    const kernel: MitigationKernelPort = {
      listMandates: async () => ({ items: [mandateWith(1)], total_items: 1 }),
      openMitigationEnvelope: async () => ({ envelope_id: "env_mit", expires_at: T0.toISOString() }),
    };
    const step = {
      capability: "crm.release_slot",
      readVersion: async () => "v1",
      run: async (): Promise<"done"> => {
        throw new TypeError(CANARY);
      },
    };
    const drain = createMitigationDrain({ kernel, envelope: createMemoryEnvelopePort(), inbox: createMemoryInboxPort(), app: "crm", logger, now: () => T0, steps: [step] });
    expect(await drain({ correlation_id: "cor_run" })).toMatchObject({ retry: 1, closed: 0 });
    logger.expectEvent("agent_mitigation_step_failed", { reservation_id: "rsv_1", capability: "crm.release_slot", error_name: "TypeError" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("hands off a money mitigation under a replaced mandate unrun: the listing does not tell an ended chain from a paused agent (CAP-34e)", async () => {
    const logger = captureLogger();
    const inbox = createMemoryInboxPort();
    const refund = { reservation_id: "rsv_col", agent_id: "agt_01", capabilities: ["funding.refund_match_contribution"], target: { resource_type: "funding.purchase_request", id: "pur_a" } };
    const kernel: MitigationKernelPort = {
      listMandates: async () => ({ items: [{ id: "mdt_01", grantor_sub: "usr_grantor", state: "replaced" as const, open_mitigations: [refund] }], total_items: 1 }),
      openMitigationEnvelope: async () => ({ envelope_id: "env_mit_replaced", expires_at: T0.toISOString() }),
    };
    const ran: string[] = [];
    const step = {
      capability: "funding.refund_match_contribution",
      money: true as const,
      readVersion: async () => {
        ran.push("read");
        return "v1";
      },
      run: async () => {
        ran.push("run");
        return "done" as const;
      },
    };
    const drain = createMitigationDrain({ kernel, envelope: createMemoryEnvelopePort(), inbox, app: "funding", logger, now: () => T0, steps: [step] });
    expect(await drain({ correlation_id: "cor_replaced" })).toMatchObject({ open: 1, ran: 0, handed_off: 1 });
    expect(ran).toEqual([]);
    expect(inbox.items).toHaveLength(1);
    logger.expectEvent("refund_mitigation_handed_off", { reservation_id: "rsv_col", capability: "funding.refund_match_contribution", reason: "replaced" });
  });

  it("runs a money mitigation only once its mandate ended: on a pause it hands off unrun, and a delivered purchase hands off, each logged refund_mitigation_handed_off (CAP-34e)", async () => {
    const logger = captureLogger();
    const inbox = createMemoryInboxPort();
    let state: "active" | "expired" = "active";
    const refund = { reservation_id: "rsv_col", agent_id: "agt_01", capabilities: ["funding.refund_match_contribution"], target: { resource_type: "funding.purchase_request", id: "pur_a" } };
    const kernel: MitigationKernelPort = {
      listMandates: async () => ({ items: [{ id: "mdt_01", grantor_sub: "usr_grantor", state, open_mitigations: [refund] }], total_items: 1 }),
      openMitigationEnvelope: async () => ({ envelope_id: `env_mit_${state}`, expires_at: T0.toISOString() }),
    };
    const ran: string[] = [];
    const step = {
      capability: "funding.refund_match_contribution",
      money: true as const,
      readVersion: async () => {
        ran.push("read");
        return CANARY;
      },
      run: async () => {
        ran.push("run");
        return { hand_off: "delivered" as const };
      },
    };
    const drain = createMitigationDrain({ kernel, envelope: createMemoryEnvelopePort(), inbox, app: "funding", logger, now: () => T0, steps: [step] });
    // Paused, the mandate stands: nothing is read or run, and the grantor has it.
    expect(await drain({ correlation_id: "cor_pause" })).toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1 });
    expect(ran).toEqual([]);
    const paused = logger.expectEvent("refund_mitigation_handed_off", { reservation_id: "rsv_col", capability: "funding.refund_match_contribution", reason: "paused" });
    expect(paused.level).toBe("warn");
    // Expired, the step runs and answers that the purchase was delivered: handed off, never refunded.
    state = "expired";
    expect(await drain({ correlation_id: "cor_expired" })).toMatchObject({ ran: 0, handed_off: 1, closed: 1 });
    expect(ran).toEqual(["read", "run"]);
    logger.expectEvent("refund_mitigation_handed_off", { reason: "delivered" });
    expect(logger.events("agent_mitigation_handed_off")).toEqual([]);
    // One item per reason: the later delivered handoff is not lost behind the paused one, and a repeat of either posts nothing new.
    await drain({ correlation_id: "cor_again" });
    expect(inbox.items.map((item) => [item.kind, item.path, item.recipient_sub, item.ref_id])).toEqual([
      ["handoff", "mitigation", "usr_grantor", "mitigation:rsv_col:funding.refund_match_contribution:paused"],
      ["handoff", "mitigation", "usr_grantor", "mitigation:rsv_col:funding.refund_match_contribution:delivered"],
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("hands off a money mitigation whose act the app's admission denied, as a refund with no entry of its own is, never retrying it (CAP-31c)", async () => {
    const logger = captureLogger();
    const inbox = createMemoryInboxPort();
    const refund = { reservation_id: "rsv_col", agent_id: "agt_01", capabilities: ["funding.refund_match_contribution"], target: { resource_type: "funding.purchase_request", id: "pur_a" } };
    const kernel: MitigationKernelPort = {
      listMandates: async () => ({ items: [{ id: "mdt_01", grantor_sub: "usr_grantor", state: "expired" as const, open_mitigations: [refund] }], total_items: 1 }),
      openMitigationEnvelope: async () => ({ envelope_id: "env_mit_denied", expires_at: T0.toISOString() }),
    };
    const step = {
      capability: "funding.refund_match_contribution",
      money: true as const,
      readVersion: async () => "v1",
      // What the pipeline throws for an admission `denied`.
      run: async (): Promise<"done"> => {
        throw new Forbidden("out_of_scope");
      },
    };
    const drain = createMitigationDrain({ kernel, envelope: createMemoryEnvelopePort(), inbox, app: "funding", logger, now: () => T0, steps: [step] });
    expect(await drain({ correlation_id: "cor_denied" })).toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1, retry: 0 });
    logger.expectEvent("refund_mitigation_handed_off", { reservation_id: "rsv_col", reason: "denied" });
    expect(logger.events("agent_mitigation_step_failed")).toEqual([]);
    expect(inbox.items.map((item) => [item.kind, item.recipient_sub])).toEqual([["handoff", "usr_grantor"]]);
  });
});

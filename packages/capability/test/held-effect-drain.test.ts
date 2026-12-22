/**
 * as-fsy.11: the held-effect drain (`ARCH-22`, `DATA-14`). Each run re-runs
 * the live check per due held effect; it sends through the same
 * `EffectsPort.send` once the check passes and records the outcome, posts one
 * `held_effect` inbox item to the requester once an hour has passed since
 * `held_at`, abandons an effect whose envelope ended once the requester has
 * that item, and holds while the kernel cannot be reached. The timing
 * relations are pinned (`ARCH-22d`).
 */
import { describe, expect, it } from "vitest";
import {
  HELD_EFFECT_DRAIN,
  Indeterminate,
  RECONCILE_WINDOW_SECONDS,
  createHeldEffectDrain,
  createMemoryInboxPort,
  createReconciliationDrain,
  createMemoryHeldEffectStore,
  heldEffectInboxLatestSeconds,
} from "../src/index.js";
import type { AdmissionRegistry, AgentLedger, BudgetLedger, EffectContext, EffectResult, EffectsPort, ExternalEffect, HeldEffect, HeldEffectDrainDeps, HeldEffectStore, ReportedSpend, SpendOwner } from "../src/index.js";
import { captureLogger, createMemoryEffects } from "../src/testing.js";
import { AGENT_SUB, ENVELOPE_ID, REQUESTER_SUB, memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";

const HELD_AT = new Date("2026-05-08T18:00:00.000Z");
const minutes = (n: number): Date => new Date(HELD_AT.getTime() + n * 60_000);

function heldEffect(overrides: Partial<HeldEffect> = {}): HeldEffect {
  return {
    held_id: "hld_01",
    app: "crm",
    capability: "create_firm",
    effect: { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome" },
    envelope_id: ENVELOPE_ID,
    agent_sub: AGENT_SUB,
    requester_sub: REQUESTER_SUB,
    reason: "requester_demoted",
    held_at: HELD_AT,
    correlation_id: "cor_origin",
    ...overrides,
  };
}

function setup(options: { send?: (effect: ExternalEffect, ctx: EffectContext) => Promise<EffectResult | void> } = {}) {
  let clock = HELD_AT;
  const effects = createMemoryEffects(options.send === undefined ? {} : { send: options.send });
  const held = createMemoryHeldEffectStore({ lease_seconds: HELD_EFFECT_DRAIN.lease_seconds });
  // As the pipeline does: a held effect's intent row is staged before the effect is held.
  const store: typeof held = {
    ...held,
    hold: async (row) => {
      await effects.stage({ effect: { ...row.effect }, actor: { sub: row.agent_sub, type: "agent" }, capability: row.capability });
      return held.hold(row);
    },
  };
  const envelope = memoryEnvelope();
  const inbox = memoryInbox();
  const logger = captureLogger();
  const spend: { capability: string; principalSub: string; bucket?: string; spend: ReportedSpend; owner?: SpendOwner }[] = [];
  const budget: BudgetLedger = {
    hasRoom: async () => true,
    record: async (args) => {
      spend.push(args);
    },
  };
  const deps = (overrides: Partial<HeldEffectDrainDeps> = {}): HeldEffectDrainDeps => ({
    store,
    effects,
    envelope,
    inbox,
    budget,
    logger,
    now: () => clock,
    ...overrides,
  });
  /** One run at `at` minutes past `held_at`, each a lease apart so every held effect is due again. */
  const runAt = async (at: number, overrides: Partial<HeldEffectDrainDeps> = {}) => {
    clock = minutes(at);
    return createHeldEffectDrain(deps(overrides))({ correlation_id: `cor_run_${String(at)}` });
  };
  return { store, envelope, inbox, effects, logger, spend, deps, runAt, setClock: (at: Date) => (clock = at) };
}

describe("the held-effect drain's timing (ARCH-22d)", () => {
  it("leases a claimed effect past a run's budget plus one send", () => {
    expect(HELD_EFFECT_DRAIN.lease_seconds).toBeGreaterThan(HELD_EFFECT_DRAIN.run_budget_seconds + HELD_EFFECT_DRAIN.send_worst_case_seconds);
    expect(HELD_EFFECT_DRAIN.run_budget_seconds).toBeLessThan(HELD_EFFECT_DRAIN.period_seconds);
  });

  it("posts the inbox item within its tolerance of the hour, through a lease, the jitter and one missed run (ARCH-22a)", () => {
    expect(HELD_EFFECT_DRAIN.inbox_after_seconds).toBe(3600);
    expect(heldEffectInboxLatestSeconds()).toBeLessThanOrEqual(HELD_EFFECT_DRAIN.inbox_after_seconds + HELD_EFFECT_DRAIN.inbox_tolerance_seconds);
  });
});

describe("the held-effect drain", () => {
  it("keeps a held effect while the check holds, posts it to the requester's inbox after an hour, once, and sends it once the check passes", async () => {
    const { store, envelope, inbox, effects, logger, runAt } = setup();
    envelope.demote();
    await store.hold(heldEffect());

    expect(await runAt(10)).toMatchObject({ claimed: 1, still_held: 1, inbox_posted: 0 });
    expect(await runAt(59)).toMatchObject({ still_held: 1, inbox_posted: 0 });
    expect(inbox.items).toEqual([]);

    expect(await runAt(61)).toMatchObject({ still_held: 1, inbox_posted: 1 });
    expect(inbox.items).toEqual([
      {
        kind: "held_effect",
        app: "crm",
        ref_id: "hld_01",
        rendered: "An effect of create_firm through mailer is held: you no longer hold a role the request relied on. It is sent once the check passes.",
        recipient_sub: REQUESTER_SUB,
        // The kernel routes to this agent's sponsor when the requester is gone.
        agent_sub: AGENT_SUB,
        // The envelope's own expiry.
        deadline: new Date(4102444800 * 1000),
        correlation_id: "cor_origin",
      },
    ]);
    expect(store.rows[0]?.effect.inbox_posted_at).toEqual(minutes(61));

    expect(await runAt(70)).toMatchObject({ still_held: 1, inbox_posted: 0 });
    expect(inbox.items).toHaveLength(1);
    expect(effects.sent).toEqual([]);

    envelope.restore();
    expect(await runAt(80)).toMatchObject({ sent: 1, still_held: 0 });
    expect(effects.sent).toEqual([heldEffect().effect]);
    expect(effects.outcomes).toEqual([{ effect: heldEffect().effect, outcome: "sent" }]);
    expect(store.rows[0]?.resolved).toEqual({ outcome: "sent", at: minutes(80) });
    expect(await runAt(90)).toMatchObject({ claimed: 0 });
    expect(effects.sent).toHaveLength(1);
    expect(logger.lines.filter((line) => line.event === "held_effect_resolved").map((line) => line.fields.outcome)).toEqual(["sent"]);
  });

  it("holds a paused agent's effect until the pause lifts", async () => {
    const { store, envelope, effects, runAt } = setup();
    envelope.pause();
    await store.hold(heldEffect({ reason: "agent_paused" }));
    expect(await runAt(5)).toMatchObject({ still_held: 1 });
    envelope.restore();
    expect(await runAt(10)).toMatchObject({ sent: 1 });
    expect(effects.sent).toHaveLength(1);
  });

  it("tells the requester of a paused agent's held effect after an hour, naming the pause, and sends it once when the pause lifts", async () => {
    const { store, envelope, inbox, effects, runAt } = setup();
    envelope.pause();
    await store.hold(heldEffect({ reason: "agent_paused" }));

    expect(await runAt(59)).toMatchObject({ still_held: 1, inbox_posted: 0 });
    expect(await runAt(61)).toMatchObject({ still_held: 1, inbox_posted: 1 });
    expect(inbox.items).toEqual([
      expect.objectContaining({
        kind: "held_effect",
        ref_id: "hld_01",
        recipient_sub: REQUESTER_SUB,
        rendered: "An effect of create_firm through mailer is held: the cloud agent is paused. It is sent once the check passes.",
      }),
    ]);
    expect(effects.sent).toEqual([]);

    envelope.restore();
    expect(await runAt(75)).toMatchObject({ sent: 1, still_held: 0 });
    expect(await runAt(90)).toMatchObject({ claimed: 0 });
    expect(effects.sent).toEqual([heldEffect().effect]);
    expect(inbox.items).toHaveLength(1);
  });

  it("abandons an effect whose envelope was revoked or taken over, once the requester has the inbox item, and never sends it", async () => {
    const { store, envelope, inbox, effects, runAt } = setup();
    await envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "cor_take_over" });
    await store.hold(heldEffect({ reason: "envelope_inactive" }));

    expect(await runAt(30)).toMatchObject({ still_held: 1, abandoned: 0 });
    expect(await runAt(61)).toMatchObject({ abandoned: 1, inbox_posted: 1 });
    expect(inbox.items[0]?.rendered).toBe(
      "An effect of create_firm through mailer is held: the agent's authority for the request has ended, so it will not be sent.",
    );
    // An inactive envelope's expiry is no deadline: a day from the post.
    expect(inbox.items[0]?.deadline).toEqual(new Date(minutes(61).getTime() + 24 * 3600 * 1000));
    expect(effects.sent).toEqual([]);
    expect(effects.outcomes).toEqual([{ effect: heldEffect().effect, outcome: "failed" }]);
    expect(store.rows[0]?.resolved?.outcome).toBe("abandoned");
  });

  it("holds while the kernel cannot be reached, and posts the inbox item once it can", async () => {
    const { store, envelope, inbox, effects, logger, runAt } = setup();
    envelope.unreachable = true;
    inbox.unreachable = true;
    await store.hold(heldEffect({ reason: "kernel_unreachable" }));

    expect(await runAt(61)).toMatchObject({ still_held: 1, inbox_posted: 0 });
    expect(logger.lines).toContainEqual(
      expect.objectContaining({ event: "held_effect_inbox_failed", level: "warn", fields: expect.objectContaining({ held_id: "hld_01" }) }),
    );
    inbox.unreachable = false;
    expect(await runAt(65)).toMatchObject({ still_held: 1, inbox_posted: 1 });
    expect(inbox.items[0]?.rendered).toContain("its authority could not be confirmed");
    envelope.unreachable = false;
    expect(await runAt(70)).toMatchObject({ sent: 1 });
    expect(effects.sent).toHaveLength(1);
  });

  it("records a failed send failed and an unobserved one indeterminate, and sends neither again", async () => {
    const { store, effects, runAt } = setup({
      send: async (effect) => {
        if (effect.target === "msg_01") throw new Error("provider refused");
        throw new Error("timed out", { cause: new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key }) });
      },
    });
    await store.hold(heldEffect());
    await store.hold(heldEffect({ held_id: "hld_02", effect: { provider: "mailer", target: "msg_02", idempotency_key: "firm_frm_01_notice" } }));

    expect(await runAt(5)).toMatchObject({ failed: 1, indeterminate: 1 });
    expect(effects.outcomes.map((o) => o.outcome)).toEqual(["failed", "indeterminate"]);
    // The unobserved one stays open, marked indeterminate for the reconciliation drain (`CONN-19`).
    expect(store.rows.map((row) => row.resolved?.outcome)).toEqual(["failed", undefined]);
    expect(store.rows[1]?.effect.reason).toBe("indeterminate");
    expect(await runAt(10)).toMatchObject({ claimed: 0 });
  });

  describe("an unobserved send is kept for the reconciliation drain with its reservation (CONN-19, DATA-14)", () => {
    /** A held row carrying a mandated act's reservation: the row shape the reconciliation drain reads. */
    const reserved = (): HeldEffect => heldEffect({ reservation_id: "rsv_01" });
    const timedOut = async (effect: ExternalEffect): Promise<never> => {
      throw new Error("timed out", { cause: new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key }) });
    };
    const ledgerCalls = () => {
      const calls: { op: "settle" | "release"; reservation_id: string }[] = [];
      const ledger = {
        settle: async ({ reservation_id }: { reservation_id: string }) => {
          calls.push({ op: "settle", reservation_id });
        },
        release: async ({ reservation_id }: { reservation_id: string }) => {
          calls.push({ op: "release", reservation_id });
        },
      } as unknown as AgentLedger;
      return { calls, ledger };
    };

    for (const answer of ["sent", "failed"] as const) {
      it(`marks the timed-out row indeterminate in place, its reservation held, and reconciliation ${answer === "sent" ? "settles it once" : "releases it"}`, async () => {
        const { store, effects, logger, runAt, setClock } = setup({ send: timedOut });
        await store.hold(reserved());

        expect(await runAt(5)).toMatchObject({ claimed: 1, indeterminate: 1, sent: 0, failed: 0 });
        expect(store.rows).toHaveLength(1);
        const row = store.rows[0];
        expect(row?.resolved).toBeUndefined();
        expect(row?.effect).toMatchObject({
          held_id: "hld_01",
          reason: "indeterminate",
          reservation_id: "rsv_01",
          reconcile_until: new Date(minutes(5).getTime() + RECONCILE_WINDOW_SECONDS * 1000),
        });
        expect(effects.outcomes.map((o) => o.outcome)).toEqual(["indeterminate"]);
        logger.expectEvent("held_effect_kept_for_reconcile", { held_id: "hld_01" });
        // The held-effect drain never claims it again.
        expect(await runAt(10)).toMatchObject({ claimed: 0 });

        const { calls, ledger } = ledgerCalls();
        const reconcileEffects: EffectsPort = { ...effects, reconcile: async () => answer };
        const reconcile = createReconciliationDrain({
          store,
          effects: reconcileEffects,
          ledger,
          inbox: createMemoryInboxPort(),
          logger,
          now: () => minutes(11),
        });
        expect(calls).toEqual([]);
        expect(await reconcile({ correlation_id: "cor_reconcile" })).toMatchObject({ claimed: 1, [answer]: 1 });
        expect(calls).toEqual([{ op: answer === "sent" ? "settle" : "release", reservation_id: "rsv_01" }]);
        expect(store.rows[0]?.resolved).toEqual({ outcome: answer, at: minutes(11) });
        setClock(minutes(200));
        expect(await reconcile({ correlation_id: "cor_reconcile_again" })).toMatchObject({ claimed: 0 });
        expect(calls).toHaveLength(1);
      });
    }

    it("ends a refused send failed, resolved, and never reaches the reconciliation drain", async () => {
      const { store, effects, logger, runAt } = setup({
        send: async () => {
          throw new Error("provider refused");
        },
      });
      await store.hold(reserved());
      expect(await runAt(5)).toMatchObject({ failed: 1, indeterminate: 0 });
      expect(store.rows[0]?.resolved).toEqual({ outcome: "failed", at: minutes(5) });
      expect(store.rows[0]?.effect.reason).toBe("requester_demoted");
      expect(effects.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
      const { calls, ledger } = ledgerCalls();
      const reconcile = createReconciliationDrain({
        store,
        effects: { ...effects, reconcile: async () => "sent" },
        ledger,
        inbox: createMemoryInboxPort(),
        logger,
        now: () => minutes(11),
      });
      expect(await reconcile({ correlation_id: "cor_reconcile" })).toMatchObject({ claimed: 0 });
      expect(calls).toEqual([]);
    });

    it("posts reconcile_unresolved past the window to a requester already told the effect was held, once though the first resolve fails", async () => {
      const { store, effects, envelope, inbox, logger, runAt } = setup({ send: timedOut });
      await store.hold(reserved());
      envelope.demote();
      await runAt(61);
      envelope.restore();
      expect(await runAt(70)).toMatchObject({ indeterminate: 1 });
      let resolves = 0;
      const crashing: HeldEffectStore = {
        ...store,
        resolve: async (args) => {
          resolves += 1;
          if (resolves === 1) throw new Error("store down");
          return store.resolve(args);
        },
      };
      let clock = minutes(70 + RECONCILE_WINDOW_SECONDS / 60 + 1);
      const reconcile = createReconciliationDrain({
        store: crashing,
        effects: { ...effects, reconcile: async () => "unknown" },
        ledger: ledgerCalls().ledger,
        inbox,
        logger,
        now: () => clock,
      });
      await reconcile({ correlation_id: "cor_reconcile" });
      expect(store.rows[0]?.resolved).toBeUndefined();
      clock = new Date(clock.getTime() + 2 * 3_600_000);
      await reconcile({ correlation_id: "cor_reconcile_again" });
      expect(store.rows[0]?.resolved?.outcome).toBe("indeterminate");
      expect(inbox.items.map((item) => [item.kind, item.recipient_sub])).toEqual([
        ["held_effect", REQUESTER_SUB],
        ["reconcile_unresolved", REQUESTER_SUB],
      ]);
    });

    it("resolves an unobserved send indeterminate when the row cannot be marked, and never sends it again", async () => {
      const { store, runAt } = setup({ send: timedOut });
      await store.hold(reserved());
      const failingStore: HeldEffectStore = {
        ...store,
        markIndeterminate: async () => {
          throw new Error("store down");
        },
      };
      expect(await runAt(5, { store: failingStore })).toMatchObject({ indeterminate: 1 });
      expect(store.rows[0]?.resolved?.outcome).toBe("indeterminate");
      expect(await runAt(10)).toMatchObject({ claimed: 0 });
    });
  });

  // Catches: a held send that loses the payload and actor the intent row kept, since the held row carries identifiers alone (CAP-35).
  it("sends a held effect with the payload and actor its intent row kept, and defers it when the row cannot be read", async () => {
    const contexts: { payload: unknown; principal: unknown }[] = [];
    const { store, effects, runAt } = setup({
      send: async (effect, ctx) => {
        contexts.push({ payload: effect.payload, principal: ctx.principal });
      },
    });
    const payload = { template: "welcome" };
    await effects.stage({ effect: { ...heldEffect().effect, payload }, actor: { sub: REQUESTER_SUB, type: "user" }, capability: "create_firm" });
    await store.hold(heldEffect());

    const unreadable: EffectsPort = {
      ...effects,
      read: async () => {
        throw new Error("intent table down");
      },
    };
    expect(await runAt(5, { effects: unreadable })).toMatchObject({ sent: 0, still_held: 1 });
    expect(effects.sent).toEqual([]);

    expect(await runAt(20)).toMatchObject({ sent: 1 });
    expect(contexts).toEqual([{ payload, principal: { sub: REQUESTER_SUB, type: "user" } }]);
  });

  // Catches: a held effect sent with no payload, silently, through a port that cannot read the intent row (CAP-35).
  it("logs the provider when it sends a held effect through a port that reads no intent row", async () => {
    const { store, effects, logger, runAt } = setup();
    const { read: _read, ...unreadable } = effects;
    await store.hold(heldEffect());

    expect(await runAt(5, { effects: unreadable })).toMatchObject({ sent: 1 });
    logger.expectEvent("held_effect_sent_unread", { held_id: "hld_01", provider: "mailer" });
  });

  // Catches: a held effect whose intent row an erasure or prune removed being sent bare, with no payload and the agent as its principal (DATA-20).
  it("abandons a held effect whose intent row is gone, sending nothing", async () => {
    const { store, effects, logger, runAt } = setup();
    await store.hold(heldEffect());
    // An erasure deleted the row: the port reads nothing for this key.
    const erased: EffectsPort = { ...effects, read: async () => undefined };

    expect(await runAt(5, { effects: erased })).toMatchObject({ sent: 0, abandoned: 1, still_held: 0 });
    expect(effects.sent).toEqual([]);
    expect(store.rows[0]?.resolved?.outcome).toBe("abandoned");
    logger.expectEvent("held_effect_intent_missing", { held_id: "hld_01", provider: "mailer" });
    expect(await runAt(20)).toMatchObject({ claimed: 0 });
    expect(effects.sent).toEqual([]);
  });

  // Catches: a held effect sent with the payload and actor of an intent row another capability staged under the same key.
  it("abandons a held effect whose intent row another capability staged, sending nothing", async () => {
    const { store, effects, logger, runAt } = setup();
    await effects.stage({
      effect: { ...heldEffect().effect, payload: { template: "someone_else" } },
      actor: { sub: "usr_bob", type: "user" },
      capability: "another_capability",
    });
    await store.hold(heldEffect());

    expect(await runAt(5)).toMatchObject({ sent: 0, abandoned: 1, still_held: 0 });
    expect(effects.sent).toEqual([]);
    expect(store.rows[0]?.resolved?.outcome).toBe("abandoned");
    logger.expectEvent("held_effect_intent_missing", { held_id: "hld_01", provider: "mailer" });
  });

  it("records an effect's reported spend in the owner bucket step 7b uses, for the person the agent works for (CAP-18, CAP-18d)", async () => {
    const { store, spend, runAt } = setup({
      send: async (_effect, ctx) => {
        ctx.reportSpend({ currency: "USD", amount: "0.02" });
      },
    });
    await store.hold(heldEffect());
    await runAt(5);
    expect(spend).toEqual([
      {
        capability: "create_firm",
        principalSub: AGENT_SUB,
        bucket: `${AGENT_SUB}|${REQUESTER_SUB}`,
        spend: { currency: "USD", amount: "0.02" },
        owner: { budget_subject: REQUESTER_SUB, workload: "background" },
      },
    ]);
  });

  it("never claims an effect another run holds under lease (ARCH-22g)", async () => {
    const { store, envelope, deps, setClock } = setup();
    envelope.demote();
    await store.hold(heldEffect());
    setClock(minutes(5));
    const first = createHeldEffectDrain(deps());
    const overlapping = createHeldEffectDrain(deps());
    expect(await first({ correlation_id: "cor_a" })).toMatchObject({ claimed: 1 });
    expect(await overlapping({ correlation_id: "cor_b" })).toMatchObject({ claimed: 0 });
    setClock(new Date(minutes(5).getTime() + HELD_EFFECT_DRAIN.lease_seconds * 1000));
    expect(await overlapping({ correlation_id: "cor_c" })).toMatchObject({ claimed: 1 });
  });

  it("starts no effect past the run budget; the rest are owed again after their lease (ARCH-22e)", async () => {
    const { store, deps, setClock } = setup();
    await store.hold(heldEffect());
    await store.hold(heldEffect({ held_id: "hld_02", effect: { provider: "mailer", target: "msg_02", idempotency_key: "k2" } }));
    let tick = minutes(5).getTime();
    setClock(minutes(5));
    const drain = createHeldEffectDrain(
      deps({
        now: () => {
          const at = new Date(tick);
          tick += 30_000;
          return at;
        },
      }),
    );
    const report = await drain({ correlation_id: "cor_slow" });
    expect(report).toMatchObject({ claimed: 2, sent: 1, deferred: 1 });
    expect(store.rows[1]?.resolved).toBeUndefined();
  });

  it("refuses to build for a registry holding a money capability without the money checks' preDispatch, as the invoker refuses that registry (CAP-30g)", () => {
    const { deps } = setup();
    const registry = { all: () => [{ name: "pay_supplier", money_movement: { direction: "out" } }] } as unknown as AdmissionRegistry;
    const moneyless = { all: () => [{ name: "create_firm" }] } as unknown as AdmissionRegistry;
    expect(() => createHeldEffectDrain(deps({ registry }))).toThrow(/pay_supplier.*preDispatch/);
    expect(() => createHeldEffectDrain(deps({ registry: moneyless }))).not.toThrow();
    expect(() => createHeldEffectDrain(deps({ registry, preDispatch: async () => ({ kind: "pass" }) }))).not.toThrow();
  });

  it("posts a terminal refusal under its own inbox ref, so the held notice before it is not dropped (CAP-30g)", async () => {
    const { store, envelope, inbox, runAt } = setup();
    envelope.demote();
    await store.hold(heldEffect());
    expect(await runAt(61)).toMatchObject({ still_held: 1, inbox_posted: 1 });
    envelope.restore();
    const report = await runAt(70, { preDispatch: async () => ({ kind: "refused", reason: "payee_changed" }) });
    expect(report).toMatchObject({ failed: 1, inbox_posted: 1 });
    // The inbox is idempotent on (app, kind, ref_id): the refused notice carries its own.
    expect(inbox.items.map((item) => [item.ref_id, item.rendered])).toEqual([
      ["hld_01", "An effect of create_firm through mailer is held: you no longer hold a role the request relied on. It is sent once the check passes."],
      ["hld_01:refused", "An effect of create_firm through mailer was refused before it was sent: what it pays no longer matches what was signed or recorded. It will not be sent."],
    ]);
  });

  describe("a requester told the effect would be sent (CAP-30b)", () => {
    const told = async (world: ReturnType<typeof setup>) => {
      await world.effects.stage({ effect: heldEffect().effect, capability: "create_firm" });
      world.envelope.demote();
      await world.store.hold(heldEffect());
      expect(await world.runAt(61)).toMatchObject({ still_held: 1, inbox_posted: 1 });
      expect(world.inbox.items[0]?.rendered).toContain("It is sent once the check passes.");
    };
    const notices = (world: ReturnType<typeof setup>) => world.inbox.items.slice(1).map((item) => [item.ref_id, item.recipient_sub, item.rendered]);

    it("hears once that it will not be, when the envelope ends, though the first close fails", async () => {
      const world = setup();
      await told(world);
      await world.envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "cor_take_over" });
      const resolve = world.store.resolve.bind(world.store);
      world.store.resolve = async () => Promise.reject(new Error("the store is down"));
      await world.runAt(75);
      world.store.resolve = resolve;
      expect(await world.runAt(90)).toMatchObject({ abandoned: 1 });
      expect(notices(world)).toEqual([
        ["hld_01:refused", REQUESTER_SUB, "An effect of create_firm through mailer is held: the agent's authority for the request has ended, so it will not be sent."],
      ]);
    });

    it("keeps the effect until that notice is posted", async () => {
      const world = setup();
      await told(world);
      await world.envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "cor_take_over" });
      world.inbox.unreachable = true;
      expect(await world.runAt(75)).toMatchObject({ still_held: 1, abandoned: 0 });
      world.inbox.unreachable = false;
      expect(await world.runAt(90)).toMatchObject({ abandoned: 1 });
      expect(notices(world)).toHaveLength(1);
    });

    it("hears that the provider refused it, or that its content is gone", async () => {
      const refusing = setup({ send: async () => Promise.reject(new Error("the vendor refused")) });
      await told(refusing);
      refusing.envelope.restore();
      expect(await refusing.runAt(75)).toMatchObject({ failed: 1, inbox_posted: 1 });
      expect(notices(refusing)).toEqual([["hld_01:refused", REQUESTER_SUB, "An effect of create_firm through mailer that was held could not be sent. It will not be sent."]]);

      const erased = setup();
      await told(erased);
      erased.envelope.restore();
      expect(await erased.runAt(75, { effects: { ...erased.effects, read: async () => undefined } })).toMatchObject({ abandoned: 1, inbox_posted: 1 });
      expect(notices(erased)).toEqual([["hld_01:refused", REQUESTER_SUB, "An effect of create_firm through mailer that was held is no longer on record. It will not be sent."]]);
    });

    it("hears from reconciliation that an unobserved send had failed, once its inbox answers", async () => {
      const world = setup({ send: async () => Promise.reject(new Error("timed out", { cause: new Indeterminate({ provider: "mailer", idempotency_key: "firm_frm_01_welcome" }) })) });
      await told(world);
      world.envelope.restore();
      expect(await world.runAt(75)).toMatchObject({ indeterminate: 1 });
      let at = 140;
      const drain = createReconciliationDrain({
        store: world.store, effects: world.effects, inbox: world.inbox, logger: world.logger, now: () => minutes(at),
        steps: [{ provider: "mailer", reconcile: async () => "failed" }],
      });
      world.inbox.unreachable = true;
      expect(await drain({ correlation_id: "cor_reconcile" })).toMatchObject({ failed: 0, unrecorded: 1 });
      world.inbox.unreachable = false;
      at = 210;
      expect(await drain({ correlation_id: "cor_reconcile" })).toMatchObject({ failed: 1 });
      expect(notices(world)).toHaveLength(1);
    });
  });

  // What a database client throws: its message quotes the statement and the row (`OBS-09`).
  const CANARY = "canary-7be1-row";
  const down = async (): Promise<never> => {
    throw Object.assign(new Error(`Failed query: update effects set result = '${CANARY}'`), { name: "QueryError", code: "40001" });
  };
  const named = { error_name: "QueryError", error_code: "40001" };

  it.each<[string, Partial<HeldEffectStore>, Partial<EffectsPort>, string, object]>([
    ["the intent's read", {}, { read: down }, "held_effect_store_failed", { step: "read_intent" }],
    ["the effect's end", { resolve: down }, {}, "held_effect_store_failed", { step: "resolve" }],
  ])("names the error, never its message, when %s fails on the drain", async (_site, failingStore, failingEffects, event, fields) => {
    const { store, effects, logger, runAt } = setup();
    await store.hold(heldEffect());
    await runAt(5, { store: { ...store, ...failingStore }, effects: { ...effects, ...failingEffects } });
    logger.expectEvent(event, { ...fields, ...named });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it.each<[string, Partial<HeldEffectStore>, Partial<EffectsPort>, string, object]>([
    ["the outcome's record", {}, { record: down }, "effect_outcome_record_failed", { outcome: "sent" }],
    ["the effect's end", { resolve: down }, {}, "held_effect_store_failed", { step: "resolve" }],
  ])("names the error, never its message, when %s fails on the reconciliation drain", async (_site, failingStore, failingEffects, event, fields) => {
    const { store, effects, logger } = setup();
    await store.hold(heldEffect({ reason: "indeterminate", reconcile_until: minutes(24 * 60) }));
    await createReconciliationDrain({
      store: { ...store, ...failingStore }, effects: { ...effects, ...failingEffects }, logger, now: () => minutes(5),
      steps: [{ provider: "mailer", reconcile: async () => "sent" }],
    })({ correlation_id: "cor_reconcile" });
    logger.expectEvent(event, { ...fields, ...named });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("logs a store failure on one effect and goes on; a failing claim fails the run", async () => {
    const { store, logger, runAt } = setup();
    await store.hold(heldEffect());
    const failingResolve: HeldEffectStore = { ...store, resolve: async () => Promise.reject(new Error("db down")) };
    expect(await runAt(5, { store: failingResolve })).toMatchObject({ sent: 1 });
    expect(logger.lines).toContainEqual(expect.objectContaining({ event: "held_effect_store_failed", fields: expect.objectContaining({ step: "resolve" }) }));

    const failingClaim: HeldEffectStore = { ...store, due: async () => Promise.reject(new Error("db down")) };
    await expect(runAt(10, { store: failingClaim })).rejects.toThrow("db down");
  });
});

describe("the in-memory held-effect store", () => {
  it("takes due effects in turns by requester, oldest first within each (ARCH-22k)", async () => {
    const store = createMemoryHeldEffectStore();
    const at = (n: number) => minutes(n);
    await store.hold(heldEffect({ held_id: "a1", requester_sub: "usr_a", held_at: at(0), effect: { provider: "p", target: "t", idempotency_key: "a1" } }));
    await store.hold(heldEffect({ held_id: "a2", requester_sub: "usr_a", held_at: at(1), effect: { provider: "p", target: "t", idempotency_key: "a2" } }));
    await store.hold(heldEffect({ held_id: "a3", requester_sub: "usr_a", held_at: at(2), effect: { provider: "p", target: "t", idempotency_key: "a3" } }));
    await store.hold(heldEffect({ held_id: "b1", requester_sub: "usr_b", held_at: at(3), effect: { provider: "p", target: "t", idempotency_key: "b1" } }));
    const due = await store.due({ now: at(10), limit: 3 });
    expect(due.map((held) => held.held_id)).toEqual(["a1", "b1", "a2"]);
  });
});

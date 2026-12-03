/**
 * `CAP-18` at pipeline step 5 and step 7b: spend a handler reports through
 * `ctx.reportSpend`, and spend reported from a post-commit effect.
 * `DATA-14` puts every model call in a post-commit effect, after the step-5
 * drain, so this channel is what makes a declared cap bound anything. Pinned:
 * spend reaches `budget.record` under the capability and principal; a `send`
 * that threw still records what it reported; a failing ledger write does not
 * fail a committed invocation; no `spend_cap` charges nothing and is logged,
 * from a handler as from an effect; a string amount
 * reaches the ledger as written, and a malformed one never does.
 */
import { describe, expect, it } from "vitest";
import { Registry, SpendCapReached, createInvoker, isDecimalAmount } from "../src/index.js";
import type {
  BudgetKey,
  EffectContext,
  EffectOutcome,
  EffectsPort,
  ExternalEffect,
  InvocationContext,
  ReportedSpend,
  UnitOfWork,
} from "../src/index.js";
import { captureLogger, createMemoryBudgetLedger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** Stands for anything a credential carries: it must reach no line. */
const CANARY = "canary-7c1e-credential";

const define = (o: Parameters<typeof descriptor>[0] = {}) => new Registry().define(descriptor(o));

/** The effect the model call rides on. Identifiers only, no body (`SEC-05`). */
const EFFECT: ExternalEffect = {
  provider: "anthropic",
  target: "pair_0099",
  idempotency_key: "pair_0099",
};

/** A real number, so a zero cannot pass. */
const SPEND: ReportedSpend = { currency: "USD", amount: 0.0412 };

/** `spend_cap` makes `external` mandatory, and `external` a rate limit (`CAP-08`, `CAP-17`, `CAP-18`). */
const spending = (extra: Parameters<typeof descriptor>[0] = {}) =>
  define({
    side_effects: ["write", "external"],
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    ...extra,
  });

/** An `EffectsPort` whose `send` reports spend, then optionally throws; the provider was paid either way. */
function spendingEffects(options: { throws?: Error; reports?: ReportedSpend } = {}): EffectsPort {
  return {
    stage: async (_args: { effect: ExternalEffect; unit?: UnitOfWork }) => {},
    send: async (_effect: ExternalEffect, ctx: EffectContext): Promise<void> => {
      ctx.reportSpend(options.reports ?? SPEND);
      if (options.throws !== undefined) throw options.throws;
    },
    record: async (_args: {
      effect: ExternalEffect;
      outcome: EffectOutcome;
    }) => {},
  };
}

const stages = (ctx: InvocationContext) => ctx.dispatch(EFFECT);

describe("spend reported from a post-commit effect (CAP-18, step 7b)", () => {
  it("records it against the capability and the acting principal", async () => {
    const { ports, rec } = testPorts({ effects: spendingEffects() });
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    const out = await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(rec.spend).toHaveLength(1);
    expect(rec.spend[0]).toMatchObject({
      capability: cap.name,
      principalSub: testContext().principal.sub,
      spend: SPEND,
    });
  });

  it("records what a send reported before it threw", async () => {
    // The provider was paid and the answer never came back; a cap that forgets this stops counting on the retry loop.
    const boom = new Error("provider timed out after the request went out");
    const { ports, rec } = testPorts({ effects: spendingEffects({ throws: boom }) });
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/provider timed out/);

    expect(rec.spend).toHaveLength(1);
    expect(rec.spend[0]).toMatchObject({ capability: cap.name, spend: SPEND });
  });

  it("does not fail the invocation when the ledger write fails after the commit", async () => {
    // Unlike step 5, the work is done: raising would 500 a completed call and a retry would re-send it.
    const log = captureLogger();
    const { ports, rec } = testPorts({ effects: spendingEffects(), logger: log });
    ports.budget = {
      ...ports.budget,
      record: async () => {
        throw new Error("budget store is unreachable");
      },
    };
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    const out = await createInvoker(ports)(cap, { name: CANARY }, testContext(), meta);

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(rec.spend).toHaveLength(0);
    // Reported, with the amount, for reconciliation.
    log.expectEvent("effect_spend_record_failed");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows.at(-1)).toMatchObject({ result: "success" });
  });

  it("charges nothing for a capability that declares no spend cap", async () => {
    // Step 3 consults the aggregate only for capabilities with their own cap, so charging here would skew it.
    const log = captureLogger();
    const { ports, rec } = testPorts({ effects: spendingEffects(), logger: log });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: CANARY }, testContext(), meta);

    expect(rec.spend).toHaveLength(0);
    // Spend under no declared cap is a descriptor bug: logged, not charged (`CAP-18`).
    log.expectEvent("effect_spend_without_cap");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });
});

describe("spend reported from the handler (CAP-18, step 5)", () => {
  it("logs a handler's spend under no declared cap, charging nothing", async () => {
    // Spend under no declared cap is a descriptor bug: logged, not charged (`CAP-18`), as step 7b logs its own.
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ctx.reportSpend(SPEND);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: CANARY }, testContext(), meta);

    expect(rec.spend).toHaveLength(0);
    log.expectEvent("handler_spend_without_cap");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows.at(-1)).toMatchObject({ result: "success" });
  });

  it("logs a ledger failure the handler's own error would otherwise swallow", async () => {
    // The handler's error is the invocation's; the lost ledger write is still named, never dropped.
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    ports.budget = {
      ...ports.budget,
      record: async () => {
        throw new Error("budget store is unreachable");
      },
    };
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ctx.reportSpend(SPEND);
        throw new Error("the move failed after the provider was paid");
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/the move failed after the provider was paid/);

    log.expectEvent("handler_spend_record_failed", { currency: "USD", amount: SPEND.amount });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.spend).toHaveLength(0);
  });
});

describe("a reported amount given as a string (CAP-18)", () => {
  /** No double holds this figure, so a number in the path shows as a changed digit. */
  const EXACT = "4.08550066000000000001";

  const MALFORMED = [
    "",
    " ",
    "-1",
    "+1",
    "1e3",
    "1E-3",
    ".5",
    "5.",
    "1.2.3",
    "1,000",
    "1_000",
    "007",
    "00.5",
    " 1",
    "1 ",
    "1\n",
    "0x10",
    "NaN",
    "Infinity",
    "١٢",
    "$1",
    "9".repeat(41),
    `0.${"1".repeat(39)}`,
  ];

  /** A number is an amount only when it is finite and non-negative. */
  const NOT_AN_AMOUNT = [-1, NaN, Infinity];

  it("accepts plain non-negative decimals and nothing else", () => {
    for (const ok of ["0", "7", "10", "0.0", "0.000001", "12.50", EXACT, "9".repeat(40)]) {
      expect(isDecimalAmount(ok), ok).toBe(true);
    }
    for (const bad of MALFORMED) {
      expect(isDecimalAmount(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const notAString of [1, 0.5, null, undefined, 1n, {}]) {
      expect(isDecimalAmount(notAString)).toBe(false);
    }
  });

  it("hands an effect's string to the ledger as written", async () => {
    const reports: ReportedSpend = { currency: "USD", amount: EXACT };
    const { ports, rec } = testPorts({ effects: spendingEffects({ reports }) });
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(rec.spend).toHaveLength(1);
    expect(rec.spend[0]?.spend.amount).toBe(EXACT);
  });

  it("hands a handler's string to the ledger as written", async () => {
    const { ports, rec } = testPorts();
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ctx.reportSpend({ currency: "USD", amount: EXACT });
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(rec.spend.map((s) => s.spend.amount)).toEqual([EXACT]);
  });

  it.each([
    ["malformed string", MALFORMED],
    ["negative or non-finite number", NOT_AN_AMOUNT],
  ] as const)("keeps an effect's %s from the ledger and logs it as malformed", async (_name, amounts) => {
    for (const amount of amounts) {
      const { ports, rec } = testPorts({
        effects: spendingEffects({ reports: { currency: "USD", amount } }),
      });
      const cap = spending({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await stages(ctx);
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      });

      // The work is committed, so the invocation still succeeds (step 7b).
      await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

      expect(rec.spend, JSON.stringify(amount)).toHaveLength(0);
      const logged = rec.logs.filter((l) => l.event === "effect_spend_record_failed");
      expect(logged).toHaveLength(1);
      expect(logged[0]?.fields).toMatchObject({ currency: "USD", amount: "malformed" });
    }
  });

  it.each([
    ["a malformed string", ["1e3"], /plain non-negative decimal/],
    ["a negative or non-finite number", NOT_AN_AMOUNT, /finite and non-negative/],
  ] as const)("fails the invocation when a handler reports %s", async (_name, amounts, refusal) => {
    for (const amount of amounts) {
      const { ports, rec } = testPorts();
      const cap = spending({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          ctx.reportSpend({ currency: "USD", amount });
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      });

      await expect(
        createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
      ).rejects.toThrow(refusal);

      expect(rec.spend, String(amount)).toHaveLength(0);
      expect(rec.rows.at(-1)).toMatchObject({ result: "error" });
    }
  });

  it("logs a well-formed string amount when the ledger write fails after the commit", async () => {
    const reports: ReportedSpend = { currency: "USD", amount: EXACT };
    const { ports, rec } = testPorts({ effects: spendingEffects({ reports }) });
    ports.budget = {
      ...ports.budget,
      record: async () => {
        throw new Error("budget store is unreachable");
      },
    };
    const cap = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    const logged = rec.logs.find((l) => l.event === "effect_spend_record_failed");
    expect(logged?.fields).toMatchObject({ amount: EXACT });
  });
});

describe("the spend windows key on the owner bucket (CAP-18, CAP-17)", () => {
  const client = { sub: "svc_desk", type: "service" as const };
  const asUser = (sub: string) => testContext({ principal: client, acting_for: { sub, type: "user" } });
  /** A handler that reports `amount` and stages nothing, so step 5 records it. */
  const reporting = (amount: number) =>
    spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ctx.reportSpend({ currency: "USD", amount });
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

  it("the spend cap keys on limiterBucket(ctx)", async () => {
    const asked: BudgetKey[] = [];
    const ledger = createMemoryBudgetLedger({ now: () => new Date("2026-05-08T18:54:00.123Z") });
    const { ports, rec } = testPorts({
      principal_spend_cap: { currency: "USD", per_principal_per_day: 50 },
    });
    ports.budget = {
      hasRoom: async (args) => {
        asked.push(args.key);
        return ledger.hasRoom(args);
      },
      record: async (args) => {
        rec.spend.push(args);
        await ledger.record(args);
      },
    };
    const invoke = createInvoker(ports);

    // One user of the delegated client spends the whole cap of 5.
    await invoke(reporting(5), { name: "N" }, asUser("usr_alice"), meta);
    expect(rec.spend[0]).toMatchObject({ principalSub: "svc_desk", bucket: "svc_desk|usr_alice" });
    expect(asked).toEqual([
      { capability: "create_firm", bucket: "svc_desk|usr_alice" },
      { principal_wide: true, bucket: "svc_desk|usr_alice" },
    ]);
    await expect(invoke(reporting(1), { name: "N" }, asUser("usr_alice"), meta)).rejects.toBeInstanceOf(SpendCapReached);
    // Another user of the same client still holds a whole allowance of their own.
    await expect(invoke(reporting(1), { name: "N" }, asUser("usr_bob"), meta)).resolves.toBeDefined();
    expect(rec.spend.at(-1)).toMatchObject({ bucket: "svc_desk|usr_bob" });
  });

  it("principal_spend_cap is read from its port per call", async () => {
    let ceiling = 100;
    let reads = 0;
    const { ports } = testPorts({
      principal_spend_cap: {
        read: async () => {
          reads += 1;
          return { currency: "USD", per_principal_per_day: ceiling };
        },
      },
    });
    const seen: number[] = [];
    ports.budget = {
      hasRoom: async ({ key, cap }) => {
        if ("principal_wide" in key) seen.push(cap.per_principal_per_day);
        return cap.per_principal_per_day > 0;
      },
      record: async () => {},
    };
    const invoke = createInvoker(ports);
    await invoke(reporting(0), { name: "N" }, testContext(), meta);
    ceiling = 0;
    await expect(invoke(reporting(0), { name: "N" }, testContext(), meta)).rejects.toBeInstanceOf(SpendCapReached);
    expect(reads).toBe(2);
    expect(seen).toEqual([100, 0]);

    // A function is a port too, and a plain value stays a fixed ceiling.
    const fixed = testPorts({ principal_spend_cap: () => ({ currency: "USD", per_principal_per_day: 7 }) }).ports;
    fixed.budget = { hasRoom: async ({ cap }) => cap.per_principal_per_day > 0, record: async () => {} };
    await expect(createInvoker(fixed)(reporting(0), { name: "N" }, testContext(), meta)).resolves.toBeDefined();
  });
});

describe("a number amount with float noise is counted, never refused (CAP-18, DATA-12)", () => {
  it("records a handler's 5 * 0.0003 as 1500 micro-units and succeeds", async () => {
    const ledger = createMemoryBudgetLedger({ now: () => new Date("2026-05-08T18:54:00.123Z") });
    const { ports } = testPorts();
    ports.budget = ledger;
    const handler = spending({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        // 0.0014999999999999998 as a double.
        ctx.reportSpend({ currency: "USD", amount: 5 * 0.0003 });
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });
    await expect(createInvoker(ports)(handler, { name: "N" }, testContext(), meta)).resolves.toBeDefined();

    // 1500 + 998499 stays under one minor unit; one micro-unit more reaches it, so exactly 1500 was recorded.
    const key = { capability: "create_firm" };
    const one = { currency: "USD", per_principal_per_day: 1 };
    const principalSub = testContext().principal.sub;
    await ledger.record({ capability: "create_firm", principalSub, spend: { currency: "USD", amount: "0.998499" } });
    expect(await ledger.hasRoom({ key, principalSub, cap: one })).toBe(true);
    await ledger.record({ capability: "create_firm", principalSub, spend: { currency: "USD", amount: "0.000001" } });
    expect(await ledger.hasRoom({ key, principalSub, cap: one })).toBe(false);
  });
});

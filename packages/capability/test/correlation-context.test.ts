/**
 * `ERR-02`, `OBS-03`: the handler's context and the post-commit effect context
 * carry the invocation's correlation id from `InvocationMeta`, the same id
 * under a nested `ctx.invoke` (`CAP-02`), a separate id per concurrent
 * invocation, and read-only at run time on both, so a cast cannot rename the
 * request.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import type {
  EffectContext,
  EffectsPort,
  ExternalEffect,
  InvocationContext,
  InvocationMeta,
} from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

describe("the correlation id on the handler's context (ERR-02)", () => {
  it("is the invocation metadata's id and cannot be rewritten", async () => {
    const { ports } = testPorts();
    let seen: string | undefined;
    let writable: boolean | undefined;
    let configurable: boolean | undefined;
    let writeThrew = false;
    let after: string | undefined;

    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        seen = ctx.correlation_id;
        const held = Object.getOwnPropertyDescriptor(ctx, "correlation_id");
        writable = held?.writable;
        configurable = held?.configurable;
        try {
          // A cast is the only way past the type, which is what a handler
          // written in JavaScript, or one determined to rename its request,
          // would reach for. The run-time property is what has to refuse it.
          (ctx as { correlation_id: string }).correlation_id = "cor_spoofed";
        } catch {
          writeThrew = true;
        }
        after = ctx.correlation_id;
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(seen).toBe(meta.correlation_id);
    expect(writable).toBe(false);
    expect(configurable).toBe(false);
    expect(writeThrew).toBe(true);
    expect(after).toBe(meta.correlation_id);
  });

  it("reuses the inherited id for a nested ctx.invoke", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    let innerSeen: string | undefined;
    let outerSeen: string | undefined;

    const inner = registry.define(
      descriptor({
        name: "read_inner",
        audit_action: "crm.read_inner",
        required_scope: "crm:read",
        side_effects: ["read"],
        rest: { method: "GET", path: "/v1/inner", success: 200 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          innerSeen = ctx.correlation_id;
          return { firm: { id: "frm_inner", name: "Inner" } };
        },
      }),
    );
    const outer = registry.define(
      descriptor({
        name: "compose_outer",
        audit_action: "crm.compose_outer",
        rest: { method: "POST", path: "/v1/outer", success: 201 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          outerSeen = ctx.correlation_id;
          await ctx.invoke(inner, { name: "N" });
          return { firm: { id: "frm_outer", name: "Outer" } };
        },
      }),
    );

    await createInvoker(ports)(outer, { name: "N" }, testContext(), meta);

    expect(outerSeen).toBe(meta.correlation_id);
    expect(innerSeen).toBe(meta.correlation_id);
  });

  it("keeps two concurrent invocations on their own ids", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    let seenA: string | undefined;
    let seenB: string | undefined;

    // Both handlers stop at the gate until both have arrived, so the two
    // invocations are open at once and each context is its own, not one the
    // second invocation reused.
    let release: () => void = () => {};
    const bothArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = 0;
    const overlap = async (): Promise<void> => {
      arrived += 1;
      if (arrived === 2) release();
      await bothArrived;
    };

    const capA = registry.define(
      descriptor({
        name: "concurrent_a",
        audit_action: "crm.concurrent_a",
        rest: { method: "POST", path: "/v1/a", success: 201 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await overlap();
          seenA = ctx.correlation_id;
          return { firm: { id: "frm_a", name: "A" } };
        },
      }),
    );
    const capB = registry.define(
      descriptor({
        name: "concurrent_b",
        audit_action: "crm.concurrent_b",
        rest: { method: "POST", path: "/v1/b", success: 201 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await overlap();
          seenB = ctx.correlation_id;
          return { firm: { id: "frm_b", name: "B" } };
        },
      }),
    );

    const metaA: InvocationMeta = { ...meta, correlation_id: "cor_A" };
    const metaB: InvocationMeta = { ...meta, correlation_id: "cor_B" };
    const invoke = createInvoker(ports);
    await Promise.all([
      invoke(capA, { name: "A" }, testContext(), metaA),
      invoke(capB, { name: "B" }, testContext(), metaB),
    ]);

    expect(seenA).toBe("cor_A");
    expect(seenB).toBe("cor_B");
  });
});

describe("the correlation id on the post-commit effect context (ERR-02)", () => {
  /** Identifiers only, no body (`SEC-05`). */
  const EFFECT: ExternalEffect = {
    provider: "stripe",
    target: "pi_0099",
    idempotency_key: "firm_frm_01",
  };

  it("is the same id the handler saw and cannot be rewritten", async () => {
    let handlerSeen: string | undefined;
    let effectSeen: string | undefined;
    let writable: boolean | undefined;
    let writeThrew = false;
    let after: string | undefined;

    const effects: EffectsPort = {
      stage: async () => {},
      send: async (_effect: ExternalEffect, ctx: EffectContext) => {
        effectSeen = ctx.correlation_id;
        writable = Object.getOwnPropertyDescriptor(ctx, "correlation_id")?.writable;
        try {
          (ctx as { correlation_id: string }).correlation_id = "cor_spoofed";
        } catch {
          writeThrew = true;
        }
        after = ctx.correlation_id;
        return undefined;
      },
      record: async () => {},
    };
    const { ports } = testPorts({ effects });
    const cap = define({
      side_effects: ["write", "external"],
      rate_limit: { per_principal: "30/minute" },
      rest: { method: "POST", path: "/v1/firms", success: 201 },
      handler: async (_input: unknown, ctx: InvocationContext) => {
        handlerSeen = ctx.correlation_id;
        await ctx.dispatch(EFFECT);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(handlerSeen).toBe(meta.correlation_id);
    expect(effectSeen).toBe(meta.correlation_id);
    expect(writable).toBe(false);
    expect(writeThrew).toBe(true);
    expect(after).toBe(meta.correlation_id);
  });
});

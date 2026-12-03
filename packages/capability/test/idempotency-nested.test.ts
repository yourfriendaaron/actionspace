/**
 * `CAP-23`: a nested `ctx.invoke` claims its own key, derived from the key
 * the caller holds and the nested call's intent hash. Several different calls
 * of one capability in a request each run; a repeat of one resolves to the
 * first result; a top-level request is unchanged.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import type { InvocationContext } from "../src/index.js";
import { descriptor as baseDescriptor, meta, testContext, testPorts } from "./helpers.js";

/** A read: it carries no idempotency key of its own. */
const descriptor = (o: Parameters<typeof baseDescriptor>[0] = {}) => {
  const cap = baseDescriptor(o);
  if ((cap.side_effects as string[]).every((e) => e === "read")) {
    delete (cap as { idempotency?: unknown }).idempotency;
  }
  return cap;
};

const keyed = { ...meta, idempotency_key: "parent_01" };

/** A keyed write that counts its runs and records the key it was handed. */
function setup(calls: Array<(ctx: InvocationContext, child: any) => Promise<unknown>>) {
  const state = { runs: 0, parentRuns: 0, keys: [] as Array<string | undefined> };
  const registry = new Registry();
  const child = registry.define(
    descriptor({
      name: "create_child",
      audit_action: "crm.create_child",
      rest: { method: "POST", path: "/v1/children", success: 201 },
      handler: async (input: unknown, ctx: InvocationContext) => {
        state.runs += 1;
        state.keys.push(ctx.idempotency_key);
        return { firm: { id: `frm_${String(state.runs)}`, name: (input as { name: string }).name } };
      },
    }),
  );
  const parent = registry.define(
    descriptor({
      name: "create_parent",
      audit_action: "crm.create_parent",
      side_effects: ["read"],
      required_scope: "crm:read",
      rest: { method: "GET", path: "/v1/p-read", success: 200 },
      handler: async (_input: unknown, ctx: InvocationContext) => {
        state.parentRuns += 1;
        const out: unknown[] = [];
        for (const call of calls) out.push(await call(ctx, child));
        return { firm: { id: "frm_parent", name: JSON.stringify(out) } };
      },
    }),
  );
  return { parent, child, state, registry };
}

const call = (name: string) => (ctx: InvocationContext, child: any) =>
  ctx.invoke(child, { name }) as Promise<unknown>;

describe("CAP-23, nested calls claim derived keys", () => {
  it("runs two nested calls of one capability with different input", async () => {
    const { ports } = testPorts();
    const { parent, state } = setup([call("A"), call("B")]);

    await createInvoker(ports)(parent, { name: "N" }, testContext(), keyed);

    expect(state.runs).toBe(2);
  });

  it("runs the same nested call once and returns the first result", async () => {
    const { ports } = testPorts();
    const { parent, state } = setup([call("A"), call("A")]);

    const out = await createInvoker(ports)(parent, { name: "N" }, testContext(), keyed);

    expect(state.runs).toBe(1);
    const results = JSON.parse((out as { firm: { name: string } }).firm.name) as unknown[];
    expect(results[1]).toEqual(results[0]);
  });

  it("runs no nested call twice when the parent request is replayed", async () => {
    const { ports } = testPorts();
    const { parent, state } = setup([call("A"), call("B")]);
    const invoke = createInvoker(ports);

    await invoke(parent, { name: "N" }, testContext(), keyed);
    await invoke(parent, { name: "N" }, testContext(), keyed);

    expect(state.parentRuns).toBe(2);
    expect(state.runs).toBe(2);
  });

  it("derives a key that is deterministic, distinct per intent and within the grammar", async () => {
    const { ports, rec } = testPorts();
    const { parent, state } = setup([call("A"), call("B")]);
    const invoke = createInvoker(ports);
    await invoke(parent, { name: "N" }, testContext(), keyed);
    await invoke(parent, { name: "N" }, testContext(), keyed);

    const claims = rec.keys.filter((k) => k.op === "claim").map((k) => k.key);
    const [a, b] = state.keys;
    expect(a).not.toBe(b);
    expect(a).toMatch(/^nested:[0-9a-f]{64}$/);
    expect(new Set(claims.filter((k) => k !== "parent_01"))).toEqual(new Set([a, b]));
  });

  it("derives per parent key", async () => {
    const { ports } = testPorts();
    const { parent, state } = setup([call("A")]);
    const invoke = createInvoker(ports);
    await invoke(parent, { name: "N" }, testContext(), keyed);
    await invoke(parent, { name: "N" }, testContext(), { ...meta, idempotency_key: "parent_02" });

    expect(state.runs).toBe(2);
    expect(state.keys[0]).not.toBe(state.keys[1]);
  });

  it("derives from the parent request's key when the parent itself claims one", async () => {
    const { ports, rec } = testPorts();
    const { parent, child, state, registry } = setup([]);
    const keyedParent = registry.define(
      descriptor({
        name: "create_keyed_parent",
        audit_action: "crm.create_keyed_parent",
        rest: { method: "POST", path: "/v1/keyed-parents", success: 201 },
        handler: async (_i: unknown, ctx: InvocationContext) => {
          await ctx.invoke(child, { name: "A" });
          await ctx.invoke(child, { name: "B" });
          return { firm: { id: "frm_p", name: "P" } };
        },
      }),
    );
    void parent;
    await createInvoker(ports)(keyedParent, { name: "N" }, testContext(), keyed);

    expect(state.runs).toBe(2);
    expect(rec.keys.filter((k) => k.op === "claim" && k.capability === "create_keyed_parent")[0]?.key).toBe(
      "parent_01",
    );
  });

  it("keeps a top-level different-intent reuse a conflict, on the caller's key", async () => {
    const { ports, rec } = testPorts();
    const { child, state } = setup([]);
    const invoke = createInvoker(ports);
    await invoke(child, { name: "A" }, testContext(), keyed);

    await expect(invoke(child, { name: "B" }, testContext(), keyed)).rejects.toMatchObject({
      message: expect.stringContaining("different request"),
    });
    expect(state.runs).toBe(1);
    expect(rec.keys.filter((k) => k.op === "claim").every((k) => k.key === "parent_01")).toBe(true);
    expect(state.keys).toEqual(["parent_01"]);
  });

  it("derives level by level through a chain of two", async () => {
    const { ports, rec } = testPorts();
    const { child, state, registry } = setup([]);
    const mid = registry.define(
      descriptor({
        name: "create_mid",
        audit_action: "crm.create_mid",
        rest: { method: "POST", path: "/v1/mids", success: 201 },
        handler: async (_i: unknown, ctx: InvocationContext) => {
          await ctx.invoke(child, { name: "A" });
          await ctx.invoke(child, { name: "B" });
          return { firm: { id: "frm_m", name: "M" } };
        },
      }),
    );
    const top = registry.define(
      descriptor({
        name: "create_top",
        audit_action: "crm.create_top",
          side_effects: ["read"],
      required_scope: "crm:read",
      rest: { method: "GET", path: "/v1/t-read", success: 200 },
        handler: async (_i: unknown, ctx: InvocationContext) => {
          await ctx.invoke(mid, { name: "X" });
          await ctx.invoke(mid, { name: "Y" });
          return { firm: { id: "frm_t", name: "T" } };
        },
      }),
    );
    const invoke = createInvoker(ports);
    await invoke(top, { name: "N" }, testContext(), keyed);
    expect(state.runs).toBe(4);
    expect(new Set(state.keys).size).toBe(4);
    const mids = rec.keys.filter((k) => k.op === "claim" && k.capability === "create_mid");
    expect(mids).toHaveLength(2);

    await invoke(top, { name: "N" }, testContext(), keyed);
    expect(state.runs).toBe(4);
  });

  it("ties a nested call to its parent in the audit row and the log", async () => {
    const { ports, rec } = testPorts();
    const { parent } = setup([call("A")]);
    await createInvoker(ports)(parent, { name: "N" }, testContext(), keyed);

    const childRow = rec.rows.find((r) => r.action === "crm.create_child");
    const parentRow = rec.rows.find((r) => r.action === "crm.create_parent");
    expect(childRow?.request.correlation_id).toBe("cor_01");
    expect(childRow?.request.id).toBe(parentRow?.request.id);
    const log = rec.logs.find((l) => l.event === "idempotent_nested_key");
    expect(log?.fields).toMatchObject({
      capability: "create_child",
      invoked_by: "create_parent",
      correlation_id: "cor_01",
      request_id: "req_01",
      parent_key: "parent_01",
    });
    expect(String(log?.fields["key"])).toMatch(/^nested:/);
  });

  it("claims nothing for a nested call when the request carries no key", async () => {
    const { ports, rec } = testPorts();
    const { parent, state } = setup([call("A"), call("A")]);
    await createInvoker(ports)(parent, { name: "N" }, testContext(), meta);

    expect(state.runs).toBe(2);
    expect(rec.keys).toEqual([]);
  });
});

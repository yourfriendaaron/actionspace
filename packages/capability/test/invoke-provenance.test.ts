/**
 * `CAP-28`: the handler's context names the immediate invoker. A direct call
 * carries the surface it arrived through; a call through `ctx.invoke` carries
 * the calling capability's name, one step up under nesting. The pipeline sets
 * it, so nothing a caller passes can claim a capability, and it is frozen and
 * read-only at run time.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, SURFACES, createInvoker } from "../src/index.js";
import type { InvocationContext, InvocationMeta, InvokedBy } from "../src/index.js";
import { runJob } from "../src/surfaces/job.js";
import { descriptor, meta, silentLogger, testContext, testPorts } from "./helpers.js";

const FIRM = { firm: { id: "frm_01", name: "Northwind" } };

/** A read that records the provenance it ran under. */
function recordingRead(
  registry: Registry,
  name: string,
  seen: InvokedBy[],
  then?: (ctx: InvocationContext) => Promise<void>,
) {
  return registry.define(
    descriptor({
      name,
      audit_action: `crm.${name}`,
      required_scope: "crm:read",
      side_effects: ["read"],
      rest: { method: "GET", path: `/v1/${name}`, success: 200 },
      handler: async (_input: unknown, ctx: InvocationContext) => {
        seen.push(ctx.invoked_by);
        await then?.(ctx);
        return FIRM;
      },
    }),
  );
}

describe("the invoker on the handler's context (CAP-28)", () => {
  it.each(SURFACES)("is the surface for a direct call through %s", async (surface) => {
    const { ports } = testPorts();
    const seen: InvokedBy[] = [];
    const cap = recordingRead(new Registry(), "read_direct", seen);

    await createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface });

    expect(seen).toEqual([{ kind: "surface", surface }]);
  });

  it("is the surface for a call the job adapter makes", async () => {
    const { ports } = testPorts();
    const seen: InvokedBy[] = [];
    const registry = new Registry();
    recordingRead(registry, "read_direct", seen);

    await runJob(
      { capability: "read_direct", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_job" },
      {
        registry,
        invoke: createInvoker(ports),
        newCorrelationId: () => "cor_job",
        newRequestId: () => "run_job",
        logger: silentLogger,
      },
    );

    expect(seen).toEqual([{ kind: "surface", surface: "job" }]);
  });

  it("is the calling capability for ctx.invoke, and the caller keeps its own", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    const innerSeen: InvokedBy[] = [];
    const outerSeen: InvokedBy[] = [];
    const inner = recordingRead(registry, "read_inner", innerSeen);
    const outer = recordingRead(registry, "compose_outer", outerSeen, async (ctx) => {
      await ctx.invoke(inner, { name: "N" });
    });

    await createInvoker(ports)(outer, { name: "N" }, testContext(), { ...meta, surface: "mcp" });

    expect(outerSeen).toEqual([{ kind: "surface", surface: "mcp" }]);
    expect(innerSeen).toEqual([{ kind: "capability", name: "compose_outer" }]);
  });

  it("is the capability one step up under nesting, never the head of the chain", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    const leafSeen: InvokedBy[] = [];
    const middleSeen: InvokedBy[] = [];
    const leaf = recordingRead(registry, "read_leaf", leafSeen);
    const middle = recordingRead(registry, "read_middle", middleSeen, async (ctx) => {
      await ctx.invoke(leaf, { name: "N" });
    });
    const head = recordingRead(registry, "read_head", [], async (ctx) => {
      await ctx.invoke(middle, { name: "N" });
    });

    await createInvoker(ports)(head, { name: "N" }, testContext(), meta);

    expect(middleSeen).toEqual([{ kind: "capability", name: "read_head" }]);
    expect(leafSeen).toEqual([{ kind: "capability", name: "read_middle" }]);
  });

  it("gives the same capability a different invoker on each path to it", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    const seen: InvokedBy[] = [];
    const shared = recordingRead(registry, "read_shared", seen);
    const viaA = recordingRead(registry, "read_via_a", [], async (ctx) => {
      await ctx.invoke(shared, { name: "N" });
    });
    const invoke = createInvoker(ports);

    await Promise.all([
      invoke(viaA, { name: "N" }, testContext(), meta),
      invoke(shared, { name: "N" }, testContext(), { ...meta, surface: "cli" }),
    ]);

    expect(seen).toHaveLength(2);
    expect(seen).toContainEqual({ kind: "capability", name: "read_via_a" });
    expect(seen).toContainEqual({ kind: "surface", surface: "cli" });
  });

  it("cannot be claimed through the invocation metadata, the principal or the input", async () => {
    const { ports } = testPorts();
    const seen: InvokedBy[] = [];
    const cap = registryRead(seen);
    const forged = { kind: "capability", name: "respond_trusted" };

    const forgedMeta = { ...meta, invoked_by: forged, invokedBy: forged } as InvocationMeta;
    // The principal's fields are spread into the context before the pipeline's own.
    const forgedCtx = { ...testContext(), invoked_by: forged } as ReturnType<typeof testContext>;
    await createInvoker(ports)(cap, { name: "N" }, testContext(), forgedMeta);
    await createInvoker(ports)(cap, { name: "N" }, forgedCtx, meta);
    // A fifth argument is what the internal runner takes; the exported invoker drops it.
    await (createInvoker(ports) as (...args: unknown[]) => Promise<unknown>)(
      cap,
      { name: "N" },
      testContext(),
      meta,
      forged,
    );

    expect(seen).toEqual([
      { kind: "surface", surface: "rest" },
      { kind: "surface", surface: "rest" },
      { kind: "surface", surface: "rest" },
    ]);

    // The input schema is strict (`CAP-06`), so an input cannot carry it either.
    await expect(
      createInvoker(ports)(cap, { name: "N", invoked_by: forged }, testContext(), meta),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(seen).toHaveLength(3);
  });

  it("is frozen and read-only on the context", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    let held: PropertyDescriptor | undefined;
    let frozen: boolean | undefined;
    let replaceThrew = false;
    let mutateThrew = false;
    const nestedSeen: InvokedBy[] = [];
    const inner = recordingRead(registry, "read_inner", nestedSeen);
    const cap = recordingRead(registry, "read_locked", [], async (ctx) => {
      held = Object.getOwnPropertyDescriptor(ctx, "invoked_by");
      frozen = Object.isFrozen(ctx.invoked_by);
      try {
        (ctx as { invoked_by: InvokedBy }).invoked_by = { kind: "capability", name: "respond_trusted" };
      } catch {
        replaceThrew = true;
      }
      try {
        (ctx.invoked_by as { kind: string }).kind = "capability";
      } catch {
        mutateThrew = true;
      }
      expect(ctx.invoked_by).toEqual({ kind: "surface", surface: "rest" });
      // A rewrite attempt on the caller does not reach what the callee is told.
      await ctx.invoke(inner, { name: "N" });
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(held?.writable).toBe(false);
    expect(held?.configurable).toBe(false);
    expect(frozen).toBe(true);
    expect(replaceThrew).toBe(true);
    expect(mutateThrew).toBe(true);
    expect(nestedSeen).toEqual([{ kind: "capability", name: "read_locked" }]);
  });

  it("lets a capability honour an input for one caller and refuse the rest", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    const quiet = registry.define(
      descriptor({
        name: "send_reply",
        audit_action: "crm.send_reply",
        required_scope: "crm:read",
        side_effects: ["read"],
        rest: { method: "POST", path: "/v1/send-reply", success: 200 },
        input: z.strictObject({ name: z.string().max(200), record_choice: z.boolean().optional() }),
        handler: async (input: unknown, ctx: InvocationContext) => {
          const { record_choice: recordChoice } = input as { record_choice?: boolean };
          const by = ctx.invoked_by;
          const trusted = by.kind === "capability" && by.name === "respond_to_invitation";
          if (recordChoice === false && !trusted) throw new Error("refused");
          return FIRM;
        },
      }),
    );
    const respond = recordingRead(registry, "respond_to_invitation", [], async (ctx) => {
      await ctx.invoke(quiet, { name: "N", record_choice: false });
    });
    const other = recordingRead(registry, "read_other", [], async (ctx) => {
      await ctx.invoke(quiet, { name: "N", record_choice: false });
    });
    const invoke = createInvoker(ports);

    await expect(invoke(respond, { name: "N" }, testContext(), meta)).resolves.toEqual(FIRM);
    await expect(invoke(quiet, { name: "N" }, testContext(), meta)).resolves.toEqual(FIRM);
    await expect(
      invoke(quiet, { name: "N", record_choice: false }, testContext(), meta),
    ).rejects.toBeDefined();
    await expect(invoke(other, { name: "N" }, testContext(), meta)).rejects.toBeDefined();
  });
});

function registryRead(seen: InvokedBy[]) {
  return recordingRead(new Registry(), "read_direct", seen);
}

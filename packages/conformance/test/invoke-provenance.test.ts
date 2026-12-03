/**
 * Joins `contracts/capability.md` `CAP-28` to the invoker: the rule's worked
 * shapes satisfy `InvokedBySchema`, one per kind, and so does what the
 * reference runtime puts on a handler's context for a direct call on every
 * surface and for a nested `ctx.invoke`.
 *
 * The runtime is imported by relative path because this pack must not depend
 * on `@yourfriendaaron/capability`; test code is never published.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { InvokedBySchema } from "../src/index.js";
import { Registry, SURFACES, createInvoker } from "../../capability/src/index.js";
import type { InvocationContext } from "../../capability/src/index.js";
import { descriptor, meta, testContext, testPorts } from "../../capability/test/helpers.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const CONTRACT = readFileSync(join(REPO, "contracts", "capability.md"), "utf8");

/** `CAP-28`'s own text: from its label to the next section heading. */
function rule(): string {
  const start = CONTRACT.indexOf("`CAP-28` ·");
  if (start === -1) throw new Error("contracts/capability.md carries no `CAP-28` rule.");
  const end = CONTRACT.indexOf("\n## ", start);
  return CONTRACT.slice(start, end === -1 ? undefined : end);
}

/** Every ```json fence in the rule, parsed, in document order. */
function workedShapes(): unknown[] {
  return [...rule().matchAll(/```json\n([\s\S]*?)```/g)].map(
    (m) => JSON.parse(m[1] ?? "") as unknown,
  );
}

/** A read that records the raw provenance value its handler was given. */
function recording(
  registry: Registry,
  name: string,
  seen: unknown[],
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
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    }),
  );
}

describe("contracts/capability.md CAP-28", () => {
  it("names the field and works one shape per kind, each satisfying the schema", () => {
    expect(rule()).toContain("`ctx.invoked_by`");
    const shapes = workedShapes().map((shape) => InvokedBySchema.parse(shape));
    expect(shapes.map((shape) => shape.kind).sort()).toEqual(["capability", "surface"]);
  });

  it("the schema's surfaces are the runtime's (CAP-15)", () => {
    for (const surface of SURFACES) {
      expect(InvokedBySchema.safeParse({ kind: "surface", surface }).success).toBe(true);
    }
    expect(InvokedBySchema.safeParse({ kind: "surface", surface: "internal" }).success).toBe(false);
  });

  it("refuses a shape that mixes the kinds or names no invoker", () => {
    const refused: unknown[] = [
      { kind: "surface", surface: "rest", name: "approve_invoice" },
      { kind: "capability", name: "approve_invoice", surface: "rest" },
      { kind: "capability" },
      { kind: "capability", name: "" },
      { kind: "capability", name: "Approve Invoice" },
      { kind: "surface" },
      { kind: "job" },
      "rest",
      null,
    ];
    for (const shape of refused) {
      expect(InvokedBySchema.safeParse(shape).success, JSON.stringify(shape)).toBe(false);
    }
  });
});

describe("the runtime's ctx.invoked_by against CAP-28", () => {
  it.each(SURFACES)("a direct call through %s is that surface", async (surface) => {
    const { ports } = testPorts();
    const seen: unknown[] = [];
    const cap = recording(new Registry(), "read_direct", seen);

    await createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface });

    expect(seen.map((value) => InvokedBySchema.parse(value))).toEqual([{ kind: "surface", surface }]);
  });

  it("a nested call is the capability one step up, on every level", async () => {
    const { ports } = testPorts();
    const registry = new Registry();
    const seen: unknown[] = [];
    const leaf = recording(registry, "read_leaf", seen);
    const middle = recording(registry, "read_middle", seen, async (ctx) => {
      await ctx.invoke(leaf, { name: "N" });
    });
    const head = recording(registry, "read_head", seen, async (ctx) => {
      await ctx.invoke(middle, { name: "N" });
    });

    await createInvoker(ports)(head, { name: "N" }, testContext(), { ...meta, surface: "mcp" });

    expect(seen.map((value) => InvokedBySchema.parse(value))).toEqual([
      { kind: "surface", surface: "mcp" },
      { kind: "capability", name: "read_head" },
      { kind: "capability", name: "read_middle" },
    ]);
  });
});

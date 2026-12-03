/**
 * The handler is withheld from what `define()`, `get()` and `all()` return:
 * `CAP-02` says a surface never reaches past the capability layer, and a
 * public `cap.handler` would let a surface holding a verified context skip
 * every pipeline step. `tsc` checks the type-level half; at run time
 * `conceal` keeps the function in a module-private `WeakMap`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import * as pkg from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const reg = () => new Registry();

describe("define() withholds the handler at run time", () => {
  it("requires a scope before a descriptor can be registered", () => {
    const { required_scope: scope, ...withoutScope } = descriptor();
    if (false) {
      // @ts-expect-error CAP-07: a descriptor without one scope is not representable.
      reg().define(withoutScope);
    }
    expect(scope).toBe("crm:firm.create");
  });

  it("carries no handler property on the value it returns", () => {
    // Assert the subject first: an absence test over an empty object passes for the wrong reason.
    const cap = reg().define(descriptor());
    expect(cap.name).toBe("create_firm");
    expect(cap.required_scope).toBe("crm:firm.create");
    expect("handler" in cap).toBe(false);
    expect((cap as { handler?: unknown }).handler).toBeUndefined();
    expect(Object.keys(cap)).not.toContain("handler");
  });

  it("carries none on what get() and all() hand back either", () => {
    // Three exits from the registry; the hole need only be open in one.
    const r = reg();
    r.define(descriptor());
    expect("handler" in (r.get("create_firm") as object)).toBe(false);
    expect("handler" in (r.all()[0] as object)).toBe(false);
  });

  it("returns a different object from the literal, and registers that one", () => {
    // The author's literal keeps its handler; what `define()` returns is a different object.
    const literal = descriptor();
    const cap = reg().define(literal);
    expect(cap).not.toBe(literal);
    expect(typeof literal.handler).toBe("function");
  });

  it("still runs the handler through the pipeline", () => {
    // The containment must not take the implementation with it.
    const { ports } = testPorts();
    return expect(
      createInvoker(ports)(reg().define(descriptor()), { name: "N" }, testContext(), meta),
    ).resolves.toEqual({ firm: { id: "frm_01", name: "N" } });
  });

  it("keeps two capabilities' handlers apart", () => {
    // One WeakMap holds every handler; a key collision would run the wrong one.
    const r = reg();
    const a = r.define(
      descriptor({
        name: "create_firm",
        output: z.object({ which: z.string() }),
        handler: async () => ({ which: "a" }),
      }),
    );
    const b = r.define(
      descriptor({
        name: "update_firm",
        audit_action: "crm.update_firm",
        rest: { method: "POST", path: "/v1/firms/update" },
        output: z.object({ which: z.string() }),
        handler: async () => ({ which: "b" }),
      }),
    );
    const { ports } = testPorts();
    const invoke = createInvoker(ports);
    return Promise.all([
      invoke(a, { name: "N" }, testContext(), meta),
      invoke(b, { name: "N" }, testContext(), meta),
    ]).then(([first, second]) => {
      expect(first).toEqual({ which: "a" });
      expect(second).toEqual({ which: "b" });
    });
  });
});

describe("the reader is not reachable from the package root", () => {
  it("exports neither handlerOf, conceal nor any other handler reader", () => {
    // Containment is the package's `exports` map, as for `buildAuthzContext`.
    // Assert the subject first: an absence test over an empty module passes for the wrong reason.
    expect(Object.keys(pkg)).toContain("define");
    expect(Object.keys(pkg)).toContain("createInvoker");
    expect(Object.keys(pkg)).not.toContain("conceal");
    // A renamed reader would walk past a check by name.
    expect(Object.keys(pkg).filter((name) => /handler/i.test(name))).toEqual([]);
  });
});

describe("an unregistered descriptor cannot be invoked", () => {
  it("refuses at the invocation boundary before touching any collaborator", async () => {
    // Reachable only by a cast or JavaScript; refused before step 2, not after admission.
    const { ports, rec } = testPorts();
    const forged = descriptor() as unknown as Parameters<ReturnType<typeof createInvoker>>[0];
    await expect(
      createInvoker(ports)(forged, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/no handler is held for this descriptor/);
    expect(rec.rows).toEqual([]);
    expect(rec.units).toEqual([]);
    expect(rec.logs).toEqual([]);
  });

  it("refuses a copy of a registered descriptor, because only the exact registered value is valid", async () => {
    const { ports, rec } = testPorts();
    const copied = { ...reg().define(descriptor()) } as Parameters<ReturnType<typeof createInvoker>>[0];
    await expect(
      createInvoker(ports)(copied, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/Only define\(\) produces a RegisteredCapability/);
    expect(rec.rows).toEqual([]);
    expect(rec.units).toEqual([]);
  });
});

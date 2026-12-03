/**
 * The descriptor `contracts/capability.md` prints verbatim is one `define()`
 * accepts; the defaults it relies on are pinned.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { approveInvoice, exampleRegistry } from "../src/example.js";

const registry = exampleRegistry;

describe("the contract's minimal descriptor", () => {
  it("is registered, which means define() accepted it", () => {
    expect(registry.get("approve_invoice")).toBe(approveInvoice);
  });

  it("is printed verbatim on the contract's first page", () => {
    const source = readFileSync(new URL("../src/example.ts", import.meta.url), "utf8");
    const region = source.slice(
      source.indexOf("// BEGIN EXAMPLE\n") + "// BEGIN EXAMPLE\n".length,
      source.indexOf("// END EXAMPLE"),
    );
    const contract = readFileSync(
      new URL("../../../contracts/capability.md", import.meta.url),
      "utf8",
    );
    expect(region.length).toBeGreaterThan(100);
    expect(contract).toContain(region);
    // "Page one": before the first hard rule.
    expect(contract.indexOf(region)).toBeLessThan(contract.indexOf("## Hard rules"));
  });

  it("gets every default define() fills", () => {
    // CAP-09: <resource_type's domain>.<name>.
    expect(approveInvoice.audit_action).toBe("billing.approve_invoice");
    // CAP-15: mcp, job, cli, and rest because a binding exists.
    expect([...approveInvoice.surfaces].sort()).toEqual(["cli", "job", "mcp", "rest"]);
    // CAP-17: the write tier.
    expect(approveInvoice.rate_limit).toEqual({ per_principal: "120/minute" });
    // API-07: a POST that names an existing resource is not a create, so 200.
    expect(approveInvoice.rest).toEqual({
      method: "POST",
      path: "/v1/invoices/{invoice_id}/approval",
      success: 200,
    });
    expect(approveInvoice.failure_states).toEqual([]);
    expect(approveInvoice.lifecycle).toBe("active");
    expect(approveInvoice.idempotency).toBeUndefined();
  });

  it("declares what no default can know", () => {
    expect(approveInvoice.resource_type).toBe("billing.invoice");
    // CAP-26: the subject comes from the input, so denial and error rows carry it.
    expect(approveInvoice.resource_id_path).toBe("invoice_id");
    // CAP-22: a write naming an existing resource declares its stance.
    expect(approveInvoice.concurrency).toEqual({ expected_version: "expected_updated_at" });
  });

  it("closes its input object, which is the only shape that reaches the snapshot", () => {
    const row = registry.serialize().find((c) => c.name === "approve_invoice");
    const input = row?.input as { additionalProperties?: unknown };
    expect(input.additionalProperties).toBe(false);
  });
});

/**
 * The serialized row projects the registered capability field for field, so
 * a new descriptor field cannot be dropped or pinned to a constant.
 */
describe("serialize() projects the descriptor, not a hand-copied subset", () => {
  /** Code-point order, matching `serialize()`'s own comparators. */
  const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  /** The only transformations `serialize()` may apply; everything else compares as declared. */
  const NORMALIZE: Record<string, () => unknown> = {
    // Sorted, so a source reshuffle is not a snapshot diff.
    side_effects: () => [...approveInvoice.side_effects].sort(byCodePoint),
    surfaces: () => [...approveInvoice.surfaces].sort(byCodePoint),
    failure_states: () =>
      [...approveInvoice.failure_states].sort((a, b) => byCodePoint(a.code, b.code)),
    // JSON Schema projection is why `CAP-06` wants `z.strictObject()`, not `.refine()`.
    input: () => z.toJSONSchema(approveInvoice.input, { io: "input" }),
    output: () => z.toJSONSchema(approveInvoice.output, { io: "output" }),
  };

  it("carries every declared field as declared, and every absent one resolved", () => {
    const row = registry.serialize().find((c) => c.name === "approve_invoice");
    expect(row).toBeDefined();
    const serialized = row as unknown as Record<string, unknown>;

    // `conceal()` strips only `handler`.
    const declared = Object.keys(approveInvoice);
    // A walk over an empty key list would pass every assertion below.
    expect(declared.length).toBeGreaterThan(14);
    expect(declared).not.toContain("handler");

    for (const key of declared) {
      expect(Object.hasOwn(serialized, key), `serialize() drops ${key}`).toBe(true);
      const expected =
        NORMALIZE[key] === undefined ?
          (approveInvoice as unknown as Record<string, unknown>)[key]
        : NORMALIZE[key]();
      expect(serialized[key], `serialize() rewrites ${key}`).toEqual(expected);
    }

    // Absent fields serialize as null, so a pinned constant fails here. The
    // one non-descriptor field is the app's level (`CAP-14`), asserted below.
    const absent = Object.keys(serialized).filter(
      (k) => !declared.includes(k) && k !== "compat_level",
    );
    expect(absent.length).toBeGreaterThan(5);
    for (const key of absent) {
      expect(serialized[key], `absent ${key} resolved wrong`).toBeNull();
    }
  });

  it("records the app's compatibility level beside the descriptor's fields (CAP-14)", () => {
    const row = registry.serialize().find((c) => c.name === "approve_invoice");
    expect(row?.compat_level).toBe(registry.compatLevel);
  });
});

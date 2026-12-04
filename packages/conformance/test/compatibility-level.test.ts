/**
 * `API-15a`, `CAP-14`. The committed reference registry's snapshot records its
 * compatibility level; a breaking input or capability delta beside an unchanged
 * level is refused and the report names the delta, and the same delta passes
 * once the level rises. Output schemas widen freely and are not read.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkCompatibilityLevel, classifyBreakingDelta, classifyRegistryDelta, stableStringify } from "../src/index.js";

type Row = Record<string, unknown>;
type Schema = { properties?: Record<string, Schema>; required?: string[]; enum?: unknown[] };

const committed = JSON.parse(
  readFileSync(new URL("./capability-snapshot.json", import.meta.url), "utf8"),
) as Row[];

function withLevel(level: number, rows: Row[] = committed): Row[] {
  return rows.map((row) => ({ ...row, compat_level: level }));
}

function changed(name: string, over: Row): Row[] {
  return committed.map((row) => (row["name"] === name ? { ...row, ...over } : row));
}

function withInput(name: string, rebuild: (input: Schema) => Schema): Row[] {
  return committed.map((row) =>
    row["name"] === name ? { ...row, input: rebuild(structuredClone(row["input"] as Schema)) } : row,
  );
}

const kinds = (previous: Row[], current: Row[]): string[] =>
  classifyBreakingDelta(previous, current).map((delta) => delta.kind);

describe("the compatibility check over the committed snapshot", () => {
  it("passes an unchanged snapshot and reads its level", () => {
    const verdict = checkCompatibilityLevel({ previous: committed, current: committed });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.currentLevel).toBe(1);
    expect(verdict.breaking).toEqual([]);
  });

  it("refuses a removed capability at the unchanged level, naming it", () => {
    const current = committed.filter((row) => row["name"] !== "approve_invoice");
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("capability_removed");
    expect(verdict.report).toContain("approve_invoice");
    expect(verdict.report).toContain("API-15a");
  });

  it("refuses a renamed capability the same way, since it is a removal and an addition", () => {
    const current = committed.map((row) =>
      row["name"] === "approve_invoice" ? { ...row, name: "approve_invoice_v2" } : row,
    );
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(kinds(committed, current)).toEqual(["capability_removed"]);
    expect(verdict.report).toContain("approve_invoice");
  });

  it("refuses a removed input field", () => {
    const current = withInput("list_invoice_files", (input) => {
      const properties = { ...(input.properties ?? {}) };
      delete properties["invoice_id"];
      return { ...input, properties };
    });
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("input_field_removed");
    expect(verdict.report).toContain("input.invoice_id");
  });

  it("refuses an optional input made required", () => {
    const current = withInput("list_invoice_files", (input) => ({
      ...input,
      required: [...(input.required ?? []), "page"],
    }));
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("input_field_required");
    expect(verdict.report).toContain("input.page");
  });

  it("refuses a narrowed enum", () => {
    const current = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        page_size: { ...input.properties?.["page_size"], enum: [10, 20] },
      },
    }));
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("enum_narrowed");
    expect(verdict.report).toContain("page_size");
    expect(verdict.report).toContain("lost");
  });

  it("refuses tightened validation", () => {
    const current = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        invoice_id: { ...input.properties?.["invoice_id"], minLength: 27 },
      },
    }));
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("validation_tightened");
    expect(verdict.report).toContain("minLength");
  });

  it("passes an input type widened to accept null, and refuses one narrowed", () => {
    const widened = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        invoice_id: { ...input.properties?.["invoice_id"], type: ["string", "null"] },
      },
    }));
    expect(checkCompatibilityLevel({ previous: committed, current: widened }).ok).toBe(true);

    const narrowed = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        invoice_id: { ...input.properties?.["invoice_id"], type: "integer" },
      },
    }));
    const verdict = checkCompatibilityLevel({ previous: committed, current: narrowed });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("validation_tightened");
  });

  it("passes an added optional field, a widened enum and a new capability", () => {
    const current = changed("list_invoice_files", {
      input: {
        ...(committed.find((row) => row["name"] === "list_invoice_files")?.["input"] as Schema),
        properties: {
          ...((committed.find((row) => row["name"] === "list_invoice_files")?.["input"] as Schema).properties ?? {}),
          note: { type: "string" },
          page_size: {
            ...((committed.find((row) => row["name"] === "list_invoice_files")?.["input"] as Schema).properties?.["page_size"]),
            enum: [10, 20, 30, 40, 50, 60],
          },
        },
      },
    });
    const added = [
      { compat_level: 1, name: "list_widgets", title: "List widgets", input: { type: "object" } },
      ...current,
    ];
    const verdict = checkCompatibilityLevel({ previous: committed, current: added });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.breaking).toEqual([]);
  });

  it("ignores an output schema that widens, and refuses an output field removed", () => {
    const row = committed.find((candidate) => candidate["name"] === "approve_invoice");
    const output = structuredClone(row?.["output"]) as Schema & { properties?: Record<string, Schema> };
    const widened = changed("approve_invoice", {
      output: {
        ...output,
        properties: { ...(output.properties ?? {}), receipt_url: { type: "string" } },
      },
    });
    expect(checkCompatibilityLevel({ previous: committed, current: widened }).ok).toBe(true);

    const invoice = output.properties?.["invoice"] as Schema | undefined;
    const narrowed = changed("approve_invoice", {
      output: {
        ...output,
        properties: {
          ...(output.properties ?? {}),
          invoice: {
            ...invoice,
            properties: Object.fromEntries(
              Object.entries(invoice?.properties ?? {}).filter(([name]) => name !== "state"),
            ),
          },
        },
      },
    });
    const verdict = checkCompatibilityLevel({ previous: committed, current: narrowed });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("output_field_removed");
    expect(verdict.report).toContain("output.invoice.state");
  });

  it("passes the same breaking delta once the level rises", () => {
    const narrowed = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        page_size: { ...input.properties?.["page_size"], enum: [10, 20] },
      },
    }));
    const current = withLevel(2, narrowed);
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.previousLevel).toBe(1);
    expect(verdict.currentLevel).toBe(2);
    expect(verdict.report).toContain("API-15a");
  });

  it("still fails a breaking delta when the level falls", () => {
    const narrowed = withInput("list_invoice_files", (input) => ({
      ...input,
      properties: {
        ...(input.properties ?? {}),
        page_size: { ...input.properties?.["page_size"], enum: [10, 20] },
      },
    }));
    const verdict = checkCompatibilityLevel({
      previous: withLevel(2),
      current: withLevel(1, narrowed),
    });
    expect(verdict.ok).toBe(false);
  });

  it("fails a snapshot whose rows disagree on the level", () => {
    const current = committed.map((row, index) => ({
      ...row,
      compat_level: index === 0 ? 2 : 1,
    }));
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(" ")).toContain("different compat_level");
  });

  it("fails a snapshot that records no level at all", () => {
    const current = committed.map(({ compat_level: _level, ...row }) => row);
    const verdict = checkCompatibilityLevel({ previous: committed, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(" ")).toContain("compat_level");
  });
});

describe("the breaking classifier walks nested schemas and unions", () => {
  function probe(input: unknown, over: Row = {}): Row {
    return { compat_level: 1, name: "probe", output: { type: "object" }, ...over, input };
  }
  function deltas(from: unknown, to: unknown): ReturnType<typeof classifyBreakingDelta> {
    return classifyBreakingDelta([probe(from)], [probe(to)]);
  }
  const kinds = (from: unknown, to: unknown): string[] => deltas(from, to).map((delta) => delta.kind);
  const paths = (from: unknown, to: unknown): string[] => deltas(from, to).map((delta) => delta.path);

  it("reads a union whose members carry their keys in another order as unchanged", () => {
    // A live row keeps declaration order; the committed snapshot sorts keys.
    const declared = {
      type: "object",
      properties: {
        voucher_id: {
          default: null,
          anyOf: [{ type: "string", minLength: 26, maxLength: 26, pattern: "^[0-9A-Z]{26}$" }, { type: "null" }],
        },
        currency: { type: "string", enum: [{ label: "Euro", code: "EUR" }] },
      },
    };
    const sorted = JSON.parse(stableStringify(declared)) as unknown;
    expect(deltas(sorted, declared)).toEqual([]);
    expect(deltas(declared, sorted)).toEqual([]);
    expect(checkCompatibilityLevel({ previous: [probe(sorted)], current: [probe(declared)] }).ok).toBe(true);
    expect(classifyRegistryDelta([probe(sorted)], [probe(declared)])).toEqual([]);
  });

  it("refuses a nested field removed", () => {
    const from = { type: "object", properties: { filter: { type: "object", properties: { firm_id: { type: "string" }, state: { type: "string" } } } } };
    const to = { type: "object", properties: { filter: { type: "object", properties: { state: { type: "string" } } } } };
    expect(kinds(from, to)).toContain("input_field_removed");
    expect(paths(from, to)).toContain("input.filter.firm_id");
  });

  it("refuses a nested field made required", () => {
    const from = { type: "object", properties: { filter: { type: "object", properties: { firm_id: { type: "string" } }, required: [] } }, required: ["filter"] };
    const to = { type: "object", properties: { filter: { type: "object", properties: { firm_id: { type: "string" } }, required: ["firm_id"] } }, required: ["filter"] };
    expect(kinds(from, to)).toContain("input_field_required");
    expect(paths(from, to)).toContain("input.filter.firm_id");
  });

  it("refuses an enum narrowed under an array's items", () => {
    const from = { type: "object", properties: { tags: { type: "array", items: { type: "string", enum: ["a", "b"] } } } };
    const to = { type: "object", properties: { tags: { type: "array", items: { type: "string", enum: ["a"] } } } };
    expect(kinds(from, to)).toContain("enum_narrowed");
    expect(paths(from, to)).toContain("input.tags[].enum");
  });

  it("refuses a $ref target tightened", () => {
    const from = { type: "object", $defs: { Filter: { type: "object", properties: { q: { type: "string" } } } }, $ref: "#/$defs/Filter" };
    const to = { type: "object", $defs: { Filter: { type: "object", properties: { q: { type: "string", minLength: 2 } } } }, $ref: "#/$defs/Filter" };
    expect(kinds(from, to)).toContain("validation_tightened");
    expect(paths(from, to)).toContain("input.q.minLength");
  });

  it("refuses allOf added", () => {
    const from = { type: "object", properties: { q: { type: "string" } } };
    const to = { ...from, allOf: [{ properties: { q: { minLength: 2 } } }] };
    expect(kinds(from, to)).toContain("validation_tightened");
    expect(paths(from, to)).toContain("input.allOf");
  });

  it("refuses an anyOf variant tightened, and a same-length swap", () => {
    const from = { anyOf: [{ type: "string" }, { type: "integer" }] };
    const tightened = { anyOf: [{ type: "string", minLength: 2 }, { type: "integer" }] };
    expect(kinds(from, tightened)).toContain("validation_tightened");
    expect(paths(from, tightened)).toContain("input.anyOf");

    const swapped = { anyOf: [{ type: "integer" }, { type: "string" }] };
    expect(kinds(from, swapped)).toContain("validation_tightened");
  });

  it("refuses a oneOf variant swapped at the same length", () => {
    const from = { oneOf: [{ type: "string" }, { type: "integer" }] };
    const swapped = { oneOf: [{ type: "integer" }, { type: "boolean" }] };
    expect(kinds(from, swapped)).toContain("validation_tightened");
    expect(paths(from, swapped)).toContain("input.oneOf");
  });

  it("refuses multipleOf added", () => {
    expect(kinds({ type: "integer" }, { type: "integer", multipleOf: 5 })).toContain("validation_tightened");
    expect(paths({ type: "integer" }, { type: "integer", multipleOf: 5 })).toContain("input.multipleOf");
  });

  it("refuses top-level additionalProperties: false", () => {
    const from = { type: "object", properties: {} };
    const to = { type: "object", properties: {}, additionalProperties: false };
    expect(kinds(from, to)).toContain("validation_tightened");
    expect(paths(from, to)).toContain("input.additionalProperties");
  });

  it("refuses an enum narrowed inside additionalProperties", () => {
    const from = {
      type: "object",
      additionalProperties: { type: "string", enum: ["a", "b"] },
    };
    const to = {
      type: "object",
      additionalProperties: { type: "string", enum: ["a"] },
    };
    expect(kinds(from, to)).toContain("enum_narrowed");
    expect(paths(from, to)).toContain("input.additionalProperties.enum");
  });

  it("refuses additionalProperties turning true into a schema", () => {
    const from = { type: "object", additionalProperties: true };
    const to = { type: "object", additionalProperties: { type: "string" } };
    expect(kinds(from, to)).toContain("validation_tightened");
    expect(paths(from, to)).toContain("input.additionalProperties");
  });
});

describe("the breaking classifier reads the REST binding and the output schema", () => {
  function probe(input: unknown, over: Row = {}): Row {
    return { compat_level: 1, name: "probe", output: { type: "object" }, ...over, input };
  }
  function deltas(previous: Row, current: Row): ReturnType<typeof classifyBreakingDelta> {
    return classifyBreakingDelta([previous], [current]);
  }

  it("refuses a REST path that moved", () => {
    const found = deltas(
      probe({ type: "object" }, { rest: { method: "POST", path: "/v1/a" } }),
      probe({ type: "object" }, { rest: { method: "POST", path: "/v1/b" } }),
    );
    expect(found.map((delta) => delta.kind)).toContain("rest_route_changed");
    expect(found.map((delta) => delta.path)).toContain("rest");
  });

  it("refuses a REST method that moved", () => {
    const found = deltas(
      probe({ type: "object" }, { rest: { method: "POST", path: "/v1/a" } }),
      probe({ type: "object" }, { rest: { method: "PUT", path: "/v1/a" } }),
    );
    expect(found.map((delta) => delta.kind)).toContain("rest_route_changed");
  });

  it("refuses an output field removed, nested included", () => {
    const output = {
      type: "object",
      properties: {
        invoice: {
          type: "object",
          properties: { id: { type: "string" }, state: { type: "string" } },
        },
      },
    };
    const removed = structuredClone(output) as Schema & {
      properties: Record<string, Schema & { properties: Record<string, Schema> }>;
    };
    delete removed.properties["invoice"]?.properties["state"];
    const found = deltas(
      probe({ type: "object" }, { output }),
      probe({ type: "object" }, { output: removed }),
    );
    expect(found.map((delta) => delta.kind)).toContain("output_field_removed");
    expect(found.map((delta) => delta.path)).toContain("output.invoice.state");
  });
});

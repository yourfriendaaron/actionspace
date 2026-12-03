/**
 * A metric (`CAP-06`, `API-10`): the input refuses a period past the cap and
 * a zone that is not IANA's, `define()` refuses a metric with no series cap
 * or with a dimension its output does not declare, or with no definition,
 * owner or version; every result carries its definition, `as_of` and whose
 * records it counts; and the agent surface names the unit, the grains, the
 * dimensions and the definition.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  METRIC_DEFINITION_MAX,
  METRIC_GRAINS,
  METRIC_LABEL_MAX,
  METRIC_OWNER_MAX,
  METRIC_SERIES_CAP,
  Registry,
  createInvoker,
  bucketCount,
  isTimeZone,
  metricInput,
  metricOf,
  metricOutput,
  metricResult,
} from "../src/index.js";
import type { Capability, MetricResult, VisibilitySession } from "../src/index.js";
import { toolDescription } from "../src/surfaces/mcp.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const OVERDUE = {
  cap: 400,
  label: "Overdue invoices",
  definition: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
  owner: "Finance operations",
  version: 1,
  unit: "invoices",
  better: "down",
  dimensions: ["region"],
} as const;

const AS_OF = "2026-11-04T09:30:00.000Z";
const DEFINITION = { text: OVERDUE.definition, owner: OVERDUE.owner, version: 1 };

const Input = metricInput({ ...OVERDUE, filters: { currency: z.enum(["EUR", "USD"]).optional() } });
const Output = metricOutput(OVERDUE);

function metric(overrides: Partial<Capability> = {}): Capability {
  const cap = descriptor({
    name: "count_overdue_invoices",
    title: "Count overdue invoices",
    summary: "Count the invoices past their due date that you can see.",
    required_scope: "billing:invoice.read",
    side_effects: ["read"],
    resource_type: "billing.invoice",
    surfaces: ["rest", "mcp", "cli", "job"],
    rest: { method: "GET", path: "/v1/metrics/overdue-invoices" },
    input: Input,
    output: Output,
    handler: async (_input, ctx) => metricResult(Output, { value: 0, previous: 0, series: [], as_of: AS_OF }, ctx),
    ...overrides,
  }) as unknown as Record<string, unknown>;
  // A read: none of the fixture's write fields.
  for (const field of ["audit_action", "idempotency", "concurrency", "reversal"]) delete cap[field];
  return cap as unknown as Capability;
}

const period = { start: "2026-10-01", end: "2026-12-31", grain: "month", time_zone: "Asia/Dubai" } as const;

describe("metricInput", () => {
  it("takes a period, a grain, an IANA zone, a declared dimension and the declared filters", () => {
    expect(Input.parse({ ...period, dimension: "region", currency: "EUR" })).toEqual({
      ...period,
      dimension: "region",
      currency: "EUR",
    });
    expect(Input.parse(period)).toEqual(period);
  });

  it("refuses a dimension the metric does not declare, an unknown key and an undeclared grain", () => {
    expect(Input.safeParse({ ...period, dimension: "customer" }).success).toBe(false);
    expect(Input.safeParse({ ...period, limit: 10 }).success).toBe(false);
    expect(Input.safeParse({ ...period, grain: "year" }).success).toBe(false);
    const monthly = metricInput({ cap: 12, grains: ["month"] });
    expect(monthly.safeParse({ ...period, grain: "day" }).success).toBe(false);
    expect(monthly.safeParse({ ...period, dimension: "region" }).success).toBe(false);
  });

  it("refuses a period past the cap at its grain, and takes the one at it", () => {
    // 400 days from 2026-01-01 ends on 2027-02-04.
    expect(Input.safeParse({ ...period, start: "2026-01-01", end: "2027-02-04", grain: "day" }).success).toBe(true);
    const past = Input.safeParse({ ...period, start: "2026-01-01", end: "2027-02-05", grain: "day" });
    expect(past.success).toBe(false);
    expect(past.error?.issues[0]).toMatchObject({ path: ["end"] });
    expect(past.error?.issues[0]?.message).toMatch(/401 day buckets, past the metric's cap of 400/);
    // The same period by week is well inside it.
    expect(Input.safeParse({ ...period, start: "2026-01-01", end: "2027-02-05", grain: "week" }).success).toBe(true);
  });

  it("refuses a period that ends before it starts", () => {
    expect(Input.safeParse({ ...period, start: "2026-12-31", end: "2026-10-01" }).success).toBe(false);
  });

  it("takes IANA zone names and UTC, and refuses offsets, abbreviations and unknown names", () => {
    for (const zone of ["Asia/Dubai", "America/Argentina/Buenos_Aires", "Etc/GMT+4", "UTC"]) {
      expect(isTimeZone(zone)).toBe(true);
      expect(Input.safeParse({ ...period, time_zone: zone }).success).toBe(true);
    }
    for (const zone of ["+04:00", "GMT+4", "EST", "Mars/Olympus_Mons", "", "Asia/Dubai\u0000", `Asia/${"x".repeat(80)}`]) {
      expect(isTimeZone(zone)).toBe(false);
      expect(Input.safeParse({ ...period, time_zone: zone }).success).toBe(false);
    }
  });

  it("refuses a filter named as one of its own fields", () => {
    expect(() => metricInput({ cap: 10, filters: { grain: z.string().max(5) } })).toThrow(/"grain"/);
  });
});

describe("bucketCount", () => {
  it("counts the buckets date_trunc cuts the inclusive dates into", () => {
    expect(bucketCount("2026-10-01", "2026-12-31", "day")).toBe(92);
    // Thursday 2026-10-01 is in the week of Monday 2026-09-28; Thursday 2026-12-31 in that of 2026-12-28.
    expect(bucketCount("2026-10-01", "2026-12-31", "week")).toBe(14);
    expect(bucketCount("2026-10-04", "2026-10-05", "week")).toBe(2);
    expect(bucketCount("2026-10-01", "2026-12-31", "month")).toBe(3);
    expect(bucketCount("2026-11-15", "2027-01-02", "quarter")).toBe(2);
    expect(bucketCount("2026-03-29", "2026-03-30", "day")).toBe(2);
  });
});

describe("metricOutput", () => {
  it("names the series, holds it to the cap and the literals to their declaration", () => {
    const row = { bucket: "2026-10-01", dimension: "emea", value: 3 };
    const ok = {
      label: "Overdue invoices",
      unit: "invoices",
      better: "down",
      definition: DEFINITION,
      as_of: AS_OF,
      visibility: "asker",
      value: 3,
      previous: null,
      series: [row],
    };
    expect(Output.parse(ok)).toEqual(ok);
    expect(Output.safeParse({ ...ok, as_of: "2026-11-04T09:30:00+04:00" }).success).toBe(true);
    expect(Output.safeParse({ ...ok, as_of: "2026-11-04" }).success).toBe(false);
    expect(Output.safeParse({ ...ok, visibility: "some" }).success).toBe(false);
    expect(Output.safeParse({ ...ok, series: Array.from({ length: 401 }, () => row) }).success).toBe(false);
    expect(Output.safeParse({ ...ok, unit: "euros" }).success).toBe(false);
    expect(Output.shape).not.toHaveProperty("items");
  });

  it("fills the declared literals, the definition, as_of and the context's visibility around the numbers", () => {
    const numbers = { value: 2, previous: 5, series: [], as_of: AS_OF };
    const result: MetricResult = metricResult(Output, numbers, { counted: "asker" });
    expect(result).toEqual({
      label: "Overdue invoices",
      unit: "invoices",
      better: "down",
      definition: DEFINITION,
      as_of: AS_OF,
      visibility: "asker",
      value: 2,
      previous: 5,
      series: [],
    });
    expect(metricResult(Output, numbers, { counted: "all" }).visibility).toBe("all");
    expect(() => metricResult(z.object({}), numbers, { counted: "all" })).toThrow(/metricOutput/);
  });
});

describe("define: a metric", () => {
  it("is defined, and metricOf reads its declaration", () => {
    const cap = new Registry().define(metric());
    expect(metricOf(cap)).toEqual({
      label: "Overdue invoices",
      definition: OVERDUE.definition,
      owner: "Finance operations",
      version: 1,
      unit: "invoices",
      better: "down",
      cap: 400,
      grains: [...METRIC_GRAINS],
      dimensions: ["region"],
    });
    expect(metricOf(descriptor())).toBeUndefined();
  });

  it("refuses a metric output with no series cap", () => {
    const uncapped = metricOutput({ ...OVERDUE, cap: undefined as unknown as number });
    expect(() => new Registry().define(metric({ output: uncapped }))).toThrow(/no series cap.*CAP-06/);
    const hand = z.object({ value: z.number(), series: z.array(z.object({ bucket: z.string() })) });
    expect(() => new Registry().define(metric({ output: hand }))).toThrow(/not metricOutput\(\{ cap \}\).*CAP-06/);
  });

  it("refuses a label longer than a notice carries", () => {
    const long = { ...OVERDUE, label: "x".repeat(METRIC_LABEL_MAX + 1) };
    expect(() => new Registry().define(metric({ input: metricInput(long), output: metricOutput(long) }))).toThrow(/past the 200 a notice carries/);
  });

  it("refuses a metric missing its definition, owner or version, naming the field and CAP-06", () => {
    const refused = (declaration: Record<string, unknown>) => () => {
      const d = declaration as unknown as typeof OVERDUE;
      new Registry().define(metric({ input: metricInput(d), output: metricOutput(d) }));
    };
    const { definition: _d, ...noDefinition } = OVERDUE;
    const { owner: _o, ...noOwner } = OVERDUE;
    const { version: _v, ...noVersion } = OVERDUE;
    expect(refused(noDefinition)).toThrow(/no definition.*CAP-06/);
    expect(refused({ ...OVERDUE, definition: "  " })).toThrow(/no definition.*CAP-06/);
    expect(refused(noOwner)).toThrow(/no owner.*CAP-06/);
    expect(refused(noVersion)).toThrow(/version is not a whole number from 1.*CAP-06/);
  });

  it("refuses a definition past 500 characters, an owner past 100 and a version that is not a whole number from 1", () => {
    const refused = (declaration: Record<string, unknown>) => () => {
      const d = declaration as unknown as typeof OVERDUE;
      new Registry().define(metric({ input: metricInput(d), output: metricOutput(d) }));
    };
    expect(METRIC_DEFINITION_MAX).toBe(500);
    expect(METRIC_OWNER_MAX).toBe(100);
    expect(refused({ ...OVERDUE, definition: "x".repeat(501) })).toThrow(/definition is 501 characters, past the 500.*CAP-06/);
    expect(refused({ ...OVERDUE, definition: "x".repeat(500) })).not.toThrow();
    expect(refused({ ...OVERDUE, owner: "x".repeat(101) })).toThrow(/owner is 101 characters, past the 100.*CAP-06/);
    expect(refused({ ...OVERDUE, owner: "x".repeat(100) })).not.toThrow();
    for (const version of [0, -1, 1.5, "1", Number.NaN]) {
      expect(refused({ ...OVERDUE, version })).toThrow(/version is not a whole number from 1.*CAP-06/);
    }
    expect(refused({ ...OVERDUE, version: 7 })).not.toThrow();
  });

  it("refuses a cap past the ceiling, and an input cap the output does not share", () => {
    const wide = { ...OVERDUE, cap: METRIC_SERIES_CAP + 1 };
    expect(() => new Registry().define(metric({ input: metricInput(wide), output: metricOutput(wide) }))).toThrow(
      /past the ceiling/,
    );
    expect(() => new Registry().define(metric({ input: metricInput({ ...OVERDUE, cap: 100 }) }))).toThrow(
      /metricInput's cap 100 is not metricOutput's 400/,
    );
  });

  it("refuses a dimension the output does not declare", () => {
    const input = metricInput({ ...OVERDUE, dimensions: ["region", "customer"] });
    expect(() => new Registry().define(metric({ input }))).toThrow(/dimension "customer".*CAP-06/);
  });

  it("refuses a metric output beside an input that is not a metric's", () => {
    expect(() => new Registry().define(metric({ input: z.strictObject({}) }))).toThrow(/not metricInput\(\)/);
  });

  it("refuses the single-resource visibility form", () => {
    const visibility = { resource: "region", relation: ["member"], id: "region_id" } as const;
    expect(() => new Registry().define(metric({ visibility }))).toThrow(/list form of visibility.*CAP-19/);
    const list = { resource: "region", relation: ["member"], list: true } as const;
    expect(new Registry().define(metric({ visibility: list })).visibility).toEqual(list);
  });
});

describe("visibility on a metric's result (AUTHZ-13)", () => {
  const noopSession: VisibilitySession = { begin: async () => {} };
  const list = { resource: "invoice", relation: ["member"], list: true } as const;
  const invoke = async (cap: Capability, scopes: string[]) => {
    const { ports } = testPorts({ visibilitySession: noopSession });
    const registered = new Registry().define(cap);
    return (await createInvoker(ports)(registered, period, testContext({ scopes }), meta)) as MetricResult;
  };

  it("says asker to a member, all to a visibility-bypass holder, and all on a metric declaring no visibility", async () => {
    expect((await invoke(metric({ visibility: list }), ["billing:invoice.read"])).visibility).toBe("asker");
    expect((await invoke(metric({ visibility: list }), ["billing:invoice.read", "crm:visibility.bypass"])).visibility).toBe("all");
    expect((await invoke(metric(), ["billing:invoice.read"])).visibility).toBe("all");
    const optOut = { none: true, reason: "every reader may count every invoice", reattest_by: "2099-01-01" } as const;
    expect((await invoke(metric({ visibility: optOut }), ["billing:invoice.read"])).visibility).toBe("all");
  });

  it("is the pipeline's fact, which a handler cannot overwrite", async () => {
    const handler = async (_input: unknown, ctx: { counted: string }) => {
      expect(() => {
        ctx.counted = "all";
      }).toThrow(TypeError);
      return metricResult(Output, { value: 0, previous: 0, series: [], as_of: AS_OF }, ctx as { counted: "asker" });
    };
    const result = await invoke(metric({ visibility: list, handler } as Partial<Capability>), ["billing:invoice.read"]);
    expect(result.visibility).toBe("asker");
  });
});

describe("the agent surface", () => {
  it("names a metric's unit, grain options, dimensions and definition in its tool description", () => {
    const cap = new Registry().define(metric());
    const text = toolDescription("billing", cap, [cap]);
    expect(text).toBe(
      `${cap.summary}\n\nMetric: "Overdue invoices", in invoices. Grains: day, week, month, quarter. ` +
        "Dimensions: region. At most 400 series rows a call.\n" +
        `Definition: ${OVERDUE.definition} Owner: Finance operations. Version 1.`,
    );
  });

  it("says a metric with no dimension has none, and leaves another capability's description alone", () => {
    const plain = { ...OVERDUE, dimensions: [], cap: 31 };
    const cap = new Registry().define(
      metric({ input: metricInput({ cap: 31, grains: ["day"] }), output: metricOutput(plain) }),
    );
    expect(toolDescription("billing", cap, [cap])).toMatch(/Grains: day\. Dimensions: none\. At most 31 /);
    const other = new Registry().define(descriptor());
    expect(toolDescription("crm", other, [other])).not.toMatch(/Metric:/);
  });
});

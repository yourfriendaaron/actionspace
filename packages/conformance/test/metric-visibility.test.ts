/**
 * `checkMetricVisibility` (`CAP-19`, `DATA-21`, `AUTHZ-13`) on an in-memory
 * registry of planted metrics and an invoke adapter that computes each
 * principal's numbers from planted rows. A well-formed pair passes; a label
 * reaching a principal outside its own list, an additive metric whose two
 * principals do not add up to the bypass holder for the period or a bucket,
 * and a metric the run leaves uncovered each fail, naming the metric, the
 * principal and the dimension or bucket.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { metricInput, metricOf, metricOutput } from "@yourfriendaaron/capability";
import { checkMetricVisibility } from "../src/index.js";
import type { MetricVisibilityInput, MetricVisibilityVerdict } from "../src/index.js";
import { expectCites } from "./corpus.js";

type Principal = "usr_dave" | "usr_erin" | "usr_root";

interface Row {
  readonly owner: Principal;
  readonly region: string | null;
  readonly bucket: string;
  readonly amount: number;
}

/** The planted rows: Dave sees latam, Erin nordics, the root holder both. */
const ROWS: readonly Row[] = [
  { owner: "usr_dave", region: "latam", bucket: "2025-06-02", amount: 3 },
  { owner: "usr_dave", region: "latam", bucket: "2025-06-09", amount: 2 },
  { owner: "usr_dave", region: null, bucket: "2025-06-09", amount: 1 },
  { owner: "usr_erin", region: "nordics", bucket: "2025-06-02", amount: 5 },
  { owner: "usr_erin", region: "nordics", bucket: "2025-06-16", amount: 4 },
];

function planted(name: string) {
  const facts = {
    cap: 400,
    label: name,
    definition: `The planted rows ${name} counts.`,
    owner: "Conformance",
    version: 1,
    unit: "rows",
    better: "none",
    dimensions: ["region"],
  } as const;
  return { name, input: metricInput({ ...facts, grains: ["week", "month"] }), output: metricOutput(facts) };
}

const COUNT = planted("count_rows");
const SUM = planted("sum_amount");
const NOT_A_METRIC = { name: "list_rows", input: z.strictObject({}), output: z.object({ items: z.array(z.string()) }) };

type Planted = typeof COUNT | typeof NOT_A_METRIC;

/** The rows a principal may see, as the pipeline's visibility would let it count them. */
const visible = (principal: Principal, row: Row): boolean => principal === "usr_root" || row.owner === principal;

type Breach = (principal: Principal, capability: string, rows: readonly Row[]) => readonly Row[];

/** Computes a metric's numbers over the rows `breach` lets a principal count; the well-formed adapter counts only its own. */
function adapter(breach: Breach = (principal, _capability, rows) => rows.filter((row) => visible(principal, row)), refuse?: string) {
  return async (principal: Principal, capability: string, input: Record<string, unknown>): Promise<unknown> => {
    if (capability === refuse) throw Object.assign(new Error("The rate limit for this metric is spent."), { code: "rate_limited" });
    const rows = breach(principal, capability, ROWS);
    const weigh = (row: Row): number => (capability === "sum_amount" ? row.amount : 1);
    const empty = capability === "sum_amount" ? null : 0;
    const total = (of: readonly Row[]): number | null => (of.length === 0 ? empty : of.reduce((sum, row) => sum + weigh(row), 0));
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const key = input["dimension"] === undefined ? row.bucket : `${row.bucket}|${String(row.region)}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const series = [...groups.values()].map((group) => ({
      bucket: group[0]!.bucket,
      ...(input["dimension"] === undefined ? {} : { dimension: group[0]!.region }),
      value: total(group),
    }));
    return { label: capability, value: total(rows), previous: empty, series, as_of: "2025-07-01T00:00:00.000Z", visibility: principal === "usr_root" ? "all" : "asker" };
  };
}

function run(invoke: MetricVisibilityInput<Principal, Planted>["invoke"], caps: readonly Planted[] = [COUNT, SUM, NOT_A_METRIC]): Promise<MetricVisibilityVerdict> {
  return checkMetricVisibility<Principal, Planted>({
    registry: { all: () => caps },
    metricOf,
    invoke,
    principals: { a: "usr_dave", b: "usr_erin", bypass: "usr_root" },
    dimension_values: { a: { region: ["latam"] }, b: { region: ["nordics"] } },
    additive: ["count_rows", "sum_amount"],
    period: { start: "2025-06-01", end: "2025-06-30", time_zone: "America/Bogota" },
  });
}

describe("checkMetricVisibility", () => {
  it("passes a well-formed pair: each principal counts its own rows and the two add up to the bypass holder's", async () => {
    const asked: string[] = [];
    const counted = adapter();
    const verdict = await run(async (principal, capability, input) => {
      asked.push(`${principal} ${capability} ${String(input["grain"])} ${String(input["dimension"] ?? "-")}`);
      return counted(principal, capability, input);
    });
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
    // Every metric as all three, with no dimension and per declared dimension, at its first grain; the list is never read.
    expect(asked).toHaveLength(2 * 3 * 2);
    expect(asked).toContain("usr_erin sum_amount week region");
    expect(asked.some((line) => line.includes("list_rows"))).toBe(false);
  });

  it("fails a metric whose dimension label reaches a principal outside its own list", async () => {
    // A join to an unfiltered table: Dave's count by region carries Erin's nordics row.
    const verdict = await run(
      adapter((principal, capability, rows) =>
        rows.filter((row) => visible(principal, row) || (principal === "usr_dave" && capability === "count_rows" && row.bucket === "2025-06-16")),
      ),
    );
    const leaks = verdict.findings.filter((finding) => finding.kind === "label_leak");
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({ metric: "count_rows", principal: "a", dimension: "region", bucket: "2025-06-16" });
    expect(leaks[0]?.message).toContain('"nordics"');
    expect(verdict.ok).toBe(false);
    for (const finding of verdict.findings) expectCites(finding.message, "checkMetricVisibility", ["CAP-19", "DATA-21", "AUTHZ-13"]);
  });

  it("fails an additive metric whose principals do not add up to the bypass holder's, for the period and the bucket", async () => {
    // A cached copy: Erin's sum counts a latam row of Dave's in one bucket, under no label of his.
    const verdict = await run(
      adapter((principal, capability, rows) => {
        const own = rows.filter((row) => visible(principal, row));
        if (principal !== "usr_erin" || capability !== "sum_amount") return own;
        return [...own, { owner: "usr_erin", region: "nordics", bucket: "2025-06-02", amount: 3 }];
      }),
    );
    const failing = verdict.findings.filter((finding) => finding.kind === "not_additive");
    expect(failing.every((finding) => finding.metric === "sum_amount")).toBe(true);
    // The period's value, and the bucket, with no dimension and by region.
    expect(failing.filter((finding) => finding.bucket === undefined).map((finding) => finding.dimension)).toEqual([undefined, "region"]);
    expect(failing.find((finding) => finding.bucket === "2025-06-02" && finding.dimension === undefined)?.message).toContain("bucket 2025-06-02 from principals a and b add up to 11 where the bypass holder reads 8");
    expect(failing.find((finding) => finding.bucket === "2025-06-02" && finding.dimension === "region")?.message).toContain('region "nordics"');
    expect(verdict.findings.filter((finding) => finding.kind === "label_leak")).toEqual([]);
    for (const finding of verdict.findings) expectCites(finding.message, "checkMetricVisibility", ["CAP-19", "DATA-21", "AUTHZ-13"]);
  });

  it("reads a null as 0 where a principal sees no row of a sum's bucket", async () => {
    // Dave sees no row in 2025-06-16: his sum there is absent, and the period's previous is null on every side.
    const verdict = await run(adapter(), [SUM]);
    expect(verdict.ok).toBe(true);
  });

  it("fails a run that leaves a registered metric uncovered, with the refusal in the message", async () => {
    const verdict = await run(adapter(undefined, "sum_amount"));
    const uncovered = verdict.findings.filter((finding) => finding.kind === "uncovered");
    expect(uncovered.map((finding) => `${finding.metric} ${String(finding.principal)} ${String(finding.dimension)}`)).toEqual([
      "sum_amount a undefined",
      "sum_amount b undefined",
      "sum_amount bypass undefined",
      "sum_amount a region",
      "sum_amount b region",
      "sum_amount bypass region",
    ]);
    expect(uncovered[0]?.message).toContain("rate_limited: The rate limit for this metric is spent.");
    expect(verdict.ok).toBe(false);
    for (const finding of verdict.findings) expectCites(finding.message, "checkMetricVisibility", ["CAP-19", "DATA-21", "AUTHZ-13"]);
  });

  it("fails a metric whose bypass holder counted nothing in the period as uncovered, filled buckets or not", async () => {
    const verdict = await run(adapter(() => []), [COUNT]);
    expect(verdict.findings).toEqual([
      expect.objectContaining({ kind: "uncovered", metric: "count_rows", principal: "bypass" }),
    ]);
    expect(verdict.findings[0]?.message).toContain("the bypass holder read nothing but 0 or null from 2025-06-01 to 2025-06-30");
    expectCites(verdict.findings[0]?.message ?? "", "checkMetricVisibility", ["CAP-19"]);
    const filled = await run(async () => ({ value: 0, previous: 0, series: [{ bucket: "2025-06-02", value: 0 }] }), [COUNT]);
    expect(filled.findings.map((finding) => `${finding.kind} ${String(finding.principal)}`)).toEqual(["uncovered bypass"]);
  });

  it("fails a metric whose dimensioned read counted nothing where its undimensioned read did, as uncovered with that dimension", async () => {
    // A broken by-dimension query: every principal is answered an empty series, so the additive comparison holds vacuously.
    const counted = adapter();
    const verdict = await run(
      (principal, capability, input) =>
        input["dimension"] === undefined ? counted(principal, capability, input) : Promise.resolve({ value: 0, previous: 0, series: [] }),
      [COUNT],
    );
    expect(verdict.findings).toEqual([
      expect.objectContaining({ kind: "uncovered", metric: "count_rows", principal: "bypass", dimension: "region" }),
    ]);
    expect(verdict.findings[0]?.message).toContain("the bypass holder read nothing but 0 or null at dimension region where its read with no dimension did count");
    expectCites(verdict.findings[0]?.message ?? "", "checkMetricVisibility", ["CAP-19"]);
    expect(verdict.ok).toBe(false);
  });

  it("fails an answer that is not a metric result as uncovered", async () => {
    const verdict = await run(async () => ({ items: [] }), [COUNT]);
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(Array(6).fill("uncovered"));
    expect(verdict.findings[0]?.message).toContain("count_rows: principal a was answered a result whose value or previous is not a number or null");
  });
});

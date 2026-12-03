/**
 * `checkMetricVisibility` (`CAP-19`, `DATA-21`, `AUTHZ-13`): the live-tier
 * check that a metric's numbers and labels never cross readers. A total or a
 * dimension label can count a row its reader may not see, through a join, a
 * label or a cached copy, where a single read of the row could not.
 *
 * The app runs it over its real pipeline and seed. It hands in its registry,
 * `metricOf` of `@yourfriendaaron/capability` (the pack does not import that
 * package), an `invoke(principal, capability, input)` adapter over the
 * pipeline, two principals `a` and `b` and a holder of the visibility bypass
 * (`AUTHZ-13`), for `a` and `b` the dimension values their own records hold,
 * the names of its additive metrics (a count or a sum) and one period.
 *
 * Every registered metric is invoked as each of the three, once with no
 * dimension and once per declared dimension, at the first grain the metric
 * offers: a grain re-cuts the same visible rows into other buckets and the
 * visibility predicate does not depend on it, so a second grain would cost
 * another full round of live calls and find no other leak. It fails:
 *
 * - `label_leak`: a series row of `a` or `b` carries a dimension value
 *   outside that principal's own list (a null dimension is the records
 *   holding none, never a leak);
 * - `not_additive`: for a metric named in `additive`, `a`'s and `b`'s values
 *   for the period, the previous period, a bucket or a bucket and dimension
 *   value do not add up to the bypass holder's. A null or absent value reads
 *   as 0 on every side, since a principal who sees no row of a sum's bucket is
 *   answered null while the bypass holder counts the other's rows;
 * - `uncovered`: a registered metric the run could not read as some
 *   principal, the refusal or the malformed answer in the message, or one
 *   whose bypass holder read nothing but 0 or null in the period, or nothing
 *   but 0 or null at a dimension its undimensioned read did count, so no
 *   number was compared and a pass would prove nothing (`WF-18`).
 *
 * That `a` and `b` see disjoint records which together are every record the
 * bypass holder sees is the app's claim from its seed. The check states it
 * and does not try to prove it: a seed whose principals overlap, or leave a
 * record to neither, fails the additive comparison, never passes it falsely.
 * The check reads no database; the app's adapter does the invoking.
 */

import { cite } from "./cite.js";
import type { Check } from "./check.js";

/** The metric facts the check reads, as `metricOf` returns them. */
export interface MetricVisibilityDeclaration {
  readonly grains: readonly string[];
  readonly dimensions: readonly string[];
}

/** A registered capability, structurally: `RegisteredCapability` of `@yourfriendaaron/capability` fits. */
export interface MetricVisibilityCapability {
  readonly name: string;
  readonly input: unknown;
  readonly output: unknown;
}

/** The three readers the check compares. */
export type MetricVisibilityRole = "a" | "b" | "bypass";

export interface MetricVisibilityInput<P, C extends MetricVisibilityCapability = MetricVisibilityCapability> {
  readonly registry: { all(): Iterable<C> };
  /** `metricOf` of `@yourfriendaaron/capability`: the metric a capability declares, or `undefined`. */
  readonly metricOf: (cap: C) => MetricVisibilityDeclaration | undefined;
  /** Calls `capability` with `input` as `principal` through the app's real pipeline; a refusal throws. */
  readonly invoke: (principal: P, capability: string, input: Record<string, unknown>) => Promise<unknown>;
  /** Two principals with disjoint visibility, and a holder of the bypass scope (`AUTHZ-13`), from the seed. */
  readonly principals: { readonly a: P; readonly b: P; readonly bypass: P };
  /** For `a` and `b`, each dimension's values their own records hold; a dimension left out holds none. */
  readonly dimension_values: {
    readonly a: Readonly<Record<string, readonly string[]>>;
    readonly b: Readonly<Record<string, readonly string[]>>;
  };
  /** The capability names of the metrics whose numbers add across disjoint readers: a count or a sum. */
  readonly additive: readonly string[];
  /** The period every metric is read over, as local dates in an IANA zone. */
  readonly period: { readonly start: string; readonly end: string; readonly time_zone: string };
  /** Fixed values for a metric's declared filters, by capability name, where its input requires one. */
  readonly filters?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export type MetricVisibilityFindingKind = "label_leak" | "not_additive" | "uncovered";

export interface MetricVisibilityFinding {
  readonly kind: MetricVisibilityFindingKind;
  /** The metric capability's name. */
  readonly metric: string;
  readonly principal?: MetricVisibilityRole;
  /** The dimension asked, absent where none was. */
  readonly dimension?: string;
  /** The series bucket, absent for the period's value. */
  readonly bucket?: string;
  readonly message: string;
}

export interface MetricVisibilityVerdict {
  readonly ok: boolean;
  readonly findings: MetricVisibilityFinding[];
  readonly report: string;
}

interface Numbers {
  readonly value: number | null;
  readonly previous: number | null;
  readonly series: readonly { bucket: string; dimension?: string | null; value: number | null }[];
}

const ROLES: readonly MetricVisibilityRole[] = ["a", "b", "bypass"];
const NO_DIMENSION = "(no dimension)";

function isNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

/** The numbers of a metric result, or why the answer is not one. */
function numbersOf(answer: unknown): Numbers | string {
  if (typeof answer !== "object" || answer === null) return `a ${answer === null ? "null" : typeof answer}`;
  const { value, previous, series } = answer as Record<string, unknown>;
  if (!isNumber(value) || !isNumber(previous)) return "a result whose value or previous is not a number or null";
  if (!Array.isArray(series)) return "a result with no series";
  for (const row of series as unknown[]) {
    const r = row as Record<string, unknown> | null;
    if (typeof r !== "object" || r === null || typeof r["bucket"] !== "string" || !isNumber(r["value"])) {
      return "a series row with no bucket or no numeric value";
    }
    const dimension = r["dimension"];
    if (dimension !== undefined && dimension !== null && typeof dimension !== "string") return "a series row whose dimension is not a string";
  }
  return { value, previous, series: series as Numbers["series"] };
}

function refusalOf(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? `${code}: ${err.message}` : `${err.name}: ${err.message}`;
  }
  return String(err);
}

const keyOf = (bucket: string, dimension: string | null | undefined): string => `${bucket}\u0000${dimension ?? ""}`;

/** Two sums equal within a float's rounding of a sum of decimals. */
function sameSum(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}

/** Runs the check; never throws for the adapter's refusals, which are findings. */
export async function checkMetricVisibility<P, C extends MetricVisibilityCapability>(input: MetricVisibilityInput<P, C>): Promise<MetricVisibilityVerdict> {
  const findings: MetricVisibilityFinding[] = [];
  const additive = new Set(input.additive);

  for (const cap of input.registry.all()) {
    const metric = input.metricOf(cap);
    if (metric === undefined) continue;
    const grain = metric.grains[0];
    if (grain === undefined) {
      findings.push({ kind: "uncovered", metric: cap.name, message: `${cap.name}: offers no grain, so the check could not read it (${cite("CAP-19")}).` });
      continue;
    }
    // Whether the bypass holder's undimensioned read counted anything: a dimensioned read that counted nothing beside a counting one compares no number.
    let undimensionedCounted = false;
    for (const dimension of [undefined, ...metric.dimensions]) {
      const asked = dimension === undefined ? NO_DIMENSION : `dimension ${dimension}`;
      const request: Record<string, unknown> = {
        ...input.filters?.[cap.name],
        ...input.period,
        grain,
        ...(dimension === undefined ? {} : { dimension }),
      };
      const read = new Map<MetricVisibilityRole, Numbers>();
      for (const role of ROLES) {
        let answer: unknown;
        try {
          answer = await input.invoke(input.principals[role], cap.name, request);
        } catch (err) {
          findings.push({
            kind: "uncovered",
            metric: cap.name,
            principal: role,
            ...(dimension === undefined ? {} : { dimension }),
            message: `${cap.name}: principal ${role} was refused at ${asked} (${refusalOf(err)}), so the metric is not covered (${cite("CAP-19")}).`,
          });
          continue;
        }
        const numbers = numbersOf(answer);
        if (typeof numbers === "string") {
          findings.push({
            kind: "uncovered",
            metric: cap.name,
            principal: role,
            ...(dimension === undefined ? {} : { dimension }),
            message: `${cap.name}: principal ${role} was answered ${numbers} at ${asked}, so the metric is not covered (${cite("CAP-19")}).`,
          });
          continue;
        }
        read.set(role, numbers);
      }

      const counted = read.get("bypass");
      const blank = (value: number | null): boolean => value === null || value === 0;
      const nothing = counted !== undefined && blank(counted.value) && counted.series.every((row) => blank(row.value));
      if (dimension === undefined) {
        undimensionedCounted = counted !== undefined && !nothing;
        if (nothing) {
          findings.push({
            kind: "uncovered",
            metric: cap.name,
            principal: "bypass",
            message:
              `${cap.name}: the bypass holder read nothing but 0 or null from ${input.period.start} to ${input.period.end}, so no number was compared: ` +
              `seed records the metric counts in the period (${cite("CAP-19")}).`,
          });
        }
      } else if (undimensionedCounted && counted !== undefined && counted.series.every((row) => blank(row.value))) {
        // An empty or all-0 series beside a counting undimensioned read passes the additive comparison vacuously.
        findings.push({
          kind: "uncovered",
          metric: cap.name,
          principal: "bypass",
          dimension,
          message:
            `${cap.name}: the bypass holder read nothing but 0 or null at dimension ${dimension} where its read with no dimension did count, so no number was compared: ` +
            `seed records the metric counts by that dimension (${cite("CAP-19")}).`,
        });
      }

      if (dimension !== undefined) {
        for (const role of ["a", "b"] as const) {
          const own = new Set(input.dimension_values[role][dimension] ?? []);
          const leaked = new Set<string>();
          for (const row of read.get(role)?.series ?? []) {
            if (typeof row.dimension === "string" && !own.has(row.dimension) && !leaked.has(row.dimension)) {
              leaked.add(row.dimension);
              findings.push({
                kind: "label_leak",
                metric: cap.name,
                principal: role,
                dimension,
                bucket: row.bucket,
                message:
                  `${cap.name}: principal ${role} received the ${dimension} value "${row.dimension}" in bucket ${row.bucket}, ` +
                  `outside the values its own records hold: a label counts a row it may not see (${cite("CAP-19")}, ${cite("DATA-21")}).`,
              });
            }
          }
        }
      }

      const a = read.get("a");
      const b = read.get("b");
      const all = read.get("bypass");
      if (!additive.has(cap.name) || a === undefined || b === undefined || all === undefined) continue;
      const fail = (where: string, sum: number, total: number, bucket?: string): void => {
        findings.push({
          kind: "not_additive",
          metric: cap.name,
          ...(dimension === undefined ? {} : { dimension }),
          ...(bucket === undefined ? {} : { bucket }),
          message:
            `${cap.name}: at ${asked}, ${where} principals a and b add up to ${String(sum)} where the bypass holder reads ${String(total)}: ` +
            `a number counts rows its reader may not see, or misses rows it may (${cite("CAP-19")}, ${cite("AUTHZ-13")}).`,
        });
      };
      for (const field of ["value", "previous"] as const) {
        const sum = (a[field] ?? 0) + (b[field] ?? 0);
        const total = all[field] ?? 0;
        if (!sameSum(sum, total)) fail(field === "value" ? "the period's value from" : "the previous period's value from", sum, total);
      }
      const buckets = new Map<string, { bucket: string; dimension: string | null | undefined; sum: number; total: number }>();
      const add = (rows: Numbers["series"], into: "sum" | "total"): void => {
        for (const row of rows) {
          const key = keyOf(row.bucket, row.dimension);
          const entry = buckets.get(key) ?? { bucket: row.bucket, dimension: row.dimension, sum: 0, total: 0 };
          entry[into] += row.value ?? 0;
          buckets.set(key, entry);
        }
      };
      add(a.series, "sum");
      add(b.series, "sum");
      add(all.series, "total");
      for (const entry of buckets.values()) {
        if (sameSum(entry.sum, entry.total)) continue;
        const label = dimension === undefined ? "" : ` and ${dimension} ${entry.dimension === null || entry.dimension === undefined ? "(none)" : `"${entry.dimension}"`}`;
        fail(`bucket ${entry.bucket}${label} from`, entry.sum, entry.total, entry.bucket);
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "Every registered metric was read as both principals and the bypass holder; no label crossed readers and every additive metric adds up."
      : findings.map((finding) => `${finding.kind}: ${finding.message}`).join("\n"),
  };
}

export const metricVisibilityCheck: Check = {
  name: "checkMetricVisibility",
  enforces: ["CAP-19", "DATA-21", "AUTHZ-13"],
  gates: ["packages/capability/test/live/metric-visibility.test.ts"],
  description:
    "Run in an app's live tier over its real pipeline and seed: every registered metric, read as two principals with disjoint visibility and the bypass holder, with no dimension and per declared dimension, carries no dimension value outside a principal's own list, and an additive metric's two principals add up to the bypass holder's for the period, the previous period and every bucket; a metric refused, answered malformed or counting nothing for the bypass holder is uncovered (packages/conformance/test/metric-visibility.test.ts).",
};

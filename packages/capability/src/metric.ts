/**
 * A metric: a read capability that returns an aggregate over the records the
 * asker may see, as a value for a period, the previous period's value and a
 * series by time bucket and at most one declared dimension.
 *
 * A metric is not a list (`API-10`): its series is bounded by the metric's
 * cap, never paged, and is named `series`, not `items`, so neither `API-10`'s
 * paging nor the `page-pagination` lint reaches it. The input refuses a
 * period whose buckets would pass the cap, and `define()` refuses a metric
 * whose output declares none (`CAP-06`).
 *
 * The cap and the dimensions are written on both schemas, and `define()`
 * holds them to each other: the same cap, and every dimension the input
 * offers declared by the output (`assertMetric`). Pass one declaration to
 * both builders to write each once.
 */

import { z } from "zod";

/** The time buckets a metric's series is cut by; each is PostgreSQL's `date_trunc` field of the same name. */
export const METRIC_GRAINS = ["day", "week", "month", "quarter"] as const;
export type MetricGrain = (typeof METRIC_GRAINS)[number];

/** The direction of a metric's value that is good news. */
export const METRIC_BETTER = ["up", "down", "none"] as const;
export type MetricBetter = (typeof METRIC_BETTER)[number];

/** The most series rows a metric may declare (the spec's standing tolerance). */
export const METRIC_SERIES_CAP = 400;

/** The longest metric label: a notice carries the label whatever else it leaves out (`NTF-04`). */
export const METRIC_LABEL_MAX = 200;

/** The longest metric definition: the business meaning in plain words (`CAP-06`). */
export const METRIC_DEFINITION_MAX = 500;

/** The longest metric owner: the team or role accountable for the definition (`CAP-06`). */
export const METRIC_OWNER_MAX = 100;

/** Whose records a metric's numbers count: only the asker's visible ones, or every one. */
export const METRIC_VISIBILITY = ["asker", "all"] as const;
export type MetricVisibility = (typeof METRIC_VISIBILITY)[number];

/** The longest time zone name the input takes (`SEC-23`). */
export const TIME_ZONE_MAX = 64;

/**
 * An IANA zone name (`Asia/Dubai`, `Etc/GMT+4`) or `UTC`. Never an offset
 * such as `+04:00`: PostgreSQL reads a bare offset in the POSIX sense, the
 * sign the other way round.
 */
const TIME_ZONE_NAME = /^(?:UTC|[A-Za-z][A-Za-z_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_+-]*)+)$/;

/** A name the runtime's zone database knows, in the IANA form. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > TIME_ZONE_MAX || !TIME_ZONE_NAME.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The fields `metricInput` declares itself; a filter takes none of their names. */
const METRIC_FIELDS: readonly string[] = ["start", "end", "grain", "time_zone", "dimension"];

type Names = readonly [string, ...string[]];
type Grains = readonly [MetricGrain, ...MetricGrain[]];
type EnumOf<N extends Names> = z.ZodEnum<{ [K in N[number]]: K }>;

type Period<G extends Grains> = {
  start: z.ZodISODate;
  end: z.ZodISODate;
  grain: EnumOf<G>;
  time_zone: z.ZodString;
};
type Dimension<D extends Names> = { dimension: z.ZodOptional<EnumOf<D>> };

/** What the input builder records on its schema for `define()` and the surfaces. */
interface MetricInputFacts {
  readonly cap: unknown;
  readonly grains: readonly MetricGrain[];
  readonly dimensions: readonly string[];
}

/** What the output builder records on its schema. */
interface MetricOutputFacts {
  readonly cap: unknown;
  readonly label: string;
  readonly definition: unknown;
  readonly owner: unknown;
  readonly version: unknown;
  readonly unit: string;
  readonly better: MetricBetter;
  readonly dimensions: readonly string[];
}

const inputs = new WeakMap<z.ZodType, MetricInputFacts>();
const outputs = new WeakMap<z.ZodType, MetricOutputFacts>();

/** How many `grain` buckets the inclusive local dates `start` to `end` touch; `date_trunc` cuts the same ones. */
export function bucketCount(start: string, end: string, grain: MetricGrain): number {
  const [sy, sm, sd] = start.split("-").map(Number) as [number, number, number];
  const [ey, em, ed] = end.split("-").map(Number) as [number, number, number];
  const day = 86_400_000;
  const from = Date.UTC(sy, sm - 1, sd);
  const to = Date.UTC(ey, em - 1, ed);
  switch (grain) {
    case "day":
      return Math.round((to - from) / day) + 1;
    case "week": {
      // `date_trunc('week')` starts a week on Monday.
      const monday = from - ((new Date(from).getUTCDay() + 6) % 7) * day;
      return Math.floor(Math.round((to - monday) / day) / 7) + 1;
    }
    case "month":
      return (ey - sy) * 12 + (em - sm) + 1;
    case "quarter":
      return (ey - sy) * 4 + (Math.floor((em - 1) / 3) - Math.floor((sm - 1) / 3)) + 1;
  }
}

/**
 * A metric's input: the period as two local calendar dates, `start` and
 * `end`, both inclusive; the `grain` of the series, from `grains` (every
 * grain unless narrowed); the asker's IANA `time_zone`, in which the dates
 * and the buckets are read; optionally one `dimension` from the metric's
 * declared list; then the declared `filters`. Every field is top level, so
 * a `GET` route's query string carries it (`API-19`).
 *
 * A period that ends before it starts, or whose buckets at the grain would
 * pass `cap`, is refused here, at step 4, as `invalid_input`.
 */
export function metricInput<
  const D extends Names,
  const G extends Grains = typeof METRIC_GRAINS,
  const Filters extends z.ZodRawShape = Record<never, never>,
>(options: {
  readonly cap: number;
  readonly dimensions: D;
  readonly grains?: G;
  readonly filters?: Filters;
}): z.ZodObject<Filters & Period<G> & Dimension<D>, z.core.$strict>;
export function metricInput<
  const G extends Grains = typeof METRIC_GRAINS,
  const Filters extends z.ZodRawShape = Record<never, never>,
>(options: {
  readonly cap: number;
  readonly grains?: G;
  readonly filters?: Filters;
}): z.ZodObject<Filters & Period<G>, z.core.$strict>;
export function metricInput(options: {
  readonly cap: number;
  readonly dimensions?: readonly string[];
  readonly grains?: Grains;
  readonly filters?: z.ZodRawShape;
}): z.ZodObject<z.ZodRawShape, z.core.$strict> {
  const taken = Object.keys(options.filters ?? {}).filter((name) => METRIC_FIELDS.includes(name));
  if (taken.length > 0) {
    throw new Error(
      `metricInput: a filter is named ${taken.map((name) => `"${name}"`).join(", ")}, which the metric's own period, grain, time zone and dimension take.`,
    );
  }
  const grains = options.grains ?? METRIC_GRAINS;
  const dimensions = options.dimensions ?? [];
  const cap = options.cap;
  const schema = z
    .strictObject({
      ...options.filters,
      start: z.iso.date(),
      end: z.iso.date(),
      grain: z.enum(grains),
      time_zone: z.string().max(TIME_ZONE_MAX).refine(isTimeZone, "Must be an IANA time zone name, such as Asia/Dubai or UTC."),
      ...(dimensions.length === 0 ? {} : { dimension: z.enum(dimensions as Names).optional() }),
    })
    .superRefine((value, ctx) => {
      const { start, end, grain } = value as { start: string; end: string; grain: MetricGrain };
      if (end < start) {
        ctx.addIssue({ code: "custom", path: ["end"], message: "The period ends before it starts." });
        return;
      }
      const buckets = bucketCount(start, end, grain);
      if (typeof cap === "number" && buckets > cap) {
        ctx.addIssue({
          code: "custom",
          path: ["end"],
          message: `The period holds ${String(buckets)} ${grain} buckets, past the metric's cap of ${String(cap)}: shorten it or take a longer grain.`,
        });
      }
    });
  inputs.set(schema, { cap, grains: [...grains], dimensions: [...dimensions] });
  return schema;
}

type Row = z.ZodObject<
  { bucket: z.ZodISODate; dimension: z.ZodOptional<z.ZodNullable<z.ZodString>>; value: z.ZodNullable<z.ZodNumber> },
  z.core.$strip
>;

/**
 * A metric's output: its `label`, `unit` and the direction that is `better`,
 * each the declared literal; the `value` for the period and the `previous`
 * period's value; and the `series`, one row per bucket (and per value of the
 * asked dimension), at most `cap` rows. A row's `bucket` is the local date
 * its bucket starts on, and its `dimension` is null for records holding no
 * value of it. A value is null where the aggregate of no rows is (a `sum` or
 * an `avg` of nothing). `metricResult` fills the declared literals.
 *
 * Every result also carries its provenance: the `definition` as declared
 * (`{ text, owner, version }`), `as_of`, the instant the numbers were true
 * (ISO 8601 with offset), and `visibility`, whose records they count
 * (`"asker"` or `"all"`). The definition's fields are strings and a number in
 * the schema, not literals, so a reworded definition moves the snapshot's
 * `metric` entry (`CAP-14`), not the output's shape.
 *
 * `series`, not `items`, and bounded by `cap`, not paged: a metric is not a
 * list, so neither `API-10` nor the `page-pagination` lint reaches it.
 */
export function metricOutput<
  const Label extends string,
  const Unit extends string,
  const Better extends MetricBetter,
>(options: {
  readonly cap: number;
  readonly label: Label;
  readonly unit: Unit;
  readonly better: Better;
  readonly definition: string;
  readonly owner: string;
  readonly version: number;
  readonly dimensions?: readonly string[];
}): z.ZodObject<
  {
    label: z.ZodLiteral<Label>;
    unit: z.ZodLiteral<Unit>;
    better: z.ZodLiteral<Better>;
    definition: z.ZodObject<{ text: z.ZodString; owner: z.ZodString; version: z.ZodNumber }, z.core.$strip>;
    as_of: z.ZodISODateTime;
    visibility: z.ZodEnum<{ [K in MetricVisibility]: K }>;
    value: z.ZodNullable<z.ZodNumber>;
    previous: z.ZodNullable<z.ZodNumber>;
    series: z.ZodArray<Row>;
  },
  z.core.$strip
> {
  const row = z.object({
    bucket: z.iso.date(),
    dimension: z.string().nullable().optional(),
    value: z.number().nullable(),
  });
  const cap = options.cap;
  const schema = z.object({
    label: z.literal(options.label),
    unit: z.literal(options.unit),
    better: z.literal(options.better),
    definition: z.object({
      text: z.string().max(METRIC_DEFINITION_MAX),
      owner: z.string().max(METRIC_OWNER_MAX),
      version: z.number().int().min(1),
    }),
    as_of: z.iso.datetime({ offset: true }),
    visibility: z.enum(METRIC_VISIBILITY),
    value: z.number().nullable(),
    previous: z.number().nullable(),
    // An uncapped series is `define()`'s refusal to make, naming the capability (`assertMetric`).
    series: typeof cap === "number" ? z.array(row).max(cap) : z.array(row),
  });
  outputs.set(schema, {
    cap,
    label: options.label,
    definition: options.definition,
    owner: options.owner,
    version: options.version,
    unit: options.unit,
    better: options.better,
    dimensions: [...(options.dimensions ?? [])],
  });
  return schema;
}

/** One row of a metric's series. */
export interface MetricSeriesRow {
  /** The local date the bucket starts on, `YYYY-MM-DD`. */
  bucket: string;
  /** The dimension's value, null for records holding none; absent where no dimension was asked. */
  dimension?: string | null | undefined;
  value: number | null;
}

/** What every metric returns, whatever its literals: what a screen that shows one takes. */
export interface MetricResult {
  label: string;
  unit: string;
  better: MetricBetter;
  /** What the number counts, who owns that meaning and which version of it this is. */
  definition: MetricDefinition;
  /** The instant the numbers were true, ISO 8601 with offset. */
  as_of: string;
  /** `"asker"` when the numbers count only the records the asker may see; never whether any were left out. */
  visibility: MetricVisibility;
  value: number | null;
  previous: number | null;
  series: MetricSeriesRow[];
}

/** A metric's declared meaning, as every result carries it. */
export interface MetricDefinition {
  text: string;
  owner: string;
  version: number;
}

/**
 * The numbers a metric's query computes, and `as_of`, the instant they were
 * true: the database's clock in the statement that read them, or a summary
 * table's refresh time. `metricResult` adds the declared literals.
 */
export type MetricNumbers = Pick<MetricResult, "value" | "previous" | "series" | "as_of">;

/** The one fact `metricResult` reads from the handler's context: whose records the pipeline let it count (`AUTHZ-13`). */
export interface MetricCounting {
  readonly counted: MetricVisibility;
}

/** The fields every metric's parsed input holds, whatever its filters. */
export interface MetricPeriod {
  start: string;
  end: string;
  grain: MetricGrain;
  time_zone: string;
  dimension?: string | undefined;
}

/**
 * A handler's return: the declared label, unit, better direction and
 * definition around the numbers its query computed, with their `as_of`, and
 * the `visibility` the pipeline put on `ctx` (`ctx.counted`), so no handler
 * writes it.
 */
export function metricResult<O extends z.ZodType>(output: O, numbers: MetricNumbers, ctx: MetricCounting): z.infer<O> {
  const facts = outputs.get(output);
  if (facts === undefined) throw new Error("metricResult: the output was not built by metricOutput().");
  return {
    label: facts.label,
    unit: facts.unit,
    better: facts.better,
    definition: { text: facts.definition, owner: facts.owner, version: facts.version },
    as_of: numbers.as_of,
    visibility: ctx.counted,
    value: numbers.value,
    previous: numbers.previous,
    series: numbers.series,
  } as z.infer<O>;
}

/** A metric capability's declared facts, as the surfaces and later readers take them. */
export interface MetricDeclaration {
  readonly label: string;
  readonly unit: string;
  readonly better: MetricBetter;
  /** The business meaning in plain words: what is counted, what is left out, which date it reads. */
  readonly definition: string;
  /** The team or role accountable for the definition. */
  readonly owner: string;
  /** Raised whenever the definition, unit or dimensions change meaning (`CAP-14`). */
  readonly version: number;
  readonly cap: number;
  /** The grains the input offers. */
  readonly grains: readonly MetricGrain[];
  /** The dimensions the input offers. */
  readonly dimensions: readonly string[];
}

/** The metric a capability declares, or `undefined` where it is not one. Read after `define()`, which holds the two halves to each other. */
export function metricOf(cap: { readonly input: z.ZodType; readonly output: z.ZodType }): MetricDeclaration | undefined {
  const input = inputs.get(cap.input);
  const output = outputs.get(cap.output);
  if (input === undefined || output === undefined) return undefined;
  return {
    label: output.label,
    unit: output.unit,
    better: output.better,
    definition: output.definition as string,
    owner: output.owner as string,
    version: output.version as number,
    cap: output.cap as number,
    grains: input.grains,
    dimensions: input.dimensions,
  };
}

/** `CAP-06`, `CAP-19`: `define()`'s refusals for a metric. Every message names its rule ID. */
export function assertMetric(
  cap: { readonly input: z.ZodType; readonly output: z.ZodType; readonly visibility?: object | undefined },
  fail: (msg: string) => never,
): void {
  const input = inputs.get(cap.input);
  const output = outputs.get(cap.output);
  if (input === undefined && output === undefined) return;
  if (output === undefined) {
    fail(
      "the input is a metric's and the output is not metricOutput({ cap }): a metric's series is " +
        "bounded by its cap, so an output with none is refused (CAP-06, API-10).",
    );
  }
  if (input === undefined) {
    fail("the output is a metric's and the input is not metricInput(): the period, grain and time zone are owed (CAP-06).");
  }
  const outputCap = output.cap;
  if (typeof outputCap !== "number" || !Number.isInteger(outputCap) || outputCap < 1) {
    fail(
      `the metric output has no series cap: metricOutput({ cap }) takes a whole number from 1 to ${String(METRIC_SERIES_CAP)} ` +
        `(CAP-06, API-10). Got ${String(outputCap)}.`,
    );
  }
  if (outputCap > METRIC_SERIES_CAP) {
    fail(`the metric's series cap ${String(outputCap)} is past the ceiling of ${String(METRIC_SERIES_CAP)} rows (CAP-06).`);
  }
  // A notice carries the label whatever else it leaves out, so a label past a notice's text bound
  // would fail every staging of every subscription to the metric.
  if (output.label.length > METRIC_LABEL_MAX) {
    fail(`the metric's label is ${String(output.label.length)} characters, past the ${String(METRIC_LABEL_MAX)} a notice carries (NTF-04).`);
  }
  assertDefinition(output, fail);
  if (input.cap !== outputCap) {
    fail(
      `metricInput's cap ${String(input.cap)} is not metricOutput's ${String(outputCap)}: the input would ` +
        "admit a period the output refuses, or refuse one it holds (CAP-06).",
    );
  }
  const undeclared = input.dimensions.filter((name) => !output.dimensions.includes(name));
  if (undeclared.length > 0) {
    fail(
      `the metric's input offers the dimension ${undeclared.map((name) => `"${name}"`).join(", ")}, which its ` +
        "output does not declare: name every dimension in metricOutput({ dimensions }) (CAP-06).",
    );
  }
  if (cap.visibility !== undefined && "id" in cap.visibility) {
    fail(
      "a metric aggregates many records, so it declares the list form of visibility and applies " +
        "ctx.visible(resource) inside the aggregate, never the single-resource form (CAP-19).",
    );
  }
}

/** `CAP-06`: a metric declares what it counts, who owns that meaning and its version, each within its bound. */
function assertDefinition(output: MetricOutputFacts, fail: (msg: string) => never): void {
  const { definition, owner, version } = output;
  if (typeof definition !== "string" || definition.trim() === "") {
    fail("the metric declares no definition: metricOutput({ definition }) is the business meaning in plain words (CAP-06).");
  }
  if (definition.length > METRIC_DEFINITION_MAX) {
    fail(`the metric's definition is ${String(definition.length)} characters, past the ${String(METRIC_DEFINITION_MAX)} it may hold (CAP-06).`);
  }
  if (typeof owner !== "string" || owner.trim() === "") {
    fail("the metric declares no owner: metricOutput({ owner }) is the team or role accountable for its definition (CAP-06).");
  }
  if (owner.length > METRIC_OWNER_MAX) {
    fail(`the metric's owner is ${String(owner.length)} characters, past the ${String(METRIC_OWNER_MAX)} it may hold (CAP-06).`);
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    fail(`the metric's version is not a whole number from 1: metricOutput({ version }) (CAP-06). Got ${String(version)}.`);
  }
}

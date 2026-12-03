/**
 * Scalar coercion for string-only transports, REST and CLI (`API-19`); the
 * schema decides, so it never loosens to strings (`API-15`). A malformed value
 * is left as written so step 4 reports `invalid_input`, not a handler seeing
 * `NaN`. Dates stay strings (`API-14`). An array of scalars reads one
 * comma-separated value (`types=invoice,invoice_audit`), each item coerced as
 * its element type; nested objects and unions are not reached.
 */

import type { z } from "zod";

/** `_zod.def`, the documented traversal seam. */
interface SchemaDef {
  readonly type: string;
  readonly innerType?: unknown;
  readonly shape?: Readonly<Record<string, unknown>>;
  readonly values?: readonly unknown[];
  readonly element?: unknown;
}

/** Not `pipe` (input and output differ) or `lazy` (would have to be called). */
const TRANSPARENT: ReadonlySet<string> = new Set([
  "optional",
  "default",
  "prefault",
  "nullable",
  "nonoptional",
  "readonly",
  "catch",
]);

function defOf(schema: unknown): SchemaDef | undefined {
  if (typeof schema !== "object" || schema === null) return undefined;
  return (schema as { _zod?: { def?: SchemaDef } })._zod?.def;
}

/** Bounded against a cyclic chain. */
function unwrapped(schema: unknown): SchemaDef | undefined {
  let def = defOf(schema);
  for (let depth = 0; def !== undefined && depth < 16; depth += 1) {
    if (!TRANSPARENT.has(def.type)) return def;
    def = defOf(def.innerType);
  }
  return undefined;
}

export function declaredType(schema: unknown): string | undefined {
  return unwrapped(schema)?.type;
}

/** `""` stays a string: `Number("")` is `0`. */
function toNumber(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return raw;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : raw;
}

/** No `1`/`yes`/`on` guessing. */
function toBoolean(raw: string): unknown {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return raw;
}

function toBigInt(raw: string): unknown {
  const trimmed = raw.trim();
  return /^-?\d+$/.test(trimmed) ? BigInt(trimmed) : raw;
}

const COERCERS: Readonly<Record<string, (raw: string) => unknown>> = {
  number: toNumber,
  boolean: toBoolean,
  bigint: toBigInt,
};

/** A literal set of numbers (`page_size`, `API-10`) coerces as a number. */
function coercerFor(def: SchemaDef | undefined): ((raw: string) => unknown) | undefined {
  if (def === undefined) return undefined;
  if (def.type === "literal") {
    const values = def.values ?? [];
    return values.length > 0 && values.every((v) => typeof v === "number") ? toNumber : undefined;
  }
  return COERCERS[def.type];
}

/** Undeclared keys pass through. */
export function coerceScalars(
  schema: z.ZodType,
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  const def = unwrapped(schema);
  const shape = def?.type === "object" ? def.shape : undefined;
  if (shape === undefined) return out;
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string") continue;
    const field = unwrapped(shape[key]);
    if (field?.type === "array") {
      const item = coercerFor(unwrapped(field.element));
      const items = value.split(",");
      out[key] = item === undefined ? items : items.map(item);
      continue;
    }
    const coerce = coercerFor(field);
    if (coerce !== undefined) out[key] = coerce(value);
  }
  return out;
}

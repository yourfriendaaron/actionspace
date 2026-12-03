/**
 * The column values the kernel's stores read, in each shape the driver hands
 * them back.
 */

/**
 * A Postgres text-array column as the driver hands it back: a JS array of
 * strings. The literal `{a,b}` form some adapters return is refused rather
 * than parsed: splitting it on commas mis-parses an element that holds one.
 */
export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("a text-array column was not returned as a JS array");
  }
  return value.map(String);
}

/** A `timestamptz` column: the driver's `Date`, or a string some adapters return parsed. */
export function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/** A nullable `timestamptz` column: absent when null. */
export function toOptionalDate(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : toDate(value);
}

/** A nullable text column: absent when null. */
export function toOptionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

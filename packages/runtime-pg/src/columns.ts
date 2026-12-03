/**
 * The column values this package's stores read, in each shape the driver
 * hands them back. Internal: the package entry does not export it.
 */

/** A `timestamptz` column: the driver's `Date`, or a string some adapters return parsed. */
export const asDate = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));

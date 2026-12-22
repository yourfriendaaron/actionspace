/**
 * A value as PostgreSQL's `jsonb` keeps it, for the in-memory stores: it
 * refuses `U+0000` and a lone UTF-16 surrogate, so runtime-pg stores each as
 * `U+FFFD`, in keys and values, and a test on a memory store reads the same
 * text production does.
 */
import { wellFormedAuditText } from "./audit.js";

export function storedText<T>(value: T): T {
  if (typeof value === "string") return wellFormedAuditText(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => storedText(item)) as T;
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [wellFormedAuditText(key), storedText(item)])) as T;
  }
  return value;
}

/** `CAP-16`. Order is load-bearing: `AUD-04` reads it. Rung assignment is per app (`guides/security.md` "Data classification and retention"). */

export const DATA_CLASS_ORDER = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;

export type DataClass = (typeof DATA_CLASS_ORDER)[number];

export function atLeast(cls: DataClass, floor: DataClass): boolean {
  return DATA_CLASS_ORDER.indexOf(cls) >= DATA_CLASS_ORDER.indexOf(floor);
}

/** `AUD-04`. */
export const AUDIT_THRESHOLD: DataClass = "confidential";

export function isSensitive(cls: DataClass): boolean {
  return atLeast(cls, AUDIT_THRESHOLD);
}

export function isDataClass(value: unknown): value is DataClass {
  return (
    typeof value === "string" &&
    (DATA_CLASS_ORDER as readonly string[]).includes(value)
  );
}

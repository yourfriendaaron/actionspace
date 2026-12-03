/**
 * SQL identifiers this package interpolates. PostgreSQL cannot parameterize an
 * identifier, so every name that reaches a statement from configuration is
 * checked against this pattern first (`ARCH-06`, `SEC-06`).
 */

/** One unquoted, lowercase PostgreSQL identifier. */
export const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertIdentifier(name: string, what = "identifier"): string {
  // `RegExp.test` reads `undefined` as the string "undefined", which matches.
  if (typeof name !== "string" || !IDENTIFIER.test(name)) {
    throw new Error(`runtime-pg: ${what} "${name}" is not a lowercase identifier.`);
  }
  return name;
}

export function assertTableName(name: string, what = "table"): string {
  const parts = name.split(".");
  if (parts.length !== 2 || !parts.every((part) => IDENTIFIER.test(part))) {
    throw new Error(
      `runtime-pg: ${what} "${name}" is not a schema-qualified lowercase identifier (schema.table).`,
    );
  }
  return name;
}

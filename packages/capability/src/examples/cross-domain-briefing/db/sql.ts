/**
 * The app's narrowing of a unit's handle (`UnitOfWork.handle`, `ctx.db`): the
 * query shape a PostgreSQL client gives. Every domain's persistence module
 * reads its handle through this, and binds every value (`SEC-06`).
 */
import { InternalError } from "../../../index.js";

export interface Sql {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export function sqlOf(handle: unknown): Sql {
  if (typeof handle !== "object" || handle === null || !("query" in handle) || typeof handle.query !== "function") {
    throw new InternalError("The unit of work carries no PostgreSQL handle.");
  }
  return handle as Sql;
}

/** One page of a list, and the count of the same filtered, visible query (`DATA-10`, `AUTHZ-06`). */
export interface Page<Row> {
  rows: Row[];
  total: number;
}

/** What a list hands its store beside its filters (`API-10`). */
export interface Window {
  limit: number;
  offset: number;
}

/** The count a `SELECT count(*) AS total` row carries. */
export function totalOf(counted: { rows: Record<string, unknown>[] }): number {
  return Number(counted.rows[0]?.["total"] ?? 0);
}

/** One statement's bound values: each `bind` appends a value and names its placeholder. */
export function bindings(): { values: unknown[]; bind: (value: unknown) => string } {
  const values: unknown[] = [];
  return {
    values,
    bind: (value) => {
      values.push(value);
      return `$${values.length}`;
    },
  };
}

/** PostgreSQL's SQLSTATE for a unique violation. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}

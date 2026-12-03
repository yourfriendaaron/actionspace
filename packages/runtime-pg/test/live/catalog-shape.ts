/**
 * What the catalog says of every table and function in a schema, with the
 * schema's name taken out, so two schemas built by different routes compare
 * equal exactly where their structure is the same (`DATA-04`).
 */
import type { RawQuery } from "./support.js";

export type CatalogShape = Record<string, unknown>;

/**
 * Columns, constraints, indexes, triggers and functions of every table in
 * `schema`; with `grantee`, a `LIKE` pattern over role names, also those
 * roles' column and table grants.
 */
export async function catalogShape(raw: RawQuery, schema: string, grantee?: string): Promise<CatalogShape> {
  const rows = async (sql: string, ...params: string[]) => (await raw(sql, params)).rows;
  const shape: CatalogShape = {
    columns: await rows(
      `SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity FROM information_schema.columns
        WHERE table_schema = $1 ORDER BY table_name, column_name`,
      schema,
    ),
    constraints: await rows(
      `SELECT c.relname AS table_name, k.conname, k.contype, replace(pg_get_constraintdef(k.oid), $1 || '.', '') AS def
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
        WHERE c.relnamespace = $1::regnamespace ORDER BY c.relname, k.conname`,
      schema,
    ),
    indexes: await rows(
      `SELECT tablename AS table_name, indexname, replace(indexdef, $1 || '.', '') AS def FROM pg_indexes
        WHERE schemaname = $1 ORDER BY tablename, indexname`,
      schema,
    ),
    triggers: await rows(
      `SELECT c.relname AS table_name, t.tgname, replace(pg_get_triggerdef(t.oid), $1 || '.', '') AS def
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal ORDER BY c.relname, t.tgname`,
      schema,
    ),
    functions: await rows(
      `SELECT proname, replace(pg_get_functiondef(oid), $1 || '.', '') AS def FROM pg_proc
        WHERE pronamespace = $1::regnamespace ORDER BY proname, oid`,
      schema,
    ),
  };
  if (grantee !== undefined) {
    shape["column_grants"] = await rows(
      `SELECT table_name, grantee, column_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = $1 AND grantee LIKE $2 ORDER BY table_name, grantee, column_name, privilege_type`,
      schema,
      grantee,
    );
    shape["table_grants"] = await rows(
      `SELECT table_name, grantee, privilege_type FROM information_schema.table_privileges
        WHERE table_schema = $1 AND grantee LIKE $2 ORDER BY table_name, grantee, privilege_type`,
      schema,
      grantee,
    );
  }
  return shape;
}

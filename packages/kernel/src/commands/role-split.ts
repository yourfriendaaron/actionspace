/**
 * The kernel's role split rendered for a composition's role names. A role
 * name is a live identifier a deployed database already holds, so
 * `migrations/role-split.sql` is written with the package's neutral names and
 * each is replaced, as a whole word, by the composition's; with no read-only
 * role, every statement naming it is dropped. The grants themselves, and why
 * each role holds what it holds, are in that file (`DATA-05`).
 */

import { readFileSync } from "node:fs";
import { assertIdentifier, splitOnSemicolons } from "@yourfriendaaron/runtime-pg";

/** The database roles the kernel's grants name. */
export interface KernelDatabaseRoles {
  /** Owns the schema and runs the numbered migrations and the reconcile. */
  owner: string;
  /** The serving process's and `tick`'s role. */
  runtime: string;
  /** The audit jobs' role (`audit-ops`), and the owner of the log's partitions. */
  operator: string;
  /** A role with `SELECT` on the console's tables, or `null` for none. */
  readOnly: string | null;
}

/** The names `migrations/role-split.sql` is written with; a host whose database already holds others passes its own. */
export const DEFAULT_KERNEL_DATABASE_ROLES: Readonly<KernelDatabaseRoles> = Object.freeze({
  owner: "kernel_owner",
  runtime: "kernel_runtime",
  operator: "kernel_operator",
  readOnly: "kernel_readonly",
});

/** The role split as committed, with the neutral names. */
export const KERNEL_ROLE_SPLIT_FILE: URL = new URL("../../migrations/role-split.sql", import.meta.url);

/** Refuses a role name that is not one lowercase identifier, or two roles sharing a name. */
export function checkedKernelRoles(roles: Readonly<KernelDatabaseRoles>): Readonly<KernelDatabaseRoles> {
  const names = [roles.owner, roles.runtime, roles.operator, ...(roles.readOnly === null ? [] : [roles.readOnly])];
  for (const name of names) assertIdentifier(name, "kernel database role");
  if (new Set(names).size !== names.length) {
    throw new Error("the kernel's database roles must be four different roles (or three, with no read-only role)");
  }
  return roles;
}

/** The role split's statements for `roles`, in the order they run. */
export function kernelRoleSplit(roles: Readonly<KernelDatabaseRoles> = DEFAULT_KERNEL_DATABASE_ROLES): string[] {
  const checked = checkedKernelRoles(roles);
  const defaults = DEFAULT_KERNEL_DATABASE_ROLES;
  // One pass over every neutral name, so a passed name that is another's neutral one is never replaced twice.
  const rename = new Map<string, string>([
    [defaults.owner, checked.owner],
    [defaults.runtime, checked.runtime],
    [defaults.operator, checked.operator],
    ...(checked.readOnly === null ? [] : [[defaults.readOnly ?? "", checked.readOnly] as [string, string]]),
  ]);
  const names = new RegExp(`\\b(${[...Object.values(defaults)].join("|")})\\b`, "g");
  const readOnly = new RegExp(`\\b${defaults.readOnly ?? ""}\\b`);
  return splitOnSemicolons(readFileSync(KERNEL_ROLE_SPLIT_FILE, "utf8"))
    .filter((statement) => checked.readOnly !== null || !readOnly.test(statement))
    .map((statement) => statement.replace(names, (name) => rename.get(name) ?? name));
}

/**
 * Role names of one run's own. A role belongs to the whole server, so two runs
 * that share one would grant, own and drop each other's.
 */

import { randomBytes } from "node:crypto";

export interface RunRoles<Key extends string> {
  readonly roles: Readonly<Record<Key, string>>;
  /** One role's name in this run. */
  readonly named: (role: string) => string;
  /** A migration's or a role split's text with every role renamed. */
  readonly rename: (sql: string) => string;
}

/** `declared`: the roles as the SQL under test spells them, or as the file would call them. */
export function runRoles<Key extends string>(declared: Readonly<Record<Key, string>>): RunRoles<Key> {
  const suffix = randomBytes(4).toString("hex");
  const named = (role: string): string => `${role}_${suffix}`;
  const names = Object.values<string>(declared).sort((a, b) => b.length - a.length);
  return {
    roles: Object.fromEntries(Object.entries<string>(declared).map(([key, role]) => [key, named(role)])) as Record<Key, string>,
    named,
    rename: (sql) => names.reduce((out, role) => out.replace(new RegExp(`(?<![A-Za-z0-9_])${role}(?![A-Za-z0-9_])`, "g"), named(role)), sql),
  };
}

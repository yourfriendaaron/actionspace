/**
 * The example's roles under names of one run's own. A role belongs to the whole
 * server, so two runs that share one would grant, own and drop each other's.
 */

import { randomBytes } from "node:crypto";
import { ROLES, roleFor } from "../../src/examples/cross-domain-briefing/db/roles.js";

export interface RunRoles {
  readonly roles: { readonly [K in keyof typeof ROLES]: string };
  /** The example's `roleFor`, answering this run's names. */
  readonly roleFor: typeof roleFor;
  /** A migration's or the role split's text with every role renamed. */
  readonly rename: (sql: string) => string;
}

export function runRoles(): RunRoles {
  const suffix = randomBytes(4).toString("hex");
  const named = (role: string): string => `${role}_${suffix}`;
  const names = Object.values(ROLES).sort((a, b) => b.length - a.length);
  return {
    roles: Object.fromEntries(Object.entries(ROLES).map(([key, role]) => [key, named(role)])) as RunRoles["roles"],
    roleFor: (args) => named(roleFor(args)),
    rename: (sql) => names.reduce((out, role) => out.replace(new RegExp(`(?<![A-Za-z0-9_])${role}(?![A-Za-z0-9_])`, "g"), named(role)), sql),
  };
}

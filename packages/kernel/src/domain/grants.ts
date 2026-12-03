/**
 * The grants domain (`AUTHZ-03`). `grantId` is the primary key
 * `<subject>:<app>:<role>`; the granter is a key column but not part of the
 * identity a revocation names. Unioning one principal's roles on one app is not
 * `JWT-17`'s forbidden union, which concerns acting-for narrowing.
 */

import { Conflict, NotFound } from "@yourfriendaaron/capability";
import type { GrantStore, RoleRow } from "../db/identity/grants.js";
import { KERNEL_ADMIN_ROLE, KERNEL_APP } from "../identity/scopes.js";

export type { GrantRow, GrantStore, RoleRow } from "../db/identity/grants.js";

/**
 * Re-exported so capabilities reach persistence through the domain
 * (`ARCH-01`). A writer builds it from `ctx.db` so the role change and the
 * staged audit row commit as one unit.
 */
export { createGrantStore } from "../db/identity/grants.js";

export function grantId(userSubject: string, appId: string, roleId: string): string {
  return `${userSubject}:${appId}:${roleId}`;
}

export interface GrantRef {
  userSubject: string;
  appId: string;
  roleId: string;
}

export function parseGrantId(id: string): GrantRef {
  const parts = id.split(":");
  if (parts.length !== 3 || parts.some((part) => part === "")) {
    throw new NotFound("kernel.grant", id);
  }
  return { userSubject: parts[0]!, appId: parts[1]!, roleId: parts[2]! };
}

export interface GrantRoleInput {
  userSubject: string;
  /** Also the app's scope prefix. */
  appName: string;
  roleName: string;
  /** Recorded, never trusted for identity. */
  grantedBy: string;
  now?: Date;
}

export interface GrantRoleOutcome {
  grantId: string;
  outcome: "granted" | "already_granted";
  role: RoleRow;
}

/** Unknown app, role or subject is a `404` (`AUTHZ-04`), checked before the insert. */
export async function grantRole(
  store: GrantStore,
  input: GrantRoleInput,
): Promise<GrantRoleOutcome> {
  const app = await store.findAppByName(input.appName);
  if (app === undefined) throw new NotFound("kernel.app", input.appName);
  const role = await store.findRole(input.appName, input.roleName);
  if (role === undefined) throw new NotFound("kernel.role", input.roleName);
  const user = await store.findUserBySubject(input.userSubject);
  if (user === undefined) throw new NotFound("kernel.user", input.userSubject);

  const id = grantId(input.userSubject, app.id, role.id);
  const existing = (await store.listGrantsForSubject(input.userSubject)).some(
    (grant) => grant.appId === app.id && grant.roleId === role.id,
  );
  if (existing) return { grantId: id, outcome: "already_granted", role };

  await store.grantRole({
    userSubject: input.userSubject,
    appId: app.id,
    roleId: role.id,
    grantedBy: input.grantedBy,
    grantedAt: input.now ?? new Date(),
  });
  return { grantId: id, outcome: "granted", role };
}

export interface RevokeRoleInput {
  /** `<subject>:<app>:<role>`. */
  grantId: string;
}

export interface RevokeRoleOutcome {
  grantId: string;
  outcome: "revoked" | "not_granted";
  roleName?: string;
  appName?: string;
}

/**
 * Removes one grant. The last kernel administrator's grant is refused (`409`):
 * with none left, no one could grant anything again but an operator command.
 */
export async function revokeRole(
  store: GrantStore,
  input: RevokeRoleInput,
): Promise<RevokeRoleOutcome> {
  const ref = parseGrantId(input.grantId);
  const grants = await store.listGrantsForSubject(ref.userSubject);
  const grant = grants.find((row) => row.appId === ref.appId && row.roleId === ref.roleId);
  if (grant === undefined) return { grantId: input.grantId, outcome: "not_granted" };
  if (grant.appName === KERNEL_APP && grant.roleName === KERNEL_ADMIN_ROLE) {
    const holders = await store.countHoldersForUpdate({ appId: ref.appId, roleId: ref.roleId });
    if (holders <= 1) {
      throw new Conflict("last_kernel_admin", "This is the last kernel administrator; grant the role to someone else first.");
    }
  }
  const { removed } = await store.revokeRole(ref);
  if (removed === 0) return { grantId: input.grantId, outcome: "not_granted" };
  return { grantId: input.grantId, outcome: "revoked", roleName: grant.roleName, appName: grant.appName };
}

/** Sorted, so two mints of one principal produce the same `scopes` claim. */
export async function effectiveScopes(
  store: GrantStore,
  subject: string,
  appName: string,
): Promise<string[]> {
  return store.listScopesForSubject(subject, appName);
}

/** The informational `roles` claim (`JWT-04`), from the same grants as the scopes. */
export async function roleNameRows(
  store: GrantStore,
  subject: string,
  appName?: string,
): Promise<{ role_name: string }[]> {
  const names = await store.listRoleNamesForSubject(subject, appName);
  return names.map((name) => ({ role_name: name }));
}

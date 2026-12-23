/**
 * Authorization, the one admin plane over every app's people and roles
 * (`surfaces/authorization-admin.ts`): the listing it reads, one person's
 * slice of it, inviting an address before its first sign-in and redeeming that
 * invite when the person signs in, applying the automatic grants declared for
 * their domain (`AUTHZ-14`), setting a person's role on an app, and the
 * marks a grant row cannot hold once it is deleted (who was removed, whose
 * sign-in was dismissed).
 *
 * - An app joins through its definition alone: its roles, their labels,
 *   descriptions and scopes. The kernel's own app is never listed or changed
 *   here; a kernel administrator is made by an operator command or
 *   `grant_role`.
 * - An address is compared lower-cased, and an invite is refused outside the
 *   tenant's domain, so no invite waits for a person who can never sign in.
 * - A sign-in to an app is an authorization code or refresh token the kernel
 *   issued the person for one of the app's resources; which app a resource
 *   belongs to is the caller's mapping (`identity/resources.ts`).
 * - No address enters an audit row (`AUD-09`): an invite is named by its id.
 */

import { createHash } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "@yourfriendaaron/capability";
import { automaticGrantApplies, automaticGranter } from "@yourfriendaaron/capability/automatic-grant";
import type { AutomaticGrant } from "@yourfriendaaron/capability/automatic-grant";
import type {
  AccessGrantRow,
  AccessInviteListRow,
  AccessInviteRow,
  AccessMarkRow,
  AccessPersonRow,
  AccessSignInRow,
  AccessStore,
} from "../db/identity/access.js";
import type { AutomaticGrantStore } from "../db/identity/automatic-grants.js";
import type { GrantStore } from "../db/identity/grants.js";
import type { RefreshTokenStore } from "../db/identity/protocol.js";
import type { KernelUserStore } from "../db/identity/users.js";
import { prefixedId } from "../id/ulid.js";
import type { KernelAppDefinition } from "../identity/app-definition.js";
import { KERNEL_APP } from "../identity/scopes.js";
import { grantId, grantRole, revokeRole } from "./grants.js";
import { SESSIONS_ENDED_REASON } from "../identity/session-cutoff.js";

export type { AccessInviteRow, AccessStore } from "../db/identity/access.js";

/** Re-exported so capabilities reach persistence through the domain (`ARCH-01`). */
export { createAccessStore } from "../db/identity/access.js";
export { createRefreshTokenStore } from "../db/identity/protocol.js";
export { createAutomaticGrantStore } from "../db/identity/automatic-grants.js";
export type { AutomaticGrantStore } from "../db/identity/automatic-grants.js";

/** The two stores one authorization change writes, bound to one unit. */
export interface AuthorizationStores {
  access: AccessStore;
  grants: GrantStore;
}

export interface AuthorizationRole {
  name: string;
  label: string;
  description?: string;
  scopes: string[];
}

export interface AuthorizationApp {
  name: string;
  label: string;
  roles: AuthorizationRole[];
}

export interface AuthorizationPersonRole {
  app: string;
  role: string;
  grant_id: string;
  granted_by: string;
  granted_by_label?: string;
  granted_at: string;
}

export interface AuthorizationPerson {
  subject: string;
  email: string;
  display_name?: string;
  first_sign_in_at: string;
  last_sign_in_at: string;
  kernel_admin: boolean;
  /**
   * The version `remove_all_access` checks (`accessVersion`): every role it
   * revokes, the kernel app's included, and every pending invite.
   */
  access_version: string;
  /** Their roles on the kernel app itself, by name, which the plane's columns do not show and a removal revokes. */
  kernel_roles: string[];
  roles: AuthorizationPersonRole[];
}

export interface AuthorizationInvite {
  invite_id: string;
  email: string;
  /** The name the people directory gave when the invite was made. */
  display_name?: string;
  app: string;
  role: string;
  invited_by: string;
  invited_by_label?: string;
  invited_at: string;
}

export interface AuthorizationWaiting {
  subject: string;
  email: string;
  display_name?: string;
  app: string;
  signed_in_at: string;
}

export interface AuthorizationRemoved {
  subject: string;
  email: string;
  display_name?: string;
  app: string;
  removed_by: string;
  removed_by_label?: string;
  removed_at: string;
}

/** What the Authorization page renders (`surfaces/authorization-page.tsx`). */
export interface AuthorizationListing {
  apps: AuthorizationApp[];
  people: AuthorizationPerson[];
  invited: AuthorizationInvite[];
  waiting: AuthorizationWaiting[];
  removed: AuthorizationRemoved[];
}

/** One sign-in to an app. */
export interface AuthorizationSignIn {
  app: string;
  at: string;
}

/** One person's slice of the listing, with their recent sign-ins. */
export interface PersonAuthorization {
  apps: AuthorizationApp[];
  person: AuthorizationPerson;
  invited: AuthorizationInvite[];
  waiting: AuthorizationWaiting[];
  removed: AuthorizationRemoved[];
  sign_ins: AuthorizationSignIn[];
}

/** The app a token's `resource` belongs to, or `undefined` for one no app definition holds. */
export type ResourceApp = (resource: string) => string | undefined;

/** How many of a person's sign-ins their page lists. */
export const PERSON_SIGN_INS = 20;

/** The apps the plane manages, in definition order: every definition but the kernel's own. */
export function authorizationApps(definitions: readonly KernelAppDefinition[]): AuthorizationApp[] {
  return definitions
    .filter((app) => app.name !== KERNEL_APP)
    .map((app) => ({
      name: app.name,
      label: app.label,
      roles: app.roles.map((role) => ({
        name: role.name,
        label: role.label,
        ...(role.description === undefined ? {} : { description: role.description }),
        scopes: [...(role.scopes ?? app.scopes)],
      })),
    }));
}

/** The app and role an authorization change names; `404` for an app the plane does not manage or a role it lacks (`AUTHZ-04`). */
function resolveAppRole(apps: readonly AuthorizationApp[], appName: string, roleName?: string): AuthorizationApp {
  const app = apps.find((candidate) => candidate.name === appName);
  if (app === undefined) throw new NotFound("kernel.app", appName);
  if (roleName !== undefined && !app.roles.some((role) => role.name === roleName)) {
    throw new NotFound("kernel.role", roleName);
  }
  return app;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The address as the invite keeps it, or `InvalidInput` carrying the issue code
 * the page shows: `invalid_email` for a malformed address, `email_domain` for
 * one outside the tenant's domain.
 */
export function inviteAddress(raw: string, domain: string): string {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_SHAPE.test(email)) {
    throw new InvalidInput([
      { path: "email", code: "invalid_email", message: `Enter an email address, such as name@${domain}.` },
    ]);
  }
  if (!email.endsWith(`@${domain.toLowerCase()}`)) {
    throw new InvalidInput([
      { path: "email", code: "email_domain", message: `Only ${domain} addresses can sign in. Enter one, such as name@${domain}.` },
    ]);
  }
  return email;
}

export interface InviteOutcome {
  outcome: "invited" | "renewed" | "granted";
  inviteId: string;
  /** The grant made at once, for a person the kernel already holds. */
  grantId?: string;
  /** For a grant made at once: the person held no role on the app (`granted`) or another one (`changed`). */
  roleChange?: "granted" | "changed";
  /** The person granted at once. */
  subject?: string;
}

/**
 * Invites an address to one app role. A person the kernel already holds at the
 * address is given the role at once (`granted`), in place of any other they
 * hold on the app;
 * anyone else gets an invite, made or renewed, redeemed at their next sign-in.
 * A person who already holds the role is a `409`; with no invite domain
 * configured the kernel cannot tell a sign-in address, so every invite is a
 * `409`.
 */
export async function inviteUser(
  stores: AuthorizationStores,
  input: {
    apps: readonly AuthorizationApp[];
    appName: string;
    roleName: string;
    email: string;
    /** The person's name from the people directory, kept with a new or renewed invite. */
    displayName?: string;
    domain: string | undefined;
    invitedBy: string;
    now: Date;
  },
): Promise<InviteOutcome> {
  if (input.domain === undefined || input.domain === "") {
    throw new Conflict("invite_domain_unset", "Invites are off: this kernel names no sign-in email domain (`inviteEmailDomain`).");
  }
  const email = inviteAddress(input.email, input.domain);
  resolveAppRole(input.apps, input.appName, input.roleName);
  const inviteId = prefixedId("inv", input.now.getTime());
  // Waits behind a removal of the person at this address, so the invite is read and made after it commits.
  await stores.access.lockAddress(email);
  const person = await stores.access.findPersonByEmail(email);
  if (person !== undefined) {
    // A person holds one role per app: an invite to someone the kernel already
    // holds sets their role on the app, as a matrix cell does.
    const result = await setAppRole(stores, {
      apps: input.apps,
      userSubject: person.subject,
      appName: input.appName,
      roleName: input.roleName,
      by: input.invitedBy,
      now: input.now,
    });
    if (result.outcome === "unchanged" || result.grantId === undefined) {
      throw new Conflict("already_has_access", "That person already holds that role.");
    }
    return {
      outcome: "granted",
      inviteId,
      grantId: result.grantId,
      roleChange: result.outcome === "granted" ? "granted" : "changed",
      subject: person.subject,
    };
  }
  const { row, created } = await stores.access.upsertInvite({
    newId: inviteId,
    appName: input.appName,
    email,
    roleName: input.roleName,
    invitedBy: input.invitedBy,
    invitedAt: input.now,
    displayName: input.displayName,
  });
  return { outcome: created ? "invited" : "renewed", inviteId: row.id };
}

/** Removes a pending invite to one app; idempotent in outcome. */
export async function cancelInvite(
  store: AccessStore,
  input: { appName: string; email: string },
): Promise<{ outcome: "cancelled" | "not_invited"; inviteId?: string }> {
  const taken = await store.takeInvite(input.appName, input.email.trim().toLowerCase());
  return taken === undefined ? { outcome: "not_invited" } : { outcome: "cancelled", inviteId: taken.id };
}

/** Hides a person's sign-in to one app until they sign in to it again. */
export async function dismissAccessRequest(
  store: AccessStore,
  input: { apps: readonly AuthorizationApp[]; appName: string; subject: string; now: Date },
): Promise<void> {
  resolveAppRole(input.apps, input.appName);
  const marked = await store.markDismissed({ appName: input.appName, subject: input.subject, dismissedAt: input.now });
  if (!marked) throw new NotFound("kernel.user", input.subject);
}

/**
 * The bookkeeping a role change owes the plane, run in the change's unit: a
 * grant consumes the person's invite to the app and clears their mark on it;
 * a revoke that leaves them no role on the app marks them removed, by whom and
 * when. The unit holds the person's lock (`lockPerson`) from before the change:
 * two revokes that each still saw the other's role would leave no mark, and an
 * automatic grant reads that mark to know an administrator removed them.
 */
export async function settleAccessChange(
  stores: AuthorizationStores,
  change: { kind: "grant" | "revoke"; subject: string; appName: string; by: string; now: Date },
): Promise<void> {
  if (change.kind === "grant") {
    await stores.access.takeInviteForSubject(change.appName, change.subject);
    await stores.access.clearMark(change.appName, change.subject);
    return;
  }
  const remaining = (await stores.grants.listGrantsForSubject(change.subject)).some(
    (grant) => grant.appName === change.appName,
  );
  if (remaining) return;
  await stores.access.markRemoved({
    appName: change.appName,
    subject: change.subject,
    removedBy: change.by,
    removedAt: change.now,
  });
}

export interface SetAppRoleOutcome {
  outcome: "granted" | "changed" | "removed" | "unchanged";
  /** The grant the person holds on the app afterwards, when they hold one. */
  grantId?: string;
  /** The grants the change removed. */
  revokedGrantIds: string[];
}

/**
 * Sets a person's role on one app to exactly `roleName`: grants it and revokes
 * every other role they hold on the app; `null` revokes every role they hold
 * on it. `unchanged` when they already held exactly that.
 */
export async function setAppRole(
  stores: AuthorizationStores,
  input: {
    apps: readonly AuthorizationApp[];
    userSubject: string;
    appName: string;
    roleName: string | null;
    by: string;
    now: Date;
  },
): Promise<SetAppRoleOutcome> {
  resolveAppRole(input.apps, input.appName, input.roleName ?? undefined);
  // Locked first: a sign-in's invite or automatic grant (`lockAddress`) then
  // reads the roles this sets, so no person ends with two roles on one app.
  if ((await stores.access.lockPerson(input.userSubject)) === undefined) {
    throw new NotFound("kernel.user", input.userSubject);
  }
  const held = (await stores.grants.listGrantsForSubject(input.userSubject)).filter(
    (grant) => grant.appName === input.appName,
  );
  const others = held.filter((grant) => grant.roleName !== input.roleName);
  const holdsTarget = held.length > others.length;

  if (input.roleName !== null && holdsTarget && others.length === 0) {
    const kept = held[0]!;
    return { outcome: "unchanged", grantId: grantId(kept.userSubject, kept.appId, kept.roleId), revokedGrantIds: [] };
  }
  if (input.roleName === null && held.length === 0) return { outcome: "unchanged", revokedGrantIds: [] };

  let granted: string | undefined;
  if (input.roleName !== null) {
    const result = await grantRole(stores.grants, {
      userSubject: input.userSubject,
      appName: input.appName,
      roleName: input.roleName,
      grantedBy: input.by,
      now: input.now,
    });
    granted = result.grantId;
  }
  const revokedGrantIds: string[] = [];
  for (const grant of others) {
    const result = await revokeRole(stores.grants, { grantId: grantId(grant.userSubject, grant.appId, grant.roleId) });
    if (result.outcome === "revoked") revokedGrantIds.push(result.grantId);
  }
  await settleAccessChange(stores, {
    kind: input.roleName === null ? "revoke" : "grant",
    subject: input.userSubject,
    appName: input.appName,
    by: input.by,
    now: input.now,
  });
  if (input.roleName === null) return { outcome: "removed", revokedGrantIds };
  return {
    outcome: held.length === 0 ? "granted" : "changed",
    ...(granted === undefined ? {} : { grantId: granted }),
    revokedGrantIds,
  };
}

/**
 * One person's access as a version: their roles on every app, the kernel's
 * included, and their pending invites, each with its instant. Any grant, revoke, invite or cancel
 * changes it, so a removal read before one is refused.
 */
export function accessVersion(
  grants: readonly Pick<AccessGrantRow, "appId" | "roleId" | "subject" | "grantedAt">[],
  invites: readonly Pick<AccessInviteRow, "id" | "invitedAt">[],
): string {
  const lines = [
    ...grants.map((grant) => `g:${grantId(grant.subject, grant.appId, grant.roleId)}:${grant.grantedAt.toISOString()}`),
    ...invites.map((invite) => `i:${invite.id}:${invite.invitedAt.toISOString()}`),
  ].sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/** The refresh revocation reason all access removed records. */
export const ACCESS_REMOVED_REASON = "access_removed";

export interface RemoveAllAccessOutcome {
  /** Every app a role was removed from or an invite cancelled on, sorted. */
  apps: string[];
  revokedGrantIds: string[];
  cancelledInviteIds: string[];
  /** How many refresh families ended. */
  familiesEnded: number;
}

/**
 * Removes everything a person holds, in the caller's one unit: every role on
 * every app, the kernel's included; every pending invite to their address;
 * every refresh family issued to them, so no client mints them a new access
 * token, and their kernel session, as `endPersonSessions` ends it. An access
 * token already issued lives out its lifetime (`JWT-05`).
 *
 * - The person's row is locked `FOR UPDATE` first, and the version read under
 *   it holds until commit: a role granted them and a refresh token issued them
 *   wait on it through the foreign keys from `user_app_role` and
 *   `refresh_token`, and an invite to their address waits on the invite
 *   path's own `lockAddress`.
 * - The version covers every role the removal revokes, the kernel app's
 *   included, and every pending invite.
 * - `409 access_changed` when `expectedVersion` is not their access now.
 * - `409 kernel_administrator` for a kernel administrator: that role is
 *   removed through `revoke_role`, which keeps the last one.
 * - Each plane app they held a role on marks them removed, by whom and when.
 */
export async function removeAllAccess(
  stores: AuthorizationStores & {
    refreshTokens: Pick<RefreshTokenStore, "revokeSubjectFamilies">;
    users: Pick<KernelUserStore, "endSessions">;
  },
  input: {
    apps: readonly AuthorizationApp[];
    subject: string;
    expectedVersion: string;
    by: string;
    now: Date;
  },
): Promise<RemoveAllAccessOutcome> {
  const locked = await stores.access.lockPerson(input.subject);
  if (locked === undefined) throw new NotFound("kernel.user", input.subject);
  const person = (await stores.access.listPeople(input.subject))[0];
  if (person === undefined) throw new NotFound("kernel.user", input.subject);
  if (person.kernelAdmin) {
    throw new Conflict(
      "kernel_administrator",
      "This person is a kernel administrator; remove that role on its own first, so the kernel always keeps one.",
    );
  }
  const address = locked.email.trim().toLowerCase();
  const heldGrants = await stores.access.listGrants(input.subject);
  const invites = await stores.access.invitesForEmail(address);
  if (accessVersion(heldGrants, invites) !== input.expectedVersion) {
    throw new Conflict(
      "access_changed",
      "This person's access changed since it was read. Read their page again before removing it.",
    );
  }

  const apps = new Set<string>();
  const revokedGrantIds: string[] = [];
  for (const grant of await stores.grants.listGrantsForSubject(input.subject)) {
    const result = await revokeRole(stores.grants, { grantId: grantId(grant.userSubject, grant.appId, grant.roleId) });
    if (result.outcome !== "revoked") continue;
    revokedGrantIds.push(result.grantId);
    apps.add(grant.appName);
  }
  const cancelledInviteIds: string[] = [];
  for (const invite of invites) {
    const taken = await stores.access.takeInvite(invite.appName, address);
    if (taken === undefined) continue;
    cancelledInviteIds.push(taken.id);
    apps.add(taken.appName);
  }
  const plane = new Set(input.apps.map((app) => app.name));
  for (const appName of new Set(heldGrants.map((grant) => grant.appName))) {
    if (!plane.has(appName)) continue;
    await stores.access.markRemoved({ appName, subject: input.subject, removedBy: input.by, removedAt: input.now });
  }
  await stores.users.endSessions(input.subject, input.now);
  const familiesEnded = await stores.refreshTokens.revokeSubjectFamilies(input.subject, ACCESS_REMOVED_REASON, input.now);
  return { apps: [...apps].sort(), revokedGrantIds, cancelledInviteIds, familiesEnded };
}

/** The refresh revocation reason ending a person's sessions records. */
export { SESSIONS_ENDED_REASON };

export interface EndPersonSessionsOutcome {
  /** The person's session cut-off now held: every session, code and subject token issued at or before it is refused. */
  sessionsEndedAt: Date;
  /** How many refresh families ended. */
  familiesEnded: number;
}

/**
 * Signs a person out everywhere, keeping every role and invite, in the
 * caller's one unit: their session cut-off moves to `now`, so their kernel
 * session, an authorization code it issued and a subject token minted before
 * it found nothing more; every refresh family issued to them ends, so no
 * app refreshes their sign-in without a new one; and their identity-assertion
 * account link is released, so a new assistant account of theirs may link
 * (`users.endSessions`). An access token already
 * issued lives out its lifetime (`JWT-05`), the identity provider's own
 * session is not ended, so the person can sign in again, and an app acting
 * under their stored consent or a cloud agent on their request or mandate
 * keeps minting tokens that act for them.
 *
 * The person's row is locked `FOR UPDATE` first, so a refresh token issued
 * them waits on it and lands either before the families are ended or after
 * the cut-off. A code redemption that passed its cut-off check before this
 * unit and inserts its family after it reads the cut-off again once that row
 * stands, and ends the family itself.
 */
export async function endPersonSessions(
  stores: {
    access: Pick<AccessStore, "lockPerson">;
    users: Pick<KernelUserStore, "endSessions">;
    refreshTokens: Pick<RefreshTokenStore, "revokeSubjectFamilies">;
  },
  input: { subject: string; now: Date },
): Promise<EndPersonSessionsOutcome> {
  if ((await stores.access.lockPerson(input.subject)) === undefined) throw new NotFound("kernel.user", input.subject);
  const sessionsEndedAt = await stores.users.endSessions(input.subject, input.now);
  if (sessionsEndedAt === undefined) throw new NotFound("kernel.user", input.subject);
  const familiesEnded = await stores.refreshTokens.revokeSubjectFamilies(input.subject, SESSIONS_ENDED_REASON, input.now);
  return { sessionsEndedAt, familiesEnded };
}

function withOptional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

function matches(q: string | undefined, ...fields: (string | undefined)[]): boolean {
  if (q === undefined) return true;
  const needle = q.trim().toLowerCase();
  if (needle === "") return true;
  return fields.some((field) => field !== undefined && field.toLowerCase().includes(needle));
}

interface Rows {
  people: AccessPersonRow[];
  grants: AccessGrantRow[];
  invites: AccessInviteListRow[];
  marks: AccessMarkRow[];
  signIns: AccessSignInRow[];
}

/**
 * The listing from the store's rows. Waiting: the latest sign-in per person
 * and app, for a person who holds no role on the app, is not marked removed
 * from it, and was not dismissed since that sign-in. Removed: a removal mark
 * on an app the person holds no role in. A kernel administrator is in
 * neither: this page changes nothing for them (`403`), so it asks nothing about
 * them. `q` narrows the people and invited rows by name or address.
 */
function assemble(apps: AuthorizationApp[], rows: Rows, resourceApp: ResourceApp, q?: string): AuthorizationListing {
  const order = new Map(apps.map((app, index) => [app.name, index]));
  const roleOrder = new Map(apps.flatMap((app) => app.roles.map((role, index) => [`${app.name}\u0000${role.name}`, index] as const)));
  const people = new Map(rows.people.map((person) => [person.subject, person]));
  const held = new Set(rows.grants.map((grant) => `${grant.subject}\u0000${grant.appName}`));
  const marks = new Map(rows.marks.map((mark) => [`${mark.subject}\u0000${mark.appName}`, mark]));

  const rolesOf = new Map<string, AuthorizationPersonRole[]>();
  const sortedGrants = rows.grants
    .filter((grant) => order.has(grant.appName))
    .sort(
      (a, b) =>
        order.get(a.appName)! - order.get(b.appName)! ||
        (roleOrder.get(`${a.appName}\u0000${a.roleName}`) ?? 0) - (roleOrder.get(`${b.appName}\u0000${b.roleName}`) ?? 0),
    );
  for (const grant of sortedGrants) {
    const list = rolesOf.get(grant.subject) ?? [];
    list.push({
      app: grant.appName,
      role: grant.roleName,
      grant_id: grantId(grant.subject, grant.appId, grant.roleId),
      granted_by: grant.grantedBy,
      ...withOptional("granted_by_label", grant.grantedByLabel),
      granted_at: grant.grantedAt.toISOString(),
    });
    rolesOf.set(grant.subject, list);
  }

  const latest = new Map<string, { subject: string; app: string; at: Date }>();
  for (const signIn of rows.signIns) {
    const app = resourceApp(signIn.resource);
    if (app === undefined || !order.has(app)) continue;
    const key = `${signIn.subject}\u0000${app}`;
    const seen = latest.get(key);
    if (seen === undefined || seen.at.getTime() < signIn.at.getTime()) latest.set(key, { subject: signIn.subject, app, at: signIn.at });
  }

  const waiting: AuthorizationWaiting[] = [];
  for (const [key, signIn] of latest) {
    const person = people.get(signIn.subject);
    if (person === undefined || person.kernelAdmin || held.has(key)) continue;
    const mark = marks.get(key);
    if (mark?.removedAt !== undefined) continue;
    if (mark?.dismissedAt !== undefined && mark.dismissedAt.getTime() >= signIn.at.getTime()) continue;
    waiting.push({
      subject: person.subject,
      email: person.email,
      ...withOptional("display_name", person.displayName),
      app: signIn.app,
      signed_in_at: signIn.at.toISOString(),
    });
  }
  waiting.sort((a, b) => b.signed_in_at.localeCompare(a.signed_in_at) || a.subject.localeCompare(b.subject));

  const removed: AuthorizationRemoved[] = [];
  for (const mark of rows.marks) {
    const person = people.get(mark.subject);
    if (person === undefined || person.kernelAdmin || !order.has(mark.appName)) continue;
    if (mark.removedAt === undefined || mark.removedBy === undefined) continue;
    if (held.has(`${mark.subject}\u0000${mark.appName}`)) continue;
    removed.push({
      subject: person.subject,
      email: person.email,
      ...withOptional("display_name", person.displayName),
      app: mark.appName,
      removed_by: mark.removedBy,
      ...withOptional("removed_by_label", mark.removedByLabel),
      removed_at: mark.removedAt.toISOString(),
    });
  }
  removed.sort((a, b) => b.removed_at.localeCompare(a.removed_at) || a.subject.localeCompare(b.subject));

  return {
    apps,
    people: rows.people
      .filter((person) => matches(q, person.displayName, person.email))
      .map((person) => ({
        subject: person.subject,
        email: person.email,
        ...withOptional("display_name", person.displayName),
        first_sign_in_at: person.firstSeenAt.toISOString(),
        last_sign_in_at: person.lastSeenAt.toISOString(),
        kernel_admin: person.kernelAdmin,
        access_version: accessVersion(
          rows.grants.filter((grant) => grant.subject === person.subject),
          rows.invites.filter((invite) => invite.email === person.email.trim().toLowerCase()),
        ),
        kernel_roles: rows.grants
          .filter((grant) => grant.subject === person.subject && grant.appName === KERNEL_APP)
          .map((grant) => grant.roleName)
          .sort(),
        roles: rolesOf.get(person.subject) ?? [],
      })),
    invited: rows.invites
      .filter((invite) => order.has(invite.appName))
      .filter((invite) => matches(q, invite.displayName, invite.email))
      .map((invite) => ({
        invite_id: invite.id,
        email: invite.email,
        ...withOptional("display_name", invite.displayName),
        app: invite.appName,
        role: invite.roleName,
        invited_by: invite.invitedBy,
        ...withOptional("invited_by_label", invite.invitedByLabel),
        invited_at: invite.invitedAt.toISOString(),
      })),
    waiting,
    removed,
  };
}

/** Every app, person, invite, waiting sign-in and removal the plane shows. */
export async function listAuthorization(
  store: AccessStore,
  input: { apps: AuthorizationApp[]; resourceApp: ResourceApp; q?: string },
): Promise<AuthorizationListing> {
  // One unit's client runs one query at a time: awaited in turn, never together.
  const people = await store.listPeople();
  const grants = await store.listGrants();
  const invites = await store.listInvites();
  const marks = await store.listMarks();
  const signIns = await store.listLatestSignIns();
  return assemble(input.apps, { people, grants, invites, marks, signIns }, input.resourceApp, input.q);
}

/** One person's slice of the plane and their newest sign-ins; `404` for a subject the kernel does not hold. */
export async function readPersonAuthorization(
  store: AccessStore,
  input: { apps: AuthorizationApp[]; resourceApp: ResourceApp; subject: string },
): Promise<PersonAuthorization> {
  const people = await store.listPeople(input.subject);
  const person = people[0];
  if (person === undefined) throw new NotFound("kernel.user", input.subject);
  const grants = await store.listGrants(input.subject);
  const invites = await store.listInvites();
  const marks = await store.listMarks(input.subject);
  const latest = await store.listLatestSignIns();
  const recent = await store.listSignInsOf(input.subject, PERSON_SIGN_INS);
  const address = person.email.trim().toLowerCase();
  const listing = assemble(
    input.apps,
    {
      people,
      grants,
      invites: invites.filter((invite) => invite.email === address),
      marks,
      signIns: latest.filter((row) => row.subject === input.subject),
    },
    input.resourceApp,
  );
  const known = new Set(input.apps.map((app) => app.name));
  return {
    apps: listing.apps,
    person: listing.people[0]!,
    invited: listing.invited,
    waiting: listing.waiting,
    removed: listing.removed,
    sign_ins: recent.flatMap((row) => {
      const app = input.resourceApp(row.resource);
      return app === undefined || !known.has(app) ? [] : [{ app, at: row.at.toISOString() }];
    }),
  };
}

/** One invite redeemed at sign-in, for its audit row. */
export interface RedeemedInvite {
  inviteId: string;
  grantId: string;
  roleName: string;
  invitedBy: string;
  granted: boolean;
}

/**
 * Redeems every invite held for the person's address: consumes each invite,
 * grants its role as the admin who invited and clears the person's marks. An
 * invite whose app or role the kernel no longer holds is left in place for an
 * admin to cancel, so a stale invite never refuses a sign-in.
 *
 * - The address is locked first, so a redemption waits behind a
 *   removal of the person (`removeAllAccess`) and reads after it commits.
 * - An invite grants only when this unit consumed it: one a removal cancelled
 *   grants nothing.
 */
export async function redeemInvites(
  stores: AuthorizationStores,
  person: { subject: string; email: string; now: Date },
): Promise<RedeemedInvite[]> {
  const address = person.email.trim().toLowerCase();
  await stores.access.lockAddress(address);
  const invites = await stores.access.invitesForEmail(address);
  const redeemed: RedeemedInvite[] = [];
  for (const invite of invites) {
    if ((await stores.grants.findRole(invite.appName, invite.roleName)) === undefined) continue;
    if ((await stores.access.takeInvite(invite.appName, invite.email)) === undefined) continue;
    const result = await grantRole(stores.grants, {
      userSubject: person.subject,
      appName: invite.appName,
      roleName: invite.roleName,
      grantedBy: invite.invitedBy,
      now: person.now,
    });
    await stores.access.clearMark(invite.appName, person.subject);
    redeemed.push({
      inviteId: invite.id,
      grantId: result.grantId,
      roleName: invite.roleName,
      invitedBy: invite.invitedBy,
      granted: result.outcome === "granted",
    });
  }
  return redeemed;
}

/** One declaration applied at sign-in. */
export interface AppliedAutomaticGrant {
  declaration: AutomaticGrant;
  /** The grant this unit made; only for `granted`. */
  grantId?: string;
  /**
   * `granted`: the role is the person's now. `held`: they already held a role
   * on the app, so nothing was granted. `removed`: an administrator removed
   * them from the app, and a removal holds. Each spends the declaration.
   */
  outcome: "granted" | "held" | "removed";
}

/**
 * Applies the automatic grants (`AUTHZ-14`) at a person's sign-in: each
 * declaration naming the domain of the person's address grants its role once
 * per person, at their first sign-in after it exists.
 *
 * - The address is locked first, as `redeemInvites` does, so it
 *   waits behind a removal of the person (`removeAllAccess`) and reads after
 *   it commits.
 * - The spent mark is written before anything is granted, and a declaration
 *   already spent for the person is skipped: a revoke or a removal never
 *   deletes the mark, so the role comes back only by an administrator's hand.
 * - A person who already holds a role on the app, or whom an administrator
 *   removed from it, spends the declaration and is granted nothing: the page
 *   keeps one role per person and app, and a removal holds.
 * - A role the kernel does not hold yet is skipped unspent, so a reconcile not
 *   yet run never refuses a sign-in and the grant applies after it.
 */
export async function applyAutomaticGrants(
  stores: AuthorizationStores & { automatic: AutomaticGrantStore },
  person: { subject: string; email: string; now: Date; declarations: readonly AutomaticGrant[] },
): Promise<AppliedAutomaticGrant[]> {
  const matching = person.declarations.filter((declaration) => automaticGrantApplies(declaration, person.email));
  if (matching.length === 0) return [];
  await stores.access.lockAddress(person.email.trim().toLowerCase());
  const applied: AppliedAutomaticGrant[] = [];
  for (const declaration of matching) {
    if ((await stores.grants.findRole(declaration.app, declaration.role)) === undefined) continue;
    const spent = await stores.automatic.spend({
      subject: person.subject,
      appName: declaration.app,
      roleName: declaration.role,
      at: person.now,
    });
    if (!spent) continue;
    const held = (await stores.grants.listGrantsForSubject(person.subject)).some((grant) => grant.appName === declaration.app);
    if (held) {
      applied.push({ declaration, outcome: "held" });
      continue;
    }
    const removed = (await stores.access.listMarks(person.subject)).some(
      (mark) => mark.appName === declaration.app && mark.removedAt !== undefined,
    );
    if (removed) {
      applied.push({ declaration, outcome: "removed" });
      continue;
    }
    const result = await grantRole(stores.grants, {
      userSubject: person.subject,
      appName: declaration.app,
      roleName: declaration.role,
      grantedBy: automaticGranter(declaration.role),
      now: person.now,
    });
    await stores.access.clearMark(declaration.app, person.subject);
    applied.push({ declaration, grantId: result.grantId, outcome: "granted" });
  }
  return applied;
}

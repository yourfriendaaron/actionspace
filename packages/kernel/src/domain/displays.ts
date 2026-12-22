/**
 * The display domain (`IDN-11` for displays): enrolling a screen from its
 * one-time user code, naming it, granting its roles, suspending, resuming and
 * revoking it, and resolving what its roles let it read.
 *
 * A display is a service principal with no secret and no identity-provider
 * subject: it authenticates only through its own refresh family, and every
 * mint reads its live grants. Suspend is reversible and revoke is terminal;
 * both end every refresh family the display holds and burn every code bound to
 * it, so the stop holds within one access-token lifetime (`AUTHZ-08`).
 */

import { BadRequest, Conflict, NotFound } from "@yourfriendaaron/capability";
import type { KernelAppDefinition } from "../identity/app-definition.js";
import { kernelIdentity } from "../identity/policy.js";
import { displayRoleNames } from "../identity/scopes.js";
import { prefixedId } from "../id/ulid.js";
import type { DisplayRow, DisplayStore } from "../db/identity/displays.js";

export type { DisplayCodeRow, DisplayRefreshTokenRow, DisplayRoleRow, DisplayRow, DisplayStore } from "../db/identity/displays.js";
export { createDisplayStore } from "../db/identity/displays.js";

/** What a display's live roles authorize on its app, resolved at every mint. */
export interface DisplayAuthorization {
  display: DisplayRow;
  app: KernelAppDefinition;
  scopes: string[];
  roles: string[];
}

/**
 * `undefined` when the display or the app it belongs to is not one this kernel
 * serves: a protocol path answers that as an ordinary `invalid_grant`, and a
 * capability as a `404`.
 */
export async function displayAuthorization(
  store: DisplayStore,
  displayId: string,
): Promise<DisplayAuthorization | undefined> {
  const display = await store.findDisplay(displayId);
  if (display === undefined) return undefined;
  const app = kernelIdentity().apps.find((candidate) => candidate.name === display.appName);
  if (app === undefined) return undefined;
  const grants = await store.listRoles(displayId);
  return {
    display,
    app,
    scopes: kernelIdentity().displayScopes(app.name, grants),
    roles: displayRoleNames(grants),
  };
}

/** The `404` a capability answers with when the display does not exist. */
function requireDisplay(display: DisplayRow | undefined, id: string): DisplayRow {
  if (display === undefined) throw new NotFound("kernel.display", id);
  return display;
}

export interface EnrollDisplayInput {
  /** The digest of the normalized 8-character user code. */
  userCodeHash: string;
  /** The first name a new display takes; ignored when `displayId` binds an existing one. */
  name?: string;
  /** An existing display a fresh code binds to, so a resumed screen keeps its id and roles. */
  displayId?: string;
  /** The administrator's subject, from the verified context. */
  createdBy: string;
  now: Date;
}

/**
 * Bind a pending user code to a display. The code's app is the one the device
 * authorization named, and the bind is conditional, so two administrators
 * racing one code bind once. Without `displayId` the bind creates a display
 * named `name`. With one it binds the fresh code to that live display of the
 * same app, keeping its name and roles, and ends every refresh family it
 * holds and burns every code bound to it before, so a replaced screen stops
 * reading; a suspended display refuses with
 * the reason, because resume comes first, and a revoked or foreign one is a
 * `404`. A missing, expired or already bound code is a `404`, never a hint
 * about which.
 */
export async function enrollDisplay(store: DisplayStore, input: EnrollDisplayInput): Promise<DisplayRow> {
  const code = await store.findPendingCodeByUserHash(input.userCodeHash);
  if (code === undefined) throw new NotFound("kernel.display_code");
  let display: DisplayRow;
  if (input.displayId !== undefined) {
    const existing = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
    if (existing.revokedAt !== undefined || existing.appId !== code.appId) {
      throw new NotFound("kernel.display", input.displayId);
    }
    if (existing.suspendedAt !== undefined) {
      throw new Conflict(
        "kernel.display_suspended",
        "the display is suspended; resume it before binding a new enrollment code",
      );
    }
    display = existing;
  } else {
    const name = input.name?.trim();
    if (name === undefined || name === "") {
      throw new BadRequest("a display name is required when no display_id names an existing display");
    }
    display = await store.insertDisplay({
      id: prefixedId("dsp", input.now.getTime()),
      name,
      appId: code.appId,
      createdBy: input.createdBy,
      createdAt: input.now,
    });
  }
  // A fresh code on an existing display replaces the session the old screen
  // held or was about to found. Before the bind, which the burn would undo; a
  // bind that loses its race throws, and the unit takes this back with it.
  if (input.displayId !== undefined) {
    await store.revokeDisplayFamilies(display.id, "rebound", input.now);
  }
  if (!(await store.bindCode(code.id, display.id, input.now))) {
    throw new NotFound("kernel.display_code");
  }
  return display;
}

export async function renameDisplay(store: DisplayStore, input: { displayId: string; name: string }): Promise<DisplayRow> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  if (display.revokedAt !== undefined || !(await store.renameDisplay(display.id, input.name))) {
    throw new NotFound("kernel.display", input.displayId);
  }
  return requireDisplay(await store.findDisplay(display.id), display.id);
}

export interface SuspendDisplayOutcome {
  display: DisplayRow;
  outcome: "suspended" | "already_suspended";
  familiesRevoked: number;
}

/** Suspend, end every refresh family and burn every bound code, in the invocation's one unit. */
export async function suspendDisplay(
  store: DisplayStore,
  input: { displayId: string; now: Date },
): Promise<SuspendDisplayOutcome> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  if (display.revokedAt !== undefined) throw new NotFound("kernel.display", input.displayId);
  const suspended = await store.suspendDisplay(display.id, input.now);
  const familiesRevoked = await store.revokeDisplayFamilies(display.id, "suspended", input.now);
  return {
    display: requireDisplay(await store.findDisplay(display.id), display.id),
    outcome: suspended ? "suspended" : "already_suspended",
    familiesRevoked,
  };
}

export interface ResumeDisplayOutcome {
  display: DisplayRow;
  outcome: "resumed" | "already_active";
}

/**
 * Resume a suspended display. A revoked one is never revived (`IDN-11`). In
 * the same unit every family still live ends: a code redeemed in the instant
 * the suspend committed may have founded one, and it must not come back to
 * life with the resume.
 */
export async function resumeDisplay(
  store: DisplayStore,
  input: { displayId: string; now?: Date },
): Promise<ResumeDisplayOutcome> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  if (display.revokedAt !== undefined) throw new NotFound("kernel.display", input.displayId);
  const resumed = await store.resumeDisplay(display.id);
  if (resumed) await store.revokeDisplayFamilies(display.id, "suspended", input.now ?? new Date());
  return {
    display: requireDisplay(await store.findDisplay(display.id), display.id),
    outcome: resumed ? "resumed" : "already_active",
  };
}

export interface RevokeDisplayOutcome {
  display: DisplayRow;
  outcome: "revoked" | "already_revoked";
  familiesRevoked: number;
}

/** Revoke, terminally, end every refresh family and burn every bound code. */
export async function revokeDisplay(
  store: DisplayStore,
  input: { displayId: string; now: Date },
): Promise<RevokeDisplayOutcome> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  const revoked = await store.revokeDisplay(display.id, input.now);
  const familiesRevoked = await store.revokeDisplayFamilies(display.id, "revoked", input.now);
  return {
    display: requireDisplay(await store.findDisplay(display.id), display.id),
    outcome: revoked ? "revoked" : "already_revoked",
    familiesRevoked,
  };
}

export interface GrantDisplayRoleInput {
  displayId: string;
  roleName: string;
  grantedBy: string;
  now: Date;
}

export interface GrantDisplayRoleOutcome {
  outcome: "granted" | "already_granted";
  display: DisplayRow;
  roleName: string;
  appName: string;
}

/** One role on the display's own app; an unknown display or role is a `404` (`AUTHZ-04`). */
export async function grantDisplayRole(
  store: DisplayStore,
  input: GrantDisplayRoleInput,
): Promise<GrantDisplayRoleOutcome> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  if (display.revokedAt !== undefined) throw new NotFound("kernel.display", input.displayId);
  const role = await store.findRole(display.appName, input.roleName);
  if (role === undefined || role.appId !== display.appId) {
    throw new NotFound("kernel.role", input.roleName);
  }
  const { inserted } = await store.insertRoleGrant({
    displayId: display.id,
    appId: display.appId,
    roleId: role.id,
    grantedBy: input.grantedBy,
    grantedAt: input.now,
  });
  return {
    outcome: inserted ? "granted" : "already_granted",
    display,
    roleName: role.name,
    appName: display.appName,
  };
}

export interface RevokeDisplayRoleOutcome {
  outcome: "revoked" | "not_granted";
  display: DisplayRow;
  roleName: string;
  appName: string;
}

export async function revokeDisplayRole(
  store: DisplayStore,
  input: { displayId: string; roleName: string },
): Promise<RevokeDisplayRoleOutcome> {
  const display = requireDisplay(await store.findDisplay(input.displayId), input.displayId);
  const role = await store.findRole(display.appName, input.roleName);
  if (role === undefined || role.appId !== display.appId) {
    throw new NotFound("kernel.role", input.roleName);
  }
  const removed = await store.deleteRoleGrant({
    displayId: display.id,
    appId: display.appId,
    roleId: role.id,
  });
  return {
    outcome: removed ? "revoked" : "not_granted",
    display,
    roleName: role.name,
    appName: display.appName,
  };
}

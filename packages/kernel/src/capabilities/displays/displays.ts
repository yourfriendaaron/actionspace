/**
 * The operator's display capabilities (`IDN-11` for displays, RFC 8628):
 * `list_displays`, `enroll_display`, `rename_display`, `suspend_display`,
 * `resume_display`, `revoke_display`, `grant_display_role` and
 * `revoke_display_role`. Every one is audited by the pipeline (`AUD-10`), and
 * each write runs on the invocation's unit (`DATA-14`).
 *
 * Enroll binds the one-time user code an administrator typed; the code is a
 * credential, so the capability is `restricted` and its input is never logged
 * or audited (`SEC-05`). A re-bind on an existing display ends the families the
 * old screen held; suspend and revoke end them too, so a stopped screen stops
 * reading within one access-token lifetime (`AUTHZ-08`). Renaming is an
 * operator act, as the spec settles; enroll sets the first name.
 *
 * SECURITY: no output carries a code, a token or a secret. A display holds no
 * write scope: its roles are filtered to the app's read scopes at mint
 * (`identity/scopes.ts`), and an app whose capability list no registry
 * snapshot checked gives it none.
 */

import { z } from "zod";
import { NotFound, listInput, listOutput, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import {
  KERNEL_SCOPES,
  displayRoleNames,
} from "../../identity/scopes.js";
import { kernelIdentity } from "../../identity/policy.js";
import type { KernelAppDefinition } from "../../identity/app-definition.js";
import { isPrefixedId } from "../../id/ulid.js";
import { userCodeDigest } from "../../protocol/device.js";
import {
  enrollDisplay,
  grantDisplayRole,
  renameDisplay,
  resumeDisplay,
  revokeDisplay,
  revokeDisplayRole,
  suspendDisplay,
} from "../../domain/displays.js";
import { createDisplayStore } from "../../db/identity/displays.js";
import type { DisplayRoleRow, DisplayRow } from "../../db/identity/displays.js";
import { unitOf } from "../unit.js";

const displayResources = resourceTypes("kernel", "display");

const displayId = z
  .string()
  .min(4)
  .max(128)
  .refine((value) => isPrefixedId(value, "dsp"), "a display id is `dsp_` + a canonical ULID");
const displayName = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => value.trim() !== "", "a display name is not blank");
const roleName = z.string().min(3).max(64);
const userCode = z.string().min(1).max(32);

const timestamp = z.string();

const displayItem = z.strictObject({
  display_id: z.string(),
  name: z.string(),
  app: z.string(),
  created_by: z.string(),
  created_at: timestamp,
  suspended_at: timestamp.nullable(),
  revoked_at: timestamp.nullable(),
  roles: z.array(z.string()),
  scopes: z.array(z.string()),
});

/** The app's own read scopes, which the display could hold through a role; never a person's own. */
function availableScopes(app: KernelAppDefinition | undefined): string[] {
  return app === undefined ? [] : kernelIdentity().displayScopes(app.name);
}

/** The read scopes a display's live roles reach, never a human-only scope (`JWT-17`). */
function scopesOf(app: KernelAppDefinition | undefined, roles: readonly DisplayRoleRow[]): string[] {
  return app === undefined ? [] : kernelIdentity().displayScopes(app.name, roles);
}

function appOf(display: DisplayRow): KernelAppDefinition | undefined {
  return kernelIdentity().apps.find((candidate) => candidate.name === display.appName);
}

function displayView(display: DisplayRow, roles: readonly DisplayRoleRow[]) {
  return {
    display_id: display.id,
    name: display.name,
    app: display.appName,
    created_by: display.createdBy,
    created_at: display.createdAt.toISOString(),
    suspended_at: display.suspendedAt?.toISOString() ?? null,
    revoked_at: display.revokedAt?.toISOString() ?? null,
    roles: displayRoleNames(roles),
    scopes: scopesOf(appOf(display), roles),
  };
}

const notFoundDisplay = {
  code: "not_found" as const,
  status: 404,
  when: "The display is not one the kernel holds, or it is revoked.",
};

export function declareDisplayCapabilities(registry: Registry): void {
  registry.define({
    name: "list_displays",
    title: "List the displays",
    summary:
      "List each screen the kernel enrolled, its app, the roles granted to it and the read scopes those roles reach.",
    required_scope: KERNEL_SCOPES.DISPLAY_READ,
    audit_action: "kernel.list_displays",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: displayResources.display,
    surfaces: ["rest", "ui"],
    rest: { method: "GET", path: "/v1/displays" },
    input: listInput({ sort: ["name"] as const }),
    output: listOutput(displayItem),
    handler: async (input, ctx) => {
      const store = createDisplayStore(unitOf(ctx, "list_displays"));
      const all = await store.listDisplays();
      const sign = input.order === "desc" ? -1 : 1;
      const sorted = [...all].sort((left, right) => {
        const byName = left.name.localeCompare(right.name);
        return (byName === 0 ? left.id.localeCompare(right.id) : byName) * sign;
      });
      const offset = (input.page - 1) * input.page_size;
      const page = sorted.slice(offset, offset + input.page_size);
      // One unit's client runs one query at a time: each display's roles in turn.
      const items = [];
      for (const display of page) items.push(displayView(display, await store.listRoles(display.id)));
      return { items, page: input.page, page_size: input.page_size, total_items: all.length };
    },
  });

  registry.define({
    name: "enroll_display",
    title: "Enroll a display from its code",
    summary:
      "Bind an administrator-entered one-time user code to a display, naming a new one or binding a fresh code to an existing display so a resumed screen keeps its id, name and roles while the old session ends; showing the read scopes its app's checked capability list lets it ever hold.",
    required_scope: KERNEL_SCOPES.DISPLAY_WRITE,
    audit_action: "kernel.enroll_display",
    side_effects: ["write"],
    confirmed_by: "none",
    // The input is a credential: the row names the display, never the code (`SEC-05`).
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id: ({ output }) => output.display_id,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays", success: 201 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The user code is unknown, expired or already bound, or the named display is revoked or belongs to another app.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The named display is suspended; resume it before binding a new code.",
      },
    ],
    input: z
      .strictObject({
        user_code: userCode,
        name: displayName.optional(),
        display_id: displayId.optional(),
      })
      .refine((value) => value.display_id !== undefined || value.name !== undefined, {
        message: "name is required when display_id is absent",
        path: ["name"],
      }),
    output: z.strictObject({
      display_id: z.string(),
      name: z.string(),
      app: z.string(),
      scopes: z.array(z.string()),
      available_scopes: z.array(z.string()),
    }),
    handler: async (input, ctx) => {
      const store = createDisplayStore(unitOf(ctx, "enroll_display"));
      const digest = userCodeDigest(input.user_code);
      if (digest === undefined) throw new NotFound("kernel.display_code");
      const now = new Date();
      const display = await enrollDisplay(store, {
        userCodeHash: digest,
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.display_id === undefined ? {} : { displayId: input.display_id }),
        createdBy: ctx.principal.sub,
        now,
      });
      const roles = await store.listRoles(display.id);
      const app = appOf(display);
      return {
        display_id: display.id,
        name: display.name,
        app: display.appName,
        scopes: scopesOf(app, roles),
        available_scopes: availableScopes(app),
      };
    },
  });

  registry.define({
    name: "rename_display",
    title: "Rename a display",
    summary: "Set a display's name to the operator's word; enroll set its first name.",
    required_scope: KERNEL_SCOPES.DISPLAY_WRITE,
    audit_action: "kernel.rename_display",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "the name is the whole change; a concurrent rename reaches one of the two names either way",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/rename" },
    failure_states: [notFoundDisplay],
    input: z.strictObject({ display_id: displayId, name: displayName }),
    output: z.strictObject({
      display_id: z.string(),
      name: z.string(),
    }),
    handler: async (input, ctx) => {
      const display = await renameDisplay(createDisplayStore(unitOf(ctx, "rename_display")), {
        displayId: input.display_id,
        name: input.name.trim(),
      });
      return { display_id: display.id, name: display.name };
    },
  });

  registry.define({
    name: "suspend_display",
    title: "Suspend a display",
    summary:
      "Disable a display at once and end its refresh family; every mint path refuses it until resume, and it stops reading within one access-token lifetime.",
    required_scope: KERNEL_SCOPES.DISPLAY_WRITE,
    audit_action: "kernel.suspend_display",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "suspend keeps the first instant and a second suspend is the same stopped display",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/suspend" },
    failure_states: [notFoundDisplay],
    input: z.strictObject({ display_id: displayId }),
    output: z.strictObject({
      display_id: z.string(),
      outcome: z.enum(["suspended", "already_suspended"]),
      suspended_at: timestamp,
      families_revoked: z.number().int().min(0),
    }),
    handler: async (input, ctx) => {
      const result = await suspendDisplay(createDisplayStore(unitOf(ctx, "suspend_display")), {
        displayId: input.display_id,
        now: new Date(),
      });
      return {
        display_id: result.display.id,
        outcome: result.outcome,
        suspended_at: (result.display.suspendedAt ?? new Date()).toISOString(),
        families_revoked: result.familiesRevoked,
      };
    },
  });

  registry.define({
    name: "resume_display",
    title: "Resume a display",
    summary:
      "Lift a suspended display's stop; it mints again when a fresh enrollment code binds it by display_id, never through the family suspend ended. A revoked display is never revived.",
    required_scope: KERNEL_SCOPES.DISPLAY_WRITE,
    audit_action: "kernel.resume_display",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "resume clears one column; a concurrent resume is the same live display",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/resume" },
    failure_states: [notFoundDisplay],
    input: z.strictObject({ display_id: displayId }),
    output: z.strictObject({
      display_id: z.string(),
      outcome: z.enum(["resumed", "already_active"]),
    }),
    handler: async (input, ctx) => {
      const result = await resumeDisplay(createDisplayStore(unitOf(ctx, "resume_display")), {
        displayId: input.display_id,
      });
      return { display_id: result.display.id, outcome: result.outcome };
    },
  });

  registry.define({
    name: "revoke_display",
    title: "Revoke a display",
    summary:
      "Revoke a display terminally and end its refresh family; it is never resumed, and a replacement is a fresh enrollment.",
    required_scope: KERNEL_SCOPES.DISPLAY_WRITE,
    audit_action: "kernel.revoke_display",
    side_effects: ["write", "idempotent", "destructive"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "revoke keeps the first instant and a second revoke is the same stopped display",
    },
    reversal: {
      none: true,
      reason: "a revoked display is never revived; a replacement is a fresh enrollment",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/revoke" },
    failure_states: [notFoundDisplay],
    input: z.strictObject({ display_id: displayId }),
    output: z.strictObject({
      display_id: z.string(),
      outcome: z.enum(["revoked", "already_revoked"]),
      revoked_at: timestamp,
      families_revoked: z.number().int().min(0),
    }),
    handler: async (input, ctx) => {
      const result = await revokeDisplay(createDisplayStore(unitOf(ctx, "revoke_display")), {
        displayId: input.display_id,
        now: new Date(),
      });
      return {
        display_id: result.display.id,
        outcome: result.outcome,
        // A revoked display always carries the instant; the store stamped it or it was there.
        revoked_at: (result.display.revokedAt ?? new Date()).toISOString(),
        families_revoked: result.familiesRevoked,
      };
    },
  });

  registry.define({
    name: "grant_display_role",
    title: "Grant a role to a display",
    summary:
      "Grant one role of the display's own app to a display, inline and audited; only the app's read scopes ever reach the display's token.",
    required_scope: KERNEL_SCOPES.DISPLAY_GRANT,
    audit_action: "kernel.grant_display_role",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "the grant's identity is the triple; a concurrent grant of the same role is the same grant",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/grants", success: 200 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The display is not one the kernel holds or is revoked, or the role is not one the display's app defines.",
      },
    ],
    input: z.strictObject({ display_id: displayId, role: roleName }),
    output: z.strictObject({
      outcome: z.enum(["granted", "already_granted"]),
      display_id: z.string(),
      role: z.string(),
      app: z.string(),
    }),
    handler: async (input, ctx) => {
      const result = await grantDisplayRole(createDisplayStore(unitOf(ctx, "grant_display_role")), {
        displayId: input.display_id,
        roleName: input.role,
        grantedBy: ctx.principal.sub,
        now: new Date(),
      });
      // The row names the display and the role it was granted (`AUD-06e`).
      ctx.auditExtra("kernel.display_role", result.roleName);
      return {
        outcome: result.outcome,
        display_id: result.display.id,
        role: result.roleName,
        app: result.appName,
      };
    },
  });

  registry.define({
    name: "revoke_display_role",
    title: "Revoke a display's role",
    summary: "Remove one role from a display, inline and audited; the next mint holds the narrower scopes.",
    required_scope: KERNEL_SCOPES.DISPLAY_GRANT,
    audit_action: "kernel.revoke_display_role",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: displayResources.display,
    resource_id_path: "display_id",
    concurrency: {
      none: true,
      reason: "a revoke removes a row; a concurrent revoke reaches the same end state",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/displays/{display_id}/grants/revoke", success: 200 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The display is not one the kernel holds, or the role is not one the display's app defines.",
      },
    ],
    input: z.strictObject({ display_id: displayId, role: roleName }),
    output: z.strictObject({
      outcome: z.enum(["revoked", "not_granted"]),
      display_id: z.string(),
      role: z.string(),
      app: z.string(),
    }),
    handler: async (input, ctx) => {
      const result = await revokeDisplayRole(createDisplayStore(unitOf(ctx, "revoke_display_role")), {
        displayId: input.display_id,
        roleName: input.role,
      });
      // The row names the display and the role it held (`AUD-06e`).
      ctx.auditExtra("kernel.display_role", result.roleName);
      return {
        outcome: result.outcome,
        display_id: result.display.id,
        role: result.roleName,
        app: result.appName,
      };
    },
  });
}

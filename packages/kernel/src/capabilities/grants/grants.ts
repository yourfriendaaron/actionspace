/**
 * `grant_role` and `revoke_role` (`AUTHZ-03`): gated by `kernel:grant.write`
 * alone, a scope no app holds, so a compromised app cannot widen its own
 * access. No role claim is read (`JWT-11`). Both are idempotent in outcome for
 * reconciling scripts, and the audit subject is the grant id (`CAP-26`). A
 * composition that keeps state beside a grant passes `onGrantChange`, which
 * runs in the same unit after each grant and each revoke that removed a row,
 * so a removal holds. Each change also settles Authorization's own rows in the
 * same unit: a grant consumes the person's invite to the app and clears their
 * mark on it, a revoke that leaves them no role on the app marks them removed
 * (`domain/authorization.ts`). The last kernel administrator's grant is never
 * revoked (`409`).
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { InvocationContext, Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { isPrefixedId } from "../../id/ulid.js";
import { createGrantStore, grantRole, parseGrantId, revokeRole } from "../../domain/grants.js";
import { createAccessStore, settleAccessChange } from "../../domain/authorization.js";
import type { SqlClient } from "../../db-client.js";
import { unitOf } from "../unit.js";
import { ACCESS_NOTIFICATION_KINDS, NO_ACCESS_NOTIFIER } from "../../domain/access-notifications.js";
import type { AccessNotifier } from "../../domain/access-notifications.js";

const grantResources = resourceTypes("kernel", "grant");

/** A free string: the store decides what exists. */
const roleName = z.string().min(3).max(64);
/** Refined so a malformed subject is a `422`, not a `404` or a foreign-key `5xx` (`IDN-08`). */
const subject = z
  .string()
  .min(4)
  .max(128)
  .refine((value) => isPrefixedId(value, "usr"), "a user subject is `usr_` + a canonical ULID");
const appName = z.string().min(2).max(64);

function grantStoreOf(ctx: InvocationContext) {
  return createGrantStore(unitOf(ctx, "grants"));
}

/** A role change, as `onGrantChange` is told it. */
export interface GrantChange {
  subject: string;
  appName: string;
  roleName: string;
}

export interface GrantCapabilityDeps {
  /** Runs in the invocation's unit after a grant, and after a revoke that removed a row. */
  onGrantChange?: (unit: SqlClient, change: GrantChange) => Promise<void>;
  /**
   * The welcome and the role-change alert, each staged on the change's unit
   * when the adopter turned it on (`domain/access-notifications.ts`). Absent,
   * neither is staged.
   */
  notifier?: AccessNotifier;
}

export function declareGrantCapabilities(
  deps: GrantCapabilityDeps,
  registry: Registry,
): void {
  const settleInvite = async (ctx: InvocationContext, kind: "grant" | "revoke", change: GrantChange): Promise<void> => {
    const unit = unitOf(ctx, "grants");
    await settleAccessChange(
      { access: createAccessStore(unit), grants: createGrantStore(unit) },
      { kind, subject: change.subject, appName: change.appName, by: ctx.principal.sub, now: new Date() },
    );
    await deps.onGrantChange?.(unit, change);
  };
  const notifier = deps.notifier ?? NO_ACCESS_NOTIFIER;

  registry.define({
    name: "grant_role",
    title: "Grant a role to a principal",
    summary: "Grant one app role to one kernel subject, idempotently.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // A role grant widens or narrows a person's grant: no cloud agent reaches it (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.grant_role",
    // Stages the opt-in welcome and alert (`NTF-02a`): `external` for the email set in motion.
    side_effects: ["write", "idempotent", "external"],
    notifies: [...ACCESS_NOTIFICATION_KINDS],
    // The write class's rate: what it may stage does not change it, and the drain limits each recipient (`NTF-07`).
    rate_limit: { per_principal: "120/minute" },
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: grantResources.grant,
    // The input names the grant by its parts; the success row carries the id
    // the grant resolves to, so the feed can name the role and the person.
    resource_id: ({ output }) => output.grant_id,
    concurrency: {
      none: true,
      reason: "the grant's identity IS its primary key; a concurrent grant of the same pair is the same grant",
    },
    surfaces: ["rest", "ui", "cli"],
    // 200 for a grant made and one already held alike: the grant is idempotent,
    // and an output-derived resource_id would otherwise read as a create (201).
    rest: { method: "POST", path: "/v1/grants", success: 200 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The app, the role name, or the subject is not one the kernel holds.",
      },
    ],
    input: z.strictObject({
      user_subject: subject,
      app: appName,
      role: roleName,
    }),
    output: z.strictObject({
      outcome: z.enum(["granted", "already_granted"]),
      grant_id: z.string(),
      role: z.string(),
      default_scopes: z.array(z.string()),
    }),
    handler: async (input, ctx) => {
      const store = grantStoreOf(ctx);
      // Locked before the roles are read (`settleAccessChange`); `grantRole` answers for an unknown subject.
      await createAccessStore(unitOf(ctx, "grants")).lockPerson(input.user_subject);
      const heldOnApp = (await store.listGrantsForSubject(input.user_subject)).some((grant) => grant.appName === input.app);
      const at = new Date();
      const result = await grantRole(store, {
        userSubject: input.user_subject,
        appName: input.app,
        roleName: input.role,
        // From the verified context, never the body.
        grantedBy: ctx.principal.sub,
      });
      if (result.outcome === "granted") {
        const tx = { handle: unitOf(ctx, "grants") };
        if (!heldOnApp) {
          await notifier.firstRole(tx, { subject: input.user_subject, appName: result.role.appName, roleName: result.role.name, at });
        }
        await notifier.roleChanged(tx, {
          by: ctx.principal.sub,
          subject: input.user_subject,
          change: "granted",
          apps: [result.role.appName],
          roleName: result.role.name,
          at,
          ref: result.grantId,
        });
      }
      await settleInvite(ctx, "grant", {
        subject: input.user_subject,
        appName: result.role.appName,
        roleName: result.role.name,
      });
      return {
        outcome: result.outcome,
        grant_id: result.grantId,
        role: result.role.name,
        default_scopes: [...result.role.defaultScopes],
      };
    },
  });

  registry.define({
    name: "revoke_role",
    title: "Revoke a role grant",
    summary: "Revoke one role grant from a principal, idempotently.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // A role grant widens or narrows a person's grant: no cloud agent reaches it (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.revoke_role",
    // Stages the opt-in alert (`NTF-02a`): `external` for the email set in motion.
    side_effects: ["write", "idempotent", "external"],
    notifies: [...ACCESS_NOTIFICATION_KINDS],
    // The write class's rate: what it may stage does not change it, and the drain limits each recipient (`NTF-07`).
    rate_limit: { per_principal: "120/minute" },
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: grantResources.grant,
    resource_id_path: "grant_id",
    concurrency: {
      none: true,
      reason: "a revoke removes a row; a lost update would mean revoking an already-revoked grant, which is the desired end state",
    },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/grants/{grant_id}/revoke" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The grant id is not a well-formed `<subject>:<app>:<role>` triple.",
      },
    ],
    input: z.strictObject({
      grant_id: z.string().min(3).max(320),
    }),
    output: z.strictObject({
      outcome: z.enum(["revoked", "not_granted"]),
      grant_id: z.string(),
      role: z.string().optional(),
    }),
    handler: async (input, ctx) => {
      // A revoke deletes no spend-policy override: the bound snapshot read
      // filters overrides to subjects with a live grant on the app, so the
      // override stops applying and resumes as last set on a re-grant.
      // `erase_spend_policy` is the one deletion path.
      const { userSubject } = parseGrantId(input.grant_id);
      // Locked before the roles are read (`settleAccessChange`).
      await createAccessStore(unitOf(ctx, "grants")).lockPerson(userSubject);
      const result = await revokeRole(grantStoreOf(ctx), { grantId: input.grant_id });
      if (result.outcome === "revoked" && result.appName !== undefined && result.roleName !== undefined) {
        await notifier.roleChanged({ handle: unitOf(ctx, "grants") }, {
          by: ctx.principal.sub,
          subject: userSubject,
          change: "removed",
          apps: [result.appName],
          roleName: result.roleName,
          at: new Date(),
          ref: result.grantId,
        });
        await settleInvite(ctx, "revoke", {
          subject: userSubject,
          appName: result.appName,
          roleName: result.roleName,
        });
      }
      return {
        outcome: result.outcome,
        grant_id: result.grantId,
        ...(result.roleName === undefined ? {} : { role: result.roleName }),
      };
    },
  });
}

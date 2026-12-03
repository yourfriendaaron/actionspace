/**
 * Authorization's capabilities (`surfaces/authorization-admin.ts`), declared
 * by `declareKernelCapabilities` for every kernel: the listing every app's
 * people, roles, invites, waiting sign-ins and removals are read from, one
 * person's slice of it, inviting an address to an app role, cancelling an
 * invite, dismissing a waiting sign-in, setting a person's role on an app,
 * removing all of a person's access at once (confirmed on their page, never
 * on a surface without a click), and searching the people directory an
 * invite picks a name from. An app
 * joins through its definition alone (`configureKernelIdentity`'s `apps`); no
 * name here is computed from an app.
 *
 * Gated like the grants (`AUTHZ-03`): `kernel:grant.write` for a change and
 * `kernel:grant.read` for a read (the directory search takes the invite's
 * `kernel:grant.write`), and no cloud agent reaches any of them
 * (`IDN-15d`). No address enters an audit row (`AUD-09`): an invite is named
 * by its id, a waiting sign-in and a role change by the person's subject.
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { InvocationContext, Logger, Registry } from "@yourfriendaaron/capability";
import {
  authorizationApps,
  cancelInvite,
  createAccessStore,
  createRefreshTokenStore,
  dismissAccessRequest,
  endPersonSessions,
  inviteUser,
  listAuthorization,
  readPersonAuthorization,
  removeAllAccess,
  setAppRole,
} from "../../domain/authorization.js";
import type { AuthorizationStores, ResourceApp } from "../../domain/authorization.js";
import { DIRECTORY_SEARCH_LIMIT, PERSON_NAME_MAX, personName, searchPeopleDirectory } from "../../domain/people-directory.js";
import type { PeopleDirectory } from "../../domain/people-directory.js";
import { createGrantStore } from "../../domain/grants.js";
import { isPrefixedId } from "../../id/ulid.js";
import { kernelIdentity } from "../../identity/policy.js";
import { resourceForAudience } from "../../identity/resources.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { createKernelLogger } from "../../log-events.js";
import { unitOf } from "../unit.js";
import { createKernelUserStore } from "../../db/identity/users.js";
import { ACCESS_NOTIFICATION_KINDS, NO_ACCESS_NOTIFIER } from "../../domain/access-notifications.js";
import type { AccessNotifier } from "../../domain/access-notifications.js";

const authorizationResources = resourceTypes("kernel", "invite", "user", "grant", "people_directory");

const email = z.string().min(3).max(320);
const subject = z
  .string()
  .min(4)
  .max(128)
  .refine((value) => isPrefixedId(value, "usr"), "a user subject is `usr_` + a canonical ULID");
const appName = z.string().min(2).max(64);
const roleName = z.string().min(3).max(64);

export interface AuthorizationCapabilityOptions {
  /**
   * The tenant's sign-in email domain: an invite to any other address is
   * refused. Absent, or answering `undefined`, every invite is refused
   * (`409 invite_domain_unset`) and the rest of Authorization works.
   */
  inviteEmailDomain?: () => string | undefined;
  /**
   * The people directory `search_people_directory` reads, at each search.
   * Absent, or answering `undefined`, the search is not found (`404`).
   */
  peopleDirectory?: () => PeopleDirectory | undefined;
  /** Takes `connector_call_failed` for a directory that failed; the kernel's own catalogued logger when absent. */
  logger?: Pick<Logger, "internal">;
  /** The clock the invites and marks are stamped with; the system clock when absent. */
  now?: () => Date;
  /** The app a token's resource belongs to; the environment manifest's resources when absent. */
  resourceApp?: ResourceApp;
  /**
   * The welcome and the role-change alert, each staged on the change's unit
   * when the adopter turned it on (`domain/access-notifications.ts`). Absent,
   * neither is staged.
   */
  notifier?: AccessNotifier;
}

/** Stages the opt-in welcome and alert (`NTF-02a`): `external` for the email set in motion. */
const ACCESS_NOTIFIES = { notifies: [...ACCESS_NOTIFICATION_KINDS] } as const;

/** The write class's rate: what a change may stage does not change it, and the drain limits each recipient (`NTF-07`). */
const WRITE_RATE = { per_principal: "120/minute" } as const;

function storesOf(ctx: InvocationContext, capability: string): AuthorizationStores {
  const unit = unitOf(ctx, capability);
  return { access: createAccessStore(unit), grants: createGrantStore(unit) };
}

/** Read at invocation, so the identity configured at boot is the one listed. */
function apps() {
  return authorizationApps(kernelIdentity().apps);
}

const optionalLabel = z.string().optional();

const appsOutput = z.array(
  z.strictObject({
    name: z.string(),
    label: z.string(),
    roles: z.array(
      z.strictObject({
        name: z.string(),
        label: z.string(),
        description: optionalLabel,
        scopes: z.array(z.string()),
      }),
    ),
  }),
);

const personOutput = z.strictObject({
  subject: z.string(),
  email: z.string(),
  display_name: optionalLabel,
  first_sign_in_at: z.string(),
  last_sign_in_at: z.string(),
  kernel_admin: z.boolean(),
  /** What `remove_all_access` takes as `expected_version`. */
  access_version: z.string(),
  /** Their roles on the kernel app, which `remove_all_access` revokes with the rest. */
  kernel_roles: z.array(z.string()),
  roles: z.array(
    z.strictObject({
      app: z.string(),
      role: z.string(),
      grant_id: z.string(),
      granted_by: z.string(),
      granted_by_label: optionalLabel,
      granted_at: z.string(),
    }),
  ),
});

const invitedOutput = z.array(
  z.strictObject({
    invite_id: z.string(),
    email: z.string(),
    app: z.string(),
    role: z.string(),
    invited_by: z.string(),
    display_name: optionalLabel,
    invited_by_label: optionalLabel,
    invited_at: z.string(),
  }),
);

const waitingOutput = z.array(
  z.strictObject({
    subject: z.string(),
    email: z.string(),
    display_name: optionalLabel,
    app: z.string(),
    signed_in_at: z.string(),
  }),
);

const removedOutput = z.array(
  z.strictObject({
    subject: z.string(),
    email: z.string(),
    display_name: optionalLabel,
    app: z.string(),
    removed_by: z.string(),
    removed_by_label: optionalLabel,
    removed_at: z.string(),
  }),
);

export function declareAuthorizationCapabilities(options: AuthorizationCapabilityOptions, registry: Registry): void {
  const now = options.now ?? (() => new Date());
  const resourceApp: ResourceApp = options.resourceApp ?? ((resource) => resourceForAudience(resource)?.name);
  const logger = options.logger ?? createKernelLogger();
  const notifier = options.notifier ?? NO_ACCESS_NOTIFIER;

  /** A role set on an app: the welcome when it was the person's first role there, and the alert. */
  async function notifyRoleSet(
    tx: { handle: unknown },
    by: string,
    subject: string,
    appName: string,
    roleName: string,
    change: "granted" | "changed",
    grantId: string,
    at: Date,
  ): Promise<void> {
    if (change === "granted") await notifier.firstRole(tx, { subject, appName, roleName, at });
    await notifier.roleChanged(tx, { by, subject, change, apps: [appName], roleName, at, ref: grantId });
  }

  registry.define({
    name: "list_authorization",
    title: "List authorization",
    summary:
      "Every app with its roles, every person with their role in each app, the pending invites, the people waiting after a sign-in, and the removed.",
    required_scope: KERNEL_SCOPES.GRANT_READ,
    agent_reachable: false,
    audit_action: "kernel.list_authorization",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: authorizationResources.grant,
    surfaces: ["ui", "rest"],
    rest: { method: "GET", path: "/v1/authorization" },
    input: z.strictObject({
      // Narrows the people and invited rows by name or address.
      q: z.string().trim().max(200).optional(),
    }),
    output: z.strictObject({
      apps: appsOutput,
      people: z.array(personOutput),
      invited: invitedOutput,
      waiting: waitingOutput,
      removed: removedOutput,
    }),
    handler: async (input, ctx) =>
      listAuthorization(createAccessStore(unitOf(ctx, "list_authorization")), {
        apps: apps(),
        resourceApp,
        ...(input.q === undefined ? {} : { q: input.q }),
      }),
  });

  registry.define({
    name: "read_person_authorization",
    title: "Read a person's authorization",
    summary: "One person's role in each app, their invites, waiting sign-ins and removals, and their recent app sign-ins.",
    required_scope: KERNEL_SCOPES.GRANT_READ,
    agent_reachable: false,
    audit_action: "kernel.read_person_authorization",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: authorizationResources.user,
    resource_id_path: "subject",
    surfaces: ["ui", "rest"],
    rest: { method: "GET", path: "/v1/authorization/people/{subject}" },
    failure_states: [{ code: "not_found", status: 404, when: "The subject is not a person the kernel holds." }],
    input: z.strictObject({ subject }),
    output: z.strictObject({
      apps: appsOutput,
      person: personOutput,
      invited: invitedOutput,
      waiting: waitingOutput,
      removed: removedOutput,
      sign_ins: z.array(z.strictObject({ app: z.string(), at: z.string() })),
    }),
    handler: async (input, ctx) =>
      readPersonAuthorization(createAccessStore(unitOf(ctx, "read_person_authorization")), {
        apps: apps(),
        resourceApp,
        subject: input.subject,
      }),
  });

  registry.define({
    name: "invite_user",
    title: "Invite someone to an app",
    summary:
      "Invite one address to one app role: granted at once when the kernel already holds the person, else at their next sign-in.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // An invite widens a person's grant: no cloud agent reaches it (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.invite_user",
    side_effects: ["write", "idempotent", "external"],
    ...ACCESS_NOTIFIES,
    rate_limit: WRITE_RATE,
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: authorizationResources.invite,
    // The input is an address, which no audit row carries (`AUD-09`); the success row names the invite.
    resource_id: ({ output }) => output.invite_id,
    concurrency: {
      none: true,
      reason: "an invite is keyed by app and address; a concurrent invite of the same address is the same invite, renewed",
    },
    surfaces: ["ui", "rest"],
    // 200 for a new invite, a renewed one and a grant made at once alike: the invite is idempotent in outcome.
    rest: { method: "POST", path: "/v1/authorization/invites", success: 200 },
    failure_states: [
      { code: "invalid_input", status: 422, when: "The address is malformed or outside the tenant's email domain." },
      { code: "not_found", status: 404, when: "The app is not one Authorization manages, or the role is not one of its roles." },
      {
        code: "conflict",
        status: 409,
        when: "The person at the address already holds the role, or the kernel names no sign-in email domain.",
      },
    ],
    input: z.strictObject({
      email,
      app: appName,
      role: roleName,
      // The person's name as the people directory gave it, kept with the invite until they sign in.
      display_name: z.string().max(PERSON_NAME_MAX * 2).optional(),
    }),
    output: z.strictObject({
      outcome: z.enum(["invited", "renewed", "granted"]),
      invite_id: z.string(),
      grant_id: z.string().optional(),
    }),
    handler: async (input, ctx) => {
      const displayName = personName(input.display_name);
      const at = now();
      const result = await inviteUser(storesOf(ctx, "invite_user"), {
        apps: apps(),
        appName: input.app,
        roleName: input.role,
        email: input.email,
        ...(displayName === undefined ? {} : { displayName }),
        domain: options.inviteEmailDomain?.(),
        // From the verified context, never the body.
        invitedBy: ctx.principal.sub,
        now: at,
      });
      const tx = { handle: unitOf(ctx, "invite_user") };
      if (result.outcome !== "granted") {
        await notifier.invited(tx, { inviteId: result.inviteId, appName: input.app, roleName: input.role, at });
      } else if (result.subject !== undefined && result.grantId !== undefined) {
        await notifyRoleSet(tx, ctx.principal.sub, result.subject, input.app, input.role, result.roleChange ?? "changed", result.grantId, at);
      }
      return {
        outcome: result.outcome,
        invite_id: result.inviteId,
        ...(result.grantId === undefined ? {} : { grant_id: result.grantId }),
      };
    },
  });

  registry.define({
    name: "cancel_invite",
    title: "Cancel an invite",
    summary: "Cancel the pending invite of one address to one app, idempotently.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    agent_reachable: false,
    audit_action: "kernel.cancel_invite",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: authorizationResources.invite,
    resource_id: ({ output }) => output.invite_id,
    concurrency: {
      none: true,
      reason: "a cancel removes a row; a lost update would cancel an already-cancelled invite, which is the desired end state",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/authorization/invites/cancel", success: 200 },
    input: z.strictObject({ email, app: appName }),
    output: z.strictObject({
      outcome: z.enum(["cancelled", "not_invited"]),
      invite_id: z.string().optional(),
    }),
    handler: async (input, ctx) => {
      const result = await cancelInvite(createAccessStore(unitOf(ctx, "cancel_invite")), {
        appName: input.app,
        email: input.email,
      });
      return { outcome: result.outcome, ...(result.inviteId === undefined ? {} : { invite_id: result.inviteId }) };
    },
  });

  registry.define({
    name: "dismiss_access_request",
    title: "Dismiss an access request",
    summary: "Hide one person's sign-in to one app from those waiting until they sign in to it again.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    agent_reachable: false,
    audit_action: "kernel.dismiss_access_request",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: authorizationResources.user,
    resource_id_path: "subject",
    concurrency: {
      none: true,
      reason: "a dismissal stamps one row; a concurrent dismissal of the same person is the same dismissal",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/authorization/requests/{subject}/dismiss" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The subject is not a person the kernel holds, or the app is not one Authorization manages.",
      },
    ],
    input: z.strictObject({ subject, app: appName }),
    output: z.strictObject({ outcome: z.literal("dismissed") }),
    handler: async (input, ctx) => {
      await dismissAccessRequest(createAccessStore(unitOf(ctx, "dismiss_access_request")), {
        apps: apps(),
        appName: input.app,
        subject: input.subject,
        now: now(),
      });
      return { outcome: "dismissed" as const };
    },
  });

  registry.define({
    name: "set_app_role",
    title: "Set a person's role on an app",
    summary:
      "Set one person's role on one app to exactly one role, revoking their others there, or with no role remove every role they hold there.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // A role change widens or narrows a person's grant: no cloud agent reaches it (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.set_app_role",
    side_effects: ["write", "idempotent", "external"],
    ...ACCESS_NOTIFIES,
    rate_limit: WRITE_RATE,
    confirmed_by: "none",
    data_class: "confidential",
    // The person: the one resource every outcome has, a removal leaving no grant to name.
    resource_type: authorizationResources.user,
    resource_id_path: "user_subject",
    concurrency: {
      none: true,
      reason:
        "a grant's identity is its primary key and a revoke deletes it; two concurrent sets of one person's app role each leave a consistent end state, the later one's",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/authorization/roles", success: 200 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The subject is not a person the kernel holds, the app is not one Authorization manages, or the role is not one of its roles.",
      },
    ],
    input: z.strictObject({ user_subject: subject, app: appName, role: roleName.nullable() }),
    output: z.strictObject({
      outcome: z.enum(["granted", "changed", "removed", "unchanged"]),
      grant_id: z.string().optional(),
      revoked_grant_ids: z.array(z.string()),
    }),
    handler: async (input, ctx) => {
      const at = now();
      const result = await setAppRole(storesOf(ctx, "set_app_role"), {
        apps: apps(),
        userSubject: input.user_subject,
        appName: input.app,
        roleName: input.role,
        // From the verified context, never the body.
        by: ctx.principal.sub,
        now: at,
      });
      const tx = { handle: unitOf(ctx, "set_app_role") };
      if (result.outcome === "removed") {
        await notifier.roleChanged(tx, {
          by: ctx.principal.sub,
          subject: input.user_subject,
          change: "removed_app",
          apps: [input.app],
          at,
          ref: `${input.user_subject}:${input.app}`,
        });
      } else if ((result.outcome === "granted" || result.outcome === "changed") && input.role !== null && result.grantId !== undefined) {
        await notifyRoleSet(tx, ctx.principal.sub, input.user_subject, input.app, input.role, result.outcome, result.grantId, at);
      }
      return {
        outcome: result.outcome,
        ...(result.grantId === undefined ? {} : { grant_id: result.grantId }),
        revoked_grant_ids: result.revokedGrantIds,
      };
    },
  });

  registry.define({
    name: "remove_all_access",
    title: "Remove all of a person's access",
    summary:
      "Remove every role one person holds on every app, cancel their pending invites and end every refresh token issued to them, in one change; an access token already issued lives out its 15 minutes. Refused for a kernel administrator.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // Narrows a person's grant everywhere at once: a person's act, never a cloud agent's (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.remove_all_access",
    side_effects: ["write", "destructive", "external"],
    ...ACCESS_NOTIFIES,
    // The person's page asks first; no surface without a click offers it.
    confirmed_by: "app",
    data_class: "confidential",
    resource_type: authorizationResources.user,
    resource_id_path: "user_subject",
    concurrency: { expected_version: "expected_version" },
    reversal: {
      none: true,
      reason: "the removed roles, invites and refresh tokens are not kept; each app's role is granted again with set_app_role or invite_user",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/authorization/people/{user_subject}/remove-all-access", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: "The subject is not a person the kernel holds." },
      {
        code: "conflict",
        status: 409,
        when: "The person's roles or invites changed since expected_version was read (kernel.access_changed), or the person is a kernel administrator (kernel.kernel_administrator).",
      },
    ],
    input: z.strictObject({
      user_subject: subject,
      // The person's `access_version` as `read_person_authorization` returned it.
      expected_version: z.string().min(1).max(64),
    }),
    output: z.strictObject({
      apps: z.array(z.string()).max(256),
      revoked_grant_ids: z.array(z.string()).max(1024),
      cancelled_invite_ids: z.array(z.string()).max(256),
      families_ended: z.number().int().min(0),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "remove_all_access");
      const result = await removeAllAccess(
        {
          access: createAccessStore(unit),
          grants: createGrantStore(unit),
          refreshTokens: createRefreshTokenStore(unit),
          users: createKernelUserStore(unit),
        },
        {
          apps: apps(),
          subject: input.user_subject,
          expectedVersion: input.expected_version,
          // From the verified context, never the body.
          by: ctx.principal.sub,
          now: now(),
        },
      );
      if (result.apps.length > 0) {
        await notifier.roleChanged({ handle: unit }, {
          by: ctx.principal.sub,
          subject: input.user_subject,
          change: "removed_all",
          apps: result.apps,
          at: now(),
          ref: `${input.user_subject}:all`,
        });
      }
      // The one audit row names the apps; an app name is a slug, so the list joins on `:`.
      const named = result.apps.join(":");
      if (named !== "" && named.length <= 128) ctx.auditExtra("kernel.apps", named);
      ctx.auditExtra("kernel.app_count", result.apps.length);
      ctx.auditExtra("kernel.revoked_grants", result.revokedGrantIds.length);
      ctx.auditExtra("kernel.cancelled_invites", result.cancelledInviteIds.length);
      ctx.auditExtra("kernel.families_ended", result.familiesEnded);
      return {
        apps: result.apps,
        revoked_grant_ids: result.revokedGrantIds,
        cancelled_invite_ids: result.cancelledInviteIds,
        families_ended: result.familiesEnded,
      };
    },
  });

  registry.define({
    name: "end_person_sessions",
    title: "Sign a person out everywhere",
    summary:
      "End every session one person holds, keeping their roles and invites: their kernel session and every refresh token issued to them end at once, so their next page and their next app token ask them to sign in again, and their auto-connect account link is released so a new assistant account of theirs may link. An app access token already issued lives out its 15 minutes, and the identity provider's own session is not ended.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    // Signs a person out: a person's act, never a cloud agent's (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.end_person_sessions",
    side_effects: ["write", "destructive"],
    // The person's page asks first, naming them; no surface without a click offers it.
    confirmed_by: "app",
    data_class: "confidential",
    resource_type: authorizationResources.user,
    resource_id_path: "user_subject",
    concurrency: { none: true, reason: "the cut-off only moves forward under the person's row lock; ending twice ends what the second sees" },
    reversal: {
      none: true,
      reason: "an ended session is not restored; the person signs in again and keeps every role",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/authorization/people/{user_subject}/end-sessions", success: 200 },
    failure_states: [{ code: "not_found", status: 404, when: "The subject is not a person the kernel holds." }],
    input: z.strictObject({ user_subject: subject }),
    output: z.strictObject({
      sessions_ended_at: z.string().datetime(),
      families_ended: z.number().int().min(0),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "end_person_sessions");
      const result = await endPersonSessions(
        { access: createAccessStore(unit), users: createKernelUserStore(unit), refreshTokens: createRefreshTokenStore(unit) },
        { subject: input.user_subject, now: now() },
      );
      ctx.auditExtra("kernel.families_ended", result.familiesEnded);
      return { sessions_ended_at: result.sessionsEndedAt.toISOString(), families_ended: result.familiesEnded };
    },
  });

  registry.define({
    name: "search_people_directory",
    title: "Search the people directory",
    summary:
      "The people the configured people directory matches by part of a name or address, at most ten, each as a name and an address on the invite domain, for the invite form to suggest.",
    // Only who may invite looks people up to invite.
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    agent_reachable: false,
    audit_action: "kernel.search_people_directory",
    // The adopter's directory is a call outside the kernel (`CAP-08`).
    side_effects: ["read", "external"],
    confirmed_by: "none",
    // Names and addresses are personal: the read is audited (`AUD-04`), and the query is never on the row.
    data_class: "confidential",
    resource_type: authorizationResources.people_directory,
    // The invite form's typing-ahead: a few calls a second while the admin types, one admin at a time.
    rate_limit: { per_principal: "120/minute" },
    // The invite form's read; the session cookie is its only way in. The
    // binding is the route's record: `rest` is not offered, so none is mounted.
    surfaces: ["ui"],
    rest: { method: "GET", path: "/v1/authorization/directory" },
    failure_states: [{ code: "not_found", status: 404, when: "The kernel has no people directory configured." }],
    input: z.strictObject({ q: z.string().trim().min(2).max(100) }),
    output: z.strictObject({
      people: z.array(z.strictObject({ name: z.string().max(PERSON_NAME_MAX), address: z.string().max(254) })).max(DIRECTORY_SEARCH_LIMIT),
      // True when the directory failed or did not answer in time: the form stays a plain address field.
      degraded: z.boolean(),
    }),
    handler: async (input, ctx) => {
      const directory = options.peopleDirectory?.();
      const result = await searchPeopleDirectory(directory, { text: input.q, domain: options.inviteEmailDomain?.() });
      if (result.degraded && directory !== undefined) {
        // One line per failed call (`OBS-05f`): the provider and why, never the query or an answer.
        logger.internal("connector_call_failed", {
          provider: directory.provider,
          operation: "search",
          attempt: 1,
          will_retry: false,
          error_code: result.reason,
          correlation_id: ctx.correlation_id,
        });
      }
      return { people: result.people, degraded: result.degraded };
    },
  });
}

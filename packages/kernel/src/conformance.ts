/**
 * The kernel's answers to the conformance pack's checks, for the
 * capabilities this package declares.
 *
 * `KERNEL_SURFACE_OMISSIONS` answers the surface record (`CAP-15`): why each
 * kernel capability is off a surface the `none` row of `CAP-15`'s table
 * offers. An adopter passes it as `checkRepository`'s
 * `apps.<kernel app>.surfaceOmissions`, and `writeSurfaceRecord` takes it from the
 * installed package to write each kernel capability's line in the README's
 * surface record with this letter and reason, so the adopter writes rows only
 * for the capabilities it declares itself. `mcp` is left out: the kernel serves no
 * MCP endpoint by default, and a composition that serves none records that
 * as its own departure citing `CAP-15`. The kernel's test holds the list to
 * the surface matrix both ways.
 *
 * `KERNEL_REACH_NOT_OWED` answers the source-reach check
 * (`CAP-08`): each path the walk of this package's shipped code finds to a
 * `DELETE FROM` that its capability does not owe `destructive` for, with the
 * reason. An adopter that walks the installed package (`checkSourceReach`'s
 * `packages`, `readPackageSource`) splices these into its `notOwed`.
 *
 * Two kinds:
 * - a capability whose delete runs: `revoke_role`, `revoke_display_role`,
 *   `clear_spend_policy_override` and `cancel_invite` each remove one row that
 *   one call restores, and the audit row names the grant, the display, the
 *   person or the invite it was for; `set_app_role` revokes the person's other
 *   roles on one app, which it sets again; `grant_role` and `invite_user`
 *   consume the invite and the marks their grant replaces;
 * - a capability that calls one method of a store whose factory also holds
 *   another capability's or the erasure path's delete (`through`): the walk is
 *   lexical, so it reads the factory whole, and the delete never runs here.
 *
 * Each `through` is the declaration as a walk of the installed package prints
 * it, under `node_modules/@yourfriendaaron/kernel/`. The pack fails an entry
 * that matches nothing, so an app serving only some of the kernel's
 * capabilities takes `kernelReachNotOwedFor(<the names it serves>)`.
 *
 * This module imports nothing from the pack: the entries are its `NotOwed`
 * shape, structurally.
 */

/** One `notOwed` entry, as the pack's `NotOwed` reads it. */
export interface KernelReachNotOwed {
  readonly capability: string;
  /** The reached declaration, `<path>:<name>`, where the entry covers one path only. */
  readonly through?: string;
  readonly fact: "destructive";
  readonly reason: string;
}

const AT = "node_modules/@yourfriendaaron/kernel";
const SPEND_POLICY_STORE = `${AT}/db/policy/policy.js:createSpendPolicyStore`;
const DISPLAY_STORE = `${AT}/db/identity/displays.js:createDisplayStore`;
const ACCESS_STORE = `${AT}/db/identity/access.js:createAccessStore`;
const GRANT_STORE = `${AT}/db/identity/grants.js:createGrantStore`;

const SPEND_POLICY_STORE_REASON =
  "the handler calls a method of the spend-policy store that deletes nothing; the factory's deletes are clear_spend_policy_override's and the subject erasure's (DATA-20), never this capability's";
const DISPLAY_STORE_REASON =
  "the handler calls a method of the display store that deletes nothing; the factory's one delete is revoke_display_role's, which grant_display_role restores for the same display and role";

const ACCESS_STORE_REASON =
  "the handler calls methods of the access store that delete nothing; the factory's deletes are cancel_invite's, and the invite and marks a grant settles (grant_role, invite_user, set_app_role)";

const throughAccessStore = (capability: string): KernelReachNotOwed => ({
  capability,
  through: ACCESS_STORE,
  fact: "destructive",
  reason: ACCESS_STORE_REASON,
});

const throughSpendPolicyStore = (capability: string): KernelReachNotOwed => ({
  capability,
  through: SPEND_POLICY_STORE,
  fact: "destructive",
  reason: SPEND_POLICY_STORE_REASON,
});

/**
 * The cloud-agent capabilities that are not `destructive` (as-fsy): each builds
 * the agent stores from its unit, which hold the grant store for the
 * requester's roles, and deletes nothing. The caller's binding is its own
 * read (`domain/caller-app.ts`), which reaches no delete. Each entry names
 * the grant store (`through`), the one path the walk finds.
 */
const AGENT_CAPABILITIES = [
  "accept_agent_sponsorship",
  "activate_cloud_agent",
  "create_agent_request",
  "create_cloud_agent",
  "introspect_agent_envelope",
  "list_cloud_agents",
  "nominate_agent_sponsor",
  "open_mandated_envelope",
  "open_mitigation_envelope",
  "open_own_account_envelope",
  "open_worker_envelope",
  "pause_all_cloud_agents",
  "pause_cloud_agent",
  "register_agent_definition",
  "remove_agent_sponsor",
  "resume_cloud_agent",
];

/**
 * The mandate capabilities (as-8wp.3), none `destructive`: each builds the
 * mandate stores from its unit, which hold the grant store for the grantor's
 * roles, and deletes nothing. Each entry names the grant store (`through`).
 */
const MANDATE_CAPABILITIES = ["complete_mandate_review", "draft_mandate", "list_mandates", "replace_mandate", "revoke_mandate"];

const throughDisplayStore = (capability: string): KernelReachNotOwed => ({
  capability,
  through: DISPLAY_STORE,
  fact: "destructive",
  reason: DISPLAY_STORE_REASON,
});

export const KERNEL_REACH_NOT_OWED: readonly KernelReachNotOwed[] = Object.freeze([
  {
    capability: "revoke_role",
    fact: "destructive",
    reason:
      "removes one grant row, which grant_role restores for the same person, app and role; the audit row's grant id keeps who held what. A revoke is the containment act, and a destructive declaration would hold it to the destructive rate limit and fail it closed on degraded claims (AUTHZ-08)",
  },
  {
    capability: "clear_spend_policy_override",
    fact: "destructive",
    reason:
      "removes one bucket's cap for one person, who falls back to the default; set_spend_policy_override sets it again, and the audit row names the person whose override went",
  },
  {
    capability: "revoke_display_role",
    fact: "destructive",
    reason:
      "removes one display role row, which grant_display_role restores for the same display and role; the audit row's display id keeps what the screen could read. A revoke is the containment act, so it is not held to the destructive rate limit or failed closed on degraded claims (AUTHZ-08)",
  },
  {
    capability: "grant_role",
    fact: "destructive",
    reason:
      "the grant store method it calls deletes nothing (the factory's one delete is revoke_role's); in the access store it consumes the invite the grant fulfils and clears the person's removed or dismissed mark, bookkeeping the grant itself replaces and revoke_role marks again",
  },
  {
    capability: "cancel_invite",
    fact: "destructive",
    reason:
      "removes one pending invite, which invite_user makes again for the same address; the audit row's invite id keeps which invite went, and no grant is touched",
  },
  {
    capability: "invite_user",
    fact: "destructive",
    reason:
      "an invite to a person the kernel holds is a grant: the grant store method it calls deletes nothing, and in the access store it consumes the invite the grant fulfils and clears the person's mark, bookkeeping the grant replaces; an invite renewed in place deletes nothing",
  },
  {
    capability: "set_app_role",
    fact: "destructive",
    reason:
      "revokes the person's other roles on one app, each a grant row that set_app_role or grant_role restores for the same person, app and role; the audit row names the person and the output the grants revoked. A removal is the containment act, so it is not held to the destructive rate limit or failed closed on degraded claims (AUTHZ-08); the last kernel administrator is never on a managed app",
  },
  ...["dismiss_access_request", "list_authorization", "read_person_authorization"].map(throughAccessStore),
  ...AGENT_CAPABILITIES.map((capability) => ({
    capability,
    through: GRANT_STORE,
    fact: "destructive" as const,
    reason:
      "the handler reads people's roles through the grant store; that method deletes nothing, and the factory's one delete is revoke_role's",
  })),
  ...MANDATE_CAPABILITIES.map((capability) => ({
    capability,
    through: GRANT_STORE,
    fact: "destructive" as const,
    reason:
      "the handler reads the grantor's roles through the grant store; that method deletes nothing, and the factory's one delete is revoke_role's",
  })),
  {
    capability: "reserve_agent_model_spend",
    through: GRANT_STORE,
    fact: "destructive",
    reason:
      "the handler reads, for its envelope check, the requester's roles through the grant store; that method deletes nothing, and the factory's one delete is revoke_role's",
  },
  ...[
    "enroll_display",
    "grant_display_role",
    "list_displays",
    "rename_display",
    "resume_display",
    "suspend_display",
  ].map(throughDisplayStore),
  ...[
    "bind_service_app",
    "read_spend_policy",
    "read_spend_policy_snapshot",
    "record_spend_policy_receipt",
    "set_spend_policy_default",
    "set_spend_policy_override",
  ].map(throughSpendPolicyStore),
]);

/** The entries for the capabilities an app serves, so none is stale for one it does not. */
export function kernelReachNotOwedFor(served: Iterable<string>): KernelReachNotOwed[] {
  const names = new Set(served);
  return KERNEL_REACH_NOT_OWED.filter((entry) => names.has(entry.capability));
}

/** One kernel capability's record of the surfaces it is off, as the pack's `SurfaceOmissionRecord` reads it. */
export interface KernelSurfaceOmission {
  readonly capability: string;
  readonly off: readonly ("rest" | "ui" | "job" | "cli")[];
  /** `CAP-15`'s letter: (a) security-sensitive, (b) hard to reverse, (d) no caller on the surface, (e) the person's own. */
  readonly class: "a" | "b" | "d" | "e";
  readonly why: string;
}

type Group = readonly [capabilities: readonly string[], off: KernelSurfaceOmission["off"], cls: KernelSurfaceOmission["class"], why: string];

const GROUPS: readonly Group[] = [
  [["create_service_principal", "register_web_client", "create_cloud_agent"], ["job"], "a", "The output is a live client secret."],
  [["draft_mandate", "replace_mandate"], ["job"], "a", "Drafts standing authority for a cloud agent, which only its grantor signs (IDN-15)."],
  [["revoke_service_principal", "retire_agent_client", "retire_cloud_agent", "revoke_agent_envelope"], ["job"], "b", "Never revived; no reversal."],
  [["erase_spend_policy"], ["job"], "b", "Hard-deletes a subject's override rows; no reversal."],
  [["unfreeze_capability"], ["job", "cli"], "b", "Releases the kill switch; a kernel administrator's act alone."],
  [["bind_service_app", "grant_role", "revoke_role"], ["job"], "d", "An operator's or administrator's act; no job performs it."],
  [
    ["list_authorization", "read_person_authorization", "invite_user", "cancel_invite", "dismiss_access_request", "set_app_role"],
    ["job", "cli"],
    "d",
    "The Authorization page's; no job or operator command performs or reads it.",
  ],
  [["read_audit_log", "read_budget_spend"], ["job"], "d", "The operator's query path; no job reads it."],
  [
    ["set_spend_policy_default", "set_spend_policy_override", "clear_spend_policy_override", "read_spend_policy"],
    ["job", "cli"],
    "d",
    "The Spend page's; no job or operator command performs or reads it.",
  ],
  [["read_audit_feed", "read_audit_filters", "read_background_counts"], ["rest", "job", "cli"], "d", "An admin page's read; the session cookie is the only way in."],
  [["search_people_directory"], ["rest", "job", "cli"], "d", "The Authorization page's invite field is its one caller; the session cookie is the only way in."],
  [["check_capability_frozen", "read_freeze_state", "read_spend_policy_snapshot", "record_spend_policy_receipt"], ["cli"], "d", "An app's service principal is the only caller."],
  [["revoke_refresh_family"], ["job", "cli"], "d", "Only an app's sign-out calls it."],
  [["read_user_addresses"], ["job", "cli"], "d", "Only an app's notification drain calls it, under its service principal."],
  [["read_app_roles"], ["job", "cli"], "d", "Only an app's server calls it, under its service principal."],
  [["freeze_capability"], ["job", "cli"], "d", "A kernel administrator's act under a human-only scope; no job or operator command performs it."],
  [["list_frozen_capabilities"], ["job", "cli"], "d", "The kill switch page's read, a person's alone under a human-only scope; no job or operator command reads it."],
  [["list_signing_keys"], ["job", "cli"], "d", "The kill switch page's read, an administrator's; no job reads it, and the operator's rotation reads the key itself."],
  [
    ["list_service_principals", "suspend_service_principal", "resume_service_principal", "suspend_agent_clients"],
    ["job"],
    "d",
    "The kill switch page's and the operator's; no job suspends, resumes or lists a principal.",
  ],
  [
    ["enroll_display", "rename_display", "suspend_display", "resume_display", "revoke_display", "grant_display_role", "revoke_display_role"],
    ["job"],
    "d",
    "The Displays and Authorization pages' and the operator's, under human-only scopes; no job enrolls, changes or grants a screen.",
  ],
  [["list_displays"], ["job", "cli"], "d", "The Displays and Authorization pages' read; no job or operator command reads it."],
  [
    ["activate_cloud_agent", "nominate_agent_sponsor", "remove_agent_sponsor", "pause_all_cloud_agents", "set_agent_budget"],
    ["job"],
    "d",
    "A kernel administrator's act; no job performs it.",
  ],
  [
    ["accept_agent_sponsorship", "pause_cloud_agent", "resume_cloud_agent", "create_agent_request"],
    ["job"],
    "d",
    "A sponsor's, maintainer's or requester's act; no job performs it.",
  ],
  [
    ["revoke_mandate", "complete_mandate_review", "list_mandates"],
    ["job"],
    "d",
    "A grantor's, sponsor's or administrator's act or read; the tick posts reviews itself and calls none of them.",
  ],
  [["list_cloud_agents", "read_agent_spend"], ["job"], "d", "The Cloud agents page's and the operator's read; no job reads it."],
  [
    ["register_agent_definition", "reserve_agent_model_spend", "settle_agent_model_spend", "release_agent_model_spend", "settle_audit_quarantine"],
    ["job"],
    "d",
    "An app's service principal is the only caller; no kernel job calls it.",
  ],
  [
    ["introspect_agent_envelope", "open_mandated_envelope", "open_own_account_envelope", "open_mitigation_envelope", "open_worker_envelope", "post_inbox_item"],
    ["job", "cli"],
    "d",
    "An app's service principal is the only caller; no kernel job or operator command calls it.",
  ],
  [["list_inbox_items"], ["job", "cli"], "d", "The inbox page's read, a person's own under a human-only scope; no job or operator command reads it."],
  [["list_model_credentials"], ["job", "cli"], "d", "The model credentials page's read, an administrator's; no job or operator command reads it."],
  [["record_model_credential_read"], ["cli"], "d", "An app's service principal is the only caller."],
];

/** One entry per capability, sorted by name; frozen, so a read cannot widen it. */
export const KERNEL_SURFACE_OMISSIONS: readonly KernelSurfaceOmission[] = Object.freeze(
  GROUPS.flatMap(([capabilities, off, cls, why]) =>
    capabilities.map((capability): KernelSurfaceOmission => Object.freeze({ capability, off: Object.freeze([...off]), class: cls, why })),
  ).sort((left, right) => left.capability.localeCompare(right.capability)),
);

/**
 * The kernel's own scope group (`contracts/jwt-claims.md` "Scope naming"):
 * every `kernel:*` scope, which of them only a person may hold, the ceiling a
 * first-party kernel client is issued under, the kernel's two roles and the
 * scopes its admin pages are minted. Scopes name capabilities, never privilege
 * tiers (`JWT-11`–`JWT-15`); the role bundles them.
 *
 * An app's own scopes are not here: the composition passes each app's group in
 * its app definition (`identity/app-definition.ts`).
 */

import { AGENT_NAMES } from "@yourfriendaaron/capability";
import type { KernelAppDefinition } from "./app-definition.js";
import { KERNEL_AGENT_NAMES } from "./agent-names.js";

/**
 * A display access token's ceiling, in seconds (`JWT-05`'s non-user bound).
 * The composition may shorten it and may not widen it
 * (`identity/policy.ts` `displayAccessTokenLifetimeSeconds`).
 */
export const DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS = 300;

/** Every kernel scope, in declaration order. */
export const KERNEL_SCOPES = {
  /**
   * Append a row to the audit log. Held by service principals, not people;
   * a row's `app` must be the writer's `kernel.service_app_binding`.
   */
  AUDIT_WRITE: "kernel:audit.write",
  /** Query the audit log. The console's query path (`AUD-12`). */
  AUDIT_READ: "kernel:audit.read",
  /**
   * Record the settlement of an app's quarantined audit row the kernel can
   * never accept (`AUD-10`, `settle_audit_quarantine`). Held by an app's
   * service principal, bound to its app as `kernel:audit.write` is. Not
   * folded into it (`JWT-14`): delivering rows is no reason to take one out of
   * the app's quarantine backlog.
   */
  AUDIT_SETTLE: "kernel:audit.settle",
  /**
   * Record an app's own reported spend into the kernel's cross-app spend
   * record (`CAP-18`). Held by service principals; the kernel never pulls
   * from an app. Not folded into `kernel:audit.write` (`JWT-14`): posting
   * audit rows is no reason to move a spend figure.
   */
  SPEND_WRITE: "kernel:spend.write",
  /**
   * Read every app's reported-spend totals (`CAP-18`, `read_budget_spend`).
   * Not folded into `kernel:spend.write` (`JWT-14`): knowing a spend figure
   * is no reason to be able to move one.
   */
  SPEND_READ: "kernel:spend.read",
  /**
   * Reserve, settle and release a cloud agent's model rounds in the agent
   * ledger (as-fsy.5, `CAP-18`). Held by an app's service principal; the
   * reservation's app must be the service's binding. A placeholder name the
   * director settles (`AGENT_NAMES`).
   */
  AGENT_MODEL_SPEND: AGENT_NAMES.scope_model_spend,
  /** Read the grant table. */
  GRANT_READ: "kernel:grant.read",
  /** Create or revoke an authorization grant (`AUTHZ-03`). */
  GRANT_WRITE: "kernel:grant.write",
  /**
   * List the displays an app's screens run as. The operator console's read
   * (`as-6ze.6`); separate from the acts below (`JWT-14`).
   */
  DISPLAY_READ: "kernel:display.read",
  /**
   * Grant or revoke one role on one display. Its own scope (`JWT-15`): a
   * screen's roles decide everything it can read, so granting one is the
   * authority a compromised caller most wants.
   *
   * SECURITY: human-only (`KERNEL_HUMAN_ONLY_SCOPES`), so no service principal
   * or agent client holds it and a display's own token never can.
   */
  DISPLAY_GRANT: "kernel:display.grant",
  /**
   * Enroll, rename, suspend, resume and revoke a display (`IDN-11` for a
   * screen).
   *
   * SECURITY: human-only, as `DISPLAY_GRANT` is. Suspend and revoke are the
   * kill switch for an unattended screen.
   */
  DISPLAY_WRITE: "kernel:display.write",
  /** Read the capability registry catalogue. */
  REGISTRY_READ: "kernel:registry.read",
  /**
   * Read the capability freeze state. Separate from `kernel:registry.read`:
   * knowing what is switched off and enumerating the catalogue are different
   * disclosures. Held by an app's service principal alone:
   * both `check_capability_frozen` and `read_freeze_state` refuse a person and
   * a delegated token, and the scope is absent from `KERNEL_ORDINARY_CEILING`,
   * so `kernel.admin` holding it through the role spread reads nothing.
   */
  FREEZE_READ: "kernel:freeze.read",
  /**
   * Freeze a capability (`freeze_capability`): the kill switch's throw.
   *
   * SECURITY: human-only (`KERNEL_HUMAN_ONLY_SCOPES`), so no service principal and
   * no agent client can hold it, and in `KERNEL_ORDINARY_CEILING`, so the
   * first-party session of a person granted `kernel.admin` is the one holder.
   */
  FREEZE_WRITE: "kernel:freeze.write",
  /**
   * Release a freeze (`unfreeze_capability`). Its own scope (`JWT-15`):
   * stopping a capability and letting it run again are different
   * authorities, and a role may carry the first without the second.
   *
   * SECURITY: human-only and in `KERNEL_ORDINARY_CEILING`, as
   * `kernel:freeze.write` is.
   */
  FREEZE_RELEASE: "kernel:freeze.release",
  /**
   * List the freezes in force and the capabilities a freeze can name
   * (`list_frozen_capabilities`): the kill-switch page's read. Its own scope
   * (`JWT-14`), apart from `kernel:freeze.read`: that one is the single-name
   * check an app's service principal makes and no person reads through it,
   * and seeing the switch is no reason to be able to throw or release it.
   *
   * SECURITY: human-only and in `KERNEL_ORDINARY_CEILING`, as the two freeze
   * writes are, so the first-party session of a person granted
   * `kernel.admin` is the one holder.
   */
  FREEZE_LIST: "kernel:freeze.list",
  /**
   * Register an app's OAuth web client: the exact redirect list `JWT-16`
   * matches and its secret. A kernel-only security-sensitive path (`WF-10`).
   * Not folded into `kernel:grant.write` (`JWT-14`): the redirect URI is where
   * every published attack on `/authorize` starts.
   */
  CLIENT_WRITE: "kernel:client.write",
  /**
   * Mint a service principal: its `client_id`, scope set, and one secret,
   * returned exactly once. Its own scope (`JWT-14`): minting a second
   * identity is the act a compromised caller most wants. Held by no app — a
   * service that could mint principals could mint one for itself.
   */
  PRINCIPAL_WRITE: "kernel:principal.write",
  /**
   * Set or clear the platform-wide USD daily spend policy and per-user
   * overrides, and erase a user's policy rows
   * (`erase_spend_policy`).
   *
   * SECURITY: mechanically human-only (`KERNEL_HUMAN_ONLY_SCOPES`).
   * `create_service_principal` will not write a row carrying it, `mintToken`
   * refuses it for every `principalType: "service"` token (client
   * credentials, both RFC 8693 proofs, agent authorization-code and refresh
   * mints), and it is absent from the dev/cold seed lists. The first-party
   * human `kernel.admin` session keeps it via `KERNEL_ORDINARY_CEILING`. The
   * admin read, the enforcement read and the sync receipt each have their own
   * scope (`JWT-14`).
   */
  SPEND_POLICY_WRITE: "kernel:spend_policy.write",
  /**
   * Read the spend-policy snapshot an app enforces: platform defaults, the
   * overrides for subjects granted to THAT app, and the policy revision.
   * Held by the app's read-only service principal under a verified
   * `kernel.service_app_binding` (`bind_service_app`); the app comes from the
   * binding, never from the caller. `read_spend_policy_snapshot` refuses an
   * `act`-bearing token, an unbound service and a human, so `kernel.admin`
   * holding it through the role spread reads nothing.
   */
  SPEND_POLICY_READ: "kernel:spend_policy.read",
  /**
   * Read the FULL spend policy: every default, every override, each app's
   * sync state — the administrator's view. Distinct from the write (`JWT-14`)
   * so an administrator can see the policy without changing it. In
   * `KERNEL_ORDINARY_CEILING`, in no app's ceiling, and not
   * human-only (human-only is the write's property, not the view's).
   */
  SPEND_POLICY_FULL_READ: "kernel:spend_policy.full_read",
  /**
   * Report the policy revision an app has PERSISTED, so a change shows as
   * pending until it matches. `record_spend_policy_receipt` matches the
   * receipt to the caller's binding — app A cannot move app B's state — and
   * refuses a replay or a future revision.
   */
  SPEND_POLICY_RECEIPT: "kernel:spend_policy.receipt",
  /**
   * Revoke the refresh-token family of one session an app holds, at that
   * session's sign-out (`revoke_refresh_family`). Held by an app's service
   * principal under its `kernel.service_app_binding`; the capability revokes
   * only families issued to the bound app's own web client, and refuses an
   * `act`-bearing token and a human. Absent from every ordinary ceiling.
   */
  REFRESH_FAMILY_REVOKE: "kernel:refresh_family.revoke",
  /**
   * Resolve the people granted on the calling app to their addresses, for its
   * notification drain (`NTF-01a`) and its binding of a delegated caller's
   * person (`read_user_addresses`, `IDN-12`). Held by the service principal
   * that drains or binds, granted through its committed list,
   * and by no person or agent client: the capability refuses a human and an
   * `act`-bearing token, and the scope is absent from every ordinary ceiling.
   * Its own scope (`JWT-14`): reaching a person is no reason to read their
   * address in bulk.
   */
  USER_ADDRESS_READ: "kernel:user_address.read",
  /**
   * Read the current role names of the people granted on the calling app,
   * for its work that runs without their token (`read_app_roles`, `IDN-12`
   * 12c). Held by the service principal that refreshes the app's record of
   * them, granted through its committed list, and by no person or agent
   * client: the capability refuses a human and an `act`-bearing token, and
   * the scope is absent from every ordinary ceiling. Its own scope
   * (`JWT-14`): sending to a person is no reason to read their authorization.
   */
  APP_ROLE_READ: "kernel:app_role.read",
  /**
   * Register an agent definition version at deploy (as-fsy.3). Held by an
   * app's service principal under its `kernel.service_app_binding`; the
   * definition's app must be the bound app. Placeholder name
   * (`KERNEL_AGENT_NAMES`).
   */
  AGENT_DEFINITION_REGISTER: KERNEL_AGENT_NAMES.scopes.register_definition,
  /**
   * Activate and retire a cloud agent, nominate its sponsor and record a
   * sponsor's departure, and pause or resume any agent. A kernel
   * administrator's; creating one is `PRINCIPAL_WRITE`, since it mints a principal.
   */
  CLOUD_AGENT_MANAGE: KERNEL_AGENT_NAMES.scopes.manage_agents,
  /**
   * Pause or resume a cloud agent one sponsors or maintains, and accept a
   * sponsorship one was nominated for. A person's act, by that person or an
   * app acting for them; the handler matches the person against the agent's
   * sponsor, maintainer or nominee.
   */
  CLOUD_AGENT_SPONSOR: KERNEL_AGENT_NAMES.scopes.sponsor_agents,
  /** Create a request record for a cloud agent, as its requester, by that person or an app acting for them (as-fsy.4). */
  AGENT_REQUEST_CREATE: KERNEL_AGENT_NAMES.scopes.create_request,
  /**
   * Introspect an authority envelope: an app's service principal, for
   * admission and the dispatch check. Answers only an app the envelope names.
   */
  AGENT_ENVELOPE_INTROSPECT: KERNEL_AGENT_NAMES.scopes.introspect_envelope,
  /**
   * Open a mandated or own-account envelope for one agent task
   * (`open_mandated_envelope`, `open_own_account_envelope`, `IDN-14c`,
   * `IDN-14d`): an app's service principal, for an active agent of its bound
   * app. Approved by the director.
   */
  AGENT_ENVELOPE_OPEN: KERNEL_AGENT_NAMES.scopes.open_envelope,
  /** End an envelope now: a human take-over or a revocation, by its requester or an app it names. */
  AGENT_ENVELOPE_REVOKE: KERNEL_AGENT_NAMES.scopes.revoke_envelope,
  /**
   * Post an item to a person's inbox: a staged act for its confirmer, a
   * handoff, a question or a held effect (as-fsy.6, `post_inbox_item`). Held
   * by an app's service principal under its `kernel.service_app_binding`;
   * the item's app must be the bound one. A placeholder name until the
   * director names it (`AGENT_NAMES`).
   */
  INBOX_POST: AGENT_NAMES.scope_inbox_post,
  /**
   * Read one's own inbox (`list_inbox_items`): the items addressed to the
   * token's subject and nobody else's. Human-only: a program has no inbox.
   * The inbox page mints it for the signed-in person. A placeholder name.
   */
  INBOX_READ: AGENT_NAMES.scope_inbox_read,
  /**
   * Draft a mandate for the grantor, or replace one with a new draft
   * (`draft_mandate`, `replace_mandate`, `IDN-15`): the grantor, or an app
   * acting for them. A draft grants nothing until the grantor signs it on the
   * kernel's page behind a step-up, which no token reaches.
   */
  MANDATE_DRAFT: "kernel:mandates.draft",
  /** End a mandate (`revoke_mandate`): its grantor, a covered agent's sponsor or a kernel admin. */
  MANDATE_REVOKE: "kernel:mandates.revoke",
  /** List mandates (`list_mandates`): a person's own and their agents', or an app's agents'. */
  MANDATE_READ: "kernel:mandates.read",
  /** Confirm a mandate's review (`complete_mandate_review`): its grantor. */
  MANDATE_REVIEW: "kernel:mandates.review",
  /**
   * Set a grantor's or organisation's agent budget (`set_agent_budget`,
   * `CAP-18b`): a kernel admin's alone. An unset budget refuses every
   * reservation that needs it, so no program sets its own.
   */
  AGENT_BUDGET_MANAGE: "kernel:agent_budgets.manage",
  /**
   * Read the agent registry and what each cloud agent and agent task spent
   * (`list_cloud_agents`, `read_agent_spend`, `CAP-18b`): a kernel admin's,
   * through `kernel.admin`. Its own scope (`JWT-14`): seeing a fleet's spend
   * is no reason to be able to pause it.
   */
  AGENT_REGISTRY_READ: KERNEL_AGENT_NAMES.scopes.read_registry,
  /**
   * Read the signing keys' rotation state (`list_signing_keys`): each key's
   * id, status and dates, never key material. Its own scope (`JWT-14`):
   * seeing the keys is no reason to be able to rotate them.
   */
  SIGNING_KEY_READ: "kernel:signing_key.read",
  /**
   * Rotate the signing key now (`rotate_signing_key`), and with `compromised`
   * revoke every previous key at once. A kernel administrator's, or the
   * operator's command when no administrator is reachable; held by no app.
   */
  SIGNING_KEY_ROTATE: "kernel:signing_key.rotate",
  /**
   * Read the model provider credentials the kernel may rotate
   * (`list_model_credentials`): each one's name, when it was last rotated and
   * by whom, and when each app last read it. Never a value: the kernel holds
   * none. Its own scope (`JWT-14`): seeing the rotation state is no reason to
   * be able to rotate.
   */
  MODEL_CREDENTIAL_READ: "kernel:model_credential.read",
  /**
   * Write a new value for a model provider credential into the host's secret
   * store (`rotate_model_credential`).
   *
   * SECURITY: human-only (`KERNEL_HUMAN_ONLY_SCOPES`) and refused to every
   * service principal: a program that could set the key every app calls its
   * model provider with could point them at its own account.
   */
  MODEL_CREDENTIAL_WRITE: "kernel:model_credential.write",
  /**
   * Report that the calling app read a model provider credential from the
   * store (`record_model_credential_read`). Held by an app's service principal
   * under its `kernel.service_app_binding`; the app comes from the binding,
   * never from the caller. Absent from every ordinary ceiling.
   */
  MODEL_CREDENTIAL_REPORT: "kernel:model_credential.report",
} as const;

export type KernelScope = (typeof KERNEL_SCOPES)[keyof typeof KERNEL_SCOPES];

/** The kernel's app name: its scope prefix and its `kernel.app.name`. */
export const KERNEL_APP = "kernel";

/** The kernel's administrator role (`JWT-11`), carrying every kernel scope. */
export const KERNEL_ADMIN_ROLE = "kernel.admin";

/**
 * The kernel's sponsor role (`JWT-11`), granted per person by an administrator:
 * it carries `kernel:cloud_agents.sponsor`, `kernel:agent_requests.create` and
 * the four `kernel:mandates.*` scopes and no other, so a person may sponsor a
 * cloud agent, request one, and grant, revoke, list and review its mandates
 * without holding any administrator scope.
 */
export const KERNEL_AGENT_SPONSOR_ROLE = "kernel.agent_sponsor";

/** The scopes `KERNEL_AGENT_SPONSOR_ROLE` carries. */
export const KERNEL_AGENT_SPONSOR_SCOPES: readonly KernelScope[] = [
  KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
  KERNEL_SCOPES.AGENT_REQUEST_CREATE,
  KERNEL_SCOPES.MANDATE_DRAFT,
  KERNEL_SCOPES.MANDATE_REVOKE,
  KERNEL_SCOPES.MANDATE_READ,
  KERNEL_SCOPES.MANDATE_REVIEW,
];

/** Every kernel scope, flattened in declaration order. */
export const ALL_KERNEL_SCOPES: readonly KernelScope[] = Object.values(KERNEL_SCOPES);

/**
 * The kernel scopes that are the authority of a person, and of no program.
 * SECURITY: never minted into a `principal_type: "service"` token by any grant.
 */
export const KERNEL_HUMAN_ONLY_SCOPES: readonly KernelScope[] = [
  KERNEL_SCOPES.SPEND_POLICY_WRITE,
  KERNEL_SCOPES.FREEZE_WRITE,
  KERNEL_SCOPES.FREEZE_RELEASE,
  KERNEL_SCOPES.FREEZE_LIST,
  KERNEL_SCOPES.DISPLAY_WRITE,
  KERNEL_SCOPES.DISPLAY_GRANT,
  KERNEL_SCOPES.INBOX_READ,
  KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE,
];

/**
 * The kernel scopes a service principal may never hold. Minting a principal,
 * registering a client and writing a grant are the administrator's own
 * authority (`WF-10`, `IDN-11`); their docs say held by no app or admin-only.
 * SECURITY: refused by `checkMachineGrants` and `create_service_principal`.
 */
export const KERNEL_MACHINE_FORBIDDEN_SCOPES: readonly KernelScope[] = [
  KERNEL_SCOPES.GRANT_WRITE,
  KERNEL_SCOPES.CLIENT_WRITE,
  KERNEL_SCOPES.PRINCIPAL_WRITE,
  // A cloud agent's lifecycle is an administrator's, like its principal's.
  KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
  // So are the grantor and organisation budgets the agent ledger books against.
  KERNEL_SCOPES.AGENT_BUDGET_MANAGE,
  // So is the registry's read: the fleet and its spend are an administrator's view.
  KERNEL_SCOPES.AGENT_REGISTRY_READ,
  // So are the signing keys: an app that could rotate them could cut every app off.
  KERNEL_SCOPES.SIGNING_KEY_READ,
  KERNEL_SCOPES.SIGNING_KEY_ROTATE,
  // So are the model provider credentials: an app that could set one could point every app at another account.
  KERNEL_SCOPES.MODEL_CREDENTIAL_READ,
  KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE,
];

/**
 * The kernel's ordinary-client ceiling (`JWT-17` on the client-class axis).
 *
 * SECURITY: a typed positive list, never derived from the group, so a scope
 * added to the group reaches no ordinary client until a reviewed edit names it
 * here.
 */
export const KERNEL_ORDINARY_CEILING: readonly KernelScope[] = [
  KERNEL_SCOPES.AUDIT_READ,
  KERNEL_SCOPES.SPEND_READ,
  KERNEL_SCOPES.GRANT_READ,
  KERNEL_SCOPES.GRANT_WRITE,
  KERNEL_SCOPES.DISPLAY_READ,
  KERNEL_SCOPES.DISPLAY_WRITE,
  KERNEL_SCOPES.DISPLAY_GRANT,
  KERNEL_SCOPES.REGISTRY_READ,
  KERNEL_SCOPES.CLIENT_WRITE,
  KERNEL_SCOPES.PRINCIPAL_WRITE,
  // Human-only (`mintToken` refuses it on service tokens). The audit and
  // spend drains' writes, the freeze read, the spend-policy read and receipt
  // scopes, the model credential report, the refresh-family revoke and the
  // address read are service-held and deliberately absent.
  KERNEL_SCOPES.SPEND_POLICY_WRITE,
  // In this ceiling only: an administrator may hold the view without the write.
  KERNEL_SCOPES.SPEND_POLICY_FULL_READ,
  // The kill switch's throw, release and list: human-only, a kernel admin's alone.
  KERNEL_SCOPES.FREEZE_WRITE,
  KERNEL_SCOPES.FREEZE_RELEASE,
  KERNEL_SCOPES.FREEZE_LIST,
  // A cloud agent's people: its administrator, its sponsor and maintainer, its requester.
  KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
  KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
  KERNEL_SCOPES.AGENT_REQUEST_CREATE,
  KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE,
  // A mandate's people: its grantor, a covered agent's sponsor, an administrator (`IDN-15`).
  KERNEL_SCOPES.MANDATE_DRAFT,
  KERNEL_SCOPES.MANDATE_REVOKE,
  KERNEL_SCOPES.MANDATE_READ,
  KERNEL_SCOPES.MANDATE_REVIEW,
  // The agent ledger's grantor and organisation budgets: an administrator's (`CAP-18b`).
  KERNEL_SCOPES.AGENT_BUDGET_MANAGE,
  // The agent registry and its spend: an administrator's read.
  KERNEL_SCOPES.AGENT_REGISTRY_READ,
  // The signing keys' state and an emergency rotation: an administrator's.
  KERNEL_SCOPES.SIGNING_KEY_READ,
  KERNEL_SCOPES.SIGNING_KEY_ROTATE,
  // The model provider credentials' state and a rotation: an administrator's.
  KERNEL_SCOPES.MODEL_CREDENTIAL_READ,
  KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE,
];

/**
 * The scopes a kernel admin page request is minted
 * (`protocol/page-token`): one list serves every admin page, so it is the
 * union of what the pages invoke. `mintPageToken` intersects it with the
 * person's live kernel grant and the ordinary ceiling at every request, and
 * the 60-second, in-process token it mints never leaves the process.
 */
export const ADMIN_PAGE_SCOPES: readonly KernelScope[] = [
  KERNEL_SCOPES.AUDIT_READ,
  KERNEL_SCOPES.GRANT_READ,
  KERNEL_SCOPES.GRANT_WRITE,
  KERNEL_SCOPES.DISPLAY_READ,
  KERNEL_SCOPES.DISPLAY_WRITE,
  KERNEL_SCOPES.DISPLAY_GRANT,
  KERNEL_SCOPES.SPEND_READ,
  KERNEL_SCOPES.SPEND_POLICY_FULL_READ,
  KERNEL_SCOPES.SPEND_POLICY_WRITE,
  KERNEL_SCOPES.FREEZE_LIST,
  KERNEL_SCOPES.FREEZE_WRITE,
  KERNEL_SCOPES.FREEZE_RELEASE,
  // The cloud agents page: the registry's read, pause-all, and a resume (an administrator's through `CLOUD_AGENT_MANAGE`).
  KERNEL_SCOPES.AGENT_REGISTRY_READ,
  KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
  KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
  // The kill switch page's signing keys: their state, and "Rotate now".
  KERNEL_SCOPES.SIGNING_KEY_READ,
  KERNEL_SCOPES.SIGNING_KEY_ROTATE,
  // The model credentials page: their state, and a rotation.
  KERNEL_SCOPES.MODEL_CREDENTIAL_READ,
  KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE,
];

/** One role an app grants a display, as the display stores return it. */
export interface DisplayRoleGrant {
  roleName: string;
  defaultScopes: readonly string[];
}

/** The fields of a `Registry.serialize()` row that decide a display's read scopes (`CAP-14`). */
interface RegistryCapabilityRow {
  name: string;
  requiredScope: string | undefined;
  sideEffects: readonly string[];
}

/**
 * The rows of an app's committed registry snapshot that carry one of its
 * scopes, and every name the snapshot lists, or `undefined` when the value is
 * not a serialized registry. A capability with no `required_scope` decides no
 * display scope, but its name still proves the snapshot is the app's.
 */
function registryRowsIn(
  app: KernelAppDefinition,
  snapshot: unknown,
): { rows: RegistryCapabilityRow[]; named: Set<string> } | undefined {
  let value = snapshot;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const rows: RegistryCapabilityRow[] = [];
  const named = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) return undefined;
    const name = (raw as Record<string, unknown>)["name"];
    if (typeof name !== "string") return undefined;
    named.add(name);
    const scope = (raw as Record<string, unknown>)["required_scope"];
    if (typeof scope !== "string" || !app.scopes.includes(scope)) continue;
    const effects = (raw as Record<string, unknown>)["side_effects"];
    rows.push({
      name,
      requiredScope: scope,
      sideEffects: Array.isArray(effects) ? effects.filter((effect): effect is string => typeof effect === "string") : [],
    });
  }
  return { rows, named };
}

/**
 * Why an app definition's capability list and its committed registry snapshot
 * disagree (`CAP-14`, `IDN-11` for displays), each a sentence naming the
 * capability. Empty means the two name every listed capability with the same
 * `required_scope` and `side_effects`, so the list `displayReadScopes` reads
 * cannot hide a write capability.
 *
 * A snapshot that is not a serialized registry is one finding: an unreadable
 * snapshot is never an empty pass. So is a snapshot that lists none of the
 * app's scopes or leaves out a listed capability: an empty or foreign snapshot
 * proves nothing about the app's list.
 */
export function registryCapabilityFindings(app: KernelAppDefinition, snapshot: unknown): string[] {
  const parsed = registryRowsIn(app, snapshot);
  if (parsed === undefined) return ["the registry snapshot is not a serialized registry"];
  const { rows, named } = parsed;
  const listed = new Map((app.capabilities ?? []).map((capability) => [capability.name, capability]));
  const findings: string[] = [];
  if (rows.length === 0) findings.push("the registry snapshot names none of the app's scopes");
  for (const capability of app.capabilities ?? []) {
    if (!named.has(capability.name)) {
      findings.push(`the registry snapshot does not name "${capability.name}", which the app lists`);
    }
  }
  for (const row of rows) {
    const capability = listed.get(row.name);
    if (capability === undefined) {
      findings.push(
        `it does not name "${row.name}", which the registry lists with required_scope "${row.requiredScope}" and side_effects ${JSON.stringify(row.sideEffects)}`,
      );
      continue;
    }
    if ((capability.requiredScope ?? undefined) !== row.requiredScope) {
      findings.push(
        `"${row.name}" has required_scope "${capability.requiredScope ?? ""}", and the registry lists "${row.requiredScope}"`,
      );
    }
    const listedEffects = [...(capability.sideEffects ?? [])].sort();
    const registryEffects = [...row.sideEffects].sort();
    if (listedEffects.length !== registryEffects.length || listedEffects.some((effect, index) => effect !== registryEffects[index])) {
      findings.push(
        `"${row.name}" has side_effects ${JSON.stringify(listedEffects)}, and the registry lists ${JSON.stringify(registryEffects)}`,
      );
    }
  }
  return findings;
}

/**
 * The scopes a display may hold on an app (`IDN-11` for displays): a scope is
 * a read scope only when at least one listed capability requires it and every
 * listed capability requiring it declares `read` alone. A capability that
 * declares no `side_effects`, or any effect beside `read`, keeps its scope off
 * every display, and a scope no listed capability requires is never read. No
 * capability means no scope. `checked` is false for an app whose capability
 * list was not checked against its committed registry snapshot: an unchecked
 * list may omit a write capability, so it gives a display nothing.
 */
function readScopeSet(app: KernelAppDefinition, checked: boolean): Set<string> {
  if (!checked) return new Set();
  const required = new Map<string, boolean>();
  for (const capability of app.capabilities ?? []) {
    const scope = capability.requiredScope;
    if (scope === undefined || scope === "") continue;
    const onlyRead =
      capability.sideEffects !== undefined &&
      capability.sideEffects.length > 0 &&
      capability.sideEffects.every((effect) => effect === "read");
    // A scope stays a read scope only while every listed capability carrying
    // it declares read; the first one that does not closes it for good.
    required.set(scope, (required.get(scope) ?? true) && onlyRead);
  }
  return new Set(
    [...required].filter(([, onlyRead]) => onlyRead === true).map(([scope]) => scope),
  );
}

/** Every scope of the app a display could ever hold, sorted. Empty unless its list was checked. */
export function appReadScopes(app: KernelAppDefinition, checked: boolean): string[] {
  return [...readScopeSet(app, checked)].sort();
}

/** The roles a display holds, sorted and deduplicated for the informational claim (`JWT-04`). */
export function displayRoleNames(grants: readonly DisplayRoleGrant[]): string[] {
  return [...new Set(grants.map((grant) => grant.roleName))].sort();
}

/** The read scopes the display's granted roles reach, sorted. Empty unless its list was checked. */
export function displayReadScopes(
  app: KernelAppDefinition,
  grants: readonly DisplayRoleGrant[],
  checked: boolean,
): string[] {
  const readable = readScopeSet(app, checked);
  const granted = new Set(grants.flatMap((grant) => grant.defaultScopes));
  return [...granted].filter((scope) => readable.has(scope)).sort();
}

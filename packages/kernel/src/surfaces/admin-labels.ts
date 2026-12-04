/**
 * The words the admin pages use for what the audit log records by machine
 * name (`DSN-07`): every audit action, app, surface and background job the
 * feed shows reaches the page through these maps, never as its identifier.
 * An action missing here still reads as a sentence about its app; the record
 * itself shows the action's identifier in its diagnostic form.
 *
 * Each action carries two forms: what was done (`opened the calendar`) and
 * the bare verb phrase for a refusal or failure (`open the calendar`). The
 * kernel's own actions are here; an app's actions' words come from its app
 * definition's `actionLabels`, read only for the rows that app recorded, so no
 * app rewords another app's rows, and never for a `kernel.*` action. An app's
 * actions are named for their domain (`CAP-09`), not for the app.
 */

import type { ActionPhrase, KernelAppDefinition } from "../identity/app-definition.js";
import { appNoun } from "../identity/app-definition.js";
import { KERNEL_ADMIN_ROLE, KERNEL_AGENT_SPONSOR_ROLE, KERNEL_APP } from "../identity/scopes.js";
import { kernelIdentity } from "../identity/policy.js";
import { KERNEL_APP_LABEL, KERNEL_ROLE_LABELS } from "../identity/access-labels.js";

/** `[done, to do]`. */
type Phrase = ActionPhrase;

const ACTIONS: Readonly<Record<string, Phrase>> = {
  // The kernel: sign-in, access, clients and principals.
  "kernel.refuse_sign_in": ["signed in", "sign in"],
  "kernel.end_session": ["signed out", "sign out"],
  "kernel.renew_session": ["renewed an app session", "renew an app session"],
  "kernel.revoke_refresh_family": ["ended a session at sign-out", "end a session at sign-out"],
  "kernel.read_user_addresses": ["looked up people's addresses to notify them", "look up people's addresses to notify them"],
  "kernel.read_app_roles": ["read people's roles on an app", "read people's roles on an app"],
  "kernel.grant_first_role": ["was given access at sign-in", "be given access at sign-in"],
  "kernel.grant_role": ["granted a role", "grant a role"],
  "kernel.revoke_role": ["removed a role", "remove a role"],
  "kernel.invite_user": ["invited someone", "invite someone"],
  "kernel.cancel_invite": ["cancelled an invite", "cancel an invite"],
  "kernel.dismiss_access_request": [
    "dismissed a sign-in without granting access",
    "dismiss a sign-in without granting access",
  ],
  "kernel.register_web_client": ["registered a web client", "register a web client"],
  "kernel.create_service_principal": ["created a service account", "create a service account"],
  "kernel.revoke_service_principal": ["revoked a service account", "revoke a service account"],
  "kernel.suspend_service_principal": ["suspended a service account", "suspend a service account"],
  "kernel.resume_service_principal": ["resumed a service account", "resume a service account"],
  "kernel.list_service_principals": ["listed the service accounts", "list the service accounts"],
  "kernel.suspend_agent_clients": ["suspended every agent client", "suspend every agent client"],
  "kernel.reconcile_machine_grant": [
    "applied a service account's committed scopes",
    "apply a service account's committed scopes",
  ],
  "kernel.retire_agent_client": ["retired a client", "retire a client"],
  "kernel.bind_service_app": ["bound a service account to an app", "bind a service account to an app"],
  "kernel.create_audit_entry": ["handed an audit record to the kernel", "hand an audit record to the kernel"],
  "kernel.settle_audit_quarantine": ["settled an app's quarantined audit record", "settle an app's quarantined audit record"],
  "kernel.read_audit_log": ["read the audit log", "read the audit log"],
  "kernel.read_audit_feed": ["read the activity feed", "read the activity feed"],
  "kernel.read_audit_filters": ["listed the audit log's filters", "list the audit log's filters"],
  "kernel.read_background_counts": ["counted today's background work", "count today's background work"],
  "kernel.check_capability_frozen": ["checked the kill switch", "check the kill switch"],
  "kernel.read_freeze_state": ["checked the kill switch for an app", "check the kill switch for an app"],
  "kernel.list_frozen_capabilities": ["looked at the kill switch", "look at the kill switch"],
  "kernel.freeze_capability": ["froze a capability", "freeze a capability"],
  "kernel.unfreeze_capability": ["unfroze a capability", "unfreeze a capability"],
  "kernel.list_signing_keys": ["looked at the signing keys", "look at the signing keys"],
  "kernel.rotate_signing_key": ["rotated the signing key", "rotate the signing key"],
  "kernel.list_model_credentials": ["looked at the model credentials", "look at the model credentials"],
  "kernel.rotate_model_credential": ["rotated a model credential", "rotate a model credential"],
  "kernel.record_model_credential_read": ["read a model credential", "read a model credential"],
  "kernel.prune_audit_period": ["removed an expired month of audit records", "remove an expired month of audit records"],
  "kernel.fetch_client_metadata": ["fetched a client's metadata", "fetch a client's metadata"],
  "kernel.renew_consent": ["renewed a client's approval", "renew a client's approval"],
  "kernel.submit_consent": ["approved a client", "approve a client"],
  "kernel.redeem_invite": ["accepted an invite", "accept an invite"],
  "kernel.automatic_grant": ["received a role automatically", "receive a role automatically"],
  "kernel.set_app_role": ["changed someone's role in an app", "change someone's role in an app"],
  "kernel.remove_all_access": ["removed all of someone's access", "remove all of someone's access"],
  "kernel.end_person_sessions": ["signed someone out everywhere", "sign someone out everywhere"],
  "kernel.list_authorization": ["looked at Authorization", "look at Authorization"],
  "kernel.read_person_authorization": ["looked at a person's access", "look at a person's access"],
  "kernel.search_people_directory": ["looked people up in the directory", "look people up in the directory"],
  // The kernel: spend.
  "kernel.report_budget_spend": ["reported AI spend", "report AI spend"],
  "kernel.read_budget_spend": ["looked at spend", "look at spend"],
  "kernel.reserve_agent_model_spend": ["reserved an agent's AI spend", "reserve an agent's AI spend"],
  "kernel.settle_agent_model_spend": ["settled an agent's AI spend", "settle an agent's AI spend"],
  "kernel.release_agent_model_spend": ["released an agent's AI spend", "release an agent's AI spend"],
  "kernel.set_agent_budget": ["set an agent budget", "set an agent budget"],
  "kernel.read_agent_spend": ["looked at what cloud agents spent", "look at what cloud agents spent"],
  // The kernel: cloud agents.
  "kernel.register_agent_definition": ["registered an agent definition", "register an agent definition"],
  "kernel.create_cloud_agent": ["created a cloud agent", "create a cloud agent"],
  "kernel.activate_cloud_agent": ["activated a cloud agent", "activate a cloud agent"],
  "kernel.pause_cloud_agent": ["paused a cloud agent", "pause a cloud agent"],
  "kernel.pause_all_cloud_agents": ["paused every cloud agent", "pause every cloud agent"],
  "kernel.list_cloud_agents": ["looked at the cloud agents", "look at the cloud agents"],
  "kernel.resume_cloud_agent": ["resumed a cloud agent", "resume a cloud agent"],
  "kernel.retire_cloud_agent": ["retired a cloud agent", "retire a cloud agent"],
  "kernel.nominate_agent_sponsor": ["nominated a cloud agent's sponsor", "nominate a cloud agent's sponsor"],
  "kernel.accept_agent_sponsorship": ["accepted a cloud agent's sponsorship", "accept a cloud agent's sponsorship"],
  "kernel.remove_agent_sponsor": ["recorded a cloud agent's sponsor leaving", "record a cloud agent's sponsor leaving"],
  "kernel.create_agent_request": ["asked a cloud agent to act", "ask a cloud agent to act"],
  "kernel.introspect_agent_envelope": ["read an agent's authority", "read an agent's authority"],
  "kernel.open_mandated_envelope": ["opened an agent's authority under a mandate", "open an agent's authority under a mandate"],
  "kernel.open_mitigation_envelope": ["opened an agent's authority to clean up after an act", "open an agent's authority to clean up after an act"],
  "kernel.open_own_account_envelope": ["opened an agent's authority in its own account", "open an agent's authority in its own account"],
  "kernel.open_worker_envelope": ["opened a worker task's authority", "open a worker task's authority"],
  "kernel.revoke_agent_envelope": ["ended an agent's authority", "end an agent's authority"],
  // Mandates (`IDN-15`).
  "kernel.draft_mandate": ["drafted a mandate for an agent", "draft a mandate for an agent"],
  "kernel.replace_mandate": ["drafted a replacement mandate", "draft a replacement mandate"],
  "kernel.revoke_mandate": ["revoked a mandate", "revoke a mandate"],
  "kernel.sign_mandate": ["signed a mandate", "sign a mandate"],
  "kernel.expire_mandate": ["ended a mandate at its end date", "end a mandate at its end date"],
  "kernel.list_mandates": ["looked at mandates", "look at mandates"],
  "kernel.complete_mandate_review": ["confirmed a mandate still holds", "confirm a mandate still holds"],
  "kernel.mandate_tick": ["ran the mandate reviews and digests", "run the mandate reviews and digests"],
  "kernel.read_spend_policy": ["looked at the spend limits", "look at the spend limits"],
  "kernel.read_spend_policy_snapshot": ["read the spend limits to apply", "read the spend limits to apply"],
  "kernel.record_spend_policy_receipt": ["confirmed it applied the spend limits", "confirm it applied the spend limits"],
  "kernel.set_spend_policy_default": ["changed a platform spend limit", "change a platform spend limit"],
  "kernel.set_spend_policy_override": ["set a person's own spend limit", "set a person's own spend limit"],
  "kernel.clear_spend_policy_override": ["put a person back on the default limit", "put a person back on the default limit"],
  "kernel.erase_spend_policy": ["erased a person's spend limits", "erase a person's spend limits"],
  // The kernel: displays.
  "kernel.list_displays": ["looked at the displays", "look at the displays"],
  "kernel.enroll_display": ["enrolled a display", "enroll a display"],
  "kernel.rename_display": ["renamed a display", "rename a display"],
  "kernel.suspend_display": ["suspended a display", "suspend a display"],
  "kernel.resume_display": ["resumed a display", "resume a display"],
  "kernel.revoke_display": ["revoked a display", "revoke a display"],
  "kernel.grant_display_role": ["granted a display a role", "grant a display a role"],
  "kernel.revoke_display_role": ["removed a display's role", "remove a display's role"],
  // The kernel: the inbox (as-fsy.6).
  "kernel.post_inbox_item": ["sent an item to a person's inbox", "send an item to a person's inbox"],
  "kernel.list_inbox_items": ["looked at their inbox", "look at their inbox"],
  "kernel.confirm_staged_act": ["confirmed an agent's change", "confirm an agent's change"],
  "kernel.refuse_staged_act": ["declined an agent's change", "decline an agent's change"],
  "kernel.lapse_staged_act": ["let an unconfirmed change lapse into a handoff", "let an unconfirmed change lapse into a handoff"],
};


const SURFACES: Readonly<Record<string, string>> = {
  ui: "the web page",
  rest: "the API",
  mcp: "an agent (MCP)",
  job: "a background job",
  cli: "the command line",
};

const RESULTS: Readonly<Record<string, string>> = {
  success: "Succeeded",
  denied: "Refused",
  error: "Failed",
  indeterminate: "Outcome unknown",
};

/** The kernel's roles as the pages name them (`DSN-07`), in the words its notifications use. */
const KERNEL_ROLE_LABEL = KERNEL_ROLE_LABELS[KERNEL_ADMIN_ROLE]!;
const KERNEL_SPONSOR_ROLE_LABEL = KERNEL_ROLE_LABELS[KERNEL_AGENT_SPONSOR_ROLE]!;

/**
 * An action's words: the app definition whose `<name>.` prefixes the action,
 * else the kernel's. A definition's words for any other action, a `kernel.*`
 * one or another app's, are never read, so no app rewords the rows of the
 * kernel or of another app.
 */
function phraseOf(action: string, app: string): Phrase | undefined {
  if (!action.startsWith(`${KERNEL_APP}.`) && app !== KERNEL_APP) {
    const labels = kernelIdentity().apps.find((candidate) => candidate.name === app)?.actionLabels;
    if (labels !== undefined && Object.hasOwn(labels, action)) return labels[action];
  }
  return Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
}

/** A role's words; a role no definition names reads as "a role". */
export function roleLabel(role: string | null): string {
  if (role === null) return "a role";
  if (role === KERNEL_ADMIN_ROLE) return KERNEL_ROLE_LABEL;
  if (role === KERNEL_AGENT_SPONSOR_ROLE) return KERNEL_SPONSOR_ROLE_LABEL;
  for (const app of kernelIdentity().apps) {
    const found = app.roles.find((candidate) => candidate.name === role);
    if (found !== undefined) return found.label;
  }
  return "a role";
}

/** Whether an audit action, as the named app records it, has its own words, the kernel's or that app definition's. */
export function hasActionLabel(action: string, app: string = KERNEL_APP): boolean {
  return phraseOf(action, app) !== undefined;
}

/** An app's title-case name: `Kernel`, or its definition's `label`. */
export function appLabel(app: string): string {
  if (app === KERNEL_APP) return KERNEL_APP_LABEL;
  return kernelIdentity().apps.find((candidate) => candidate.name === app)?.label ?? "Another app";
}

export function surfaceLabel(surface: string): string {
  return SURFACES[surface] ?? "another surface";
}

export function resultLabel(result: string): string {
  return RESULTS[result] ?? "Unknown";
}

/** What was done, as the rest of a sentence that starts with who did it. */
export function actionDone(action: string, app: string): string {
  return phraseOf(action, app)?.[0] ?? `used ${appLabel(app)}`;
}

/** The bare verb phrase, for "was refused when trying to …" and "could not …". */
export function actionToDo(action: string, app: string): string {
  return phraseOf(action, app)?.[1] ?? `use ${appLabel(app)}`;
}

/** A background job's name: what the action does, from the same map. */
export function jobLabel(action: string, app: string): string {
  const phrase = phraseOf(action, app)?.[1];
  if (phrase === undefined) return `Other ${appLabel(app)} work`;
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}`;
}

/** The apps a sentence names (`uses notes`): the one app's noun, or "an app" for none or several. */
export function appsNoun(apps: readonly KernelAppDefinition[] = kernelIdentity().apps): string {
  const [only, ...rest] = apps;
  return only !== undefined && rest.length === 0 ? appNoun(only) : "an app";
}

/** The apps in the spend policy as a title names them (`Notes`): the one app's label, or "an app". */
export function spendAppsLabel(): string {
  const enrolled = kernelIdentity().apps.filter((app) => app.spendPolicy === true);
  const [only, ...rest] = enrolled;
  return only !== undefined && rest.length === 0 ? only.label : "an app";
}

/**
 * What a kernel's identity and protocol read from the system that composes
 * them: its issuer, its environment manifest, its approved agent connectors,
 * the apps it serves (each app's scope group, human-only scopes, ordinary-client
 * ceiling and roles, beside the kernel's own group in `identity/scopes.ts`), and the
 * live identifiers its stored rows already carry.
 *
 * Set once at composition (`configureKernelIdentity`), before any request or
 * job runs. The issuer, manifest and connectors are functions read at each use,
 * so a value the composition reads lazily stays lazy. Until a composition sets
 * it, every read refuses with `KernelConfigError`: the package holds no host's
 * value to fall back to.
 */

import { SIDE_EFFECTS } from "@yourfriendaaron/capability";
import { AutomaticGrantSchema } from "@yourfriendaaron/capability/automatic-grant";
import type { AutomaticGrant } from "@yourfriendaaron/capability/automatic-grant";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import type { KernelAppDefinition, KnownCapability } from "./app-definition.js";
import type { DisplayRoleGrant } from "./scopes.js";
import {
  ALL_KERNEL_SCOPES,
  DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS,
  KERNEL_ADMIN_ROLE,
  KERNEL_AGENT_SPONSOR_ROLE,
  KERNEL_AGENT_SPONSOR_SCOPES,
  KERNEL_APP,
  KERNEL_HUMAN_ONLY_SCOPES,
  KERNEL_MACHINE_FORBIDDEN_SCOPES,
  KERNEL_ORDINARY_CEILING,
  KERNEL_SCOPES,
  appReadScopes,
  displayReadScopes,
  registryCapabilityFindings,
} from "./scopes.js";

/** A configuration the kernel cannot run under. The message names the field, never a value. */
export class KernelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KernelConfigError";
  }
}

/** The prefix every configuration refusal carries. */
export const KERNEL_CONFIG_ERROR = "kernel configuration";

/** An approved agent connector (`IDN-04`): the one client whose grant may carry a host-authority scope. */
export interface ConnectorDefinition {
  name: string;
  /** The app whose grants bound the connector's tokens. */
  resource: string;
  /** The exact audience of that app's resource the connector may target. */
  audience: string;
}

/**
 * One machine principal's committed scope list (`IDN-11`): the grant the
 * deploy's reconcile applies in place to the principal it names, through an
 * audited write carrying the old and new lists. A principal is named by what
 * stays stable across environments, never by its id:
 *
 * - `connector`: the approved agent connector of that name (`connectors`),
 *   whose principal shares its registered client's id;
 * - `app`: every service principal bound to that app (`bind_service_app`).
 *
 * The list is explicit: never derived from the roles or the scope enum, so a
 * new scope reaches no machine until a list names it. Widening an agent
 * client's list is the director's word (`WF-08`).
 */
export type MachineGrantDefinition =
  | { connector: string; app?: never; scopes: readonly string[] }
  | { app: string; connector?: never; scopes: readonly string[] };

/** One role the bootstrap reconciler keeps defined: `<app>.<tier>` (`JWT-11`), with the scopes it carries. */
export interface KernelRoleDefinition {
  app: string;
  name: string;
  scopes: readonly string[];
}

/**
 * The domain-separation labels of the client-secret MAC
 * (`protocol/client-secret-mac.ts`). A stored verifier names the labels it
 * was sealed under, so an adopter whose rows exist passes the labels they carry.
 */
export interface ClientSecretMacLabels {
  mac: string;
  binding: string;
  keyId: string;
}

/** The labels a kernel with no stored verifiers seals under. */
export const DEFAULT_CLIENT_SECRET_MAC_LABELS: Readonly<ClientSecretMacLabels> = Object.freeze({
  mac: "kernel.client-secret-mac.v1",
  binding: "kernel.client-secret-mac.hash-binding.v1",
  keyId: "kernel.client-secret-mac.key-id.v1",
});

export interface KernelIdentityConfig {
  /** The `iss` every minted token carries; no trailing slash. */
  issuer: () => string;
  /** The environment manifest the closed resource list is read from (`JWT-16`). */
  manifest: () => Readonly<EnvironmentManifest>;
  /** The approved agent connectors in this environment; none when omitted. */
  connectors?: () => readonly ConnectorDefinition[];
  /**
   * The apps the kernel serves besides itself, in the order the admin pages
   * list them. The kernel's own scope group, human-only scopes, ceiling and
   * `kernel.admin` role come from the package (`identity/scopes.ts`).
   */
  apps: readonly KernelAppDefinition[];
  /**
   * Each app's committed registry snapshot (`CAP-14`), keyed by the app's
   * `kernel.app.name`, parsed or as JSON text. Where present and the app lists
   * at least one capability, the app definition's `capabilities` and the
   * snapshot must name the same capabilities with the same `required_scope`
   * and `side_effects`; an incomplete list would hide a write capability from
   * a display's read scopes, so configuration refuses it. A snapshot that
   * carries none of the app's scopes is refused too: an empty or foreign
   * snapshot proves nothing. An app with no capability list gives a display no
   * scopes, and so does an app whose list no snapshot checked: an unchecked
   * list could omit a write.
   */
  capabilitySnapshots?: Readonly<Record<string, unknown>>;
  /**
   * Each machine principal's committed scope list (`IDN-11`), applied by the
   * deploy's reconcile (`commands/reconcile`). A principal no entry names keeps
   * the scopes it was created with. None when omitted.
   */
  machineGrants?: readonly MachineGrantDefinition[];
  /**
   * The automatic grants (`AUTHZ-14`, `authz.md` "Automatic grants: the
   * declaration"), each parsed with `AutomaticGrantSchema` and naming a
   * non-administering role one of `apps` defines; anything else refuses the
   * configuration. Absent or empty: every app is grant-only, and a role comes
   * only from an administrator's grant or invite.
   */
  automaticGrants?: readonly unknown[];
  /** Defaults to `DEFAULT_CLIENT_SECRET_MAC_LABELS`. */
  clientSecretMacLabels?: ClientSecretMacLabels;
  /**
   * `GET /authorize` issues the code without the consent page when the
   * subject's stored approval for the client covers every scope the request
   * resolves to. Off by default: the code is issued from the consent
   * submission only.
   */
  skipConsentWhenApproved?: boolean;
  /**
   * The acting grant an app client's token exchange with a person's
   * `subject_token` is bounded by (`JWT-17`). `"consent"`, the default: the
   * person's stored consent for the client, as the `act_sub` leg reads it.
   * `"client-grant"`: the client's own grant, its agent grant or none for an
   * ordinary client; the stored consent is still required.
   */
  subjectTokenExchange?: SubjectTokenExchange;
  /**
   * What an approval records as the person's stored consent for the client.
   * `"accumulate"`, the default: the stored scopes joined with the approved
   * ones, so a later request for fewer keeps the wider approval.
   * `"replace"`: the approved scopes of the app requested stand for that
   * app's, so a covered request for fewer narrows the approval and a later
   * wider request shows the consent page even under
   * `skipConsentWhenApproved`; other apps' approvals are kept.
   */
  consentStorage?: ConsentStorage;
  /**
   * A display access token's lifetime, in seconds (`JWT-05`). Defaults to
   * `DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS` (300); a test may shorten it and no
   * value above the ceiling is accepted.
   */
  displayAccessTokenLifetimeSeconds?: number;
}

export type SubjectTokenExchange = "consent" | "client-grant";
export type ConsentStorage = "accumulate" | "replace";

export interface KernelIdentity {
  issuer: () => string;
  manifest: () => Readonly<EnvironmentManifest>;
  connectors: () => readonly ConnectorDefinition[];
  apps: readonly KernelAppDefinition[];
  /** True for a scope of the kernel's group or of an app's. */
  isScope: (scope: string) => boolean;
  /** True for a scope only a person may hold; never minted to a service (`JWT-17`). */
  isHumanOnlyScope: (scope: string) => boolean;
  /**
   * True for a scope a machine may hold as its own grant (`IDN-11`, `JWT-17`):
   * a service principal, a committed machine grant or a cloud agent's. It is in
   * the vocabulary, not a person's alone, and not one of the administrator's
   * own (`KERNEL_MACHINE_FORBIDDEN_SCOPES`): a machine that could mint a
   * principal, register a client or write a grant could widen itself.
   */
  machineMayHold: (scope: string) => boolean;
  /** An app's capability by its qualified name, `<app>.<name>`, as the composition lists it; `undefined` for any other. */
  capability: (qualified: string) => KnownCapability | undefined;
  /**
   * The read scopes a display holds on `app` through `grants`, or, with no
   * grants, every one it could hold there (`IDN-11` for displays), sorted.
   * Never a human-only scope (`JWT-17`), and none on an app the kernel does
   * not serve or whose capability list no snapshot checked.
   */
  displayScopes: (app: string, grants?: readonly DisplayRoleGrant[]) => string[];
  /**
   * Each ordinary (first-party, non-agent) client's issuance ceiling, keyed on
   * its exact `kernel.app.name`: the kernel's, then each app's that has one. A
   * client not listed is refused at issuance.
   */
  ordinaryClientCeilings: ReadonlyMap<string, readonly string[]>;
  /** The roles the bootstrap reconciler defines: `kernel.admin`, `kernel.agent_sponsor`, then each app's. */
  roles: readonly KernelRoleDefinition[];
  /** Every scope of one app, the kernel included: the scope set a role carries when it names none. */
  scopesForApp: (app: string) => readonly string[];
  /**
   * The apps whose capability list was checked against a committed registry
   * snapshot, by `kernel.app.name`. A display gets a read scope only on an app
   * named here (`IDN-11`); a list that was not checked may hide a write
   * capability, so it grants a display nothing.
   */
  capabilityCheckedApps: ReadonlySet<string>;
  /** The committed machine grants, checked and copied (`IDN-11`). */
  machineGrants: readonly MachineGrantDefinition[];
  /** The automatic grants, parsed and copied (`AUTHZ-14`); empty for a grant-only kernel. */
  automaticGrants: readonly AutomaticGrant[];
  clientSecretMacLabels: Readonly<ClientSecretMacLabels>;
  skipConsentWhenApproved: boolean;
  subjectTokenExchange: SubjectTokenExchange;
  consentStorage: ConsentStorage;
  /** A display access token's lifetime, never above 300 s (`JWT-05`). */
  displayAccessTokenLifetimeSeconds: number;
}

let configured: KernelIdentity | undefined;

function refuse(field: string, why: string): never {
  throw new KernelConfigError(`${KERNEL_CONFIG_ERROR}: the kernel identity's ${field} ${why}`);
}

function oneOf<T extends string>(field: string, value: T, allowed: readonly T[]): T {
  if (!allowed.includes(value)) refuse(field, `must be one of ${allowed.map((item) => `"${item}"`).join(", ")}`);
  return value;
}

function checkLabels(labels: ClientSecretMacLabels): Readonly<ClientSecretMacLabels> {
  const values = [labels.mac, labels.binding, labels.keyId];
  if (values.some((value) => typeof value !== "string" || value === "" || value.includes("\0"))) {
    refuse("clientSecretMacLabels", "must be three non-empty labels with no NUL");
  }
  if (new Set(values).size !== 3) refuse("clientSecretMacLabels", "must be three distinct labels");
  return Object.freeze({ ...labels });
}

function displayAccessTokenLifetime(value: number | undefined): number {
  const seconds = value ?? DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS;
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS) {
    refuse(
      "displayAccessTokenLifetimeSeconds",
      `must be a positive integer no greater than ${String(DISPLAY_ACCESS_TOKEN_LIFETIME_SECONDS)} (JWT-05)`,
    );
  }
  return seconds;
}

/** An app name the configuration accepts: a lower-case slug. The welcome's `/apps/<app>` page takes the same names. */
export const APP_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * The checked apps and their frozen definitions. An app whose non-empty
 * capability list matches its committed snapshot is recorded as checked; every
 * other app is not, so a display gets no scope on it (`IDN-11`).
 */
function checkApps(
  apps: readonly KernelAppDefinition[],
  snapshots: Readonly<Record<string, unknown>> | undefined,
): { apps: readonly KernelAppDefinition[]; capabilityChecked: ReadonlySet<string> } {
  if (!Array.isArray(apps as unknown)) refuse("apps", "is not a list");
  const names = new Set<string>();
  const capabilityChecked = new Set<string>();
  const checked = Object.freeze(
    apps.map((app, index) => {
      const at = `apps[${index}]`;
      if (typeof app.name !== "string" || !APP_NAME_PATTERN.test(app.name)) refuse(`${at}.name`, "must be a lowercase app name");
      if (app.name === KERNEL_APP) refuse(`${at}.name`, "names the kernel, whose group is the package's own");
      if (names.has(app.name)) refuse(`${at}.name`, "repeats an earlier app's name");
      names.add(app.name);
      const prefix = `${app.name}:`;
      if (app.scopes.some((scope) => !scope.startsWith(prefix))) refuse(`${at}.scopes`, "must each carry the app's prefix");
      const scopes = new Set(app.scopes);
      if ((app.humanOnlyScopes ?? []).some((scope) => !scopes.has(scope))) refuse(`${at}.humanOnlyScopes`, "must be the app's own scopes");
      if ((app.ordinaryCeiling ?? []).some((scope) => !scopes.has(scope))) refuse(`${at}.ordinaryCeiling`, "must be the app's own scopes");
      if (app.roles.length === 0 || app.roles.some((role) => !role.name.startsWith(`${app.name}.`))) {
        refuse(`${at}.roles`, "must be one or more roles named <app>.<tier>");
      }
      if (new Set(app.roles.map((role) => role.name)).size !== app.roles.length) {
        refuse(`${at}.roles`, "repeats a role name");
      }
      app.roles.forEach((role, roleIndex) => {
        if (role.description !== undefined && (typeof role.description !== "string" || role.description.trim() === "")) {
          refuse(`${at}.roles[${roleIndex}].description`, "must be a sentence when given");
        }
        if (role.scopes === undefined) return;
        const field = `${at}.roles[${roleIndex}].scopes`;
        if (!Array.isArray(role.scopes as unknown) || role.scopes.length === 0) refuse(field, "must list one scope at least");
        if (role.scopes.some((scope) => !scopes.has(scope))) refuse(field, "must be the app's own scopes");
        if (new Set(role.scopes).size !== role.scopes.length) refuse(field, "repeats a scope");
      });
      for (const [index, capability] of (app.capabilities ?? []).entries()) {
        const capAt = `${at}.capabilities[${index}]`;
        if (capability.requiredScope !== undefined && !scopes.has(capability.requiredScope)) {
          refuse(`${capAt}.requiredScope`, "must be one of the app's own scopes");
        }
        if (capability.sideEffects !== undefined) {
          if (!Array.isArray(capability.sideEffects as unknown) || capability.sideEffects.length === 0) {
            refuse(`${capAt}.sideEffects`, "names no side effect");
          }
          const effects = SIDE_EFFECTS as readonly string[];
          if (capability.sideEffects.some((effect) => !effects.includes(effect))) {
            refuse(`${capAt}.sideEffects`, `must each be one of ${SIDE_EFFECTS.map((effect) => `"${effect}"`).join(", ")}`);
          }
        }
        // as-fsy.6: the kernel checks a confirmer against this role and delivers the outcome to `on_confirm`.
        if (capability.confirmation !== undefined) {
          if (!app.roles.some((role) => role.name === capability.confirmation?.confirmer_role)) {
            refuse(`${capAt}.confirmation.confirmer_role`, "must be one of the app's roles");
          }
          const onConfirm = app.capabilities?.find((other) => other.name === capability.confirmation?.on_confirm);
          if (onConfirm?.rest === undefined) {
            refuse(`${capAt}.confirmation.on_confirm`, "must name one of the app's capabilities with its rest binding");
          }
        }
      }
      if ((app.capabilities?.length ?? 0) > 0 && snapshots?.[app.name] !== undefined) {
        const findings = registryCapabilityFindings(app, snapshots[app.name]);
        if (findings.length > 0) {
          refuse(`${at}.capabilities`, `does not match the app's registry snapshot: ${findings.join("; ")}`);
        }
        capabilityChecked.add(app.name);
      }
      // Every app is managed on the one Authorization page; a definition carries no page of its own.
      if ((app as { access?: unknown }).access !== undefined) {
        refuse(`${at}.access`, "is not an app definition field: every app's roles are managed on the Authorization page");
      }
      return Object.freeze({
        ...app,
        scopes: Object.freeze([...app.scopes]),
        ...(app.humanOnlyScopes === undefined ? {} : { humanOnlyScopes: Object.freeze([...app.humanOnlyScopes]) }),
        ...(app.ordinaryCeiling === undefined ? {} : { ordinaryCeiling: Object.freeze([...app.ordinaryCeiling]) }),
        ...(app.capabilities === undefined
          ? {}
          : {
              capabilities: Object.freeze(
                app.capabilities.map((capability) =>
                  Object.freeze({
                    ...capability,
                    ...(capability.sideEffects === undefined
                      ? {}
                      : { sideEffects: Object.freeze([...capability.sideEffects]) }),
                  }),
                ),
              ),
            }),
        roles: Object.freeze(
          app.roles.map((role) =>
            Object.freeze({
              name: role.name,
              label: role.label,
              ...(role.description === undefined ? {} : { description: role.description }),
              ...(role.scopes === undefined ? {} : { scopes: Object.freeze([...role.scopes]) }),
            }),
          ),
        ),
      });
    }),
  );
  return { apps: checked, capabilityChecked };
}

/** `AUD-06e`'s bound on each of the grant row's two lists: names, and characters joined by single spaces. */
export const MACHINE_GRANT_LIST_MAX_NAMES = 64;
export const MACHINE_GRANT_LIST_MAX_CHARS = 4096;

/**
 * What the kernel adds to every app's service principal grant, whatever list
 * the composition gives it: its spend reaches the kernel's spend record through
 * the drain (`CAP-18d`), and its model credential reader reports each read,
 * with no line in the app. Each is bound to the caller's own app.
 */
export const KERNEL_EVERY_APP_MACHINE_SCOPES: readonly string[] = [KERNEL_SCOPES.SPEND_WRITE, KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT];
/** What the kernel adds to the grant of an app the spend policy enrolls (`spendPolicy`): reading that policy and confirming the revision it stores. */
export const KERNEL_SPEND_POLICY_MACHINE_SCOPES: readonly string[] = [KERNEL_SCOPES.SPEND_POLICY_READ, KERNEL_SCOPES.SPEND_POLICY_RECEIPT];

/**
 * An app's committed machine scopes: the composition's list, then what the
 * kernel adds, once each. `configureKernelIdentity` applies it to every `app`
 * grant, and the cold start to the service scopes it is handed, so the first
 * principal holds what the reconcile keeps.
 */
export function foldedMachineScopes(listed: readonly string[], enrolled: boolean): string[] {
  return [...new Set([...listed, ...KERNEL_EVERY_APP_MACHINE_SCOPES, ...(enrolled ? KERNEL_SPEND_POLICY_MACHINE_SCOPES : [])])];
}

/**
 * Each entry names one target, once, with a non-empty list of distinct
 * vocabulary scopes, none a person's alone (`IDN-11`, `JWT-17`). An `app`
 * entry names an app the composition defines, lists the spend policy's scopes
 * only when the policy enrolls it, and is committed with what the kernel adds
 * (`foldedMachineScopes`), the bound applying to the whole; a `connector` entry is checked
 * against the connectors when the reconcile reads them, since they are read
 * lazily.
 */
function checkMachineGrants(
  grants: readonly MachineGrantDefinition[],
  apps: readonly KernelAppDefinition[],
  machineMayHold: (scope: string) => boolean,
): readonly MachineGrantDefinition[] {
  if (!Array.isArray(grants as unknown)) refuse("machineGrants", "is not a list");
  const targets = new Set<string>();
  return Object.freeze(
    grants.map((grant, index) => {
      const at = `machineGrants[${index}]`;
      const connector = typeof grant.connector === "string" ? grant.connector : undefined;
      const app = typeof grant.app === "string" ? grant.app : undefined;
      if ((connector === undefined) === (app === undefined)) refuse(at, "must name exactly one of connector or app");
      if (connector === "" || app === "") refuse(at, "names an empty target");
      const defined = app === undefined ? undefined : apps.find((candidate) => candidate.name === app);
      if (app !== undefined && defined === undefined) refuse(`${at}.app`, "must be one of the apps");
      const target = connector === undefined ? `app:${app ?? ""}` : `connector:${connector}`;
      if (targets.has(target)) refuse(at, "repeats an earlier entry's target");
      targets.add(target);
      if (!Array.isArray(grant.scopes as unknown) || grant.scopes.length === 0) refuse(`${at}.scopes`, "must list one scope at least");
      if (new Set(grant.scopes).size !== grant.scopes.length) refuse(`${at}.scopes`, "repeats a scope");
      const enrolled = defined?.spendPolicy === true;
      if (defined !== undefined && !enrolled) {
        const policy = grant.scopes.find((scope) => KERNEL_SPEND_POLICY_MACHINE_SCOPES.includes(scope));
        if (policy !== undefined) refuse(`${at}.scopes`, `lists "${policy}", but the spend policy does not enroll ${defined.name} (spendPolicy); an enrolled app's grant holds it without listing it`);
      }
      const committed = defined === undefined ? [...grant.scopes] : foldedMachineScopes(grant.scopes, enrolled);
      const whole = defined === undefined ? "" : ` once the kernel adds what every app's grant holds (foldedMachineScopes: ${[...KERNEL_EVERY_APP_MACHINE_SCOPES, ...(enrolled ? KERNEL_SPEND_POLICY_MACHINE_SCOPES : [])].join(", ")})`;
      // The bound a principal's list takes at creation and in the reconcile's audit row (`AUD-06e`), on the list the kernel commits.
      if (committed.length > MACHINE_GRANT_LIST_MAX_NAMES) refuse(`${at}.scopes`, `must come to ${MACHINE_GRANT_LIST_MAX_NAMES} scopes at most${whole}; it comes to ${String(committed.length)}`);
      if (committed.join(" ").length > MACHINE_GRANT_LIST_MAX_CHARS) {
        refuse(`${at}.scopes`, `is over ${MACHINE_GRANT_LIST_MAX_CHARS} characters joined${whole} (AUD-06e)`);
      }
      if (committed.some((scope) => !machineMayHold(scope))) {
        refuse(`${at}.scopes`, "must each be a scope of the vocabulary a machine may hold: not human-only, not kernel admin-only");
      }
      const scopes = Object.freeze(committed);
      return Object.freeze(connector === undefined ? { app: app ?? "", scopes } : { connector, scopes });
    }),
  );
}

/**
 * The automatic grants as `AutomaticGrantSchema` parses them, each naming one
 * of its app's roles, once per app and role (`AUTHZ-14`). The schema refuses
 * an administering role and anything on the kernel; a role the app does not
 * define is refused here. The reconcile runs it again before it writes.
 */
export function checkAutomaticGrants(grants: readonly unknown[], apps: readonly KernelAppDefinition[]): readonly AutomaticGrant[] {
  if (!Array.isArray(grants as unknown)) refuse("automaticGrants", "is not a list");
  const seen = new Set<string>();
  return Object.freeze(
    grants.map((grant, index) => {
      const at = `automaticGrants[${index}]`;
      const parsed = AutomaticGrantSchema.safeParse(grant);
      if (!parsed.success) {
        refuse(at, `is not an automatic grant: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "entry"}: ${issue.message}`).join("; ")}`);
      }
      const { data } = parsed;
      const app = apps.find((defined) => defined.name === data.app);
      if (app === undefined) refuse(`${at}.app`, "must be one of the apps");
      if (!app.roles.some((role) => role.name === data.role)) refuse(`${at}.role`, "must be one of its app's roles");
      const key = `${data.app}\u0000${data.role}`;
      if (seen.has(key)) refuse(at, "repeats an earlier entry's app and role");
      seen.add(key);
      return Object.freeze({ ...data, email_domains: Object.freeze([...data.email_domains]) as string[] });
    }),
  );
}

/**
 * Set the configuration every identity and protocol module reads. A later
 * call replaces it whole. The apps are copied, so a caller's list cannot widen
 * a ceiling afterwards.
 */
export function configureKernelIdentity(config: KernelIdentityConfig): void {
  if (typeof config.issuer !== "function") refuse("issuer", "is not set");
  if (typeof config.manifest !== "function") refuse("manifest", "is not set");
  const { apps, capabilityChecked } = checkApps(config.apps, config.capabilitySnapshots);
  const groups = new Map<string, readonly string[]>([[KERNEL_APP, ALL_KERNEL_SCOPES], ...apps.map((app) => [app.name, app.scopes] as const)]);
  const all = new Set([...groups.values()].flat());
  const humanOnly = new Set<string>([...KERNEL_HUMAN_ONLY_SCOPES, ...apps.flatMap((app) => app.humanOnlyScopes ?? [])]);
  const ceilings = new Map<string, readonly string[]>([
    [KERNEL_APP, KERNEL_ORDINARY_CEILING],
    ...apps.flatMap((app) => (app.ordinaryCeiling === undefined ? [] : [[app.name, app.ordinaryCeiling] as const])),
  ]);
  const machineMayHold = (scope: string): boolean =>
    all.has(scope) && !humanOnly.has(scope) && !KERNEL_MACHINE_FORBIDDEN_SCOPES.some((forbidden) => forbidden === scope);
  const machineGrants = checkMachineGrants(config.machineGrants ?? [], apps, machineMayHold);
  const automaticGrants = checkAutomaticGrants(config.automaticGrants ?? [], apps);
  const capabilities = new Map<string, KnownCapability>(
    apps.flatMap((app) => (app.capabilities ?? []).map((capability) => [`${app.name}.${capability.name}`, capability] as const)),
  );
  const displayScopes = (app: string, grants?: readonly DisplayRoleGrant[]): string[] => {
    const definition = apps.find((candidate) => candidate.name === app);
    if (definition === undefined) return [];
    const checked = capabilityChecked.has(app);
    const scopes = grants === undefined ? appReadScopes(definition, checked) : displayReadScopes(definition, grants, checked);
    // A display is a service: a scope only a person may hold is never in its token (`JWT-17`).
    return scopes.filter((scope) => !humanOnly.has(scope));
  };
  configured = {
    issuer: config.issuer,
    manifest: config.manifest,
    connectors: config.connectors ?? (() => []),
    apps,
    capabilityCheckedApps: capabilityChecked,
    machineGrants,
    automaticGrants,
    isScope: (scope) => all.has(scope),
    isHumanOnlyScope: (scope) => humanOnly.has(scope),
    machineMayHold,
    capability: (qualified) => capabilities.get(qualified),
    displayScopes,
    ordinaryClientCeilings: ceilings,
    roles: Object.freeze([
      Object.freeze({ app: KERNEL_APP, name: KERNEL_ADMIN_ROLE, scopes: ALL_KERNEL_SCOPES }),
      Object.freeze({ app: KERNEL_APP, name: KERNEL_AGENT_SPONSOR_ROLE, scopes: KERNEL_AGENT_SPONSOR_SCOPES }),
      ...apps.flatMap((app) =>
        app.roles.map((role) => Object.freeze({ app: app.name, name: role.name, scopes: role.scopes ?? app.scopes })),
      ),
    ]),
    scopesForApp: (app) => groups.get(app) ?? [],
    clientSecretMacLabels: checkLabels(config.clientSecretMacLabels ?? DEFAULT_CLIENT_SECRET_MAC_LABELS),
    skipConsentWhenApproved: config.skipConsentWhenApproved ?? false,
    subjectTokenExchange: oneOf("subjectTokenExchange", config.subjectTokenExchange ?? "consent", ["consent", "client-grant"]),
    consentStorage: oneOf("consentStorage", config.consentStorage ?? "accumulate", ["accumulate", "replace"]),
    displayAccessTokenLifetimeSeconds: displayAccessTokenLifetime(config.displayAccessTokenLifetimeSeconds),
  };
}

/** The configuration in force; refuses when no composition has set one. */
export function kernelIdentity(): KernelIdentity {
  if (configured === undefined) refuse("configuration", "is not set (configureKernelIdentity)");
  return configured;
}

/** Clears the configuration, so a test can prove a read refuses without one. */
export function resetKernelIdentity(): void {
  configured = undefined;
}

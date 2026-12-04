/**
 * The kernel's per-app configuration built from the app declarations
 * (`ARCH-26`), so a kernel composition passes the discovered list
 * (`discoverApps` of `@yourfriendaaron/capability/app-declarations`, over
 * the `apps/*\/app.json` files deployed beside the kernel) and names no app.
 * Each app still supplies what only it knows (scopes, roles, ceiling,
 * capabilities, its service principal's and its agent connector's lists) from files under its own
 * directory, deployed with the kernel too; the kernel takes the name, label,
 * origin and whether it deploys from the declaration.
 *
 * - `declaredIn`: whether an app belongs in an environment, the one rule
 *   every production consumer (manifest, migrate, infrastructure, deploy)
 *   filters by.
 * - `declaredKernelApps`: `configureKernelIdentity`'s `apps`,
 *   `machineGrants` and `connectors`, so the reconcile defines every declared
 *   app's roles, its service principal's grant and its approved agent
 *   connector's grant. The parts come from a file in the app's
 *   own directory, so they are validated and bounded here: an app's parts
 *   reach only its own scopes, actions and the kernel scopes the composition
 *   allows a service principal.
 * - `declaredManifestEntries`: each app's base URL, resource, web client with
 *   its redirect URI, and hostname for the environment manifest, with its
 *   agent surface's resource and its agent connector's client.
 * - `declaredColdStart`: the cold start's input for the one app an operator
 *   names, refused unless it is declared for the environment, so registering
 *   its web client and creating and binding its service principal takes the
 *   name at run time; the principal's scopes are the grant
 *   `declaredKernelApps` bounded.
 */

import { z } from "zod";
import type { EnvironmentManifestApp, EnvironmentManifestClient } from "@yourfriendaaron/capability";
import { connectorNameOf } from "@yourfriendaaron/capability/app-declarations";
import type { ColdStartInput } from "./composition.js";
import type { KernelAppDefinition } from "./identity/app-definition.js";
import { KernelConfigError, MACHINE_GRANT_LIST_MAX_CHARS, MACHINE_GRANT_LIST_MAX_NAMES } from "./identity/policy.js";
import type { ConnectorDefinition, MachineGrantDefinition } from "./identity/policy.js";
import { resourceByName } from "./identity/resources.js";
import { KERNEL_APP, KERNEL_SCOPES } from "./identity/scopes.js";

export { connectorNameOf };

/** The fields of an app declaration the kernel reads; `discoverApps` returns them. */
export interface KernelDeclaredApp {
  readonly name: string;
  readonly kind: "kernel" | "app";
  readonly label: string;
  readonly local: { readonly port: number };
  readonly production: { readonly origin: string; readonly deploy: boolean };
  /** The app's agent surface: its path, and its approved agent connector's manifest redirect URIs per environment when it has one. */
  readonly agent?: {
    readonly path: string;
    readonly connector?: { readonly redirectUris: { readonly local: readonly string[]; readonly production: readonly string[] } };
  };
}


/** Which environment the composition is for: in `production`, an app declared `production.deploy: false` is left out. */
export type DeclaredEnvironment = "local" | "production";

/**
 * What an app supplies the kernel beyond its declaration: its
 * `KernelAppDefinition` without `name`, a `label` only to override the
 * declaration's, `machineScopes`, its service principal's committed list
 * (`IDN-11`), when it has one, and `connectorScopes`, its approved agent
 * connector's committed list, when its declaration names a connector.
 * Widening `connectorScopes` is the director's word (`WF-08`).
 */
export type KernelAppParts = Omit<KernelAppDefinition, "name" | "label"> & {
  readonly label?: string;
  readonly machineScopes?: readonly string[];
  readonly connectorScopes?: readonly string[];
};

/**
 * Whether `app` belongs in `environment`: every declared app locally, and in
 * production only an app declared `production.deploy: true`, so a declaration
 * that reaches here without the field stays out. Every
 * production consumer filters by this one rule, so an app not yet approved
 * for production reaches none of it: no manifest entry, no migration on the
 * production database, no infrastructure, no deploy.
 */
export function declaredIn(app: Pick<KernelDeclaredApp, "production">, environment: DeclaredEnvironment): boolean {
  return environment === "local" || app.production.deploy === true;
}

const included = declaredIn;

/**
 * The kernel scopes a service principal's committed list may hold when the
 * composition names none: writing its audit rows and settling the ones the
 * kernel can never accept, reporting its spend (`CAP-18`), and, for an app
 * the spend policy enrolls, reading that policy and confirming it.
 */
export const DEFAULT_KERNEL_MACHINE_SCOPES: readonly string[] = [
  KERNEL_SCOPES.AUDIT_WRITE,
  KERNEL_SCOPES.AUDIT_SETTLE,
  KERNEL_SCOPES.SPEND_WRITE,
  KERNEL_SCOPES.SPEND_POLICY_READ,
  KERNEL_SCOPES.SPEND_POLICY_RECEIPT,
];

/**
 * What the kernel adds to every app's service principal grant, whatever its
 * parts list: its spend reaches the kernel's spend record through the drain
 * (`CAP-18d`), and its model credential reader reports each read, with no
 * line in the app. Each is bound to the caller's own app. An app the
 * composition enrolls in the spend policy also reads that policy and
 * confirms the revision it stores.
 */
const EVERY_APP_SCOPES: readonly string[] = [KERNEL_SCOPES.SPEND_WRITE, KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT];
const SPEND_POLICY_SCOPES: readonly string[] = [KERNEL_SCOPES.SPEND_POLICY_READ, KERNEL_SCOPES.SPEND_POLICY_RECEIPT];

/** An app's committed machine scopes: its parts' list, then what the kernel folds in, once each. */
function committedMachineScopes(listed: readonly string[], enrolled: boolean): string[] {
  return [...new Set([...listed, ...EVERY_APP_SCOPES, ...(enrolled ? SPEND_POLICY_SCOPES : [])])];
}

const phrase = z.tuple([z.string().min(1), z.string().min(1)]);

/** An app's kernel parts as read from its directory; the definition's fields and nothing else. */
const KernelAppPartsSchema = z.strictObject({
  label: z.string().min(1).exactOptional(),
  noun: z.string().min(1).exactOptional(),
  scopes: z.array(z.string().min(1)),
  humanOnlyScopes: z.array(z.string().min(1)).exactOptional(),
  ordinaryCeiling: z.array(z.string().min(1)).exactOptional(),
  roles: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        label: z.string().min(1),
        description: z.string().min(1).exactOptional(),
        scopes: z.array(z.string().min(1)).exactOptional(),
      }),
    )
    .min(1),
  capabilities: z
    .array(
      z.looseObject({
        name: z.string().min(1),
        title: z.string().min(1),
        action: z.string().min(1),
        requiredScope: z.string().min(1).exactOptional(),
      }),
    )
    .exactOptional(),
  actionLabels: z.record(z.string(), phrase).exactOptional(),
  spendPolicy: z.boolean().exactOptional(),
  machineScopes: z.array(z.string().min(1)).min(1).exactOptional(),
  connectorScopes: z.array(z.string().min(1)).exactOptional(),
});

function refuse(message: string): never {
  throw new KernelConfigError(`app declarations: ${message}`);
}

/**
 * `configureKernelIdentity`'s `apps`, `machineGrants` and `connectors` from
 * the declarations: one definition per `app` declaration in the given order,
 * named and labelled by it, its parts from `partsOf`; one `{ app, scopes }`
 * grant per app whose parts list `machineScopes`, with `kernel:spend.write`
 * and `kernel:model_credential.report` folded in, and the spend policy's read
 * and receipt for an app whose parts set `spendPolicy` (`CAP-18d`); one
 * approved connector per
 * app whose declaration names one, `connectorNameOf(app)` targeting its agent
 * surface (`agent.path` under its primary resource in the configured
 * manifest, read at each use), and one `{ connector, scopes }` grant per such
 * app whose parts list `connectorScopes`.
 *
 * SECURITY: an `app` declaration named `kernel` (`KERNEL_APP`) and a
 * `kernel` declaration named anything else are refused, since the kernel's
 * identifier is the core's own: an app under that name would hold the
 * kernel's scope group. The parts are an app's own file, so each is
 * validated, not cast, and refused with `KernelConfigError` when it carries a `name` (the
 * declaration is the one source of the identifier), a field the definition
 * does not have, a `kernel.*` `actionLabels` key (an app may not reword the
 * kernel's audit rows; the admin pages read an app's labels only for the rows
 * it recorded, so it cannot reword another app's either), or a
 * machine scope that is neither the app's own (`<app>:`) nor one of
 * `kernelMachineScopes` (`DEFAULT_KERNEL_MACHINE_SCOPES` when absent), so an
 * edit under one app's directory cannot grant its service principal another
 * app's scopes or the kernel's. `connectorScopes` is refused unless the
 * declaration names a connector and every scope is the app's own, so a
 * connector reaches only its own app.
 */
export function declaredKernelApps<A extends KernelDeclaredApp>(
  apps: readonly A[],
  partsOf: (app: A) => KernelAppParts,
  options: { environment: DeclaredEnvironment; kernelMachineScopes?: readonly string[] },
): { apps: KernelAppDefinition[]; machineGrants: MachineGrantDefinition[]; connectors: () => readonly ConnectorDefinition[] } {
  const definitions: KernelAppDefinition[] = [];
  const machineGrants: MachineGrantDefinition[] = [];
  const connected: { name: string; app: string; path: string }[] = [];
  const kernelMachineScopes = new Set(options.kernelMachineScopes ?? DEFAULT_KERNEL_MACHINE_SCOPES);
  for (const app of apps) {
    if (app.kind === "kernel" && app.name !== KERNEL_APP) refuse(`the kernel's declaration is named "${app.name}"; the kernel's identifier is "${KERNEL_APP}"`);
    if (app.kind === "app" && app.name === KERNEL_APP) refuse(`an app is named "${KERNEL_APP}", the kernel's own identifier`);
    if (app.kind !== "app" || !included(app, options.environment)) continue;
    const given: unknown = partsOf(app);
    if (typeof given === "object" && given !== null && Object.hasOwn(given, "name")) {
      refuse(`the kernel parts of ${app.name} carry a name; the declaration is the app's name`);
    }
    const checked = KernelAppPartsSchema.safeParse(given);
    if (!checked.success) {
      refuse(`the kernel parts of ${app.name} are invalid: ${checked.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
    }
    const parts: KernelAppParts = checked.data;
    for (const action of Object.keys(parts.actionLabels ?? {})) {
      if (action.startsWith(`${KERNEL_APP}.`)) refuse(`the kernel parts of ${app.name} word the action "${action}"; an app words only the actions it records, never the kernel's`);
    }
    for (const scope of parts.machineScopes ?? []) {
      if (parts.spendPolicy !== true && SPEND_POLICY_SCOPES.includes(scope)) {
        refuse(`the kernel parts of ${app.name} give its service principal "${scope}", but the spend policy does not enroll it (spendPolicy); an enrolled app's grant holds it without listing it`);
      }
      if (!scope.startsWith(`${app.name}:`) && !kernelMachineScopes.has(scope)) {
        refuse(`the kernel parts of ${app.name} give its service principal "${scope}", which is neither its own scope nor a kernel scope the composition allows (${[...kernelMachineScopes].join(", ")})`);
      }
    }
    if (parts.connectorScopes !== undefined && app.agent?.connector === undefined) {
      refuse(`the kernel parts of ${app.name} list connectorScopes, but its declaration names no agent connector (agent.connector)`);
    }
    for (const scope of parts.connectorScopes ?? []) {
      if (!scope.startsWith(`${app.name}:`)) refuse(`the kernel parts of ${app.name} give its agent connector "${scope}", which is not its own scope`);
    }
    const { machineScopes, connectorScopes, label, ...rest } = parts;
    definitions.push({ ...rest, name: app.name, label: label ?? app.label });
    if (machineScopes !== undefined) {
      const committed = committedMachineScopes(machineScopes, parts.spendPolicy === true);
      // `AUD-06e` bounds the committed list, the kernel's additions included: say so, naming the app's own list.
      if (committed.length > MACHINE_GRANT_LIST_MAX_NAMES || committed.join(" ").length > MACHINE_GRANT_LIST_MAX_CHARS) {
        refuse(
          `the kernel parts of ${app.name} list ${String(machineScopes.length)} machineScopes; with the ${String(committed.length - new Set(machineScopes).size)} the kernel adds to every app's grant (${[...EVERY_APP_SCOPES, ...(parts.spendPolicy === true ? SPEND_POLICY_SCOPES : [])].join(", ")}) the grant passes ${String(MACHINE_GRANT_LIST_MAX_NAMES)} scopes or ${String(MACHINE_GRANT_LIST_MAX_CHARS)} characters joined (AUD-06e)`,
        );
      }
      machineGrants.push({ app: app.name, scopes: committed });
    }
    if (app.agent?.connector !== undefined) {
      connected.push({ name: connectorNameOf(app), app: app.name, path: app.agent.path });
      if (connectorScopes !== undefined) machineGrants.push({ connector: connectorNameOf(app), scopes: [...connectorScopes] });
    }
  }
  const connectors = (): readonly ConnectorDefinition[] =>
    connected.map((connector) => {
      const primary = resourceByName(connector.app);
      if (primary === undefined) refuse(`the environment manifest lists no resource for ${connector.app}, whose agent connector targets it`);
      return { name: connector.name, resource: connector.app, audience: `${primary.audience}${connector.path}` };
    });
  return { apps: definitions, machineGrants, connectors };
}

/** The environment manifest's entries for the declared apps. */
export interface DeclaredManifestEntries {
  /** Every declared app's name and base URL, the kernel's included. */
  apps: EnvironmentManifestApp[];
  /** Each base URL, and each agent surface under its base URL: the resources the kernel mints `aud` for (`JWT-16`). */
  resources: string[];
  /**
   * Each `app`'s web client (id its name, kind `app`, its one callback), and
   * its agent connector's (id `connectorNameOf(app)`, kind `agent`) where the
   * declaration lists the environment's redirect URIs.
   */
  clients: EnvironmentManifestClient[];
  /** Each base URL's host, once: several apps on one loopback host name it once. */
  hostnames: string[];
}

/**
 * Each declared app's manifest entries: its base URL is its production origin
 * in `production` (an app declared `production.deploy: false` left out), and
 * `localOrigin(app)` locally, where the stable local hostname is machine-local
 * input and the port the declaration's `local.port`. `callbackPath` is the
 * path every app's sign-in callback serves at.
 */
export function declaredManifestEntries<A extends KernelDeclaredApp>(
  apps: readonly A[],
  options: { environment: DeclaredEnvironment; callbackPath: string; localOrigin?: (app: A) => string },
): DeclaredManifestEntries {
  if (!options.callbackPath.startsWith("/")) refuse(`callbackPath "${options.callbackPath}" does not start with /`);
  const out: DeclaredManifestEntries = { apps: [], resources: [], clients: [], hostnames: [] };
  for (const app of apps) {
    if (!included(app, options.environment)) continue;
    let origin: string;
    if (options.environment === "production") origin = app.production.origin;
    else if (options.localOrigin === undefined) refuse("a local manifest needs localOrigin, since the local hostname is machine-local input");
    else origin = options.localOrigin(app);
    out.apps.push({ name: app.name, base_url: origin });
    out.resources.push(origin);
    const hostname = new URL(origin).hostname;
    if (!out.hostnames.includes(hostname)) out.hostnames.push(hostname);
    if (app.kind !== "app") continue;
    out.clients.push({ id: app.name, kind: "app", redirect_uris: [`${origin}${options.callbackPath}`] });
    if (app.agent === undefined) continue;
    out.resources.push(`${origin}${app.agent.path}`);
    const redirectUris = app.agent.connector?.redirectUris[options.environment] ?? [];
    if (redirectUris.length > 0) out.clients.push({ id: connectorNameOf(app), kind: "agent", redirect_uris: [...redirectUris] });
  }
  return out;
}

/**
 * The cold start's input for the app an operator names at run time (a
 * command-line argument, say): refused unless it is an `app` declaration in
 * `environment` (`declaredIn`) with a machine grant in `kernel`, the
 * `declaredKernelApps` result for that environment, so the composition names
 * no app and the service principal holds exactly the bounded grant. Its
 * redirect URIs and output directory come from the given functions, each
 * handed the declaration.
 */
export function declaredColdStart<A extends KernelDeclaredApp>(
  apps: readonly A[],
  named: string | undefined,
  options: {
    kernel: { readonly machineGrants: readonly MachineGrantDefinition[] };
    environment: DeclaredEnvironment;
    redirectUris: (app: A) => readonly string[];
    outputDir: (app: A) => string;
  },
): ColdStartInput {
  const declared = apps.filter((app) => app.kind === "app" && included(app, options.environment));
  const app = declared.find((candidate) => candidate.name === named);
  if (app === undefined) {
    refuse(`the cold start names ${named === undefined ? "no app" : `"${named}"`}; name one of the apps declared for ${options.environment}: ${declared.map((candidate) => candidate.name).join(", ") || "(none)"}`);
  }
  const grant = options.kernel.machineGrants.find((candidate) => candidate.app === app.name);
  if (grant === undefined || grant.scopes.length === 0) {
    refuse(`the cold start names "${app.name}", whose kernel parts list no machineScopes for its service principal`);
  }
  const scopes = Object.freeze([...grant.scopes]);
  return {
    app: app.name,
    redirectUris: () => options.redirectUris(app),
    serviceScopes: () => scopes,
    outputDir: () => options.outputDir(app),
  };
}

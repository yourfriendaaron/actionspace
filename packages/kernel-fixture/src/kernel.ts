/**
 * The fixture adopter's kernel: `@yourfriendaaron/kernel` composed from
 * configuration alone, as a client system's own kernel composes it. People
 * sign in with Google Workspace (`adapters/google/verify`), the database takes
 * a static password (`adapters/static-credential/credential`), and the kernel
 * serves one app of its own, `notes`, whose service principal's grant is a
 * committed list every reconcile applies in place (`machineGrants`, `IDN-11`). Nothing here names a host or a tenant:
 * every value is a field of `FixtureKernelSettings`.
 *
 * The composition is this module's one export that writes process state: it
 * sets the identity, surfaces and composition configuration the package reads,
 * in that order, then the deploy runs `migrate`, `reconcile` and `main`.
 *
 * SECURITY: the secrets and the database URLs are read only through the
 * accessors handed to the package (`SEC-04`), never logged (`SEC-05`). With
 * no Google settings the kernel has no identity provider and does not serve
 * (`IDN-10`).
 */

import { canonicalize, loadEnvironmentManifest, Registry, sha256Hex } from "@yourfriendaaron/capability";
import type { EnvironmentManifest, Logger } from "@yourfriendaaron/capability";
import {
  createGoogleVerifier,
  GOOGLE_AUTHORIZE_ENDPOINT,
  GOOGLE_SIGN_IN_SCOPES,
  GOOGLE_TOKEN_ENDPOINT,
} from "@yourfriendaaron/kernel/adapters/google/verify";
import type { ProviderTokenVerifier } from "@yourfriendaaron/kernel/adapters/google/verify";
import { createStaticCredential } from "@yourfriendaaron/kernel/adapters/static-credential/credential";
import { declareKernelCapabilities } from "@yourfriendaaron/kernel/capabilities/declare";
import type { KernelDatabaseRoles } from "@yourfriendaaron/kernel/commands/role-split";
import { configureKernelComposition } from "@yourfriendaaron/kernel/composition";
import type { KernelCapabilityStores } from "@yourfriendaaron/kernel/composition";
import type { KernelAppDefinition } from "@yourfriendaaron/kernel/identity/app-definition";
import { LAB_APP, LAB_SERVICE_SCOPES } from "./capabilities/lab/app.js";
import { configureKernelIdentity, KERNEL_CONFIG_ERROR, KernelConfigError } from "@yourfriendaaron/kernel/identity/policy";
import { KERNEL_SCOPES } from "@yourfriendaaron/kernel/identity/scopes";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { createClientSecretMac } from "@yourfriendaaron/kernel/protocol/client-secret-mac";
import { configureKernelSurfaces } from "@yourfriendaaron/kernel/surfaces/config";
import type { PeopleDirectory } from "@yourfriendaaron/kernel/domain/people-directory";
import type { KernelListener } from "@yourfriendaaron/kernel/composition";
import type { KernelPageAssets } from "@yourfriendaaron/kernel/surfaces/config";
import type { ProviderConfig } from "@yourfriendaaron/kernel/surfaces/protocol-surface";

/**
 * The notes app's committed registry snapshot (`CAP-14`), as
 * `Registry.serialize()` emits it. The kernel checks the app definition's
 * capability list against it, so a display on notes reads only `notes:read`.
 */
const NOTES_CAPABILITY_SNAPSHOT = [
  { name: "list_notes", required_scope: "notes:read", side_effects: ["read"] },
  { name: "write_note", required_scope: "notes:write", side_effects: ["write"] },
];

/** The fixture's one app: not the kernel and not any host's, with a first-party web client. */
export const NOTES_APP: KernelAppDefinition = {
  name: "notes",
  label: "Notes",
  scopes: ["notes:read", "notes:write", "notes:owner"],
  humanOnlyScopes: ["notes:owner"],
  ordinaryCeiling: ["notes:read", "notes:write"],
  roles: [{ name: "notes.user", label: "notes access" }],
  capabilities: [
    { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] },
    { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write", sideEffects: ["write"] },
  ],
  // Enrolled, so its service principal may be bound to it and its policy receipts recorded.
  spendPolicy: true,
};

/** The fixture's adopting app: invoices over the PostgreSQL app's billing schema. */
export const INVOICES_APP: KernelAppDefinition = {
  name: "invoices",
  label: "Invoices",
  scopes: ["invoices:read", "invoices:write", "invoices:audit", "invoices:agent_tasks.read"],
  ordinaryCeiling: ["invoices:read", "invoices:write", "invoices:audit", "invoices:agent_tasks.read"],
  roles: [{ name: "invoices.user", label: "invoices access" }],
  capabilities: [
    // An agent task's live view (as-cxl.5): its requester, and its agent's sponsor and maintainer, read it.
    { name: "read_agent_task", title: "Watch an agent task", action: "invoices.read_agent_task", requiredScope: "invoices:agent_tasks.read", sideEffects: ["read"] },
    { name: "list_invoices", title: "List invoices", action: "billing.list_invoices", requiredScope: "invoices:read", sideEffects: ["read"] },
    { name: "list_invoice_audit", title: "List invoice audit marks", action: "billing.list_invoice_audit", requiredScope: "invoices:audit", sideEffects: ["read"] },
    { name: "create_invoice", title: "Create an invoice", action: "billing.create_invoice", requiredScope: "invoices:write", sideEffects: ["write"] },
    { name: "record_invoice_audit", title: "Record an invoice audit mark", action: "billing.record_invoice_audit", requiredScope: "invoices:write", sideEffects: ["write"] },
  ],
  spendPolicy: true,
};

/** The invoices app's committed registry snapshot (`CAP-14`), as `Registry.serialize()` emits it. */
export const INVOICES_CAPABILITY_SNAPSHOT = [
  { name: "read_agent_task", required_scope: "invoices:agent_tasks.read", side_effects: ["read"] },
  { name: "list_invoices", required_scope: "invoices:read", side_effects: ["read"] },
  { name: "list_invoice_audit", required_scope: "invoices:audit", side_effects: ["read"] },
  { name: "create_invoice", required_scope: "invoices:write", side_effects: ["write"] },
  { name: "record_invoice_audit", required_scope: "invoices:write", side_effects: ["write"] },
];

/**
 * The `lab` app (journey J2) as this kernel serves it: its app record, the
 * committed registry snapshot its capability list is checked against
 * (`CAP-14`), and its service principal's committed grant, the scope its
 * tick's drains run under (`IDN-11`). Its base URL and client are the
 * manifest's, never another app's (`JWT-18a`).
 */
export { LAB_APP } from "./capabilities/lab/app.js";

export const LAB_CAPABILITY_SNAPSHOT = (LAB_APP.capabilities ?? []).map((capability) => ({
  name: capability.name,
  required_scope: capability.requiredScope ?? null,
  side_effects: [...(capability.sideEffects ?? [])].sort(),
}));

export const LAB_MACHINE_GRANT = { app: LAB_APP.name, scopes: LAB_SERVICE_SCOPES } as const;

/** The kernel's declarations: the fixture adds no capability of its own. */
export function declareFixtureCapabilities(
  stores: Parameters<typeof declareKernelCapabilities>[0],
  registry: Registry,
): void {
  declareKernelCapabilities(stores, registry);
}

/** The notes service writes its audit rows to the kernel's log, and holds nothing else. */
export const NOTES_SERVICE_SCOPES: readonly string[] = [KERNEL_SCOPES.AUDIT_WRITE];

/** The Google Workspace sign-in: the kernel's OAuth client there and the organisation's domain. */
export interface FixtureGoogleSettings {
  /** The kernel's OAuth client id at Google: the ID token's audience. */
  clientId: string;
  /** SECRET. The client secret the code exchange presents. */
  clientSecret: () => string;
  /** The Workspace domain every person's `hd` must equal. */
  hostedDomain: string;
  /** Google's own unless a fixture issuer stands in. */
  authorizeEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  /** The JWKS fetch, for a fixture issuer. */
  jwksFetch?: (url: string, options: RequestInit) => Promise<Response>;
}

export interface FixtureKernelSettings {
  /** The environment manifest; its issuer is the kernel's, and it is validated before anything is set. */
  manifest: EnvironmentManifest;
  /** The production hostnames a local manifest must not name; the manifest's own when absent. */
  productionHostnames?: readonly string[];
  /** The apps the kernel serves; `NOTES_APP` when absent. */
  apps?: readonly KernelAppDefinition[];
  /** Each app's committed registry snapshot (`CAP-14`); the notes app's when absent. */
  capabilitySnapshots?: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  /** The committed machine grants the reconcile applies; the notes service's when absent. */
  machineGrants?: readonly { app: string; scopes: readonly string[] }[];
  /** The app the cold start mints for; `notes` when absent. */
  appName?: string;
  /** The domain the Authorization page invites on; absent, invites are refused. */
  inviteEmailDomain?: string;
  /** The people directory the invite field suggests from; absent, the field is a plain address box. */
  peopleDirectory?: PeopleDirectory;
  /** A display access token's lifetime, in seconds (`JWT-05`); the package's when absent. */
  displayAccessTokenLifetimeSeconds?: number;
  /** Absent, the kernel has no identity provider and refuses to serve (`IDN-10`). */
  google?: FixtureGoogleSettings;
  /** CREDENTIAL. The serving process's database URL, its password included. */
  databaseUrl: () => string;
  /** CREDENTIAL. The migration owner's database URL, its password included. */
  migrationDatabaseUrl: () => string;
  /** The neutral role names when absent. */
  databaseRoles?: KernelDatabaseRoles;
  /** SECRET. Each 32 bytes. */
  secrets: {
    signingKeyEncryptionKey: () => Buffer;
    protocolStateSecret: () => Buffer;
    clientSecretMacKey: () => Buffer;
  };
  /** The build's revision and lockfile digests, the first two parts of the build stamp (`AUD-06` 6c). */
  build: { revision: string; lock: string };
  /** The cold start's callbacks for the app's web client, and where it writes the secrets. */
  coldStart: { redirectUris: readonly string[]; outputDir: () => string };
  /** The listener a local manifest is served on; the package's when absent. */
  listener?: () => KernelListener;
  /** The admin pages' committed files; the package's own asset directory when absent. */
  assets?: KernelPageAssets;
  /**
   * The notes service principal's committed scope list (`IDN-11`): the cold
   * start mints it with these, and every reconcile applies them in place.
   * `NOTES_SERVICE_SCOPES` when absent.
   */
  notesServiceScopes?: readonly string[];
  /** The process's logger; the package's when absent. */
  logger?: (build?: string) => Logger;
}

/**
 * The registry digest the build stamp's third part names: the kernel's
 * capabilities, declared into a scratch registry. Declaration reads no store,
 * so a fresh MAC and a never-frozen freeze stand in for the runtime's.
 */
async function registryDigest(): Promise<string> {
  const registry = new Registry();
  declareFixtureCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  return (await sha256Hex(canonicalize(registry.serialize()))).slice(0, 12);
}

function noProvider(): never {
  throw new KernelConfigError(
    `${KERNEL_CONFIG_ERROR}: the fixture kernel has no Google settings, so it has no identity provider (IDN-10)`,
  );
}

/** Sets the package's three configurations from the settings, in the order the package reads them. */
export async function composeFixtureKernel(settings: FixtureKernelSettings): Promise<void> {
  const manifest = loadEnvironmentManifest(settings.manifest, {
    productionHostnames: settings.productionHostnames ?? settings.manifest.hostnames,
  });
  const issuer = manifest.issuer;

  const notesServiceScopes = settings.notesServiceScopes ?? NOTES_SERVICE_SCOPES;
  const apps = settings.apps ?? [NOTES_APP];
  configureKernelIdentity({
    issuer: () => issuer,
    manifest: () => manifest,
    apps,
    // The committed snapshot each app's capability list is checked against (`CAP-14`).
    capabilitySnapshots: settings.capabilitySnapshots ?? { [NOTES_APP.name]: NOTES_CAPABILITY_SNAPSHOT },
    // The committed list the deploy's reconcile applies to every principal bound to the app (`IDN-11`).
    machineGrants: settings.machineGrants ?? [{ app: NOTES_APP.name, scopes: notesServiceScopes }],
    ...(settings.displayAccessTokenLifetimeSeconds === undefined
      ? {}
      : { displayAccessTokenLifetimeSeconds: settings.displayAccessTokenLifetimeSeconds }),
  });

  const google = settings.google;
  let verifier: ProviderTokenVerifier | undefined;
  if (google !== undefined) {
    verifier = createGoogleVerifier({
      audience: google.clientId,
      hostedDomain: google.hostedDomain,
      ...(google.jwksUri === undefined ? {} : { jwksUri: google.jwksUri }),
      ...(google.jwksFetch === undefined ? {} : { fetch: google.jwksFetch }),
    });
  }
  const logger = settings.logger ?? ((build?: string) => createKernelLogger(build === undefined ? {} : { build }));
  const assets = new URL("../assets/", import.meta.url);

  configureKernelSurfaces({
    productName: "Fixture kernel",
    errorTypeBaseUri: () => `${issuer}/errors`,
    audience: () => issuer,
    port: () => 3001,
    assets: settings.assets ?? {
      consentStylesheet: new URL("consent.css", assets),
      adminStylesheet: new URL("admin.css", assets),
      liveScript: new URL("admin-live.js", assets),
      fonts: new URL("fonts/", assets),
      icons: [],
    },
    identityProvider: () => verifier ?? noProvider(),
    logger: () => logger(),
    ...(settings.inviteEmailDomain === undefined ? {} : { inviteEmailDomain: () => settings.inviteEmailDomain as string }),
    ...(settings.peopleDirectory === undefined ? {} : { peopleDirectory: settings.peopleDirectory }),
  });

  const buildStamp = `${settings.build.revision}.${settings.build.lock}.${await registryDigest()}`;
  const registry = new Registry();
  configureKernelComposition({
    buildStamp: () => buildStamp,
    signingKeyEncryptionKey: settings.secrets.signingKeyEncryptionKey,
    protocolStateSecret: settings.secrets.protocolStateSecret,
    clientSecretMacKeys: () => ({ current: settings.secrets.clientSecretMacKey(), previous: undefined }),
    trustedProxyHops: 0,
    database: () => ({ url: settings.databaseUrl(), credential: createStaticCredential() }),
    migrationDatabaseUrl: settings.migrationDatabaseUrl,
    ...(settings.databaseRoles === undefined ? {} : { databaseRoles: settings.databaseRoles }),
    ...(google === undefined
      ? {}
      : {
          provider: (): ProviderConfig => ({
            authorizeEndpoint: google.authorizeEndpoint ?? GOOGLE_AUTHORIZE_ENDPOINT,
            tokenEndpoint: google.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT,
            clientId: google.clientId,
            clientSecret: google.clientSecret(),
            redirectUri: manifest.identity_provider.relying_party.redirect_uri,
            scopes: [...GOOGLE_SIGN_IN_SCOPES],
          }),
        }),
    capabilities: {
      registry,
      declare: (stores: KernelCapabilityStores, into: Registry) => declareFixtureCapabilities(stores, into),
    },
    logger,
    ...(settings.listener === undefined ? {} : { listener: settings.listener }),
    coldStart: {
      app: settings.appName ?? NOTES_APP.name,
      redirectUris: () => settings.coldStart.redirectUris,
      serviceScopes: () => notesServiceScopes,
      outputDir: settings.coldStart.outputDir,
    },
  });
}

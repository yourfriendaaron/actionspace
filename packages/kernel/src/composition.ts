/**
 * What the kernel's runtime, entry point, migration command and operator
 * commands read from the system that composes them: its secrets, its build
 * stamp, its database and how it authenticates there, its database role
 * names, the host's proxy depth, pool size and warmth, listener and TLS, the identity
 * provider's sign-in leg, its registry and logger, and each operator run's
 * input.
 *
 * Set once at composition (`configureKernelComposition`), beside
 * `configureKernelIdentity` and `configureKernelSurfaces`, before the kernel
 * serves, runs a job or runs a command. The composition is the one place that
 * reads the environment (`SEC-04`); nothing in the package reads it. Until a
 * composition sets this, every read refuses with `KernelConfigError`.
 * Functions are read at each use, so a secret a mode never needs is never
 * read in that mode: only `serve` reads `provider`.
 */

import type { ClientMetadataConfig } from "./protocol/client-metadata.js";
import { clientMetadataEnabled } from "./protocol/client-metadata.js";
import { checkAliasDomains, checkIdentityAssertionIssuer } from "./protocol/identity-assertion.js";
import type { IdentityAssertionConfig } from "./protocol/identity-assertion.js";
import type { AccountDirectory } from "./identity/account-standing.js";
import type { FreezeStore, Logger, MessageProvider, Registry, SecretStoreWriter } from "@yourfriendaaron/capability";
import { DEFAULT_KERNEL_DATABASE_ROLES, checkedKernelRoles } from "./commands/role-split.js";
import type { KernelDatabaseRoles } from "./commands/role-split.js";
import type { DatabaseCredential, PoolWarmth } from "./database.js";
import type { KernelDatabase, SqlClient } from "./db-client.js";
import type { SigningKeyService } from "./db/identity/keys.js";
import { KERNEL_CONFIG_ERROR, KernelConfigError } from "./identity/policy.js";
import type { ClientSecretMac, ClientSecretMacKeys } from "./protocol/client-secret-mac.js";
import type { ProviderConfig } from "./surfaces/protocol-surface.js";
import type { CloudAgentDirectory } from "./domain/inbox.js";
import type { PeopleDirectory } from "./domain/people-directory.js";
import type { AccessNotificationSettings, RoleChangeAlerts } from "./domain/access-notifications.js";

/** The connection the serving process and its jobs open, and how it authenticates. */
export interface KernelDatabaseConnection {
  /** A connection URL; under a token credential it carries no password. */
  url: string;
  credential: DatabaseCredential;
}

/** The listener's interface and TLS, both absent behind an ingress that ends TLS. */
export interface KernelListener {
  /** A loopback literal (`127.0.0.1`, `::1`); absent, every interface. */
  host?: string;
  /** PEM key and certificate when the listener ends TLS itself. */
  tls?: { key: Buffer; cert: Buffer };
}

/** What a composition's sign-in hook is built from. */
export interface SignedInSinkDeps {
  db: KernelDatabase;
  /** The deployment unit the row came from (`AUD-06`). */
  app: string;
  build_stamp: string;
  now: () => Date;
  logger: Logger;
}

/** Runs after each successful sign-in, inside the callback; a throw fails the sign-in closed. */
export type SignedInSink = (
  user: { subject: string; email: string; created: boolean },
  correlationId?: string,
) => Promise<void>;

/** The stores a capability declaration is handed. */
export interface KernelCapabilityStores {
  freeze: FreezeStore;
  clientSecretMac: ClientSecretMac;
  /** What the kernel knows of cloud agents, for the inbox's confirmer check (as-fsy.6). */
  cloudAgents?: CloudAgentDirectory;
  /** The mandate review cadence in days (`mandate_review_days`, `IDN-15c`); 90 when absent. */
  mandateReviewDays?: number;
  /** The process's logger, for an event a handler logs (`money_fee_over_ceiling`); the kernel's own when absent. */
  logger?: Pick<Logger, "internal">;
  /** The build a handler's own audit rows name (`AUD-06`): `pause_all_cloud_agents` writes one per agent it paused. */
  buildStamp?: () => string;
  /** The tenant's sign-in email domain `invite_user` holds an address to; the surfaces' `inviteEmailDomain`. */
  inviteEmailDomain?: () => string | undefined;
  /** The people directory `search_people_directory` reads; the surfaces' `peopleDirectory`. */
  peopleDirectory?: () => PeopleDirectory | undefined;
  /** The signing-key service bound to an invocation's unit, for `list_signing_keys` and `rotate_signing_key`. */
  signingKeys?: (unit: SqlClient) => SigningKeyService;
  /** The composition's `welcomeNotifications` and `roleChangeAlerts`; both unset stages nothing. */
  accessNotifications?: () => AccessNotificationSettings;
  /** The host's secret store the model credential area writes, narrowed to the credentials it lists; absent, none is listed. */
  secretStore?: SecretStoreWriter;
}

/** The cold start's input: the one app whose web client and service principal it mints. */
export interface ColdStartInput {
  /** The app's `kernel.app.name`, also the service principal's name. */
  app: string;
  /** The app's exact callbacks (`JWT-16`); refused when empty. */
  redirectUris: () => readonly string[];
  /** The kernel scopes the app's service principal holds. */
  serviceScopes: () => readonly string[];
  /** Where each fresh secret is written, `0600`, before the vault seal. */
  outputDir: () => string;
}

export interface KernelCompositionConfig {
  /** `AUD-06` 6c's `<revision>.<lock>.<registry>`; the runtime refuses to start on a mismatch. */
  buildStamp: () => string;
  /** SECRET. AES-256-GCM key for signing-key material at rest; 32 bytes. */
  signingKeyEncryptionKey: () => Buffer;
  /** SECRET. HMAC key for the authorize flow's signed state and its per-caller digest; 32 bytes. */
  protocolStateSecret: () => Buffer;
  /** SECRET. The client-secret MAC's current key and, through a rotation, the previous one (`SEC-18`). */
  clientSecretMacKeys: () => ClientSecretMacKeys;
  /**
   * How many `X-Forwarded-For` entries the host's ingress appends; the audit
   * address and `/authorize`'s per-caller limit read the address with it.
   * `0` when nothing sits in front.
   */
  trustedProxyHops: number;
  /** The serving process's and the jobs' connection (`DATA-05`'s runtime and operator roles). */
  database: () => KernelDatabaseConnection;
  /** The pool's max and warmth; `KERNEL_POOL_MAX` and `pg`'s defaults when absent. */
  poolWarmth?: PoolWarmth;
  /** CREDENTIAL. The migration command's and the reconcile's connection, with its password. */
  migrationDatabaseUrl?: () => string;
  /** The role names the role split and the reconcile use; `DEFAULT_KERNEL_DATABASE_ROLES` when absent. */
  databaseRoles?: KernelDatabaseRoles;
  /** The migration ledger's schema; the runner's default when absent. */
  migrationTrackingSchema?: string;
  /**
   * The identity provider's sign-in leg (`IDN-10`). Read by `serve` alone;
   * `serve` refuses to start without it.
   */
  provider?: () => ProviderConfig;
  /** The listener's interface and TLS; absent, every interface over plain HTTP. */
  listener?: () => KernelListener;
  /**
   * The composition's own environment checks (`WF-21a`), whose refusals name
   * its own settings; each throws to refuse. The package's checks, over the
   * identity configuration's manifest and issuer and this listener, when absent.
   */
  environmentChecks?: {
    /** The manifest's issuer is the kernel's; every operator command and the reconcile make it. */
    manifestIssuer: () => void;
    /** The issuer check and the local-manifest listener check; every mode makes it. */
    thisProcess: () => void;
  };
  /**
   * The composition's registry, and what declares into it: the kernel's
   * capabilities and the composition's own. Absent, the runtime builds one
   * registry and declares the kernel's capabilities alone. A registry passed
   * in must already hold the kernel's declarations, or be empty for the
   * kernel to declare them.
   */
  capabilities?: {
    registry: Registry;
    declare: (stores: KernelCapabilityStores, registry: Registry) => void;
  };
  /**
   * What the kernel knows of cloud agents (as-fsy.6): a confirmer is never
   * one, and a lapsed act's handoff falls back to its sponsor. Absent, none
   * is known: a confirmer must still be a person the kernel holds, and a
   * handoff with no requester to take it goes nowhere and is logged.
   */
  cloudAgents?: () => CloudAgentDirectory;
  /**
   * The host's secret store the model credential area writes a rotated value
   * into (`SecretStoreWriter`, the adopter's adapter), its credential narrowed
   * to the names it lists. Read once, when the capabilities are declared.
   * Absent, the area lists no credential and refuses every rotation, and each
   * app keeps the secrets its host binds.
   */
  secretStore?: () => SecretStoreWriter;
  /**
   * `mandate_review_days` (`IDN-15c`): how often the kernel tick asks a
   * mandate's grantor to review it, in whole days; 90 when absent.
   */
  mandateReviewDays?: number;
  /**
   * `message_provider` (`NTF-08`, `CONN-12`): the service integration the
   * tick's `drain_kernel_notifications` step sends the kernel's own
   * notifications through; local and test bind the capture provider
   * (`NTF-11`). Absent, the step is skipped and logged, and the rows stay owed.
   */
  messageProvider?: () => MessageProvider;
  /**
   * `true` turns on the welcome (`kernel.access_granted`): an invite, and a
   * grant of a person's first role on an app, email that person the app,
   * the role and the link that signs them in to it. Off when absent.
   */
  welcomeNotifications?: boolean;
  /**
   * Turns on the role-change alert (`kernel.role_changed`): each grant,
   * revoke, role set and removal of all access emails who changed whose
   * role on which app, to every kernel administrator (`"administrators"`)
   * or to one ops address (`{ address }`), which no row, log or audit row
   * carries. Off when absent.
   */
  roleChangeAlerts?: RoleChangeAlerts;
  /**
   * A sign-in hook in place of the package's invite redemption
   * (`createInviteRedemptionSink`), which runs when absent. The automatic
   * grants (`AUTHZ-14`) run after it either way, in their own transaction.
   */
  onSignedIn?: (deps: SignedInSinkDeps) => SignedInSink;
  /** The process's logger for a build stamp; the package's `createKernelLogger` when absent. */
  logger?: (build?: string) => Logger;
  /** The `reason` on a dropped audit period's row; the package's wording when absent. */
  auditPruneReason?: (period: string) => string;
  /** The cold start's app; the cold start refuses to run without it. */
  coldStart?: ColdStartInput;
  /** The existing person the first-administrator run grants, by email; that run refuses without it. */
  firstAdminEmail?: () => string;
  /**
   * The origins whose Client ID Metadata Documents the kernel accepts, and how
   * far each origin's clients reach (`MCP-21`, `protocol/client-metadata.ts`).
   * Absent or empty: only registered clients, and the metadata says so.
   */
  clientMetadata?: ClientMetadataConfig;
  /**
   * The one issuer whose identity assertions (ID-JAG) `/token` accepts from a
   * metadata client whose entry sets `identity_assertion: true`, so its
   * people reach that app signed in with no consent page
   * (`protocol/identity-assertion.ts`, `JWT-16`). An exact https URL, such as
   * the assistant vendor's assertion issuer. Absent: the grant is unsupported
   * and the metadata does not list it. Needs `clientMetadata`.
   */
  identityAssertion?: IdentityAssertionConfig;
  /**
   * The identity provider's account lookup (`identity/account-standing.ts`),
   * such as one under `adapters/`: every mint that names a person asks
   * whether their account is still enabled there, so a person disabled at the
   * provider loses app access within the bound `IDN-09` states. Absent, a
   * person keeps refreshing until their kernel roles are removed.
   */
  accountDirectory?: (deps: { logger: Logger }) => AccountDirectory;
}

export interface KernelComposition extends Omit<KernelCompositionConfig, "databaseRoles"> {
  databaseRoles: Readonly<KernelDatabaseRoles>;
}

let configured: KernelComposition | undefined;

function refuse(field: string, why: string): never {
  throw new KernelConfigError(`${KERNEL_CONFIG_ERROR}: the kernel composition's ${field} ${why}`);
}

/** Set the configuration the runtime and commands read. A later call replaces it whole. */
export function configureKernelComposition(config: KernelCompositionConfig): void {
  for (const field of ["buildStamp", "signingKeyEncryptionKey", "protocolStateSecret", "clientSecretMacKeys", "database"] as const) {
    if (typeof config[field] !== "function") refuse(field, "is not set");
  }
  if (!Number.isInteger(config.trustedProxyHops) || config.trustedProxyHops < 0) {
    refuse("trustedProxyHops", "must be a whole number of proxies, 0 when nothing sits in front");
  }
  if (config.mandateReviewDays !== undefined && (!Number.isInteger(config.mandateReviewDays) || config.mandateReviewDays < 1)) {
    refuse("mandateReviewDays", "must be a whole number of days, at least 1");
  }
  if (config.welcomeNotifications !== undefined && typeof config.welcomeNotifications !== "boolean") {
    refuse("welcomeNotifications", "must be true or false");
  }
  const alerts: unknown = config.roleChangeAlerts;
  if (
    alerts !== undefined &&
    alerts !== "administrators" &&
    !(typeof alerts === "object" && alerts !== null && typeof (alerts as { address?: unknown }).address === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((alerts as { address: string }).address))
  ) {
    // The value is never echoed: it may be an address (`OBS-09`).
    refuse("roleChangeAlerts", 'must be "administrators" or { address } with one email address');
  }
  if (config.identityAssertion !== undefined) {
    try {
      checkIdentityAssertionIssuer(config.identityAssertion.issuer);
    } catch {
      refuse("identityAssertion.issuer", "must be an exact https URL, written as the assertions' iss is");
    }
    if (!clientMetadataEnabled(config.clientMetadata)) {
      refuse("identityAssertion", "needs clientMetadata: only a client known by its metadata document presents an assertion");
    }
    let aliasDomains: readonly string[];
    try {
      aliasDomains = checkAliasDomains(config.identityAssertion.aliasDomains);
    } catch {
      refuse("identityAssertion.aliasDomains", "must be lower-case domain names, with no @");
    }
    if (aliasDomains.length > 0 && config.accountDirectory === undefined) {
      refuse("identityAssertion.aliasDomains", "needs accountDirectory: an alias is looked up in the identity provider's directory");
    }
  }
  let databaseRoles: Readonly<KernelDatabaseRoles>;
  try {
    databaseRoles = Object.freeze({ ...checkedKernelRoles(config.databaseRoles ?? DEFAULT_KERNEL_DATABASE_ROLES) });
  } catch (cause) {
    refuse("databaseRoles", `are refused: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  configured = { ...config, databaseRoles };
}

/** The configuration in force; refuses when no composition has set one. */
export function kernelComposition(): KernelComposition {
  if (configured === undefined) refuse("configuration", "is not set (configureKernelComposition)");
  return configured;
}

/** Clears the configuration, so a test can prove a read refuses without one. */
export function resetKernelComposition(): void {
  configured = undefined;
}

/** A field an operator run needs, or the refusal naming it. */
export function requireComposed<K extends keyof KernelComposition>(
  field: K,
  why: string,
): NonNullable<KernelComposition[K]> {
  const value = kernelComposition()[field];
  if (value === undefined) refuse(field, `is not set; ${why}`);
  return value as NonNullable<KernelComposition[K]>;
}

/**
 * Declares every capability the package holds into the registry the
 * composition passes: the audit log's write and reads, grants, web clients,
 * displays, service principals, the kill switch, the signing keys, spend
 * reports, the spend policy, Authorization, an app's sign-out revoke, an
 * app drain's address lookup, the agent ledger, the inbox and the model
 * provider credentials. The package holds no registry of its own (`CAP-04`): the composition
 * owns one, declares these into it, then declares its own through the same
 * registry.
 *
 * No capability lists `mcp`: the kernel offers nothing on the agent surface,
 * and is reached through its admin pages, `rest` and `cli`.
 *
 * No store a handler writes through is passed here: each builds its stores
 * from the invocation's unit (`ctx.db`, `DATA-14`), so its rows and the staged
 * audit row commit together (`AUD-10`). The freeze store is the pipeline's own
 * port, which the freeze read answers from; the freeze's writes build theirs
 * from the unit like every other. The app definitions the freeze and spend
 * policy capabilities name are read from `configureKernelIdentity` at
 * declaration, so it is set first.
 */

import { InternalError } from "@yourfriendaaron/capability";
import type { FreezeStore, Logger, Registry, SecretStoreWriter } from "@yourfriendaaron/capability";
import type { SqlClient } from "../db-client.js";
import type { SigningKeyService } from "../domain/signing-keys.js";
import { kernelAccessNotifier } from "../domain/access-notifications.js";
import type { AccessNotificationSettings } from "../domain/access-notifications.js";
import { kernelIdentity } from "../identity/policy.js";
import type { ClientSecretMac } from "../protocol/client-secret-mac.js";
import { declareSigningKeyCapabilities } from "./signing-keys/signing-keys.js";
import { declareAgentLedgerCapabilities } from "./agent-ledger/agent-ledger.js";
import { declareAuditCapabilities } from "./audit/audit.js";
import { declareAuthorizationCapabilities } from "./authorization/authorization.js";
import type { AuditCapabilityDeps } from "./audit/audit.js";
import { declareClientCapabilities } from "./clients/clients.js";
import { declareDisplayCapabilities } from "./displays/displays.js";
import { declareFreezeCapability } from "./freeze/freeze.js";
import { declareGrantCapabilities } from "./grants/grants.js";
import { declareInboxCapabilities } from "./inbox/inbox.js";
import { declareMandateCapabilities } from "./mandates/mandates.js";
import { declareModelCredentialCapabilities } from "./model-credentials/model-credentials.js";
import type { CloudAgentDirectory } from "../domain/inbox.js";
import type { PeopleDirectory } from "../domain/people-directory.js";
import type { GrantCapabilityDeps } from "./grants/grants.js";
import { declarePrincipalCapabilities } from "./principals/principals.js";
import { declareSessionCapabilities } from "./sessions/sessions.js";
import { declareAgentCapabilities } from "./agents/agents.js";
import { declareSpendCapability } from "./spend/spend.js";
import { declareSpendPolicyCapabilities } from "./spend-policy/spend-policy.js";
import { declareUserAddressCapabilities } from "./authorization/user-addresses.js";
import { declareAppRoleCapabilities } from "./authorization/app-roles.js";

export interface KernelCapabilityOptions extends AuditCapabilityDeps, GrantCapabilityDeps {
  /** The pipeline's freeze port, which `check_capability_frozen` answers from. */
  freeze: FreezeStore;
  /** Seals each issued client secret's fast verifier. */
  clientSecretMac: ClientSecretMac;
  /**
   * What the kernel knows of cloud agents, for the inbox's confirmer check
   * (as-fsy.6). Absent, none is known: a confirmer must still be a person the
   * kernel holds, which no cloud agent is.
   */
  cloudAgents?: CloudAgentDirectory;
  /** The kernel's mandate review cadence in days (`mandate_review_days`); 90 when absent. */
  mandateReviewDays?: number;
  /** The process's logger, for an event a handler logs (`money_fee_over_ceiling`); the kernel's own when absent. */
  logger?: Pick<Logger, "internal">;
  /**
   * The build the kernel's own audit rows name (`AUD-06`), read when a row is
   * written: `pause_all_cloud_agents` writes one per agent it paused. Absent,
   * that capability refuses to run.
   */
  buildStamp?: () => string;
  /**
   * The tenant's sign-in email domain, read when `invite_user` runs. Absent, or
   * answering `undefined`, every invite is refused and the rest of
   * Authorization works.
   */
  inviteEmailDomain?: () => string | undefined;
  /**
   * The people directory, read when `search_people_directory` runs. Absent, or
   * answering `undefined`, the search is not found and the invite form is a
   * plain address field.
   */
  peopleDirectory?: () => PeopleDirectory | undefined;
  /**
   * The signing-key service bound to an invocation's unit, which the keys'
   * read and rotation run on. Absent, both are declared and refuse to run.
   */
  signingKeys?: (unit: SqlClient) => SigningKeyService;
  /** The instant a rotation is stamped with; the system clock when absent. */
  now?: () => Date;
  /**
   * The adopter's access notification switches (`welcomeNotifications`,
   * `roleChangeAlerts`), read at each change. Absent, or both unset, no
   * access change stages a notification.
   */
  accessNotifications?: () => AccessNotificationSettings;
  /**
   * The host's secret store the model credential area writes a rotated value
   * into, narrowed to the credentials it lists. Absent, the area lists none
   * and every rotation is not found.
   */
  secretStore?: SecretStoreWriter;
}

function noSigningKeys(): SigningKeyService {
  throw new InternalError("the composition passes no signing-key service to the kernel's capabilities.");
}

/** No cloud agent known, and no sponsor to fall back to. */
export const NO_CLOUD_AGENTS: CloudAgentDirectory = {
  isCloudAgent: async () => false,
  sponsorOf: async () => undefined,
  requestedBy: async () => false,
};

export function declareKernelCapabilities(options: KernelCapabilityOptions, registry: Registry): void {
  declareAuditCapabilities({ ...(options.feedQuietActions === undefined ? {} : { feedQuietActions: options.feedQuietActions }) }, registry);
  const accessNotifications = options.accessNotifications;
  const notifier =
    accessNotifications === undefined ? undefined : kernelAccessNotifier({ settings: accessNotifications, apps: () => kernelIdentity().apps });
  declareGrantCapabilities(
    {
      ...(options.onGrantChange === undefined ? {} : { onGrantChange: options.onGrantChange }),
      ...(notifier === undefined ? {} : { notifier }),
    },
    registry,
  );
  declareAuthorizationCapabilities(
    {
      ...(notifier === undefined ? {} : { notifier }),
      ...(options.inviteEmailDomain === undefined ? {} : { inviteEmailDomain: options.inviteEmailDomain }),
      ...(options.peopleDirectory === undefined ? {} : { peopleDirectory: options.peopleDirectory }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    },
    registry,
  );
  declareClientCapabilities(options.clientSecretMac, registry);
  declareDisplayCapabilities(registry);
  declarePrincipalCapabilities(options.clientSecretMac, registry);
  declareFreezeCapability(options.freeze, registry);
  declareSigningKeyCapabilities(
    { signingKeys: options.signingKeys ?? noSigningKeys, ...(options.now === undefined ? {} : { now: options.now }) },
    registry,
  );
  declareSpendCapability(registry);
  declareSpendPolicyCapabilities({}, registry);
  declareSessionCapabilities({}, registry);
  declareUserAddressCapabilities(registry);
  declareAppRoleCapabilities(registry);
  declareAgentCapabilities({ mac: options.clientSecretMac, ...(options.buildStamp === undefined ? {} : { buildStamp: options.buildStamp }) }, registry);
  declareAgentLedgerCapabilities(options.logger === undefined ? {} : { logger: options.logger }, registry);
  declareInboxCapabilities({ directory: options.cloudAgents ?? NO_CLOUD_AGENTS }, registry);
  declareMandateCapabilities(
    {
      directory: options.cloudAgents ?? NO_CLOUD_AGENTS,
      ...(options.mandateReviewDays === undefined ? {} : { reviewDays: () => options.mandateReviewDays as number }),
    },
    registry,
  );
  declareModelCredentialCapabilities(
    {
      ...(options.secretStore === undefined ? {} : { secretStore: options.secretStore }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
    registry,
  );
}

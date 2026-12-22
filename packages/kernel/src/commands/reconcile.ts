/**
 * The kernel's reconcile, the deploy's step after the migrations. It writes
 * the app and role rows the code defines (`DATA-05`, `db/identity/bootstrap`),
 * so a scope added to a role's defaults reaches the persisted row every mint
 * reads; then it applies each machine principal's committed scope list in
 * place (`IDN-11`, `domain/machine-grants`), one audit row per change with the
 * old and new lists, and logs the grant coverage report.
 *
 * Before it writes, it parses the automatic grants (`AUTHZ-14`) again against
 * the roles it writes, so a malformed one or one naming a role the app does
 * not define refuses the run.
 *
 * It runs as the migration owner, the only role that may write `kernel.app`,
 * `kernel.role` and a principal's scopes; the runtime role reads them and
 * cannot write them. One client on the migration connection, one transaction
 * under one advisory lock: a refused write leaves nothing behind, and two
 * deploys at once apply one after the other.
 *
 * What it reads: the composition's migration connection, its manifest and
 * issuer, and, when the identity configuration commits a machine grant, its
 * build stamp, which each grant row carries (`AUD-06` 6c). Nothing else: no
 * signing, MAC or state secret. The connection string is never logged
 * (`SEC-05`).
 */

import { Client } from "pg";
import type { Logger } from "@yourfriendaaron/capability";
import { assertIdentifier } from "@yourfriendaaron/runtime-pg";
import { kernelComposition, requireComposed } from "../composition.js";
import { createAuditStore } from "../db/audit/store.js";
import { reconcileRoles } from "../db/identity/bootstrap.js";
import type { ReconcileReport } from "../db/identity/bootstrap.js";
import { createGrantStore } from "../db/identity/grants.js";
import type { SqlClient } from "../db-client.js";
import { createMachineGrantStore, reconcileMachineGrants } from "../domain/machine-grants.js";
import type { MachineGrantReport } from "../domain/machine-grants.js";
import { assertManifestIssuer } from "../environment.js";
import { checkAutomaticGrants, kernelIdentity } from "../identity/policy.js";
import { newCorrelationId } from "../ids.js";
import { processLogger } from "../main.js";

/** Serialises two reconciles inside their transactions; a fixed key, no input. */
const RUN_LOCK = "SELECT pg_advisory_xact_lock(hashtext('kernel.reconcile'))";

/**
 * Holds client registrations (`register_web_client`, `register_connector_client`)
 * until the run commits: the run writes back each app row as it read it, its
 * redirect list included. Reads go on.
 */
const APPS_LOCK = "LOCK TABLE kernel.app IN SHARE ROW EXCLUSIVE MODE";

/** The roles' report, and what the committed machine grants did. */
export interface KernelReconcileReport extends ReconcileReport {
  machineGrants: MachineGrantReport;
  /** The correlation id every grant row of this run carries. */
  correlationId: string;
}

/** Reconcile the app and role rows and the machine grants as the migration owner, in one transaction. */
export async function reconcileAsMigrationOwner(
  client: SqlClient,
  options: { now?: Date } = {},
): Promise<KernelReconcileReport> {
  // A role name cannot be a parameter (`ARCH-06`): one lowercase identifier.
  const composition = kernelComposition();
  const owner = assertIdentifier(composition.databaseRoles.owner, "migration owner");
  const now = options.now ?? new Date();
  const correlationId = newCorrelationId();
  // `AUTHZ-14`: each automatic grant parsed again against the roles this run
  // writes, so a declaration naming none of them refuses before any write.
  const identity = kernelIdentity();
  checkAutomaticGrants(identity.automaticGrants, identity.apps);
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL ROLE ${owner}`);
    await client.query(RUN_LOCK);
    await client.query(APPS_LOCK);
    const report = await reconcileRoles(createGrantStore(client), { now });
    const machineGrants = await reconcileMachineGrants({
      store: createMachineGrantStore(client),
      audit: createAuditStore(client),
      now,
      buildStamp: () => composition.buildStamp(),
      correlationId,
    });
    await client.query("COMMIT");
    return { ...report, machineGrants, correlationId };
  } catch (error) {
    // The transaction may already be aborted; the original error is the one to surface.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** The report as log fields: counts and scope names, never a row id's owner. */
export function reconcileFields(report: ReconcileReport): Record<string, string | number | boolean> {
  const joined = (values: readonly string[]): string => values.join(",");
  const scopes = (pick: (role: ReconcileReport["roles"][number]) => string[]): string =>
    joined(report.roles.flatMap((role) => pick(role).map((scope) => `${role.name}=${scope}`)));
  return {
    noop: report.noop,
    run_at: report.runAt,
    apps: report.apps.length,
    apps_created: report.apps.filter((app) => app.created).length,
    roles: report.roles.length,
    roles_created: report.roles.filter((role) => role.action === "created").length,
    roles_updated: report.roles.filter((role) => role.action === "updated").length,
    scopes_added: scopes((role) => role.scopesAdded),
    scopes_removed: scopes((role) => role.scopesRemoved),
  };
}

/** The grant step's log lines: one summary, one per applied list, one per coverage gap. Identifiers and scope names only. */
export function logMachineGrants(logger: Logger, report: KernelReconcileReport): void {
  const { changes, gaps } = report.machineGrants;
  const count = (outcome: string): number => changes.filter((change) => change.outcome === outcome).length;
  logger.internal("reconcile_machine_grants", {
    applied: count("applied"),
    unchanged: count("unchanged"),
    absent: count("absent"),
    revoked: count("revoked"),
    gaps: gaps.length,
    correlation_id: report.correlationId,
  });
  for (const change of changes) {
    if (change.outcome !== "applied") continue;
    logger.internal("machine_grant_applied", {
      target: change.target,
      principal_id: change.principalId ?? "",
      scopes_added: change.added.join(","),
      scopes_removed: change.removed.join(","),
      audit_envelope_id: change.auditEnvelopeId ?? "",
      correlation_id: report.correlationId,
    });
  }
  for (const gap of gaps) {
    logger.internal("machine_grant_gap", { client_id: gap.clientId, connector: gap.client, tool: gap.tool, scope: gap.scope });
  }
}

/** The command: the manifest check, then one migration-owner transaction. */
export async function reconcile(logger: Logger = processLogger()): Promise<void> {
  // Before a connection opens: the app and role rows carry the manifest's
  // audiences, so the manifest is this environment's own (`WF-21a`).
  assertManifestIssuer();
  const url = requireComposed("migrationDatabaseUrl", "the reconcile has nothing to connect to")();
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await reconcileAsMigrationOwner(client);
    logger.internal("reconcile_roles", reconcileFields(report));
    logMachineGrants(logger, report);
  } finally {
    await client.end();
  }
}

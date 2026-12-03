/**
 * The operator run that retires a service principal no app uses: it revokes
 * one named `svc_` principal with `revoke_service_principal`, through the real
 * pipeline under the tokenless `operator:cold-start` identity (`AUD-06` 6d), so no token is minted for it again.
 *
 * ONE UNIT. The refusal checks, the revoke and its audit row run inside one
 * enclosing transaction (`enclosedIn`) under a transaction-scoped advisory
 * lock. A row with no unit to ride (a denial, an error) is written after the
 * enclosing transaction ends, so a failed run keeps its denial or error row and
 * nothing else (`AUD-03`). The context holds `kernel:grant.write` alone, the
 * one scope `revoke_service_principal` gates on (`AUTHZ-03`).
 *
 * REFUSALS, before anything is written: an argument that is not one `svc_` id,
 * and a principal that is the live service bound to an app (a binding is
 * retired by binding its replacement first; revoking the bound one would stop
 * that app's jobs). A revoked principal stays revoked: a second run reports
 * `already_revoked` and changes nothing.
 *
 * SECURITY: destructive with no reversal. Its one log line,
 * `service_principal_revoked`, carries identifiers only (`SEC-05`). The
 * composition's entry file runs it under `runMain`: exit 0 done, 1 refused or
 * failed.
 */

import type { Logger } from "@yourfriendaaron/capability";
import { createSpendPolicyStore } from "../db/policy/policy.js";
import { beginTransaction, enclosedIn } from "../db-client.js";
import type { KernelDatabase } from "../db-client.js";
import { assertManifestIssuer } from "../environment.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import { newCorrelationId, newRequestId } from "../ids.js";
import { createPool, processLogger } from "../main.js";
import { createKernelRuntime } from "../runtime.js";
import { auditRef, capability, coldOperatorContext } from "./cold-start.js";
import type { ColdStartAuditRef } from "./cold-start.js";

/** The one scope `revoke_service_principal` gates on (`AUTHZ-03`). */
const OPERATOR_SCOPES: readonly string[] = [KERNEL_SCOPES.GRANT_WRITE];

/** Serialises concurrent runs inside the enclosing transaction; a fixed key, no input. */
const RUN_LOCK = "SELECT pg_advisory_xact_lock(hashtext('kernel.revoke_service_principal'))";

/** A standalone service principal's id: `svc_` and a ULID. */
const SERVICE_ID = /^svc_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Identifiers only (`SEC-05`). */
export interface RevokeServicePrincipalResult {
  id: string;
  outcome: "revoked" | "already_revoked";
  revoked_at: string;
  audit: ColdStartAuditRef;
}

export interface RevokeServicePrincipalDeps {
  /** The app's database. The test tier satisfies this over the live server. */
  db: KernelDatabase;
  /** The principal to revoke, as the operator typed it. */
  serviceId: string | undefined;
  now?: () => Date;
}

export async function runRevokeServicePrincipal(
  deps: RevokeServicePrincipalDeps,
): Promise<RevokeServicePrincipalResult> {
  const now = deps.now ?? (() => new Date());
  const serviceId = deps.serviceId ?? "";
  if (!SERVICE_ID.test(serviceId)) {
    throw new Error("refusing to run: pass exactly one service principal id (svc_ and 26 ULID characters)");
  }

  // Rows with no unit to ride are held and written once the enclosing
  // transaction ends.
  const deferred: Array<(target: KernelDatabase) => Promise<void>> = [];
  const writeDeferred = async (cause?: unknown): Promise<void> => {
    try {
      for (const write of deferred.splice(0)) await write(deps.db);
    } catch (auditError) {
      if (cause === undefined) throw auditError;
      throw new AggregateError([cause, auditError], "the run failed and its denial or error audit row was not written");
    }
  };

  const outer = await beginTransaction(deps.db);
  let result: RevokeServicePrincipalResult;
  try {
    await outer.client.query(RUN_LOCK);
    const policy = createSpendPolicyStore(outer.client);
    const binding = await policy.bindingForService(serviceId);
    if (binding !== undefined && (await policy.servicePrincipalActive(serviceId))) {
      throw new Error(
        `refusing to run: ${serviceId} is the live service bound to ${binding.appName}. ` +
          "Bind its replacement first; revoking the bound principal stops that app's jobs",
      );
    }

    const db = enclosedIn(outer.client);
    const runtime = await createKernelRuntime({
      db,
      now,
      unitlessAudit: async (write) => {
        deferred.push(write);
      },
    });
    const meta = { correlation_id: newCorrelationId(), request_id: newRequestId(), surface: "cli" as const };
    const revoked = (await runtime.invoke(
      capability(runtime, "revoke_service_principal"),
      { id: serviceId },
      coldOperatorContext(OPERATOR_SCOPES),
      meta,
    )) as { id: string; outcome: "revoked" | "already_revoked"; revoked_at: string };

    // The audit row must be in the log before anything commits.
    const audit = await auditRef(db, "kernel.revoke_service_principal", meta.correlation_id, meta.request_id);
    result = { id: revoked.id, outcome: revoked.outcome, revoked_at: revoked.revoked_at, audit };
  } catch (error) {
    // The transaction may already be aborted; the original error is the one to surface.
    await outer.rollback().catch(() => undefined);
    await writeDeferred(error);
    throw error;
  }

  let commitError: unknown;
  try {
    await outer.commit();
  } catch (error) {
    commitError = error;
    throw error;
  } finally {
    await writeDeferred(commitError);
  }
  return result;
}

export async function revokeServicePrincipalRun(
  serviceId: string | undefined,
  logger: Logger = processLogger(),
): Promise<void> {
  // Before a connection opens: the manifest is this environment's own (`WF-21a`).
  assertManifestIssuer();
  const { db, close } = createPool();
  try {
    const result = await runRevokeServicePrincipal({ db, serviceId });
    logger.internal("service_principal_revoked", {
      service_id: result.id,
      outcome: result.outcome,
      audit_envelope_id: result.audit.envelope_id,
      correlation_id: result.audit.correlation_id,
      request_id: result.audit.request_id,
    });
  } finally {
    await close();
  }
}

/**
 * The one-time operator run that makes the first kernel administrator: it
 * grants `kernel.admin` to one named, existing user with `grant_role`, through
 * the real pipeline under the tokenless `operator:cold-start` identity
 * (`AUD-06` 6d). Every later administrator change is a
 * `grant_role` by an administrator.
 *
 * ONE UNIT. The refusal checks, the grant and its audit row run inside one
 * enclosing transaction (`enclosedIn`) under a transaction-scoped advisory
 * lock, so two concurrent runs cannot both find no administrator. A row with no
 * unit to ride (a denial, an error) is written after the enclosing transaction
 * ends, so a failed run keeps its denial or error row and nothing else
 * (`AUD-03`). The context holds `kernel:grant.write` alone, the one scope
 * `grant_role` gates on (`AUTHZ-03`).
 *
 * REFUSALS, before anything is written: any `user_app_role` row already holding
 * `kernel.admin`, and a `firstAdminEmail` that matches no `kernel_user` (the
 * person signs in once first) or more than one. A refused run writes no row and
 * no audit row.
 *
 * SECURITY: its one log line, `first_kernel_admin_granted`, carries identifiers
 * only: subject, grant id and the audit row's ids, never the email (`SEC-05`).
 * The composition's entry file runs it under `runMain`: exit 0 done, 1 refused or failed.
 */

import type { Logger } from "@yourfriendaaron/capability";
import { requireComposed } from "../composition.js";
import { beginTransaction, enclosedIn } from "../db-client.js";
import type { KernelDatabase, SqlClient } from "../db-client.js";
import { assertManifestIssuer } from "../environment.js";
import { KERNEL_ADMIN_ROLE, KERNEL_APP, KERNEL_SCOPES } from "../identity/scopes.js";
import { newCorrelationId, newRequestId } from "../ids.js";
import { createPool, processLogger } from "../main.js";
import { createKernelRuntime } from "../runtime.js";
import { auditRef, capability, coldOperatorContext } from "./cold-start.js";
import type { ColdStartAuditRef } from "./cold-start.js";

export const ADMIN_APP = KERNEL_APP;
export const ADMIN_ROLE = KERNEL_ADMIN_ROLE;

/** The one scope `grant_role` gates on (`AUTHZ-03`). */
const OPERATOR_SCOPES: readonly string[] = [KERNEL_SCOPES.GRANT_WRITE];

/** Serialises concurrent runs inside the enclosing transaction; a fixed key, no input. */
const RUN_LOCK = "SELECT pg_advisory_xact_lock(hashtext('kernel.grant_first_kernel_admin'))";

/** Identifiers only (`SEC-05`). */
export interface GrantFirstKernelAdminResult {
  user_subject: string;
  app: string;
  role: string;
  grant_id: string;
  audit: ColdStartAuditRef;
  granted_at: string;
}

export interface GrantFirstKernelAdminDeps {
  /** The app's database. The test tier satisfies this over the live server. */
  db: KernelDatabase;
  now?: () => Date;
}

/** Subjects holding the administrator role on the kernel, by grant row. */
async function adminHolders(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT DISTINCT uar.user_subject
       FROM kernel.user_app_role uar
       JOIN kernel.role r ON r.id = uar.role_id
       JOIN kernel.app a ON a.id = r.app_id
      WHERE a.name = $1 AND r.name = $2
      ORDER BY uar.user_subject`,
    [ADMIN_APP, ADMIN_ROLE],
  );
  return rows.map((row) => String((row as { user_subject: unknown }).user_subject));
}

/** Subjects whose kernel email matches, case-insensitively. */
async function subjectsByEmail(client: SqlClient, email: string): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT subject FROM kernel.kernel_user WHERE lower(btrim(email)) = lower(btrim($1)) ORDER BY subject`,
    [email],
  );
  return rows.map((row) => String((row as { subject: unknown }).subject));
}

export async function runGrantFirstKernelAdmin(
  deps: GrantFirstKernelAdminDeps,
): Promise<GrantFirstKernelAdminResult> {
  const now = deps.now ?? (() => new Date());
  // The composition's one input to this run; throws before a connection is used.
  const email = requireComposed("firstAdminEmail", "the first-admin run has no one to grant")();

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
  let result: GrantFirstKernelAdminResult;
  try {
    await outer.client.query(RUN_LOCK);
    const holders = await adminHolders(outer.client);
    if (holders.length > 0) {
      throw new Error(
        `refusing to run: the kernel already has an administrator (${holders.join(", ")}). ` +
          "This run makes the first one; every later change is a grant_role by an administrator",
      );
    }
    const subjects = await subjectsByEmail(outer.client, email);
    if (subjects.length === 0) {
      throw new Error(
        "refusing to run: no kernel user has the first administrator's email. The person signs in once first, so the kernel holds their subject",
      );
    }
    if (subjects.length > 1) {
      throw new Error(
        `refusing to run: the first administrator's email matches more than one kernel user (${subjects.join(", ")}); grant by subject instead`,
      );
    }
    const userSubject = subjects[0]!;

    const db = enclosedIn(outer.client);
    const runtime = await createKernelRuntime({
      db,
      now,
      unitlessAudit: async (write) => {
        deferred.push(write);
      },
    });
    const meta = { correlation_id: newCorrelationId(), request_id: newRequestId(), surface: "cli" as const };
    const granted = (await runtime.invoke(
      capability(runtime, "grant_role"),
      { user_subject: userSubject, app: ADMIN_APP, role: ADMIN_ROLE },
      coldOperatorContext(OPERATOR_SCOPES),
      meta,
    )) as { outcome: "granted" | "already_granted"; grant_id: string; role: string };

    // The audit row must be in the log before anything commits.
    const audit = await auditRef(db, "kernel.grant_role", meta.correlation_id, meta.request_id);
    result = {
      user_subject: userSubject,
      app: ADMIN_APP,
      role: granted.role,
      grant_id: granted.grant_id,
      audit,
      granted_at: now().toISOString(),
    };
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

export async function grantFirstKernelAdmin(logger: Logger = processLogger()): Promise<void> {
  // Before a connection opens: the manifest is this environment's own (`WF-21a`).
  assertManifestIssuer();
  const { db, close } = createPool();
  try {
    const result = await runGrantFirstKernelAdmin({ db });
    logger.internal("first_kernel_admin_granted", {
      subject: result.user_subject,
      grant_id: result.grant_id,
      audit_envelope_id: result.audit.envelope_id,
      correlation_id: result.audit.correlation_id,
      request_id: result.audit.request_id,
    });
  } finally {
    await close();
  }
}

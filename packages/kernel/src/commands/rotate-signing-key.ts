/**
 * The operator run that rotates the signing key when no kernel administrator
 * is reachable: it reads the key that signs and rotates it with
 * `rotate_signing_key`, through the real pipeline under the tokenless
 * `operator:cold-start` identity (`AUD-06` 6d). With `compromised`, every
 * previous key is revoked and the JWKS drops it at once, so each app refuses
 * the tokens it signed within its key cache's five minutes (`JWT-06`).
 *
 * ONE UNIT. The read, the rotation and its audit row run inside one enclosing
 * transaction (`enclosedIn`) under the rotation's advisory lock. A row with no
 * unit to ride (a denial, an error) is written after the enclosing
 * transaction ends, so a failed run keeps its denial or error row and nothing
 * else (`AUD-03`). The context holds `kernel:signing_key.rotate` alone, the
 * one scope `rotate_signing_key` gates on (`AUTHZ-03`).
 *
 * REFUSALS, before anything is written: a kernel with no active key (the
 * first one is the runtime's to create at boot).
 *
 * SECURITY: destructive with no reversal. Its one log line,
 * `signing_key_rotated`, carries key ids and counts only, never key material
 * (`SEC-05`). The composition's entry file runs it under `runMain`: exit 0
 * done, 1 refused or failed.
 */

import type { Logger } from "@yourfriendaaron/capability";
import { beginTransaction, enclosedIn } from "../db-client.js";
import type { KernelDatabase } from "../db-client.js";
import { readSigningKeys } from "../domain/signing-keys.js";
import { assertManifestIssuer } from "../environment.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import { newCorrelationId, newRequestId } from "../ids.js";
import { createPool, processLogger } from "../main.js";
import { createKernelRuntime } from "../runtime.js";
import { auditRef, capability, coldOperatorContext } from "./cold-start.js";
import type { ColdStartAuditRef } from "./cold-start.js";

/** The one scope `rotate_signing_key` gates on (`AUTHZ-03`). */
const OPERATOR_SCOPES: readonly string[] = [KERNEL_SCOPES.SIGNING_KEY_ROTATE];

/** Key ids and counts only (`SEC-05`). */
export interface RotateSigningKeyResult {
  previous_key_id: string;
  key_id: string;
  compromised: boolean;
  retired_key_ids: string[];
  revoked_key_ids: string[];
  next_due_at: string;
  audit: ColdStartAuditRef;
}

export interface RotateSigningKeyDeps {
  /** The kernel's database. The test tier satisfies this over the live server. */
  db: KernelDatabase;
  /** Revoke every previous key at once instead of retiring the active one with the overlap. */
  compromised: boolean;
  now?: () => Date;
}

export async function runRotateSigningKey(deps: RotateSigningKeyDeps): Promise<RotateSigningKeyResult> {
  const now = deps.now ?? (() => new Date());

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
  let result: RotateSigningKeyResult;
  try {
    const db = enclosedIn(outer.client);
    const runtime = await createKernelRuntime({
      db,
      now,
      unitlessAudit: async (write) => {
        deferred.push(write);
      },
    });
    const active = (await readSigningKeys(runtime.signingKeys)).active;
    if (active === undefined) {
      throw new Error("refusing to run: the kernel holds no active signing key; start the kernel once to create it");
    }
    const meta = { correlation_id: newCorrelationId(), request_id: newRequestId(), surface: "cli" as const };
    const rotated = (await runtime.invoke(
      capability(runtime, "rotate_signing_key"),
      { expected_kid: active.key_id, compromised: deps.compromised },
      coldOperatorContext(OPERATOR_SCOPES),
      meta,
    )) as { key_id: string; retired_key_ids: string[]; revoked_key_ids: string[]; next_due_at: string };

    // The audit row must be in the log before anything commits.
    const audit = await auditRef(db, "kernel.rotate_signing_key", meta.correlation_id, meta.request_id);
    result = {
      previous_key_id: active.key_id,
      key_id: rotated.key_id,
      compromised: deps.compromised,
      retired_key_ids: rotated.retired_key_ids,
      revoked_key_ids: rotated.revoked_key_ids,
      next_due_at: rotated.next_due_at,
      audit,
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

/** The entry the composition's command calls; `compromised` from its `--compromised` flag. */
export async function rotateSigningKeyRun(
  options: { compromised: boolean },
  logger: Logger = processLogger(),
): Promise<void> {
  // Before a connection opens: the manifest is this environment's own (`WF-21a`).
  assertManifestIssuer();
  const { db, close } = createPool();
  try {
    const result = await runRotateSigningKey({ db, compromised: options.compromised });
    logger.internal("signing_key_rotated", {
      previous_key_id: result.previous_key_id,
      key_id: result.key_id,
      compromised: result.compromised,
      revoked_keys: result.revoked_key_ids.length,
      retired_keys: result.retired_key_ids.length,
      audit_envelope_id: result.audit.envelope_id,
      correlation_id: result.audit.correlation_id,
      request_id: result.audit.request_id,
    });
  } finally {
    await close();
  }
}

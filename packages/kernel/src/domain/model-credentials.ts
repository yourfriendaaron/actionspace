// SECURITY: the one kernel path a live model provider credential passes through; a value kept, logged or echoed here is a stolen key, `contracts/security.md` `SEC-05`.
/**
 * Rotating a model provider credential, and what the page says of it.
 *
 * - A rotation writes the new value into the host's secret store through the
 *   composition's `SecretStoreWriter`, then records the name, the instant, the
 *   person and the store's version. The value is never kept, returned or put
 *   in an error: a store failure is answered with its class name alone.
 * - Only a name the writer lists can be rotated: the store's own credential is
 *   narrowed to those names, and any other is `404`.
 * - An app's read is current when it read the version the last rotation wrote
 *   or, with no version to compare, when it read after the rotation.
 */

import { NotFound, ServiceUnavailable } from "@yourfriendaaron/capability";
import type { ModelCredentialEntry, SecretStoreWriter } from "@yourfriendaaron/capability";
import type { ModelCredentialReadRow, ModelCredentialRotationRow, ModelCredentialStore } from "../db/model-credentials/model-credentials.js";

/** The resource a name the writer does not list is not found as. */
export const MODEL_CREDENTIAL_RESOURCE = "kernel.model_credential";

/** No writer composed: no credential is listed, so every rotation is not found. */
export const NO_SECRET_STORE: SecretStoreWriter = {
  credentials: [],
  write: async () => {
    throw new ServiceUnavailable("No secret store is composed.");
  },
};

export type ModelCredentialReadStatus = "current" | "stale";

/** Whether `read` took the value the last rotation wrote. */
export function readStatus(rotation: ModelCredentialRotationRow | undefined, read: ModelCredentialReadRow): ModelCredentialReadStatus {
  if (rotation === undefined) return "current";
  if (rotation.version !== undefined && read.version !== undefined) return rotation.version === read.version ? "current" : "stale";
  return read.readAt.getTime() >= rotation.rotatedAt.getTime() ? "current" : "stale";
}

/** The named credential, or `404` when the writer does not list it. */
export function listedCredential(writer: SecretStoreWriter, name: string): ModelCredentialEntry {
  const entry = writer.credentials.find((candidate) => candidate.name === name);
  if (entry === undefined) throw new NotFound(MODEL_CREDENTIAL_RESOURCE, name);
  return entry;
}

export async function rotateModelCredential(
  store: ModelCredentialStore,
  writer: SecretStoreWriter,
  input: { name: string; value: string; rotatedBy: string; now: Date },
): Promise<ModelCredentialRotationRow> {
  listedCredential(writer, input.name);
  let written: { version?: string };
  try {
    written = await writer.write(input.name, input.value);
  } catch (err) {
    // A fresh error, no cause: an adapter's message is never trusted to leave the value out.
    const kind = err instanceof Error ? err.name : "unknown";
    throw new ServiceUnavailable(`The secret store did not take the new value (${kind}). Nothing was recorded; try again.`);
  }
  const row: ModelCredentialRotationRow = {
    name: input.name,
    rotatedAt: input.now,
    rotatedBy: input.rotatedBy,
    version: written.version,
  };
  await store.recordRotation(row);
  return row;
}

/**
 * The signing keys as an administrator sees and rotates them
 * (`capabilities/signing-keys`): the key that signs, its age and when the
 * daily `tick` rotates it next, every key's status, and a rotation now. A
 * plain rotation retires the active key with the overlap; a compromised one
 * revokes every previous key, which the JWKS drops at once (`keys.ts`).
 *
 * - A rotation names the key id its reader saw sign: one that moved since is
 *   a `409`, so two administrators never rotate twice over one look.
 * - One transaction-scoped advisory lock (`SIGNING_KEY_ROTATION_LOCK`)
 *   serialises rotations, the daily `tick`'s included, so two that read the
 *   same key cannot both pass the check or interleave their writes.
 * - Nothing here reads or returns key material.
 */

import { Conflict } from "@yourfriendaaron/capability";
import { ROTATION_MAX_AGE_MS, SIGNING_KEY_ROTATION_LOCK } from "../db/identity/keys.js";
import type { SigningKeyRow, SigningKeyService } from "../db/identity/keys.js";
import type { SqlClient } from "../db-client.js";

/** Re-exported so capabilities and commands reach persistence through the domain (`ARCH-01`). */
export { createSigningKeyService, createSigningKeyStore } from "../db/identity/keys.js";
export type { SigningKeyService } from "../db/identity/keys.js";

/** One key, as the keys view reads it. */
export interface SigningKeyView {
  key_id: string;
  status: SigningKeyRow["status"];
  created_at: string;
  activated_at?: string;
  retired_at?: string;
  revoked_at?: string;
}

export interface SigningKeysView {
  /** The key that signs now, its activation and the daily rotation's next due instant; absent before the first activation. */
  active?: { key_id: string; activated_at: string; next_due_at: string };
  /** Every key the kernel holds, newest first. */
  keys: SigningKeyView[];
}

function iso(value: Date | undefined): string | undefined {
  return value === undefined ? undefined : value.toISOString();
}

function activeOf(rows: readonly SigningKeyRow[]): SigningKeyRow | undefined {
  return rows
    .filter((row) => row.status === "active")
    .sort((a, b) => (b.activatedAt?.getTime() ?? 0) - (a.activatedAt?.getTime() ?? 0))[0];
}

export async function readSigningKeys(service: SigningKeyService): Promise<SigningKeysView> {
  const rows = await service.keys();
  const active = activeOf(rows);
  const keys = [...rows]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
    .map((row) => {
      const view: SigningKeyView = { key_id: row.keyId, status: row.status, created_at: row.createdAt.toISOString() };
      const activated = iso(row.activatedAt);
      const retired = iso(row.retiredAt);
      const revoked = iso(row.revokedAt);
      return {
        ...view,
        ...(activated === undefined ? {} : { activated_at: activated }),
        ...(retired === undefined ? {} : { retired_at: retired }),
        ...(revoked === undefined ? {} : { revoked_at: revoked }),
      };
    });
  if (active === undefined) return { keys };
  const activatedAt = active.activatedAt ?? active.createdAt;
  return {
    active: {
      key_id: active.keyId,
      activated_at: activatedAt.toISOString(),
      next_due_at: new Date(activatedAt.getTime() + ROTATION_MAX_AGE_MS).toISOString(),
    },
    keys,
  };
}

export interface SigningKeyRotation {
  key_id: string;
  retired_key_ids: string[];
  revoked_key_ids: string[];
  next_due_at: string;
}

/**
 * Rotates now inside `unit`, which `service` writes through, when the key
 * that signs is still `expectedKid`; `409 signing_key_changed` otherwise.
 */
export async function rotateSigningKey(
  unit: SqlClient,
  service: SigningKeyService,
  input: { expectedKid: string; compromised: boolean; now: Date },
): Promise<SigningKeyRotation> {
  await unit.query(SIGNING_KEY_ROTATION_LOCK);
  const active = activeOf(await service.keys());
  if (active === undefined || active.keyId !== input.expectedKid) {
    throw new Conflict(
      "signing_key_changed",
      "The signing key changed since it was read: another rotation ran. Read the keys again before rotating.",
    );
  }
  const report = await service.rotateNow(input.now, { compromised: input.compromised });
  return {
    key_id: report.keyId!,
    retired_key_ids: report.retiredKeyIds,
    revoked_key_ids: report.revokedKeyIds ?? [],
    next_due_at: report.nextDueAt!.toISOString(),
  };
}

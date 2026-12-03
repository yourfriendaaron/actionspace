/**
 * The signing keys (`JWT-02`, `JWT-06`): the administrator's read of their
 * rotation state, and a rotation now.
 *
 * - `list_signing_keys` reads the key that signs, when it was activated and
 *   when the daily `tick` rotates it next, and every key's status and dates.
 *   No key material is read or returned.
 * - `rotate_signing_key` activates a new key now. Plain, the previous key
 *   retires with the overlap, so every token it signed still verifies; with
 *   `compromised`, every previous key is revoked and the JWKS drops it at
 *   once, so each app stops trusting it within its key cache's five minutes.
 *   It names the key id its reader saw sign (`409 signing_key_changed`
 *   otherwise), is `destructive` (a revoked key is never restored), takes the
 *   user's confirmation on the kill switch page, and is closed to every agent.
 *   Its `cli` surface is the operator's command (`commands/rotate-signing-key.ts`)
 *   for when no administrator is reachable.
 *
 * Both run on the invocation's unit, so the rotation and its audit row commit
 * together (`AUD-10`); the service the composition builds is bound to it.
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { InvocationContext, Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { readSigningKeys, rotateSigningKey } from "../../domain/signing-keys.js";
import type { SigningKeyService } from "../../domain/signing-keys.js";
import type { SqlClient } from "../../db-client.js";
import { unitOf } from "../unit.js";

const signingKeyResources = resourceTypes("kernel", "signing_key");

/** The most keys the kernel holds at once: the active one, the overlap and 90 days of retired and revoked keys. */
const KEYS_MAX = 512;

export interface SigningKeyCapabilityOptions {
  /** The signing-key service, bound to the invocation's unit. */
  signingKeys: (unit: SqlClient) => SigningKeyService;
  /** The instant a rotation is stamped with; the system clock when absent. */
  now?: () => Date;
}

const keyId = z.string().min(1).max(128);

export function declareSigningKeyCapabilities(options: SigningKeyCapabilityOptions, registry: Registry): void {
  const now = options.now ?? (() => new Date());
  const serviceOf = (ctx: InvocationContext, capability: string) => options.signingKeys(unitOf(ctx, capability));

  registry.define({
    name: "list_signing_keys",
    title: "List the signing keys",
    summary:
      "The key that signs tokens now, when it was activated and when the daily rotation is next due, and every key the kernel holds with its status and dates. No key material.",
    required_scope: KERNEL_SCOPES.SIGNING_KEY_READ,
    agent_reachable: false,
    audit_action: "kernel.list_signing_keys",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: signingKeyResources.signing_key,
    // The kill switch page's read and its REST twin.
    surfaces: ["ui", "rest"],
    rest: { method: "GET", path: "/v1/signing-keys" },
    input: z.strictObject({}),
    output: z.strictObject({
      active: z
        .strictObject({ key_id: z.string(), activated_at: z.string(), next_due_at: z.string() })
        .optional(),
      keys: z
        .array(
          z.strictObject({
            key_id: z.string(),
            status: z.enum(["pending", "active", "retired", "revoked"]),
            created_at: z.string(),
            activated_at: z.string().optional(),
            retired_at: z.string().optional(),
            revoked_at: z.string().optional(),
          }),
        )
        .max(KEYS_MAX),
    }),
    handler: async (_input, ctx) => readSigningKeys(serviceOf(ctx, "list_signing_keys")),
  });

  registry.define({
    name: "rotate_signing_key",
    title: "Rotate the signing key now",
    summary:
      "Activate a new signing key now. The previous key keeps verifying for the overlap, or, when compromised, every previous key is revoked and leaves the published key set at once, so apps refuse the tokens it signed within five minutes. Names the key id that was read as signing.",
    required_scope: KERNEL_SCOPES.SIGNING_KEY_ROTATE,
    // A rotation changes what every app trusts: a person's act or the operator's, never an agent's (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.rotate_signing_key",
    // `destructive`: a revoked key is never restored, and a retired one is never made active again.
    side_effects: ["write", "destructive"],
    // The kill switch page asks first.
    confirmed_by: "app",
    data_class: "internal",
    resource_type: signingKeyResources.signing_key,
    resource_id_path: "expected_kid",
    concurrency: { expected_version: "expected_kid" },
    reversal: {
      none: true,
      reason: "a key, once retired or revoked, never signs again; the next rotation replaces the new key",
    },
    // `cli` is the operator's command for when no administrator is reachable (`commands/rotate-signing-key.ts`).
    surfaces: ["ui", "rest", "cli"],
    rest: { method: "POST", path: "/v1/signing-keys/rotate", success: 200 },
    failure_states: [
      {
        code: "conflict",
        status: 409,
        when: "The key that signs is no longer expected_kid: another rotation ran since it was read (kernel.signing_key_changed).",
      },
    ],
    input: z.strictObject({
      // The `active.key_id` `list_signing_keys` returned.
      expected_kid: keyId,
      // Revoke every previous key at once instead of retiring the active one with the overlap.
      compromised: z.boolean(),
    }),
    output: z.strictObject({
      key_id: z.string(),
      retired_key_ids: z.array(z.string()).max(KEYS_MAX),
      revoked_key_ids: z.array(z.string()).max(KEYS_MAX),
      next_due_at: z.string(),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "rotate_signing_key");
      const rotation = await rotateSigningKey(unit, options.signingKeys(unit), {
        expectedKid: input.expected_kid,
        compromised: input.compromised,
        now: now(),
      });
      ctx.auditExtra("kernel.compromised", input.compromised);
      ctx.auditExtra("kernel.new_key_id", rotation.key_id);
      ctx.auditExtra("kernel.revoked_keys", rotation.revoked_key_ids.length);
      ctx.auditExtra("kernel.retired_keys", rotation.retired_key_ids.length);
      return rotation;
    },
  });
}

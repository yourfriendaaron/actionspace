/**
 * `revoke_refresh_family`: an app's sign-out ends its session at the kernel
 * too (`guides/security.md` §2.1), by revoking the refresh-token family the
 * session holds (`domain/sessions.ts`).
 *
 * - The caller is the app's own service principal, on its kernel-minted
 *   service token (security rule 3), never the person's token: the session's
 *   access token may already have expired at sign-out.
 * - The app comes from the caller's server-side binding
 *   (`kernel.service_app_binding`), never from the input; an `act`-bearing
 *   token, a human and an unbound service are refused.
 * - Off the agent and job surfaces: only an app's sign-out calls it.
 *
 * SECURITY: the input is a credential. No `resource_id_path`: the audit row
 * names the family from the output, and nothing here logs or returns the
 * token (`SEC-05`).
 */

import { z } from "zod";
import { NotFound, isDelegated, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { revokeBoundAppRefreshFamily } from "../../domain/sessions.js";
import { unitOf } from "../unit.js";

const familyResources = resourceTypes("kernel", "refresh_family");

/** `deps.now` is injectable so a test can pin the revocation instant. */
export function declareSessionCapabilities(
  deps: { now?: () => Date } = {},
  registry: Registry,
): void {
  const now = () => (deps.now ?? (() => new Date()))();

  registry.define({
    name: "revoke_refresh_family",
    title: "End a session's refresh tokens",
    summary:
      "Revoke the refresh-token family of one session the calling app holds, at that session's sign-out, so no token in it is redeemed again; a second revoke changes nothing.",
    required_scope: KERNEL_SCOPES.REFRESH_FAMILY_REVOKE,
    audit_action: "kernel.revoke_refresh_family",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: familyResources.refresh_family,
    resource_id: ({ output }) => output.family_id,
    concurrency: {
      none: true,
      reason: "the revoke only stamps unset revoked_at values on the family's rows; a concurrent revoke reaches the same end state",
    },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/refresh-families/revoke" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal, or the token names no family the caller's bound app holds.",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an app.",
      },
    ],
    input: z.strictObject({
      /** The refresh token the session holds. A credential: hashed on arrival, never stored or echoed. */
      refresh_token: z.string().min(1).max(512),
    }),
    output: z.strictObject({
      family_id: z.string(),
      outcome: z.enum(["revoked", "already_revoked"]),
      revoked_at: z.string(),
    }),
    handler: async (input, ctx) => {
      if (isDelegated(ctx) || ctx.principal.type !== "service") {
        throw new NotFound("kernel.refresh_family");
      }
      // On the invocation's unit: the revocation and its audit row commit together (`AUD-10`).
      const revoked = await revokeBoundAppRefreshFamily(unitOf(ctx, "revoke_refresh_family"), {
        serviceId: ctx.principal.sub,
        refreshToken: input.refresh_token,
        now: now(),
      });
      return {
        family_id: revoked.familyId,
        outcome: revoked.outcome,
        revoked_at: revoked.revokedAt.toISOString(),
      };
    },
  });
}

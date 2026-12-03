// SECURITY: mints the kernel's own service token for an app's `on_confirm` capability, `contracts/security.md` "Security-sensitive paths".
/**
 * Delivering a staged act's outcome (as-fsy.6, `SEC-30d`): the kernel
 * invokes the capability the descriptor names as `on_confirm`, over the
 * app's REST binding, carrying `{ staged_act_id, outcome, confirmer_sub?,
 * payload_hash }`, under a service token the kernel mints for itself
 * (`INBOX_NAMES.kernel_service_sub`): audience the app, the one scope the
 * capability requires, sixty seconds. A cloud agent is refused on every
 * capability some descriptor names as `on_confirm` (kernel-agents'
 * admission), so this token is the one way in.
 *
 * Throws on anything but a `2xx`; the inbox drain retries with backoff. The
 * app's handler is idempotent on `staged_act_id` (it completes or refuses a
 * staged act once), so a repeat after an unobserved answer changes nothing.
 */

import { fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { mintToken } from "../identity/claims.js";
import { kernelIdentity } from "../identity/policy.js";
import type { SigningKeyMaterial } from "../db/identity/keys.js";
import { INBOX_NAMES } from "./inbox.js";
import type { OutcomeDelivery } from "./inbox.js";

/** One request's worth: the token never outlives the call it rides. */
export const ON_CONFIRM_TOKEN_SECONDS = 60;

/** The call's budget, its retry included. */
export const ON_CONFIRM_DEADLINE_MS = 10_000;

export interface OnConfirmDeliveryDeps {
  activeSigningKey: (at: Date) => Promise<SigningKeyMaterial>;
  issuer: string;
  now: () => Date;
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

/** The capability's address and scope, from the app definition the composition passed. */
function onConfirmTarget(app: string, capability: string): { url: string; scope: string } {
  const known = kernelIdentity().capability(`${app}.${capability}`);
  const base = kernelIdentity()
    .manifest()
    .apps.find((candidate) => candidate.name === app)?.base_url;
  if (known?.rest === undefined || known.requiredScope === undefined || base === undefined) {
    throw new Error(`the app ${app} declares no REST binding and scope for ${capability}`);
  }
  return { url: new URL(known.rest.path, base).toString(), scope: known.requiredScope };
}

export function createOnConfirmDelivery(deps: OnConfirmDeliveryDeps): OutcomeDelivery {
  return {
    async deliver({ app, on_confirm, outcome, correlation_id }) {
      const { url, scope } = onConfirmTarget(app, on_confirm);
      const now = deps.now();
      const audience = new URL(url).origin;
      const { token } = await mintToken({
        signingKey: await deps.activeSigningKey(now),
        audience,
        subject: INBOX_NAMES.kernel_service_sub,
        principalType: "service",
        scopes: [scope],
        issuanceCeiling: [scope],
        lifetimeSeconds: ON_CONFIRM_TOKEN_SECONDS,
        issuer: deps.issuer,
        now,
      });
      const response = await fetchWithDeadline(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-correlation-id": correlation_id,
          // The app completes a staged act once (`API-13`).
          "idempotency-key": `on_confirm:${outcome.staged_act_id}`,
        },
        body: JSON.stringify(outcome),
        deadlineMs: ON_CONFIRM_DEADLINE_MS,
        retry: { methods: "all" },
        target: "app_on_confirm",
        correlationId: correlation_id,
        logger: deps.logger,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new Error(`the app's on_confirm answered ${String(response.status)}`);
    },
  };
}

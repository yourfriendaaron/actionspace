/**
 * The ordinary-client ceilings: the scopes the kernel will mint for a
 * first-party (non-agent) OAuth client (`JWT-17` on the client-class axis).
 *
 * SECURITY: each ceiling is the composition's typed positive list
 * (`identity/policy.ts`), never derived from the vocabulary, so a scope added
 * to the vocabulary (including host-authority scopes) reaches no ordinary
 * client until a reviewed edit names it there. Keyed on `kernel.app.name`; a
 * registered ordinary client not listed is refused at issuance
 * (`resolveClientIssuancePolicy`). A `Map`, not an object literal, so a client
 * named `toString` cannot read a prototype member as a ceiling.
 */

import { kernelIdentity } from "./policy.js";

/** Exact, case-sensitive. `undefined` means the caller MUST refuse, not mint unbounded. */
export function ordinaryClientCeiling(clientName: string): readonly string[] | undefined {
  return kernelIdentity().ordinaryClientCeilings.get(clientName);
}

export function isSupportedOrdinaryClient(clientName: string): boolean {
  return kernelIdentity().ordinaryClientCeilings.has(clientName);
}

export function supportedOrdinaryClientNames(): string[] {
  return [...kernelIdentity().ordinaryClientCeilings.keys()].sort();
}

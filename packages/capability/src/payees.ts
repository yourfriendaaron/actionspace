// SECURITY: the payee details hash a mandate's snapshot pins; a hash that misses a field lets a changed payee receive a payout, `contracts/security.md` "Security-sensitive paths".
/**
 * Payees (`SEC-34`): the parties a payout may reach, each recorded by a
 * person. A payee's details hash is the SHA-256 hex of the RFC 8785
 * canonical bytes of `{ rail, currency, instrument_ref, display_name }`;
 * a mandate names its payees as targets of a `<domain>.payee` resource type with that
 * hash as their snapshot, and the pre-dispatch money check (`money.ts`)
 * refuses a payout to a payee whose hash moved since signing (`SEC-34a`).
 *
 * The canonical form is `canonicalize`'s strict mode: keys sorted by UTF-16
 * code unit and strings in JSON's escaping, which is RFC 8785 for an object
 * of strings.
 */
import { canonicalize, sha256Hex } from "./canonical.js";
import type { PaymentRail } from "./payment-provider.js";

/** The name a payee's resource type carries in its domain, `<domain>.payee` (`SEC-34`). */
export const PAYEE_RESOURCE_NAME = "payee";

/** Whether `resource_type` is a domain's payee type: a mandate's payee target and a payee-recording capability carry one. */
export function isPayeeResourceType(resource_type: string): boolean {
  return resource_type.endsWith(`.${PAYEE_RESOURCE_NAME}`);
}

/** The details a payee's hash covers: every field a payout's destination is read from. */
export interface PayeeDetails {
  readonly rail: PaymentRail;
  readonly currency: string;
  /** The vendor's reference for the payee's instrument, never the account number. */
  readonly instrument_ref: string;
  readonly display_name: string;
}

/** `SEC-34`. SHA-256 hex of the RFC 8785 canonical bytes of the four details, and nothing else of the record. */
export async function payeeDetailsHash(details: PayeeDetails): Promise<string> {
  const { rail, currency, instrument_ref, display_name } = details;
  return sha256Hex(canonicalize({ rail, currency, instrument_ref, display_name }, { strict: true }));
}

/**
 * The kernel's service-scoped address lookup, as the notification drain
 * consumes it (`NTF-01a`, `IDN-12`) and as `bindPerson` binds a delegated
 * caller's person. The adopter's kernel builds the endpoint
 * (`guides/kernel-runsheet.md` "Stage 7: Address lookup"); the app binds this
 * port to it, and tests bind `createTestAddressLookup`.
 */

import { isDelegated } from "./context.js";
import type { AuthzContext } from "./context.js";
import type { Logger } from "./ports.js";

/** The most kernel subjects one lookup names (`IDN-12`). */
export const ADDRESS_LOOKUP_BATCH_LIMIT = 100;

/**
 * Resolves kernel subjects to email addresses at send time. A subject absent
 * from the answer has no address, which the drain records as undeliverable
 * (`NTF-08`). An address is held only for the send it was resolved for: never
 * stored on a row, logged or audited (`NTF-01a`, `SEC-05`).
 */
export interface AddressLookup {
  /** Throws `AddressBatchTooLarge` for more than `ADDRESS_LOOKUP_BATCH_LIMIT` subjects. */
  lookup(subjects: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/**
 * The app's binding of a kernel subject to its own record of the person
 * (`IDN-12`): the one rule its browser sign-in binds by, which `bindPerson`
 * runs for every caller.
 */
export interface PersonBinding {
  /** Whether the app already holds a binding for `subject`. */
  isBound(subject: string): Promise<boolean>;
  /**
   * Binds `subject` to the person `address` names, by the browser sign-in's
   * rule, storing the address only where that sign-in stores a user token's
   * `email`, and logging it nowhere. Idempotent per subject: two first calls
   * at once may both bind, and a browser call binds on every call. Its error
   * may quote the address, so the app never logs it verbatim, as with its
   * browser sign-in (`OBS-09`).
   */
  bind(subject: string, address: string): Promise<void>;
}

/**
 * What `bindPerson` did: bound the person, found a delegated caller's bound already, left
 * them unbound (the call goes on), or met a caller acting for no person.
 */
export type PersonBindingOutcome = "bound" | "already_bound" | "unbound" | "not_a_person";

/**
 * Why a caller's person was left unbound: the one field `person_lookup_failed`
 * logs. A `no_address` person is looked up again on each call, because they
 * may gain a role on the app later.
 */
type UnboundReason = "lookup_failed" | "no_address";

/**
 * Binds the person a call acts for to the app's record of them (`IDN-12`),
 * by the same `bind` for a browser sign-in and a delegated token. A subject
 * the app already binds is never looked up. A user token gives its `email`
 * claim, so it binds on every call and no lookup runs, and an address the
 * kernel took at sign-in reaches the app; a delegated token (an MCP client acting for the
 * person, `IDN-04`) carries none (`JWT-04`), so the address comes from the
 * kernel's lookup, under the app's own service principal. A lookup that
 * fails or answers no address logs `person_lookup_failed` with its reason
 * alone, never an address or the error's text, and the call goes on unbound.
 */
export async function bindPerson(
  ctx: AuthzContext,
  deps: { people: PersonBinding; addresses: AddressLookup; logger: Logger; correlation_id?: string },
): Promise<PersonBindingOutcome> {
  const person = ctx.acting_for;
  if (person.type !== "user") return "not_a_person";
  const delegated = isDelegated(ctx);
  if (delegated && (await deps.people.isBound(person.sub))) return "already_bound";

  const unbound = (reason: UnboundReason): PersonBindingOutcome => {
    deps.logger.internal("person_lookup_failed", {
      reason,
      ...(deps.correlation_id === undefined ? {} : { correlation_id: deps.correlation_id }),
    });
    return "unbound";
  };

  let address: string | undefined;
  if (delegated) {
    try {
      address = (await deps.addresses.lookup([person.sub])).get(person.sub);
    } catch {
      // The reason alone: a lookup's error may quote an address (`NTF-01a`, `OBS-09`).
      return unbound("lookup_failed");
    }
  } else {
    address = ctx.principal.email;
  }
  if (address === undefined || address === "") return unbound("no_address");
  await deps.people.bind(person.sub, address);
  return "bound";
}

/** A lookup over `ADDRESS_LOOKUP_BATCH_LIMIT` subjects, refused before any is read (`IDN-12`). */
export class AddressBatchTooLarge extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`A kernel lookup names ${String(count)} subjects; the limit is ${String(ADDRESS_LOOKUP_BATCH_LIMIT)}.`);
    this.name = "AddressBatchTooLarge";
    this.count = count;
  }
}

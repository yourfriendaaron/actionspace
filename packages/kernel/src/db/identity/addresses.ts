// SECURITY: resolves a person's email address for one send; an address leaked to a log, row or error reaches outside the platform, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's own address lookup (`NTF-01a`, `IDN-12`): the email address
 * `kernel.kernel_user` holds for each subject, read at send time by the
 * kernel's notification drain on its tick. Two recipients are not subjects
 * (`NTF-01b`): a pending invite, by its id, resolves to the address
 * `kernel.access_invite` holds while it is pending, and the ops recipient
 * (`KERNEL_OPS_RECIPIENT`) to the composition's ops address while one is set.
 * A recipient with no row, or an empty address, is absent from the answer,
 * which the drain records as undeliverable (`NTF-08`). The answer is held
 * only for the sends of one run: never stored, logged or audited.
 * `readGrantedAddresses` is the read an app's drain and its `bindPerson`
 * reach through `read_user_addresses`, held to the people granted on that app.
 */

import { ADDRESS_LOOKUP_BATCH_LIMIT, AddressBatchTooLarge } from "@yourfriendaaron/capability";
import type { AddressLookup } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";
import { KERNEL_OPS_RECIPIENT } from "../../domain/access-notifications.js";

export interface KernelAddressLookupOptions {
  /** The adopter's ops address for the role-change alert, read at each run; absent, the ops recipient is undeliverable. */
  opsAddress?: () => string | undefined;
}

/**
 * The addresses `read_user_addresses` answers an app (`IDN-12`): for
 * each subject that holds at least one role on `appName` now, the email
 * address its identity provider asserted at its latest sign-in. A subject
 * with no such role, no row or an empty address is absent. Reads nothing
 * beside the address: no name, role or other claim.
 */
export async function readGrantedAddresses(
  client: SqlClient,
  input: { appName: string; subjects: readonly string[] },
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (input.subjects.length === 0) return found;
  const result = await client.query(
    `SELECT u.subject, u.email
       FROM kernel.kernel_user u
      WHERE u.subject = ANY($1::text[])
        AND u.email <> ''
        AND EXISTS (
              SELECT 1
                FROM kernel.user_app_role g
                JOIN kernel.app a ON a.id = g.app_id
               WHERE g.user_subject = u.subject AND a.name = $2
            )`,
    [[...input.subjects], input.appName],
  );
  for (const raw of result.rows) found.set(String(raw["subject"]), String(raw["email"]));
  return found;
}

export function createKernelAddressLookup(client: SqlClient, options: KernelAddressLookupOptions = {}): AddressLookup {
  return {
    async lookup(subjects: readonly string[]): Promise<ReadonlyMap<string, string>> {
      if (subjects.length > ADDRESS_LOOKUP_BATCH_LIMIT) throw new AddressBatchTooLarge(subjects.length);
      const found = new Map<string, string>();
      if (subjects.length === 0) return found;
      const result = await client.query(
        `SELECT subject, email FROM kernel.kernel_user WHERE subject = ANY($1::text[]) AND email <> ''
         UNION ALL
         SELECT id AS subject, email FROM kernel.access_invite WHERE id = ANY($1::text[]) AND email <> ''`,
        [[...subjects]],
      );
      for (const raw of result.rows) found.set(String(raw["subject"]), String(raw["email"]));
      if (subjects.includes(KERNEL_OPS_RECIPIENT)) {
        const ops = options.opsAddress?.();
        if (ops !== undefined && ops !== "") found.set(KERNEL_OPS_RECIPIENT, ops);
      }
      return found;
    },
  };
}

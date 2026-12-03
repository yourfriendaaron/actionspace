// SECURITY: answers people's email addresses to an app's server; an address leaked to a log, row or error reaches outside the platform, `contracts/security.md` "Security-sensitive paths".
/**
 * `read_user_addresses`: an app's notification drain resolves the kernel
 * subjects it recorded to their addresses at send time (`IDN-12` 12a,
 * `NTF-01a`), and an app binds the person a delegated token acts for to its
 * record of them (`IDN-12` 12b, `bindPerson`); `guides/kernel-runsheet.md`
 * "Stage 7: Address lookup" builds it. The app consumes it through the
 * `AddressLookup` port.
 *
 * - The caller is an app's own service principal holding
 *   `kernel:user_address.read`. The app comes from its server-side binding
 *   (`callerApp`), never from the input: a person or a delegated token (an
 *   agent client acting for one) is answered `404`, an unbound service `403`.
 *   A caller without the scope is refused `403` by the pipeline.
 * - One call names 1 to `ADDRESS_LOOKUP_BATCH_LIMIT` subjects; more is `422`.
 * - The answer maps each subject that holds a role on the caller's app and
 *   has an address to the address its identity provider asserted at its
 *   latest sign-in. Any other subject is left out, never answered `404` on
 *   its own, so the answer tells an app nothing about people outside it.
 * - Closed to agents and offered on `rest` alone: only an app's server calls it.
 * - Audited as a `confidential` read (`AUD-04`) with two counts, the subjects
 *   asked and answered, and no subject or address (`AUD-09`).
 */

import { z } from "zod";
import { ADDRESS_LOOKUP_BATCH_LIMIT, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { readGrantedAddresses } from "../../db/identity/addresses.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { unitOf } from "../unit.js";

const addressResources = resourceTypes("kernel", "user_address");

const READ_USER_ADDRESSES = "read_user_addresses";

export function declareUserAddressCapabilities(registry: Registry): void {
  registry.define({
    name: READ_USER_ADDRESSES,
    title: "Look up people's addresses",
    summary:
      "Resolve up to 100 kernel subjects to the email address each asserted at their latest sign-in, for the calling app's notification drain or its binding of a delegated caller's person. Only people holding a role on the calling app are answered; any other subject is left out.",
    required_scope: KERNEL_SCOPES.USER_ADDRESS_READ,
    // An address reaches a person outside the platform: an app server's read, never an agent's.
    agent_reachable: false,
    audit_action: `kernel.${READ_USER_ADDRESSES}`,
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: addressResources.user_address,
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/user-addresses/read", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is a person or a delegated token, not an app's own service principal." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({
      subjects: z.array(z.string().min(1).max(64)).min(1).max(ADDRESS_LOOKUP_BATCH_LIMIT),
    }),
    output: z.strictObject({
      addresses: z.record(z.string(), z.string()),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, READ_USER_ADDRESSES);
      const appName = await callerApp(createServiceBindings(unit), ctx, { resource: addressResources.user_address });
      const found = await readGrantedAddresses(unit, { appName, subjects: input.subjects });
      ctx.auditExtra("kernel.subjects_asked", input.subjects.length);
      ctx.auditExtra("kernel.subjects_answered", found.size);
      return { addresses: Object.fromEntries(found) };
    },
  });
}

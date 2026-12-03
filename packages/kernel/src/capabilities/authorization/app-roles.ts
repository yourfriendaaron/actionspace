// SECURITY: answers people's roles on an app to its server; a read that reached another app's roles, a person or an agent would disclose authorization outside the app, `contracts/security.md` "Security-sensitive paths".
/**
 * `read_app_roles`: an app's work that runs without a person's token (a job,
 * a webhook, a recipient list) refreshes its record of who holds which of its
 * roles, so a demotion or removal reaches it with no sign-in (`IDN-12` 12c);
 * `guides/kernel-runsheet.md` "Stage 7: Address lookup" builds it. The app
 * consumes it through the `RoleLookup` port.
 *
 * - The caller is an app's own service principal holding
 *   `kernel:app_role.read`. The app comes from its server-side binding
 *   (`callerApp`), never from the input: a person or a delegated token (an
 *   agent client acting for one) is answered `404`, an unbound service `403`.
 *   A caller without the scope is refused `403` by the pipeline.
 * - One call names 1 to `ADDRESS_LOOKUP_BATCH_LIMIT` subjects; more is `422`.
 * - The answer maps each subject that holds a role on the caller's app now to
 *   its role names on that app, sorted: the names a token for that app
 *   carries in `roles`. Any other subject is left out, never answered `404`
 *   on its own, so the answer tells an app nothing about people outside it.
 * - Closed to agents and offered on `rest` alone: only an app's server calls it.
 * - Audited as a `confidential` read (`AUD-04`) with two counts, the subjects
 *   asked and answered, and no subject or role (`AUD-09`).
 */

import { z } from "zod";
import { ADDRESS_LOOKUP_BATCH_LIMIT, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { readAppRoles } from "../../db/identity/app-roles.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { unitOf } from "../unit.js";

const roleResources = resourceTypes("kernel", "grant");

const READ_APP_ROLES = "read_app_roles";

export function declareAppRoleCapabilities(registry: Registry): void {
  registry.define({
    name: READ_APP_ROLES,
    title: "Read people's roles on this app",
    summary:
      "Read the current role names of up to 100 kernel subjects on the calling app, for its work that runs without their token. Only people holding a role on the calling app are answered; any other subject is left out.",
    required_scope: KERNEL_SCOPES.APP_ROLE_READ,
    // Who holds which role is an app server's to read for its own people, never an agent's.
    agent_reachable: false,
    audit_action: `kernel.${READ_APP_ROLES}`,
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: roleResources.grant,
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/app-roles/read", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is a person or a delegated token, not an app's own service principal." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({
      subjects: z.array(z.string().min(1).max(64)).min(1).max(ADDRESS_LOOKUP_BATCH_LIMIT),
    }),
    output: z.strictObject({
      roles: z.record(z.string(), z.array(z.string())),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, READ_APP_ROLES);
      const appName = await callerApp(createServiceBindings(unit), ctx, { resource: roleResources.grant });
      const found = await readAppRoles(unit, { appName, subjects: input.subjects });
      ctx.auditExtra("kernel.subjects_asked", input.subjects.length);
      ctx.auditExtra("kernel.subjects_answered", found.size);
      return { roles: Object.fromEntries(found) };
    },
  });
}

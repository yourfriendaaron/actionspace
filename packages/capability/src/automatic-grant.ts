/**
 * `AUTHZ-14`'s one exception to administrator-made grants: an automatic grant
 * of one app role at a person's first sign-in after the declaration exists,
 * from a named email domain. The kernel parses each declaration with
 * `AutomaticGrantSchema` when its identity configuration loads and again in
 * the reconcile, so a malformed one refuses the start. `decided_in` names the
 * recorded decision (an ADR path or a spec section) that authorised the grant;
 * a sign-in allowlist is authentication and never one.
 *
 * This module is `@yourfriendaaron/capability/automatic-grant`, which a
 * deployed kernel imports at run time: it needs zod and the import-free `kernel-name.ts` alone. The conformance
 * pack's schemas re-export it.
 *
 * Not read: whether `decided_in` names a real decision to grant, and a
 * sign-in path that grants a role with no declaration.
 */

import { z } from "zod";

import { KERNEL_NAME } from "./kernel-name.js";

/** `cite("AUTHZ-14")` of the conformance pack, which its cite test holds this text to. */
const AUTHZ_14 = "AUTHZ-14 (node_modules/@yourfriendaaron/contracts/contracts/authz.md)";

export const AutomaticGrantSchema = z
  .object({
    app: z.string().regex(/^[a-z][a-z0-9-]*$/, "an app name"),
    role: z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "a role is <app>.<tier>"),
    on: z.literal("first_sign_in"),
    email_domains: z
      .array(
        z
          .string()
          .regex(
            /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/,
            "a lowercase domain: labels joined by dots, no \"@\", no wildcard",
          ),
      )
      .min(1),
    reason: z.string().trim().min(1),
    decided_in: z.string().trim().min(1),
  })
  .strict()
  .superRefine((grant, ctx) => {
    const [roleApp, tier] = grant.role.split(".");
    if (roleApp !== grant.app) {
      ctx.addIssue({
        code: "custom",
        path: ["role"],
        message: `role ${grant.role} belongs to another app than ${grant.app}; ${AUTHZ_14}`,
      });
    }
    if (grant.app === KERNEL_NAME || tier === "admin") {
      ctx.addIssue({
        code: "custom",
        path: ["role"],
        message: `an automatic grant never confers administration; ${AUTHZ_14}`,
      });
    }
    if (new Set(grant.email_domains).size !== grant.email_domains.length) {
      ctx.addIssue({ code: "custom", path: ["email_domains"], message: "a domain is named twice" });
    }
  });

/** One declaration, as `AutomaticGrantSchema` parses it. */
export type AutomaticGrant = z.infer<typeof AutomaticGrantSchema>;

/** The domain of an address, after its last `@`, trimmed and lower-cased; `undefined` where there is none. */
export function emailDomainOf(email: string): string | undefined {
  const at = email.lastIndexOf("@");
  if (at === -1) return undefined;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain === "" ? undefined : domain;
}

/** Whether a declaration applies to the address: its domain is one the declaration names, exactly. */
export function automaticGrantApplies(grant: Pick<AutomaticGrant, "email_domains">, email: string): boolean {
  const domain = emailDomainOf(email);
  return domain !== undefined && grant.email_domains.includes(domain);
}

/** The granter an automatic grant records on the grant row: `automatic:<role>`, never a person. */
export function automaticGranter(roleName: string): string {
  return `automatic:${roleName}`;
}

/** Whether a grant row's granter is an automatic grant's, so a page shows it as Automatic. */
export function isAutomaticGranter(grantedBy: string): boolean {
  return grantedBy.startsWith("automatic:");
}

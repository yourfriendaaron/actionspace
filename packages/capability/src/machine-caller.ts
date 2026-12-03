// SECURITY: the second lock on the machine scopes; a change here can let a
// person or an agent run an app's own scheduled and inbound work.
/**
 * `requireMachineCaller`: the first line of every capability whose
 * `required_scope` is a machine scope. Such a capability runs only for the
 * app's own service principal acting on its own account: `principal.type` is
 * `service`, no person is behind it (`acting_for` is the principal itself),
 * and the principal is the app's own registration and not another service
 * principal. An app with no own principal configured refuses every machine
 * caller. A delegated token is refused too, since
 * an agent client acting for a person is also a `service` principal (`IDN-04`).
 *
 * The scope alone already keeps everyone else out; this check does not rely
 * on it.
 */
import { Forbidden } from "./errors.js";
import type { InvocationContext } from "./invocation-context.js";

/** The part of an invocation context the machine check reads. */
export type MachineCaller = Pick<InvocationContext, "principal" | "acting_for">;

/**
 * Whether the caller is the app's own service principal acting on its own
 * account, for no person and no other client. `serviceSub` is that
 * principal's `sub`; `undefined` states that no own principal is configured,
 * and then no caller matches.
 */
export function isMachineCaller(ctx: MachineCaller, serviceSub: string | undefined): boolean {
  if (serviceSub === undefined) return false;
  return ctx.principal.type === "service" && ctx.acting_for.sub === ctx.principal.sub && ctx.principal.sub === serviceSub;
}

/** Throws `Forbidden("business_rule", ...)` naming `appLabel` unless `isMachineCaller`. */
export function requireMachineCaller(ctx: MachineCaller, options: { serviceSub: string | undefined; appLabel: string }): void {
  if (!isMachineCaller(ctx, options.serviceSub)) {
    throw new Forbidden("business_rule", `Only ${options.appLabel}'s own service runs this.`);
  }
}

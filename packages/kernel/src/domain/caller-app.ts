/**
 * Which app a service acts for (`AUTHZ-04`, `AUTHZ-10`): the binding the
 * kernel holds (`kernel.service_app_binding`), never the caller's say, so a
 * stolen credential cannot act under another app's name. Every capability a
 * bound service calls asks `callerApp`, and every refusal has one shape:
 *
 * - a caller that is not a service on its own account (a person, or a
 *   service acting for one) is answered `404` for the capability's resource,
 *   since the capability is not one it could reach;
 * - an unbound service, one bound to another app than the input names, and
 *   one bound to an app outside those the call accepts are each `403`
 *   `business_rule`, the detail naming which.
 */

import { Forbidden, NotFound, isDelegated } from "@yourfriendaaron/capability";
import type { InvocationContext } from "@yourfriendaaron/capability";
import type { ServiceBindings } from "../db/policy/bindings.js";

export type { ServiceBindings } from "../db/policy/bindings.js";
export { createServiceBindings } from "../db/policy/bindings.js";

export interface CallerAppOptions {
  /** The resource type a caller that is not a service on its own account is answered `404` for. */
  resource: string;
  /** The app the input names: refused unless the binding names the same one. */
  app?: string;
  /** The apps the call accepts; any other binding is refused. Absent, every app. */
  among?: readonly string[];
}

/** The app the calling service is bound to, or the refusal above. */
export async function callerApp(
  bindings: ServiceBindings,
  ctx: InvocationContext,
  opts: CallerAppOptions,
): Promise<string> {
  if (isDelegated(ctx) || ctx.principal.type !== "service") throw new NotFound(opts.resource);
  return serviceApp(bindings, ctx.principal.sub, opts);
}

/** As `callerApp`, for a path that holds the service's id rather than its context. */
export async function serviceApp(
  bindings: ServiceBindings,
  serviceId: string,
  opts: Omit<CallerAppOptions, "resource"> = {},
): Promise<string> {
  const app = await bindings.boundAppOf(serviceId);
  if (app === undefined) {
    throw new Forbidden("business_rule", "The calling service is not bound to an app; an association is established server-side.");
  }
  if (opts.app !== undefined && app !== opts.app) {
    throw new Forbidden("business_rule", "The calling service is bound to a different app.");
  }
  if (opts.among !== undefined && !opts.among.includes(app)) {
    throw new Forbidden("business_rule", "The calling service is bound to an app this call does not accept.");
  }
  return app;
}

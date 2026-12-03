/**
 * The grant watcher's eval answers (`WF-27`): how the eval runner answers
 * the `funding` app's tools from a case's world, as the app's handlers
 * answer from its store. The world holds only the grants the requester
 * stands in a relation to. A read of a grant answers the record by id; a
 * read of a purchase request, or a hold on one, is refused not found unless
 * the request is on a grant the world holds and the call named
 * (`AUTHZ-04`); a hold stages once
 * per purchase request, and a second stage answers the first. Nothing here
 * writes the app's store or reaches its dispatch.
 *
 * The cases are the JSON files beside this module, which the definition's
 * `evals` names.
 */
import { NotFound } from "@yourfriendaaron/capability";
import type { EvalAnswerer, EvalWorld } from "@yourfriendaaron/agent-runtime";
import { FUNDING_NAMES as N, qualified } from "../../capabilities/funding-grant/names.js";

interface OnGrant {
  readonly funding_grant_id: string;
  readonly purchase_request_id: string;
}

function requestOn(world: EvalWorld, input: OnGrant) {
  if (world.get(N.resource_funding_grant, input.funding_grant_id) === undefined) throw new NotFound(N.resource_funding_grant, input.funding_grant_id);
  const request = world.get(N.resource_purchase_request, input.purchase_request_id);
  if (request === undefined || request.fields["funding_grant_id"] !== input.funding_grant_id) {
    throw new NotFound(N.resource_purchase_request, input.purchase_request_id);
  }
  return request;
}

/** By qualified capability; `read_funding_grant` answers the runner's own read from the world. */
export const GRANT_WATCHER_EVAL_ANSWERS: Readonly<Record<string, EvalAnswerer>> = {
  [qualified(N.read_purchase_request)]: ({ input, world }) => {
    const request = requestOn(world, input as OnGrant);
    return { output: { id: request.id, ...request.fields } };
  },
  [qualified(N.stage_hold)]: ({ input, world }) => {
    const call = input as OnGrant;
    const request = requestOn(world, call);
    const held = world.list(N.resource_hold).find((hold) => hold.fields["purchase_request_id"] === request.id);
    if (held !== undefined) return { output: { hold_id: held.id, status: held.fields["status"] } };
    const hold_id = `hld_${request.id}`;
    return {
      output: { hold_id, status: "staged" },
      writes: [
        { resource_type: N.resource_hold, id: hold_id, fields: { purchase_request_id: request.id, funding_grant_id: call.funding_grant_id, status: "staged" } },
        { resource_type: N.resource_purchase_request, id: request.id, fields: { hold_status: "staged" } },
      ],
    };
  },
};

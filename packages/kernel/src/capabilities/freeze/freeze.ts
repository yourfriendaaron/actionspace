/**
 * The kill switch (`AUTHZ-08`, runsheet stage 5): its three reads and its two
 * writes.
 *
 * - `read_freeze_state` is an app's whole read, which its pipeline makes once
 *   per freeze TTL: every capability the calling service's bound app
 *   registers in its definition, frozen or not, in one query. It names only
 *   that app's own capabilities, so it is no catalogue oracle; an unbound
 *   service answers for nothing and reads per name.
 * - `check_capability_frozen` is an app's read of one switch, live from the
 *   same `FreezeStore` the pipeline uses, for a name the whole read leaves
 *   out. A never-frozen name is `false`, not `404`, so the read is no
 *   catalogue oracle.
 * - For both, `404` is only a caller that is not a nondelegated service.
 * - `list_frozen_capabilities` is the administrator's read: every freeze in
 *   force and every capability a freeze can still be thrown on. A person's
 *   alone, under its own human-only scope (`kernel:freeze.list`); `404` is a
 *   caller that is not a person acting for themselves.
 * - `freeze_capability` throws a freeze. It is a plain idempotent write, not
 *   `destructive`: it removes nothing and `unfreeze_capability` undoes it, and
 *   step 3 refuses a `destructive` capability on a stale freeze reading or on
 *   degraded claims, the two moments a stop is most needed.
 * - `unfreeze_capability` releases one. It deletes the row and lets the
 *   refused capability run again, so it is `destructive`: step 3 holds it to
 *   the destructive rate limit and refuses it while the switch cannot be read
 *   or the caller's claims could not be re-resolved. It names the freeze by
 *   capability and `frozen_at`, and `freeze_capability` reverses it.
 * - Both writes are gated by human-only scopes of their own
 *   (`kernel:freeze.write`, `kernel:freeze.release`), run on the invocation's
 *   unit so the row and its audit row commit together (`AUD-10`), and reach
 *   every app's pipeline within the freeze cache's TTL (5 s).
 * - The administrator's three are on `ui` as well as `rest`: the kill-switch
 *   page (`surfaces/freeze-admin.ts`) invokes them, and none of the five can
 *   itself be frozen (`UNFREEZABLE_CAPABILITIES`).
 *
 * SECURITY: the audit row's actor is the verified principal; nothing in the
 * body names who acted. Capability names and instants are the whole of what
 * is stored and returned (`SEC-05`).
 */

import { z } from "zod";
import { NotFound, isDelegated, resourceTypes } from "@yourfriendaaron/capability";
import type { FreezeStore, InvocationContext, Registry } from "@yourfriendaaron/capability";
import { KERNEL_APP, KERNEL_SCOPES } from "../../identity/scopes.js";
import { kernelIdentity } from "../../identity/policy.js";
import { createServiceBindings } from "../../domain/caller-app.js";
import {
  createFreezeListing,
  createFreezeReleases,
  createFreezeStates,
  createFreezeThrows,
  freezeCapability,
  listFreezes,
  readAppFreezeState,
  unfreezeCapability,
} from "../../domain/freeze.js";
import { unitOf } from "../unit.js";

const freezeResources = resourceTypes("kernel", "capability");

/**
 * An app process's pipeline is the only caller: a person's or a delegated token
 * holding `kernel:freeze.read` is refused, which is what the unthrottled read
 * rests on (`CAP-17`).
 */
function refuseUnlessServiceReader(ctx: InvocationContext): void {
  if (isDelegated(ctx) || ctx.principal.type !== "service") {
    throw new NotFound("kernel.freeze_reader", "this caller is not a nondelegated service principal");
  }
}

/**
 * A person acting for themselves is the only caller of the administrator's
 * list: the scope is human-only, and a service or a delegated token that
 * carried it is refused as absent.
 */
function refuseUnlessPerson(ctx: InvocationContext): void {
  if (isDelegated(ctx) || ctx.principal.type !== "user") {
    throw new NotFound("kernel.freeze_lister", "this caller is not a person acting for themselves");
  }
}

const capabilityName = z.string().min(1).max(128);
export function declareFreezeCapability(store: FreezeStore,
  registry: Registry,
): void {
  // The kernel, then each app the composition lists, read once at declaration.
  const freezeApp = z.enum([KERNEL_APP, ...kernelIdentity().apps.map((app) => app.name)] as [string, ...string[]]);
  registry.define({
    name: "read_freeze_state",
    title: "Read the calling app's freeze state",
    summary:
      "Report, for every capability the calling app registers, whether it is currently frozen (the kill switch's read half, for the whole app at once).",
    required_scope: KERNEL_SCOPES.FREEZE_READ,
    audit_action: "kernel.read_freeze_state",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: freezeResources.capability,
    // No `cli`: an app's service principal is the only caller (`DP-37`).
    surfaces: ["rest", "job"],
    // One read per 5 s TTL per app process; throttled, every replica's
    // destructive capabilities would fail closed with 503 together.
    rate_limit: {
      none: true,
      reason:
        "service-principal-only read the pipeline makes once per freeze TTL per app process; " +
        "throttling it refuses every destructive capability platform-wide (AUTHZ-08)",
      reattest_by: "2027-09-01",
    },
    // A singleton: the calling app has exactly one freeze state (`API-04`).
    rest: { method: "GET", path: "/v1/freeze-state" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal (kernel.freeze_reader).",
      },
    ],
    input: z.strictObject({}),
    output: z.strictObject({
      /** Each capability the calling app's definition registers; a name it leaves out is read with check_capability_frozen. */
      capabilities: z.record(z.string(), z.boolean()),
    }),
    handler: async (_input, ctx) => {
      refuseUnlessServiceReader(ctx);
      const unit = unitOf(ctx, "freeze");
      // An unbound service answers for nothing: its per-name read never needed a binding.
      const app = await createServiceBindings(unit).boundAppOf(ctx.principal.sub);
      return { capabilities: await readAppFreezeState(createFreezeStates(unit), app) };
    },
  });

  registry.define({
    name: "check_capability_frozen",
    title: "Read a capability's freeze state",
    summary:
      "Report whether one capability is currently frozen (the kill switch's read half).",
    required_scope: KERNEL_SCOPES.FREEZE_READ,
    audit_action: "kernel.check_capability_frozen",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: freezeResources.capability,
    // So denial and error rows name the switch read (`CAP-26`).
    resource_id_path: "capability",
    // No `cli`: an app's service principal is the only caller (`DP-37`).
    surfaces: ["rest", "job"],
    // Each app process reads here each name its whole read leaves out, once
    // per 5 s TTL (all of them against an app that lists none), so the
    // 600/minute default would throttle a second replica and fail
    // destructive capabilities closed with 503.
    rate_limit: {
      none: true,
      reason:
        "service-principal-only read the pipeline makes once per freeze TTL per app process for each capability its whole read leaves out; " +
        "throttling it refuses every destructive capability platform-wide (AUTHZ-08)",
      reattest_by: "2027-09-01",
    },
    rest: { method: "GET", path: "/v1/frozen/{capability}" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal (kernel.freeze_reader).",
      },
    ],
    input: z.strictObject({
      capability: z.string().min(1).max(128),
    }),
    output: z.strictObject({
      frozen: z.boolean(),
    }),
    handler: async (input, ctx) => {
      refuseUnlessServiceReader(ctx);
      return { frozen: await store.isFrozen(input.capability) };
    },
  });

  registry.define({
    name: "list_frozen_capabilities",
    title: "List the freezes in force",
    summary:
      "Every freeze in force, newest first, each with the app that registers the capability, its title and the frozen_at instant unfreeze_capability takes; and every capability a freeze can still be thrown on. For a person granted kernel.admin.",
    required_scope: KERNEL_SCOPES.FREEZE_LIST,
    audit_action: "kernel.list_frozen_capabilities",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: freezeResources.capability,
    // No `job` or `cli` (`DP-37`): the kill-switch page's read, and a person's alone.
    surfaces: ["rest", "ui"],
    rest: { method: "GET", path: "/v1/frozen" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a service or a delegated token, not a person acting for themselves (kernel.freeze_lister).",
      },
    ],
    input: z.strictObject({}),
    output: z.strictObject({
      frozen: z.array(
        z.strictObject({
          capability: z.string(),
          /** Absent, with `title` and `action`, for a name no app registers. */
          app: freezeApp.optional(),
          title: z.string().optional(),
          /** The capability's audit action, which the admin pages' words are keyed by. */
          action: z.string().optional(),
          frozen_at: z.string(),
        }),
      ),
      freezable: z.array(
        z.strictObject({
          capability: z.string(),
          app: freezeApp,
          title: z.string(),
          action: z.string(),
        }),
      ),
    }),
    handler: async (_input, ctx) => {
      refuseUnlessPerson(ctx);
      const listing = await listFreezes(createFreezeListing(unitOf(ctx, "freeze")), {
        kernel: registry.all().map((capability) => ({
          name: capability.name,
          title: capability.title,
          action: capability.audit_action,
        })),
      });
      return {
        frozen: listing.frozen.map((freeze) => ({
          capability: freeze.capability,
          ...(freeze.known === undefined
            ? {}
            : { app: freeze.known.app, title: freeze.known.title, action: freeze.known.action }),
          frozen_at: freeze.frozenAt,
        })),
        freezable: listing.freezable,
      };
    },
  });

  registry.define({
    name: "freeze_capability",
    title: "Freeze a capability",
    summary:
      "Stop one named capability for every caller on every surface until it is unfrozen; each call to it is refused with 423 locked within five seconds. Freezing an already frozen capability changes nothing and returns the freeze in force.",
    required_scope: KERNEL_SCOPES.FREEZE_WRITE,
    audit_action: "kernel.freeze_capability",
    // Not `destructive`: nothing is removed, `unfreeze_capability` undoes it,
    // and a stop has to run on a stale freeze reading and on degraded claims.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: freezeResources.capability,
    resource_id_path: "capability",
    concurrency: {
      none: true,
      reason: "the freeze's identity is the capability name; a concurrent freeze of the same name is the same freeze and keeps the first instant",
    },
    // No `job` or `cli` (`DP-37`): a person granted `kernel.admin` is the only caller.
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/frozen" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The name is not a capability any app registers.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The name is one of the kill switch's own capabilities (its freeze, its release, one of its reads, one of its agent suspends or its agent listing), which cannot be frozen (kernel.freeze_protected).",
      },
    ],
    input: z.strictObject({
      capability: capabilityName,
    }),
    output: z.strictObject({
      outcome: z.enum(["frozen", "already_frozen"]),
      capability: z.string(),
      app: freezeApp,
      /** The instant the freeze in force was thrown; `unfreeze_capability` takes it back. */
      frozen_at: z.string(),
    }),
    handler: async (input, ctx) => {
      const result = await freezeCapability(createFreezeThrows(unitOf(ctx, "freeze")), {
        capability: input.capability,
        kernelNames: new Set(registry.all().map((capability) => capability.name)),
      });
      return {
        outcome: result.outcome,
        capability: result.capability,
        app: result.app,
        frozen_at: result.frozenAt,
      };
    },
  });

  registry.define({
    name: "unfreeze_capability",
    title: "Unfreeze a capability",
    summary:
      "Release one freeze, named by its capability and the frozen_at instant freeze_capability returned, so the capability runs again within five seconds. A freeze thrown at any other instant is left in force.",
    required_scope: KERNEL_SCOPES.FREEZE_RELEASE,
    audit_action: "kernel.unfreeze_capability",
    side_effects: ["write", "destructive"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: freezeResources.capability,
    resource_id_path: "capability",
    concurrency: { expected_version: "frozen_at" },
    reversal: { capability: "freeze_capability" },
    // No `job` or `cli` (`CAP-15(b)`): releasing the switch is a kernel administrator's act alone.
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/frozen/{capability}/unfreeze" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "No freeze is in force on the named capability.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The freeze in force was thrown at a different instant from frozen_at (kernel.freeze_changed).",
      },
    ],
    input: z.strictObject({
      capability: capabilityName,
      // The instant `freeze_capability` returned: an ISO 8601 datetime
      // string of at most 40 characters.
      frozen_at: z.iso.datetime().max(40),
    }),
    output: z.strictObject({
      capability: z.string(),
      /** The instant the released freeze had been thrown. */
      frozen_at: z.string(),
    }),
    handler: async (input, ctx) => {
      const released = await unfreezeCapability(createFreezeReleases(unitOf(ctx, "freeze")), {
        capability: input.capability,
        frozenAt: input.frozen_at,
      });
      return { capability: released.capability, frozen_at: released.frozenAt };
    },
  });
}

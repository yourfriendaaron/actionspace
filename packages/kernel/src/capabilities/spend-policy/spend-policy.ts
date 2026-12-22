/**
 * The kernel's spend-policy capabilities. The
 * kernel stores the policy and never enforces it: nothing here reads a ledger,
 * calls a provider, or trusts a cap from a request body.
 *
 * - Writes and erasure require `kernel:spend_policy.write`, which is in
 *   `KERNEL_HUMAN_ONLY_SCOPES`: `mintToken` and `create_service_principal` both refuse
 *   it to services. Writes are `rest`/`ui` only, never `mcp`.
 * - The bound read takes its app from the server-owned association, refuses
 *   delegated and non-service callers, and returns only subjects a live grant
 *   authorizes to that app.
 * - Receipts match the same association and are monotonic.
 * - Every write runs on `ctx.db`, so the row and the revision bump commit
 *   together and the CAS lock is held to commit.
 *
 * SECURITY: identifiers and amounts only (`SEC-05`); no value is interpolated
 * into SQL.
 */

import { z } from "zod";
import { NotFound, resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import {
  bindServiceApp,
  bindableApps,
  POLICY_BUCKETS,
  clearPolicyOverride,
  createSpendPolicyStore,
  erasePolicyForSubject,
  readPolicy,
  readPolicySnapshotForApp,
  recordPolicyReceipt,
  eligibleApps,
  setPolicyDefault,
  setPolicyOverride,
} from "../../domain/policy.js";
import { isPrefixedId } from "../../id/ulid.js";
import { unitOf } from "../unit.js";

const policyResources = resourceTypes("kernel", "spend_policy");

/**
 * Matches `numeric(20,6)` so a value the column cannot hold exactly is refused,
 * not rounded. Zero is allowed; USD is implied.
 */
// 21 characters: the 14 integer and 6 fractional digits `numeric(20, 6)` holds, and the point.
const AMOUNT = z
  .string()
  .max(21)
  .regex(/^\d{1,14}(\.\d{1,6})?$/, "a non-negative USD decimal, at most six fractional digits");

const BUCKET = z.enum(POLICY_BUCKETS);
const SUBJECT = z
  .string()
  .min(4)
  .max(128)
  .refine((value) => isPrefixedId(value, "usr"), "a user subject is `usr_` + a canonical ULID");
const EXPECTED_REVISION = z.number().int().min(0).optional();
/**
 * A subject the kernel reads back: the kernel user row's text, as
 * `list_authorization` reports it. `SUBJECT` guards what a caller writes; on a
 * read it would fail the whole answer over one held row.
 */
const HELD_SUBJECT = z.string();

const defaultRow = z.strictObject({
  bucket: z.string(),
  currency: z.string(),
  amount: AMOUNT,
  revision: z.number().int().min(0),
});
const overrideRow = z.strictObject({
  subject: HELD_SUBJECT,
  bucket: z.string(),
  currency: z.string(),
  amount: AMOUNT,
  revision: z.number().int().min(0),
});
const syncRow = z.strictObject({
  app: z.string(),
  /** Null before the app's first receipt. */
  persisted_revision: z.number().int().min(0).nullable(),
  persisted_at: z.string().nullable(),
  /** `pending` until the app confirms it persisted the head revision; never from an optimistic update. */
  status: z.enum(["current", "pending"]),
});
const effectiveRow = z.strictObject({
  bucket: z.string(),
  currency: z.string(),
  amount: AMOUNT,
  /** `override` whenever an override row exists, including an override of 0. */
  source: z.enum(["default", "override"]),
});
const userRow = z.strictObject({
  subject: HELD_SUBJECT,
  email: z.string(),
  display_name: z.string().nullable(),
  apps: z.array(z.string()),
  effective: z.array(effectiveRow),
});

/** A bound caller must be a nondelegated service principal. */
/** What a caller that is not a bound service is answered `404` for (`callerApp`). */
const BOUND_SERVICE = "kernel.spend_policy_binding";

/** `deps.now` is injectable so a test can pin the instants a write records. */
export function declareSpendPolicyCapabilities(
  deps: { now?: () => Date } = {},
  registry: Registry,
): void {
  const now = () => (deps.now ?? (() => new Date()))();
  // The composed apps, read once at declaration; none composed, no binding is accepted.
  const bindable = bindableApps();
  const APP = bindable.length === 0 ? z.never() : z.enum(bindable as [string, ...string[]]);

  registry.define({
    name: "set_spend_policy_default",
    title: "Set a platform spend default",
    summary:
      "Set the platform-wide USD daily cap for one eligible bucket, with an optional compare-and-set revision.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_WRITE,
    audit_action: "kernel.set_spend_policy_default",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    resource_id_path: "bucket",
    concurrency: {
      none: true,
      reason: "the write takes the head row's lock and bumps the revision; a caller may pass expected_revision to refuse a lost update",
    },
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/spend/policy/defaults" },
    failure_states: [
      {
        code: "conflict",
        status: 409,
        when: "expected_revision does not match the current policy revision (kernel.spend_policy_revision_mismatch).",
      },
    ],
    input: z.strictObject({ bucket: BUCKET, amount: AMOUNT, expected_revision: EXPECTED_REVISION }),
    output: defaultRow,
    handler: async (input, ctx) =>
      setPolicyDefault(createSpendPolicyStore(unitOf(ctx, "spend policy")), {
        bucket: input.bucket,
        amount: input.amount,
        // The acting principal, from the verified context — never the body.
        updatedBy: ctx.principal.sub,
        expectedRevision: input.expected_revision,
        now: now(),
      }),
  });

  registry.define({
    name: "set_spend_policy_override",
    title: "Set a user spend override",
    summary:
      "Set or raise or lower one user's USD daily cap for a bucket, keyed on the kernel subject, with an optional compare-and-set revision.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_WRITE,
    audit_action: "kernel.set_spend_policy_override",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    resource_id_path: "subject",
    concurrency: {
      none: true,
      reason: "the write takes the head row's lock and bumps the revision; expected_revision refuses a lost update",
    },
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/spend/policy/overrides" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The subject is not a kernel user the kernel holds.",
      },
      {
        code: "conflict",
        status: 409,
        when: "expected_revision does not match the current policy revision.",
      },
    ],
    input: z.strictObject({
      subject: SUBJECT,
      bucket: BUCKET,
      amount: AMOUNT,
      expected_revision: EXPECTED_REVISION,
    }),
    output: overrideRow,
    handler: async (input, ctx) =>
      setPolicyOverride(createSpendPolicyStore(unitOf(ctx, "spend policy")), {
        subject: input.subject,
        bucket: input.bucket,
        amount: input.amount,
        updatedBy: ctx.principal.sub,
        expectedRevision: input.expected_revision,
        now: now(),
      }),
  });

  registry.define({
    name: "clear_spend_policy_override",
    title: "Clear a user spend override",
    summary:
      "Physically delete one user's override for a bucket, reverting it to the platform default; an absent override is an idempotent no-op.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_WRITE,
    audit_action: "kernel.clear_spend_policy_override",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    resource_id_path: "subject",
    concurrency: {
      none: true,
      reason: "the delete is by primary key; a repeat clears nothing and moves no revision",
    },
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/spend/policy/overrides/clear" },
    failure_states: [
      {
        code: "conflict",
        status: 409,
        when: "expected_revision does not match the current policy revision.",
      },
    ],
    input: z.strictObject({ subject: SUBJECT, bucket: BUCKET, expected_revision: EXPECTED_REVISION }),
    output: z.strictObject({ outcome: z.literal("cleared"), revision: z.number().int().min(0) }),
    handler: async (input, ctx) =>
      clearPolicyOverride(createSpendPolicyStore(unitOf(ctx, "spend policy")), {
        subject: input.subject,
        bucket: input.bucket,
        expectedRevision: input.expected_revision,
        now: now(),
      }),
  });

  registry.define({
    name: "read_spend_policy",
    title: "Read the spend policy",
    summary:
      "Read the platform defaults, every per-user override, the policy revision, each eligible app's persisted-sync status, and every eligible user's effective cap and its source.",
    // Its own scope (`JWT-14`): view and write are granted independently.
    required_scope: KERNEL_SCOPES.SPEND_POLICY_FULL_READ,
    audit_action: "kernel.read_spend_policy",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    concurrency: {
      none: true,
      reason: "a read holds the head row's shared lock so the snapshot is one consistent state",
    },
    surfaces: ["rest", "ui"],
    rest: { method: "GET", path: "/v1/spend/policy" },
    failure_states: [],
    input: z.strictObject({}),
    output: z.strictObject({
      revision: z.number().int().min(0),
      defaults: z.array(defaultRow),
      overrides: z.array(overrideRow),
      sync: z.array(syncRow),
      users: z.array(userRow),
    }),
    handler: async (_input, ctx) => {
      const snapshot = await readPolicy(createSpendPolicyStore(unitOf(ctx, "spend policy")));
      return {
        revision: snapshot.revision,
        defaults: snapshot.defaults,
        overrides: snapshot.overrides,
        sync: snapshot.sync.map((state) => ({
          app: state.appName,
          persisted_revision: state.persistedRevision ?? null,
          persisted_at: state.persistedAt ?? null,
          status: state.status,
        })),
        users: snapshot.users.map((user) => ({
          subject: user.subject,
          email: user.email,
          display_name: user.displayName ?? null,
          apps: user.apps,
          effective: user.effective,
        })),
      };
    },
  });

  registry.define({
    name: "read_spend_policy_snapshot",
    title: "Read the bound app's spend-policy snapshot",
    summary:
      "Read the platform defaults, the policy revision and only the overrides for users a live grant authorizes to the caller's bound app.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_READ,
    audit_action: "kernel.read_spend_policy_snapshot",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    concurrency: {
      none: true,
      reason: "a read holds the head row's shared lock so the snapshot is one consistent state",
    },
    // An app's service principal is the only reader.
    surfaces: ["rest", "job"],
    rest: { method: "GET", path: "/v1/spend/policy/snapshot" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal (kernel.spend_policy_binding).",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an eligible app.",
      },
    ],
    // The app is never an input; a smuggled field is refused.
    input: z.strictObject({}),
    output: z.strictObject({
      app: z.string(),
      revision: z.number().int().min(0),
      defaults: z.array(defaultRow),
      overrides: z.array(overrideRow),
      /** Sorted; lets the app tell "no override" from "no longer authorized" at an unchanged revision. */
      authorized_subjects: z.array(z.string()),
    }),
    handler: async (_input, ctx) => {
      const unit = unitOf(ctx, "spend policy");
      const app = await callerApp(createServiceBindings(unit), ctx, { resource: BOUND_SERVICE, among: eligibleApps() });
      const store = createSpendPolicyStore(unit);
      const snapshot = await readPolicySnapshotForApp(store, app);
      return {
        app,
        revision: snapshot.revision,
        defaults: snapshot.defaults,
        overrides: snapshot.overrides,
        authorized_subjects: snapshot.authorizedSubjects,
      };
    },
  });

  registry.define({
    name: "record_spend_policy_receipt",
    title: "Record an app's persisted policy revision",
    summary:
      "Record the policy revision the caller's bound app has persisted locally, so the page shows a change as pending until it is confirmed.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_RECEIPT,
    audit_action: "kernel.record_spend_policy_receipt",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    concurrency: {
      none: true,
      reason: "the upsert is monotonic on the revision, so a concurrent replay cannot move it backward",
    },
    surfaces: ["rest", "job"],
    rest: { method: "POST", path: "/v1/spend/policy/receipts" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal.",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an eligible app.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The reported revision is a replay or ahead of the policy the kernel holds.",
      },
    ],
    input: z.strictObject({ revision: z.number().int().min(0) }),
    output: z.strictObject({
      app: z.string(),
      outcome: z.literal("recorded"),
      revision: z.number().int().min(0),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "spend policy");
      const app = await callerApp(createServiceBindings(unit), ctx, { resource: BOUND_SERVICE, among: eligibleApps() });
      const store = createSpendPolicyStore(unit);
      const recorded = await recordPolicyReceipt(store, {
        appName: app,
        revision: input.revision,
        now: now(),
      });
      return {
        app: recorded.app,
        outcome: "recorded" as const,
        revision: recorded.revision,
      };
    },
  });

  registry.define({
    name: "bind_service_app",
    title: "Bind a service principal to an app",
    summary:
      "Establish the server-owned service→app association the bound policy read resolves its app from and the audit write holds the row's app to.",
    // A service never supplies its own binding.
    required_scope: KERNEL_SCOPES.PRINCIPAL_WRITE,
    audit_action: "kernel.bind_service_app",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: policyResources.spend_policy,
    resource_id_path: "service_id",
    concurrency: {
      none: true,
      reason: "one row per service; a rebind replaces it and the audit row records the change",
    },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/service-principals/{service_id}/binding" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The service principal id is not a live principal the kernel holds.",
      },
    ],
    input: z.strictObject({ service_id: z.string().min(4).max(128), app: APP }),
    output: z.strictObject({ service_id: z.string(), app: z.string() }),
    handler: async (input, ctx) => {
      const store = createSpendPolicyStore(unitOf(ctx, "spend policy"));
      if (!(await store.servicePrincipalActive(input.service_id))) {
        throw new NotFound("kernel.service_principal", input.service_id);
      }
      const binding = await bindServiceApp(store, {
        serviceId: input.service_id,
        appName: input.app,
        createdBy: ctx.principal.sub,
        now: now(),
      });
      return { service_id: binding.serviceId, app: binding.appName };
    },
  });

  registry.define({
    name: "erase_spend_policy",
    title: "Erase a user's authoritative spend policy",
    summary:
      "Delete every authoritative override the kernel holds for one subject; each app purges its cached copy on the next sync.",
    required_scope: KERNEL_SCOPES.SPEND_POLICY_WRITE,
    audit_action: "kernel.erase_spend_policy",
    side_effects: ["write", "destructive"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: policyResources.spend_policy,
    resource_id_path: "subject",
    concurrency: {
      none: true,
      reason: "the delete is by subject and moves the revision once when it removes a row",
    },
    reversal: {
      none: true,
      reason: "no copy of an erased override is kept; a later cap is a new override from set_spend_policy_override",
    },
    // The kernel's own deletion path (DATA-20); policy rows only.
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/spend/policy/erase" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The subject is not a kernel user the kernel holds.",
      },
      {
        code: "conflict",
        status: 409,
        when: "expected_revision does not match the current policy revision.",
      },
    ],
    input: z.strictObject({ subject: SUBJECT, expected_revision: EXPECTED_REVISION }),
    output: z.strictObject({
      subject: z.string(),
      deleted: z.number().int().min(0),
      revision: z.number().int().min(0),
    }),
    handler: async (input, ctx) =>
      erasePolicyForSubject(createSpendPolicyStore(unitOf(ctx, "spend policy")), {
        subject: input.subject,
        expectedRevision: input.expected_revision,
        now: now(),
      }),
  });
}

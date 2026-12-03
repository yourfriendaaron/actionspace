/**
 * The spend-policy domain: one USD daily
 * default per bucket plus per-user overrides, with a revision every mutation
 * bumps.
 *
 * - Buckets and eligible apps are closed server constants; the bound read takes
 *   its app from the server-owned association, never the caller.
 * - A compare-and-set mismatch is a typed `409`, not a lost update.
 * - Receipts are monotonic; a replay and a future revision are distinct `409`s.
 * - The kernel stores policy and never enforces it; apps enforce their copy.
 * - Amounts are `numeric` text end to end, never a JS float.
 */

import { Conflict, Forbidden, NotFound } from "@yourfriendaaron/capability";
import { kernelIdentity } from "../identity/policy.js";
import { serviceApp } from "./caller-app.js";
import type {
  EligibleUser,
  PolicyWriteOutcome,
  ReceiptOutcome,
  ServiceAppBinding,
  SpendPolicyDefaultRow,
  SpendPolicyOverrideRow,
  SpendPolicySnapshot,
  SpendPolicyStore,
} from "../db/policy/policy.js";

export type {
  EligibleUser,
  PolicyDeleteOutcome,
  PolicyWriteOutcome,
  ReceiptOutcome,
  ServiceAppBinding,
  SpendPolicyDefaultRow,
  SpendPolicyOverrideRow,
  SpendPolicySnapshot,
  SpendPolicyStore,
  SyncState,
  WriteDefaultInput,
  WriteOverrideInput,
} from "../db/policy/policy.js";

/** The one permitted door from capabilities to the store (`ARCH-01`). */
export { createSpendPolicyStore } from "../db/policy/policy.js";

export const POLICY_BUCKETS = ["chat", "background"] as const;
export type PolicyBucket = (typeof POLICY_BUCKETS)[number];

/**
 * The apps enrolled in the spend policy: each app definition with
 * `spendPolicy`, in the composition's order. Enrolling an app is a reviewed
 * edit to its definition; the schema holds no list of apps, so every receipt
 * write and every bound policy read is checked against this one.
 */
export function eligibleApps(): readonly string[] {
  return kernelIdentity()
    .apps.filter((app) => app.spendPolicy === true)
    .map((app) => app.name);
}

/** An app enrolled in the spend policy. */
export type EligibleApp = string;

/** Refuses an app the composition does not enroll in the spend policy. */
export function assertEligibleApp(appName: string): void {
  if (!eligibleApps().includes(appName)) {
    throw new Forbidden("other", "the app is not one the kernel's composition enrolls in the spend policy");
  }
}

/** The apps a service may be bound to: every app the composition defines, never the kernel. */
export function bindableApps(): readonly string[] {
  return kernelIdentity().apps.map((app) => app.name);
}

/**
 * Binds a live service principal to an app the composition defines; any other
 * app is refused before the write. Any app, not only an enrolled one: the
 * binding is also the app an audit writer may name (`callerApp`), and every
 * bound read that needs enrollment checks it again (`callerApp`'s `among`).
 */
export async function bindServiceApp(
  store: SpendPolicyStore,
  input: { serviceId: string; appName: string; createdBy: string; now: Date },
): Promise<ServiceAppBinding> {
  if (!bindableApps().includes(input.appName)) {
    throw new Forbidden("other", "the app is not one the kernel's composition defines");
  }
  return store.bindService(input);
}

export const POLICY_CURRENCY = "USD";

/** @deprecated `eligibleApps().includes(value)`: `EligibleApp` is `string`, so this narrows nothing; `assertEligibleApp` refuses instead. */
export function isEligibleApp(value: string): value is EligibleApp {
  return eligibleApps().includes(value);
}

function revisionMismatch(expected: number, current: number): Conflict {
  return new Conflict(
    "kernel.spend_policy_revision_mismatch",
    `the policy changed since revision ${expected}; it is now ${current}`,
  );
}

function unwrapWrite(outcome: PolicyWriteOutcome, expected: number | undefined): number {
  if (outcome.outcome === "revision_mismatch") {
    throw revisionMismatch(expected ?? outcome.revision, outcome.revision);
  }
  return outcome.revision;
}

/** Where a user's effective cap for a bucket comes from. */
export type CapSource = "default" | "override";

/** An eligible app's sync state against the head: `pending` until the app confirms it persisted the head revision. */
export type SyncStatus = "current" | "pending";

export interface EffectiveCap {
  bucket: string;
  currency: string;
  amount: string;
  source: CapSource;
}

/**
 * The effective cap per bucket: the user's override when one exists, else the
 * platform default. An override of 0 is an override.
 */
export function effectiveCaps(
  subject: string,
  defaults: readonly SpendPolicyDefaultRow[],
  overrides: readonly SpendPolicyOverrideRow[],
): EffectiveCap[] {
  return defaults.map((row) => {
    const override = overrides.find((candidate) => candidate.subject === subject && candidate.bucket === row.bucket);
    return override === undefined
      ? { bucket: row.bucket, currency: row.currency, amount: row.amount, source: "default" as const }
      : { bucket: row.bucket, currency: override.currency, amount: override.amount, source: "override" as const };
  });
}

/** Never from a local optimistic update: only a receipt for the head revision makes an app current. */
export function syncStatus(head: number, persistedRevision: number | undefined): SyncStatus {
  return persistedRevision !== undefined && persistedRevision >= head ? "current" : "pending";
}

export interface PolicyView extends SpendPolicySnapshot {
  sync: {
    appName: EligibleApp;
    persistedRevision: number | undefined;
    persistedAt: string | undefined;
    status: SyncStatus;
  }[];
  users: (EligibleUser & { effective: EffectiveCap[] })[];
}

export interface AppPolicySnapshot extends SpendPolicySnapshot {
  authorizedSubjects: string[];
}

/**
 * The administrator's view: the policy, each eligible app's sync state with its
 * status against the head, and every eligible user's effective caps.
 */
export async function readPolicy(store: SpendPolicyStore): Promise<PolicyView> {
  const snapshot = await store.snapshot();
  const states = await store.syncStates();
  const apps = eligibleApps();
  const users = await store.eligibleUsers(apps);
  const sync = apps.map((appName) => {
    const state = states.find((candidate) => candidate.appName === appName);
    return {
      appName,
      persistedRevision: state?.persistedRevision,
      persistedAt: state?.persistedAt,
      status: syncStatus(snapshot.revision, state?.persistedRevision),
    };
  });
  return {
    ...snapshot,
    sync,
    users: users.map((user) => ({
      ...user,
      effective: effectiveCaps(user.subject, snapshot.defaults, snapshot.overrides),
    })),
  };
}

export async function readPolicySnapshotForApp(
  store: SpendPolicyStore,
  appName: string,
): Promise<AppPolicySnapshot> {
  const snapshot = await store.snapshotForApp(appName);
  return {
    ...snapshot,
    // Lets the app tell "no override" from "no longer authorized" even when a
    // grant changed without a policy write.
    authorizedSubjects: await store.authorizedSubjectsForApp(appName),
  };
}

export async function setPolicyDefault(
  store: SpendPolicyStore,
  input: { bucket: string; amount: string; updatedBy: string; expectedRevision?: number | undefined; now: Date },
): Promise<{ bucket: string; currency: string; amount: string; revision: number }> {
  const revision = unwrapWrite(
    await store.writeDefault({
      bucket: input.bucket,
      amount: input.amount,
      updatedBy: input.updatedBy,
      expectedRevision: input.expectedRevision,
      now: input.now,
    }),
    input.expectedRevision,
  );
  return { bucket: input.bucket, currency: POLICY_CURRENCY, amount: input.amount, revision };
}

export async function setPolicyOverride(
  store: SpendPolicyStore,
  input: { subject: string; bucket: string; amount: string; updatedBy: string; expectedRevision?: number | undefined; now: Date },
): Promise<{ subject: string; bucket: string; currency: string; amount: string; revision: number }> {
  // A `404`, not a foreign-key `5xx` from the insert.
  if (!(await store.userExists(input.subject))) {
    throw new NotFound("kernel.user", input.subject);
  }
  const revision = unwrapWrite(
    await store.writeOverride({
      subject: input.subject,
      bucket: input.bucket,
      amount: input.amount,
      updatedBy: input.updatedBy,
      expectedRevision: input.expectedRevision,
      now: input.now,
    }),
    input.expectedRevision,
  );
  return { subject: input.subject, bucket: input.bucket, currency: POLICY_CURRENCY, amount: input.amount, revision };
}

/** Deletes the row so the subject reverts to the default; idempotent. */
export async function clearPolicyOverride(
  store: SpendPolicyStore,
  input: { subject: string; bucket: string; expectedRevision?: number | undefined; now: Date },
): Promise<{ outcome: "cleared"; revision: number }> {
  const revision = unwrapWrite(
    await store.clearOverride({
      subject: input.subject,
      bucket: input.bucket,
      expectedRevision: input.expectedRevision,
      now: input.now,
    }),
    input.expectedRevision,
  );
  return { outcome: "cleared", revision };
}

/** Records the revision an app confirmed it persisted. */
export async function recordPolicyReceipt(
  store: SpendPolicyStore,
  input: { appName: string; revision: number; now: Date },
): Promise<{ app: string; outcome: ReceiptOutcome; revision: number }> {
  assertEligibleApp(input.appName);
  const outcome = await store.recordReceipt(input);
  if (outcome === "future") {
    throw new Conflict(
      "kernel.spend_policy_receipt_future",
      "the reported revision is ahead of the policy the kernel holds",
    );
  }
  if (outcome === "replayed") {
    throw new Conflict(
      "kernel.spend_policy_receipt_replay",
      "the reported revision is not newer than the revision already confirmed",
    );
  }
  return { app: input.appName, outcome, revision: input.revision };
}

/**
 * The kernel's deletion path (`DATA-20`). App copies are purged by the next
 * sync.
 */
export async function erasePolicyForSubject(
  store: SpendPolicyStore,
  input: { subject: string; expectedRevision?: number | undefined; now: Date },
): Promise<{ subject: string; deleted: number; revision: number }> {
  if (!(await store.userExists(input.subject))) {
    throw new NotFound("kernel.user", input.subject);
  }
  const outcome = await store.eraseSubject({
    subject: input.subject,
    expectedRevision: input.expectedRevision,
    now: input.now,
  });
  const revision = unwrapWrite(outcome, input.expectedRevision);
  return { subject: input.subject, deleted: outcome.deleted, revision };
}

/** The binding `serviceApp` accepts, read once from `store`. */
async function boundBinding(
  store: Pick<SpendPolicyStore, "bindingForService">,
  serviceId: string,
  opts: Parameters<typeof serviceApp>[2],
): Promise<ServiceAppBinding> {
  const binding = await store.bindingForService(serviceId);
  await serviceApp({ boundAppOf: async () => binding?.appName }, serviceId, opts);
  return binding as ServiceAppBinding;
}

/** @deprecated `serviceApp(bindings, serviceId, { among: eligibleApps() })` from `domain/caller-app`. */
export function requireBoundApp(store: SpendPolicyStore, serviceId: string): Promise<ServiceAppBinding> {
  return boundBinding(store, serviceId, { among: eligibleApps() });
}

/** @deprecated `serviceApp(bindings, serviceId)` from `domain/caller-app`. */
export function requireServiceAppBinding(store: Pick<SpendPolicyStore, "bindingForService">, serviceId: string): Promise<ServiceAppBinding> {
  return boundBinding(store, serviceId, {});
}

/** @deprecated `serviceApp(bindings, serviceId, { app })` from `domain/caller-app`. */
export function requireBindingToApp(
  store: Pick<SpendPolicyStore, "bindingForService">,
  serviceId: string,
  appName: string,
): Promise<ServiceAppBinding> {
  return boundBinding(store, serviceId, { app: appName });
}

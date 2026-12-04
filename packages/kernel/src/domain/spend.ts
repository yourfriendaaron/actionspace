/**
 * The spend domain: the kernel's cross-app spend record (`CAP-18`). Rows are
 * identifiers and amounts only (`SEC-05`).
 */

import type {
  SpendReport,
  SpendReportFilter,
  SpendReportStore,
  SpendReportTotals,
} from "../db/runtime/budget-spend-report.js";

export type {
  SpendActorTotal,
  SpendAppTotal,
  SpendOwnerBucketTotal,
  SpendPrincipalLabel,
  SpendReport,
  SpendReportFilter,
  SpendReportStore,
  SpendReportTotals,
  SpendPrincipalTotal,
} from "../db/runtime/budget-spend-report.js";

export { createSpendReportStore, UNREPORTED } from "../db/runtime/budget-spend-report.js";

/**
 * An idempotent upsert on `(app, capability, principal, owner, bucket, UTC
 * day, currency)`: a redelivery rewrites the same cumulative total, a grown
 * total replaces it, and a smaller one (a stale report landing late) leaves
 * the held total.
 */
export async function recordSpendReport(
  store: SpendReportStore,
  report: SpendReport,
): Promise<void> {
  await store.record(report);
}

/** Summed across days, never across currencies (no exchange rate is held). */
export async function querySpendReport(
  store: SpendReportStore,
  filter: SpendReportFilter,
): Promise<SpendReportTotals> {
  return store.query(filter);
}

/**
 * The capability package's live files' one door to the process environment
 * (`SEC-04`, `no-raw-env`; `**\/test/live/env.ts` is the accessor
 * `eslint.config.js` names). Test-only. The connection itself is read by
 * runtime-pg's `test/live/env.ts`.
 */

export const LIVE_AT_SCALE_ENV = "LIVE_AT_SCALE";

/** The search entries the at-scale measurement seeds when the gate is `1`. */
export const AT_SCALE_ENTRIES = 1_000_000;

/**
 * The search entries `cross-domain-briefing.at-scale.test.ts` seeds and
 * measures: `1` is the 1,000,000-entry measurement, a whole number from 10,000
 * to 1,000,000 a smaller trial of the same run. Unset, that file runs its small
 * guard alone, which is what the live tier runs.
 */
export const liveAtScaleEntries: number | undefined = ((): number | undefined => {
  const raw = (process.env[LIVE_AT_SCALE_ENV] ?? "").trim();
  if (raw === "") return undefined;
  if (raw === "1") return AT_SCALE_ENTRIES;
  const entries = Number(raw);
  if (!Number.isInteger(entries) || entries < 10_000 || entries > AT_SCALE_ENTRIES) {
    throw new Error(`${LIVE_AT_SCALE_ENV} is "${raw}": 1 for the 1,000,000-entry run, or a trial size from 10000 to 1000000.`);
  }
  return entries;
})();

export const LIVE_METRICS_AT_SCALE_ENV = "LIVE_METRICS_AT_SCALE";

/** The invoices `metrics.at-scale.test.ts` seeds and measures when its gate is `1`. */
export const METRICS_AT_SCALE_INVOICES = 100_000;

/**
 * The invoices `metrics.at-scale.test.ts` seeds: `1` is the 100,000-invoice
 * measurement, a whole number from 1,000 to 100,000 a smaller trial. Unset,
 * that file measures nothing, so no tier runs it.
 */
export const liveMetricsAtScaleInvoices: number | undefined = ((): number | undefined => {
  const raw = (process.env[LIVE_METRICS_AT_SCALE_ENV] ?? "").trim();
  if (raw === "") return undefined;
  if (raw === "1") return METRICS_AT_SCALE_INVOICES;
  const invoices = Number(raw);
  if (!Number.isInteger(invoices) || invoices < 1_000 || invoices > METRICS_AT_SCALE_INVOICES) {
    throw new Error(`${LIVE_METRICS_AT_SCALE_ENV} is "${raw}": 1 for the 100,000-invoice run, or a trial size from 1000 to 100000.`);
  }
  return invoices;
})();

/**
 * The S3-compatible store the object store's live file runs against,
 * `LIVE_S3_*` as the header of the root compose.yaml names them. Read when the file runs, so a
 * live file that needs no store does not need them; a missing one throws, so
 * the file fails rather than skipping.
 */
export interface LiveS3Config {
  endpoint: string;
  region: string;
  bucket: string;
  other_bucket: string;
  access_key_id: string;
  secret_access_key: string;
}

export function liveS3Config(): LiveS3Config {
  const read = (name: string): string => {
    const value = (process.env[name] ?? "").trim();
    if (value === "") throw new Error(`${name} is not set: start the store with docker compose up (compose.yaml), whose header names the LIVE_S3_* values.`);
    return value;
  };
  return {
    endpoint: read("LIVE_S3_ENDPOINT"),
    region: read("LIVE_S3_REGION"),
    bucket: read("LIVE_S3_BUCKET"),
    other_bucket: read("LIVE_S3_OTHER_BUCKET"),
    access_key_id: read("LIVE_S3_ACCESS_KEY_ID"),
    secret_access_key: read("LIVE_S3_SECRET_ACCESS_KEY"),
  };
}

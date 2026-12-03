/**
 * The billing domain's scheduled files prune (`DATA-23`, `ARCH-21`,
 * `ARCH-23`): the host calls it once a period under the prune's service
 * identity, and each run invokes `prune_invoice_files` once. A run removes
 * the reservations nobody confirmed within the reserve window and the
 * removed files past their retention, with their objects; deletes the
 * objects under `billing/` that no row holds and that are older than the
 * window; and marks a ready file whose object vanished `missing`, with one
 * error-level `stored_file_missing` line by the file's id, never deleting its
 * row. Every object goes after the run's unit commits (`DATA-14`).
 *
 * The composition root binds the files table's prune, runtime-pg's
 * `createPgStoredFiles(...).prune`, which refuses to run where row-level
 * security binds the unit without the visibility bypass: the prune's
 * identity holds `billing:visibility.bypass` (`AUTHZ-13`).
 *
 * The timing relations (`ARCH-22a`, `ARCH-22b`, `ARCH-22d`) are the
 * constants below, and `test/invoice-files.test.ts` holds them.
 */
import { z } from "zod";
import { UPLOAD_LINK_MAX_SECONDS, runJob } from "../../../index.js";
import type { AuthzContext, FileKind, JobDeps, RegisteredCapability, Registry } from "../../../index.js";
import { RESOURCE_TYPES, SCOPES } from "../capability.js";
import type { InvoiceFilePorts } from "../files.js";
import { objectDeletionEffect } from "../scanning.js";

export const FILES_PRUNE = {
  /** The job's name on its log lines, and the capability it invokes (`ARCH-23`). */
  capability: "prune_invoice_files",
  /** The host's schedule: one run every hour. */
  period_seconds: 60 * 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 5 * 60,
  /** The capability's own per-principal limit, the default for an `external` write (`CAP-17`). */
  limit_per_minute: 30,
  /** The window that limit counts over. */
  limit_window_seconds: 60,
  /** What a run leaves clear of that window; at least the jitter (`ARCH-22b`). */
  margin_seconds: 5 * 60,
  /** Rows one run removes at most, of each kind; the next run takes the rest. */
  max_rows: 1000,
} as const;

/**
 * `DATA-23`'s reserve window: the upload link's longest life, then one
 * period, the jitter and one missed run, so a file uploaded at the last
 * moment of its link is never pruned before its confirm can run. 2 hours
 * 20 minutes; runtime-pg's prune refuses a shorter one.
 */
export const FILES_RESERVE_WINDOW_SECONDS =
  UPLOAD_LINK_MAX_SECONDS + FILES_PRUNE.period_seconds + FILES_PRUNE.jitter_seconds + FILES_PRUNE.period_seconds;

/** How long a removed file's row and object are kept before the prune deletes both (`DATA-20`). */
export const SOFT_DELETED_FILE_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * The store's noncurrent-version expiry: a deleted object's earlier
 * versions stay this long, then the store removes them
 * (`guides/platform-adapters.md` "Object storage").
 */
export const NONCURRENT_VERSION_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

/**
 * The longest an object deletion that failed after an erasure waits for the
 * prune: the erased row is gone, so the object is an orphan, which a run
 * deletes only once it is older than the reserve window (an object uploaded
 * just before the erasure is young); the first run after that comes within
 * one period, late by the jitter, after one missed run. 4 hours 25 minutes.
 */
export const ORPHAN_RECOVERY_SECONDS =
  FILES_RESERVE_WINDOW_SECONDS + 2 * FILES_PRUNE.period_seconds + FILES_PRUNE.jitter_seconds;

/**
 * The window the deletion procedure states (`DATA-20`): after an erasure
 * commits, the longest any version of an erased file's bytes stays in the
 * store. 7 days, 4 hours and 25 minutes.
 */
export const ERASED_FILE_WINDOW_SECONDS = ORPHAN_RECOVERY_SECONDS + NONCURRENT_VERSION_EXPIRY_SECONDS;

const Output = z.object({
  expired: z.number().int().min(0),
  retention_ended: z.number().int().min(0),
  orphaned: z.number().int().min(0),
  missing: z.number().int().min(0),
});

/** Registers `prune_invoice_files`, the capability the job invokes. Its counts reach its one audit row; no key, filename or link does. */
export function definePruneInvoiceFiles(registry: Registry, ports: InvoiceFilePorts, kind: FileKind): RegisteredCapability {
  const prune = registry.define({
    name: FILES_PRUNE.capability,
    title: "Prune stored files",
    summary:
      "Delete the files nobody finished uploading and the removed files past their 30 days, with their stored copies; delete stored copies no file holds; " +
      "and mark a ready file whose stored copy vanished as missing.",
    required_scope: SCOPES.FILE_PRUNE,
    visibility: {
      none: true,
      reason: "the prune's service identity holds the visibility bypass and walks the files of every invoice; it returns counts alone",
      reattest_by: "2027-10-01",
    },
    side_effects: ["write", "external"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.file,
    file_kind: kind,
    concurrency: { none: true, reason: "each statement repeats its own predicate, so a file another write moved is left alone" },
    // CAP-15 (b): it hard-deletes rows and objects, so it runs as a scheduled job or an operator's command only.
    surfaces: ["job", "cli"],
    input: z.strictObject({}),
    output: Output,
    handler: async (_input, ctx) => {
      const report = await ports.files.prune(
        { handle: ctx.db },
        {
          store: ports.store,
          logger: ports.logger,
          soft_deleted_retention_seconds: SOFT_DELETED_FILE_RETENTION_SECONDS,
          reserve_window_seconds: FILES_RESERVE_WINDOW_SECONDS,
          max_rows: FILES_PRUNE.max_rows,
        },
      );
      for (const key of report.object_keys) await ctx.dispatch(await objectDeletionEffect(key));
      const counts = {
        expired: report.expired,
        retention_ended: report.retention_ended,
        orphaned: report.orphaned,
        missing: report.missing.length,
      };
      for (const [name, value] of Object.entries(counts)) ctx.auditExtra(`billing.files_${name}`, value);
      return counts;
    },
  });
  return prune as unknown as RegisteredCapability;
}

export type FilesPruneRunReport = z.infer<typeof Output>;

/** One scheduled run: the prune's service identity invokes the capability once (`ARCH-23`). */
export async function runFilesPrune(ctx: AuthzContext, deps: JobDeps): Promise<FilesPruneRunReport> {
  return Output.parse(
    await runJob({ capability: FILES_PRUNE.capability, input: {}, ctx, correlation_id: deps.newCorrelationId() }, deps),
  );
}

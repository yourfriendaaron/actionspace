/**
 * The invoice file's scan (`SEC-23`, `DATA-23`): the scanner port, the two
 * effects the file capabilities stage (`DATA-14`), and the scheduled drain
 * that sends a scan again when its send after commit did not happen.
 *
 * Confirm stages the scan as an effect; step 7b sends it after the commit.
 * The verdict comes back as `record_invoice_file_scan`, which a real
 * scanner reaches through an ingest surface (`SEC-26`) and this example's
 * test plays as the scanner's service identity. A scan whose send failed, or
 * whose verdict never came, leaves the file `quarantined`: the drain finds
 * it there and sends it again, under the same key (`ERR-12`). The files
 * table is the queue, so no intent row outlives the file it is for.
 *
 * The example binds no real scanner: the scanner is a client's provider
 * (`guides/platform-adapters.md`), and the composition binds a fake that
 * records what it was sent.
 */
import { runJob } from "../../index.js";
import type { AuthzContext, ExternalEffect, JobDeps, Logger, ObjectStore } from "../../index.js";

/** The scanner the invoice file kind names (`SEC-23`), bound at the composition root. */
export const SCANNER = "invoice_scanner";
/** The provider of an object's deletion after commit. */
export const OBJECT_STORE = "object_store";

/**
 * The scanner port. `submit` sends one stored file for scanning and returns
 * once the scanner has it; the verdict arrives later. A scanner reads the
 * object server-side by the file's id through its own adapter, so nothing
 * here hands it a link. Idempotent per file id.
 */
export interface FileScanner {
  submit(file: { file_id: string }): Promise<void>;
}

/** The scan of one file: the key a repeat is sent under is the file's (`ERR-12`). */
export function scanEffect(fileId: string): ExternalEffect {
  return { provider: SCANNER, target: fileId, idempotency_key: `scan_${fileId}` };
}

/**
 * The deletion of a rejected or blocked file's object. The target is the
 * object key, which the effect's own record holds as the files table does;
 * the key a failure's audit row names is the file's (`OBS-09`, `AUD-08`).
 */
export function deleteObjectEffect(fileId: string, objectKey: string): ExternalEffect {
  return { provider: OBJECT_STORE, target: objectKey, idempotency_key: `delete_${fileId}` };
}

/**
 * The deletion of an object whose row is gone: an erased file's, or one the
 * prune removed. No file id is left to key it by, so the key is drawn from a
 * digest of the object key, stable across repeats and holding none of it.
 */
export async function objectDeletionEffect(objectKey: string): Promise<ExternalEffect> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(objectKey)));
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { provider: OBJECT_STORE, target: objectKey, idempotency_key: `delete_object_${hex}` };
}

/**
 * Step 7b's send for the two effects, as the composition root's effects port
 * binds it. A scan the scanner did not take is left to the drain, which sends
 * it again from the quarantined row: the confirm that staged it committed, so
 * its caller is answered with the file as it stands, not a 5xx that reads as
 * nothing done (`ERR-03a`). The fallback logs the file's id (`ERR-11`,
 * `OBS-06`). A deletion that fails is raised.
 */
export async function sendInvoiceFileEffect(
  effect: ExternalEffect,
  ports: { store: ObjectStore; scanner: FileScanner; logger: Logger },
): Promise<void> {
  if (effect.provider === SCANNER) {
    try {
      await ports.scanner.submit({ file_id: effect.target });
    } catch (error) {
      ports.logger.internal("invoice_file_scan_deferred", {
        file_id: effect.target,
        error_class: error instanceof Error ? error.name : "unknown",
      });
      // Handled: the quarantined row is the scan still owed, which the drain sends.
      return;
    }
    return;
  }
  if (effect.provider === OBJECT_STORE) return ports.store.delete(effect.target);
  throw new Error(`No invoice file effect has the provider "${effect.provider}".`);
}

/**
 * The drain's timing (`ARCH-22a`, `ARCH-22b`, `ARCH-22g`, `ARCH-22d`), which
 * `test/invoice-files.test.ts` holds.
 */
export const SCAN_DRAIN = {
  /** The job's name on its log lines, and the capability it invokes (`ARCH-23`). */
  capability: "resend_invoice_file_scans",
  /** The host's schedule: one run every ten minutes. */
  period_seconds: 600,
  /** How early or late the host may call one run. */
  jitter_seconds: 60,
  /**
   * The worst case of a scan's own send: the confirming request's time
   * limit, its send after commit included. The drain holds a file back this
   * long, so it never races that send.
   */
  delivery_seconds: 60,
  /** What the drain waits beyond the delivery's worst case; at least the jitter. */
  margin_seconds: 60,
  /** The resend capability's own per-principal limit, the default for an `external` write (`CAP-17`). */
  limit_per_minute: 30,
  /** The window that limit counts over. */
  limit_window_seconds: 60,
  /** The most files one run sends again. */
  batch: 100,
} as const;

/** How long a file waits quarantined before the drain sends its scan again (`ARCH-22g`). */
export const SCAN_RESEND_AFTER_SECONDS = SCAN_DRAIN.delivery_seconds + SCAN_DRAIN.margin_seconds;

/**
 * The longest a quarantined file can wait for its scan to be sent: the
 * hold, then one period to the next run, late by the jitter, and one missed
 * run (`ARCH-22a`). 23 minutes.
 */
export const SCAN_RECOVERY_HORIZON_SECONDS =
  SCAN_RESEND_AFTER_SECONDS + 2 * SCAN_DRAIN.period_seconds + SCAN_DRAIN.jitter_seconds;

export interface ScanDrainRun {
  resent: number;
}

/** One scheduled run: the drain's service identity invokes the resend capability once (`ARCH-23`). */
export async function runScanDrain(ctx: AuthzContext, deps: JobDeps): Promise<ScanDrainRun> {
  const out = (await runJob(
    { capability: SCAN_DRAIN.capability, input: {}, ctx, correlation_id: deps.newCorrelationId() },
    deps,
  )) as { resent: number };
  return { resent: out.resent };
}

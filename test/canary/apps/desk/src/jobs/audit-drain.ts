/**
 * desk's audit drain (`AUD-10`, `ARCH-21`): the rows the pipeline staged in
 * the outbox, delivered in order to the kernel's audit ingest under desk's
 * service principal, each marked only after the kernel took it, then the
 * delivered rows past a day pruned, then desk's spend ledger's moved day
 * totals reported to the kernel's spend record (`CAP-18`). The host schedules
 * it; the serving process holds no timer.
 */
import type { Logger } from "@yourfriendaaron/capability";
import { drainAuditOutboxToKernel } from "@yourfriendaaron/runtime-pg";
import type { KernelAuditDrainReport, Queryable } from "@yourfriendaaron/runtime-pg";

export interface DeskAuditDrainOptions {
  /** A statement-level connection on desk's database. */
  client: () => Promise<Queryable>;
  /** The kernel's issuer. */
  kernel: string;
  /** desk's service principal's access token, minted per call (`JWT-05`). */
  serviceToken: () => Promise<string>;
  logger: Logger;
}

export function createDeskAuditDrain(options: DeskAuditDrainOptions): () => Promise<KernelAuditDrainReport> {
  return () =>
    drainAuditOutboxToKernel({
      client: options.client,
      kernelIssuer: options.kernel,
      serviceToken: options.serviceToken,
      logger: options.logger,
      deliveredRetentionSeconds: 24 * 60 * 60,
    });
}

/**
 * The kernel's entry point, one process with four modes, each a call the
 * host's scheduler makes:
 *
 *   main(argv)                    # serve
 *   main([.., .., "tick"])        # signing-key rotation and the retention deletes, exit
 *   main([.., .., "audit-ops"])   # anchor + verify + retention, exit
 *   main([.., .., "partition-ahead"]) # provision future partitions, exit
 *
 * No resident worker (`ARCH-21`): the serving process holds no timer, and the
 * host schedules the three jobs. Each runs under the credential its grants
 * need (`commands/role-split.ts`): `tick` the runtime role, `audit-ops` the
 * operator role, `partition-ahead` an administrator who is a member of the
 * operator role. The audit modes do not build the capability runtime. The
 * migrations and the reconcile are not modes: they write as the migration
 * owner, so the deploy runs them first (`commands/migrate.ts`,
 * `commands/reconcile.ts`).
 *
 * The composition sets `configureKernelIdentity`, `configureKernelSurfaces`
 * and `configureKernelComposition` before calling `main`, and its own entry
 * file runs it under `runMain`, which turns a rejection into one redacted
 * `boot_failed` line and exit 1.
 *
 * SECURITY: no connection string, token or identity header is logged (`SEC-05`).
 */

import type { Logger } from "@yourfriendaaron/capability";
import { runSteps } from "@yourfriendaaron/capability";
import { kernelComposition } from "./composition.js";
import { closeListener, closePool, openPool } from "./database.js";
import {
  DEFAULT_PARTITION_AHEAD_MONTHS,
  DEFAULT_RETENTION_MONTHS,
  provisionPartitions,
  runAuditOps,
} from "./db/audit/jobs.js";
import type { AuditOpsReport, PartitionReport } from "./db/audit/jobs.js";
import type { RotationReport } from "./db/identity/keys.js";
import type { KernelDatabase } from "./db-client.js";
import { assertEnvironmentIsThisProcess } from "./environment.js";
import { newRunId } from "./id/ulid.js";
import { KERNEL_CONFIG_ERROR, KernelConfigError } from "./identity/policy.js";
import { createKernelLogger } from "./log-events.js";
import { createKernelRuntime } from "./runtime.js";
import type { KernelRuntime } from "./runtime.js";
import type { ProviderConfig } from "./surfaces/protocol-surface.js";
import { startKernelServer } from "./surfaces/server.js";

/** The composition's logger, or the package's, stamped with the build when it can be read. */
export function processLogger(): Logger {
  const composition = kernelComposition();
  let build: string | undefined;
  try {
    build = composition.buildStamp();
  } catch {
    // A missing build stamp is a boot failure this logger reports.
    build = undefined;
  }
  return composition.logger?.(build) ?? createKernelLogger(build === undefined ? {} : { build });
}

/** The pool on the composition's database and credential, at its warmth. */
export function createPool(logger: Logger = processLogger()): { db: KernelDatabase; close: () => Promise<void> } {
  const composition = kernelComposition();
  const { url, credential } = composition.database();
  return openPool({
    url,
    credential,
    ...(composition.poolWarmth === undefined ? {} : { warmth: composition.poolWarmth }),
    logger,
  });
}

/**
 * Generate the first signing key when the database has none. Two replicas may
 * race; the loser's `generateAndActivate` throws and the re-read decides.
 */
export async function ensureSigningKey(runtime: KernelRuntime): Promise<void> {
  if ((await runtime.signingKeys.keys()).some((key) => key.status === "active")) return;
  const logger = runtime.ports.logger;
  try {
    const { keyId } = await runtime.signingKeys.generateAndActivate();
    logger.internal("signing_key.activated", { kid: keyId });
  } catch {
    // A lost race is expected; only no active key at all is a failure.
    if (!(await runtime.signingKeys.keys()).some((key) => key.status === "active")) {
      throw new Error("no signing key could be activated");
    }
    logger.internal("signing_key.activated_by_peer", {});
  }
}

/**
 * The identity provider's sign-in leg (`IDN-10`). Read at boot so a serving
 * process with no provider, or one whose client secret is unset, fails closed
 * at start, not at every sign-in.
 */
export function provider(): ProviderConfig {
  const configured = kernelComposition().provider;
  if (configured === undefined) {
    throw new KernelConfigError(
      `${KERNEL_CONFIG_ERROR}: no identity provider is configured; every person signs in through the organisation's own identity provider, so the kernel does not serve without one (IDN-10)`,
    );
  }
  return configured();
}

export const MODES = ["serve", "tick", "audit-ops", "partition-ahead"] as const;
export type Mode = (typeof MODES)[number];

function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value);
}

/** Only `serve` receives a provider, so the job modes never read the provider's client secret. */
export function providerDeps(
  mode: Mode,
  providerFactory: () => ProviderConfig,
): { provider?: ProviderConfig } {
  return mode === "serve" ? { provider: providerFactory() } : {};
}

function auditClient(db: KernelDatabase): { query: (text: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }> } {
  return { query: (text, values) => db.query(text, values) };
}

function joined(values: readonly string[]): string {
  return values.join(",");
}

function auditOpsFields(report: AuditOpsReport): Record<string, string | number | boolean> {
  const { verification, retention, anchor } = report;
  return {
    period: report.period,
    anchored: joined(report.anchored),
    anchor_period: anchor.period,
    anchor_head_seq: anchor.head_seq,
    anchor_head_hash: anchor.head_hash,
    anchor_rows: anchor.rows,
    verification_ok: verification.ok,
    ...(verification.broken_at === undefined
      ? {}
      : { broken_at_seq: verification.broken_at.seq, broken_at_id: verification.broken_at.id }),
    ...(verification.head === undefined
      ? {}
      : { head_seq: verification.head.seq, head_hash: verification.head.hash }),
    ...(verification.anchor_mismatch === undefined ? {} : { anchor_mismatch: verification.anchor_mismatch }),
    retention_dropped: joined(retention.dropped),
    retention_held: retention.held,
    retention_pending_export: joined(retention.pending_export),
  };
}

function partitionFields(report: PartitionReport): Record<string, string | number | boolean> {
  return { created: joined(report.created), reowned: joined(report.reowned), through: report.through };
}

function tickFields(report: RotationReport): Record<string, string | number | boolean> {
  return {
    rotated: report.rotated,
    ...(report.reason === undefined ? {} : { reason: report.reason }),
    ...(report.keyId === undefined ? {} : { kid: report.keyId }),
    retired: joined(report.retiredKeyIds),
  };
}

function jobDeps(logger: Logger): { logger: Logger; newRunId: () => string; now: () => Date } {
  return { logger, newRunId, now: () => new Date() };
}

export async function main(argv: readonly string[], logger: Logger = processLogger()): Promise<void> {
  // Lifecycle lines are best-effort (`OBS-07`).
  const mode = argv[2] ?? "serve";
  if (!isMode(mode)) {
    throw new Error(`unknown mode "${mode}"; the modes are ${MODES.join(", ")}`);
  }
  const composition = kernelComposition();
  // Before a connection opens or a port binds: the manifest is this
  // environment's own, or the process refuses to start (`WF-21a`).
  const listener = assertEnvironmentIsThisProcess();
  const { db, close } = createPool(logger);
  try {
    // Audit maintenance (`AUD-14`, `AUD-15a`) under the operator role; no
    // capability runtime or signing key.
    if (mode === "audit-ops") {
      // One connection for the run: retention's `DROP` and its audit row commit
      // together (`AUD-15a`). A chain that does not verify is reported, not
      // thrown, so it gets its own error line for the alert.
      const connection = await db.connect();
      try {
        await runSteps(
          "kernel_audit_ops",
          [
            {
              name: "audit_ops",
              run: async () => {
                const report = await runAuditOps(connection.client, {
                  now: new Date().toISOString(),
                  retention_months: DEFAULT_RETENTION_MONTHS,
                  build_stamp: composition.buildStamp,
                  ...(composition.auditPruneReason === undefined ? {} : { prune_reason: composition.auditPruneReason }),
                });
                logger.internal("audit-ops", auditOpsFields(report));
                if (!report.verification.ok) {
                  logger.internal("audit_chain_verification_failed", {
                    period: report.period,
                    ...(report.verification.broken_at === undefined
                      ? {}
                      : { broken_at_seq: report.verification.broken_at.seq }),
                    ...(report.verification.anchor_mismatch === undefined
                      ? {}
                      : { anchor_mismatch: report.verification.anchor_mismatch }),
                  });
                }
                return {};
              },
            },
          ],
          jobDeps(logger),
        );
      } finally {
        await connection.release();
      }
      return;
    }

    // A scheduled one-shot so the horizon keeps moving; see `provisionPartitions`
    // for the credential it needs.
    if (mode === "partition-ahead") {
      await runSteps(
        "kernel_partition_ahead",
        [
          {
            name: "partition_ahead",
            run: async () => {
              const report = await provisionPartitions(auditClient(db), {
                now: new Date().toISOString(),
                ahead_months: DEFAULT_PARTITION_AHEAD_MONTHS,
                owner: composition.databaseRoles.operator,
              });
              logger.internal("partition-ahead", partitionFields(report));
              return {};
            },
          },
        ],
        jobDeps(logger),
      );
      return;
    }

    // Only `serve` reads the provider; it refuses to start without one (`IDN-10`).
    const runtime = await createKernelRuntime({
      db,
      ...providerDeps(mode, provider),
      logger,
    });
    await ensureSigningKey(runtime);

    if (mode === "tick") {
      const report = await runtime.tick();
      logger.internal("tick", tickFields(report));
      return;
    }

    // `tickIntervalMs: false`: the schedule is the host's, not a timer in the
    // serving process (`ARCH-21`). The listener's interface and TLS are the
    // host's: behind an ingress neither is set.
    const server = await startKernelServer({
      runtime,
      tickIntervalMs: false,
      ...(listener.host === undefined ? {} : { host: listener.host }),
      ...(listener.tls === undefined ? {} : { tls: listener.tls }),
    });
    logger.internal("listening", { port: server.port });

    // Drain the listener before the pool on SIGTERM, so in-flight requests finish.
    await new Promise<void>((resolve) => {
      const stop = (signal: string): void => {
        logger.internal("stopping", { signal });
        void closeListener(server, logger).then(() => { resolve(); });
      };
      process.once("SIGTERM", () => { stop("SIGTERM"); });
      process.once("SIGINT", () => { stop("SIGINT"); });
    });
  } finally {
    await closePool(close, logger);
  }
}

/**
 * The local agent-task engine (as-fsy "Local and test"): `temporal server
 * start-dev` as one of the adopter's start commands, bound to loopback, ready
 * once its gRPC port accepts a connection. The `temporal` CLI comes from the
 * repository's mise pin. Ports and the database file are machine-local
 * values the adopter's module passes in (`WF-22`); the package holds no
 * default for any of them. Without `dbFilename` the server keeps everything
 * in memory and forgets every agent task when it stops.
 */
import type { DevStartCommand } from "./cli/children.js";

export interface TemporalDevServerOptions {
  /** The front-end gRPC port the app's worker and drain connect to. */
  port: number;
  /** The web UI's port; absent runs the server headless. */
  uiPort?: number | undefined;
  /** A file that keeps agent tasks across restarts of the stack. */
  dbFilename?: string | undefined;
  /** Namespaces to create at start, beside `default`. */
  namespaces?: readonly string[] | undefined;
  /** The executable; default `temporal`, resolved on `PATH`. */
  command?: string | undefined;
  /** How long the server has to accept a connection. Default 30 seconds. */
  timeoutMs?: number | undefined;
  /** Whether the seed needs the engine up first. Default false. */
  beforeSeed?: boolean | undefined;
}

export const TEMPORAL_DEV_SERVER_NAME = "temporal";

export function temporalDevServerCommand(options: TemporalDevServerOptions): DevStartCommand {
  const args = ["server", "start-dev", "--ip", "127.0.0.1", "--port", String(options.port)];
  if (options.uiPort === undefined) args.push("--headless");
  else args.push("--ui-port", String(options.uiPort));
  if (options.dbFilename !== undefined) args.push("--db-filename", options.dbFilename);
  for (const namespace of options.namespaces ?? []) args.push("--namespace", namespace);
  return {
    name: TEMPORAL_DEV_SERVER_NAME,
    command: options.command ?? "temporal",
    args,
    ready: { tcp: options.port, timeoutMs: options.timeoutMs ?? 30_000 },
    beforeSeed: options.beforeSeed ?? false,
  };
}

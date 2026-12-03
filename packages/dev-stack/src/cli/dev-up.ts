// SECURITY: the one command starts the stand-in identity provider; its refusal of any manifest that is not local is what keeps that off every other environment, `contracts/security.md` "Security-sensitive paths".
/**
 * The one command of the local real stack (`contracts/guides/environments.md`
 * "The local real stack"). In order: read the local manifest through the adopter's loader,
 * validate it (`loadEnvironmentManifest`), refuse unless it is `local`, start
 * the stand-in identity provider, run the adopter's declared start commands in
 * declared order, run the seed through the adopter's `SeedPort`, and print
 * what is running. A manifest that federates to a tenant has no stand-in,
 * and one that carries no seed has no seed step. A failed start, a failed
 * probe, a command that exits (a one-shot step that exits `0` aside),
 * `SIGINT`, `SIGTERM` or `SIGHUP` stops everything it started, in reverse order.
 *
 * It starts no database and no app, and assumes no container tool or runtime:
 * PostgreSQL, the kernel and each app are start commands the adopter declares.
 * Ports and every other machine-local value come from the caller (`WF-22`).
 *
 * Its own lines carry identifiers only: piece names, finding names and fields,
 * closed reasons, error class names and system error codes; never a manifest
 * value or an error message (`SEC-05`). A child's output is
 * the child's, passed through under its name.
 */

import { EnvironmentManifestRefused, loadEnvironmentManifest } from "@yourfriendaaron/capability";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { StandInRefused } from "../identity-provider/config.js";
import type { StandInIdentity } from "../identity-provider/config.js";
import { SeedRefused, runSeed } from "../seed/seed.js";
import type { SeedPort, SeedSummary } from "../seed/seed.js";
import { startStandInIdentityProvider } from "../surfaces/stand-in-identity-provider.js";
import type { StandInIdentityProvider } from "../surfaces/stand-in-identity-provider.js";
import {
  DevChildSpawnFailed,
  DevProbeCertificateUnreadable,
  commandAddress,
  errorCode,
  readinessAttempt,
  spawnStartCommand,
  startCommandDefect,
  waitUntilReady,
} from "./children.js";
import type { DevChild, DevStartCommand } from "./children.js";

/** The stand-in's machine-local settings; its registration and identities are the manifest's. */
export interface DevUpStandIn {
  /** The loopback port: a fixed, machine-local value (`WF-22`). */
  port: number;
  emailDomain?: string | undefined;
  /** Provider-specific claims per seeded identity (`StandInIdentityProviderOptions.additionalClaims`). */
  additionalClaims?: ((identity: StandInIdentity) => Readonly<Record<string, unknown>>) | undefined;
}

/** The adopter's kernel seed state, opened once the commands the seed needs are up. */
export interface DevSeedPort {
  port: SeedPort;
  /** Releases what opening it took (a database connection); called once the seed has run or failed. */
  close?: (() => void | Promise<void>) | undefined;
}

/**
 * The signals that stop the stack: an interrupt, a termination, and the
 * terminal closing. Each command runs in a session of its own, so a signal the
 * command line did not hear would end it and leave them running.
 */
export const DEV_UP_STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export type DevUpStopSignal = (typeof DEV_UP_STOP_SIGNALS)[number];

/** Where the stop signals are heard. `process` is one; a test passes an emitter. */
export interface DevUpSignals {
  on(signal: DevUpStopSignal, listener: () => void): unknown;
  off(signal: DevUpStopSignal, listener: () => void): unknown;
}

export interface DevUpOptions {
  /**
   * Returns the local manifest as the adopter's typed configuration accessor
   * read it (`SEC-04`), with its machine-local values filled in. Nothing here
   * reads the process environment.
   */
  loadManifest: () => unknown;
  /** `environmentManifestHostnames` of the committed production manifest; `[]` when there is none yet. */
  productionHostnames: readonly string[];
  /** Required when the manifest's `identity_provider` is `local_stand_in`; unused for a tenant. */
  standIn?: DevUpStandIn | undefined;
  /** The start commands and one-shot steps, in the order they start: PostgreSQL, the kernel, each app. */
  commands: readonly DevStartCommand[];
  /** Required when the manifest carries a `seed`; unused when it carries none. */
  openSeedPort?: (() => DevSeedPort | Promise<DevSeedPort>) | undefined;
  /** How long a command has to exit after `SIGTERM` before `SIGKILL`. Defaults to `DEV_UP_STOP_GRACE_MS`. */
  stopGraceMs?: number | undefined;
  /** Receives every output line. Defaults to standard output. */
  write?: ((line: string) => void) | undefined;
  /** Where the stop signals (`DEV_UP_STOP_SIGNALS`) are heard. Defaults to `process`. */
  signals?: DevUpSignals | undefined;
}

export const DEV_UP_STOP_GRACE_MS = 10_000;

/** The names the command's own pieces and lines take, which no start command may. */
export const DEV_UP_RESERVED_NAMES = ["dev-stack", "stand-in", "seed"] as const;

export const DEV_UP_FAILURES = [
  /** The options are not a stack definition; the message names the field. */
  "definition_invalid",
  "manifest_load_failed",
  /** `loadEnvironmentManifest` refused; `findings` holds each finding and its field. */
  "manifest_refused",
  "environment_not_local",
  "stand_in_refused",
  "stand_in_failed",
  "command_spawn_failed",
  /** A long-running command exited, or a one-shot step exited other than `0`. */
  "command_exited",
  /** The file an `https` probe names could not be read, or holds no certificate. */
  "probe_certificate_unreadable",
  /** A command was not ready, or a one-shot step had not exited, within its `timeoutMs`. */
  "probe_timed_out",
  "seed_refused",
  "seed_failed",
  /** A stop signal or `stop()` arrived before the stack was up. */
  "interrupted",
  /** A defect in the command itself. */
  "internal_error",
] as const;
export type DevUpFailure = (typeof DEV_UP_FAILURES)[number];

/** The stack did not come up, and everything it had started is stopped. */
export class DevUpFailed extends Error {
  readonly reason: DevUpFailure;
  /** The piece that failed: a command's name, `stand-in` or `seed`. */
  readonly piece: string | undefined;
  /** For `manifest_refused`: each finding's name and field, never a value. */
  readonly findings: readonly { finding: string; field: string }[];

  constructor(
    reason: DevUpFailure,
    detail: string,
    extra: { piece?: string; findings?: readonly { finding: string; field: string }[]; cause?: unknown } = {},
  ) {
    super(`dev-stack up failed (${reason}): ${detail}`, { cause: extra.cause });
    this.name = "DevUpFailed";
    this.reason = reason;
    this.piece = extra.piece;
    this.findings = extra.findings ?? [];
  }
}

export interface DevStackPiece {
  name: string;
  kind: "stand-in" | "command";
  /** The stand-in's issuer; a command's probe target (an `https` probe's is the app's address), or `pid <n>` when it has no probe. */
  address: string;
  /** A command's process id. */
  pid?: number;
}

export interface DevStackExit {
  /** `0` after a requested stop that left nothing running; `1` when a command exited or a stop failed. */
  code: 0 | 1;
  reason: "stopped" | "signal" | "command_exited" | "stop_failed";
  /** The command that exited. */
  piece?: string;
}

/** The running stack. */
export interface DevStack {
  readonly manifest: Readonly<EnvironmentManifest>;
  /** What is running, in start order. */
  readonly running: readonly DevStackPiece[];
  /** Absent when the manifest federates to a tenant. */
  readonly standIn: StandInIdentityProvider | undefined;
  /** Absent when the manifest carries no seed. */
  readonly seed: SeedSummary | undefined;
  /** Stops everything, in reverse start order, and resolves with `stopped`. */
  stop(): Promise<DevStackExit>;
  /** Resolves once everything is stopped: after `stop()`, a signal, or a command that exited. */
  readonly stopped: Promise<DevStackExit>;
}

type Halt =
  | { reason: "stopped" | "signal" }
  | { reason: "command_exited"; piece: string };

interface Started {
  name: string;
  stop(): Promise<void>;
  killNow(): void;
}

const LOG = "[dev-stack]";

/** The error's class name and system code: identifiers, where its message may quote a value. */
function identify(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = errorCode(error);
  return code === undefined ? name : `${name} ${code}`;
}

function definitionDefect(options: DevUpOptions): string | null {
  if (typeof options !== "object" || options === null) return "the options are not a stack definition";
  if (typeof options.loadManifest !== "function") return "loadManifest is not a function";
  if (options.openSeedPort !== undefined && typeof options.openSeedPort !== "function") {
    return "openSeedPort is not a function";
  }
  if (options.write !== undefined && typeof options.write !== "function") return "write is not a function";
  const signals = options.signals as { on?: unknown; off?: unknown } | null | undefined;
  if (signals !== undefined && (signals === null || typeof signals.on !== "function" || typeof signals.off !== "function")) {
    return "signals is not a signal source: on and off are not both functions";
  }
  if (
    !Array.isArray(options.productionHostnames) ||
    !options.productionHostnames.every((hostname) => typeof hostname === "string")
  ) {
    return "productionHostnames is not a list of hostnames";
  }
  if (!Array.isArray(options.commands)) return "commands is not a list";
  const names = new Set<string>(DEV_UP_RESERVED_NAMES);
  for (const [index, command] of (options.commands as readonly DevStartCommand[]).entries()) {
    const field = `commands[${String(index)}]`;
    const defect = startCommandDefect(command, field);
    if (defect !== null) return defect;
    if (names.has(command.name)) return `${field}.name is reserved or repeats an earlier command`;
    names.add(command.name);
  }
  const grace = options.stopGraceMs;
  if (grace !== undefined && !(Number.isInteger(grace) && grace > 0)) {
    return "stopGraceMs is not a positive whole number";
  }
  return null;
}

/**
 * Brings the local real stack up and resolves once it is running and listed.
 * Rejects with `DevUpFailed`, having stopped everything it started, when any
 * step fails or a signal arrives first.
 */
export async function devUp(options: DevUpOptions): Promise<DevStack> {
  const defect = definitionDefect(options);
  const write =
    typeof options === "object" && options !== null && typeof options.write === "function"
      ? options.write
      : (line: string): void => {
          process.stdout.write(`${line}\n`);
        };
  const log = (line: string): void => {
    write(`${LOG} ${line}`);
  };
  if (defect !== null) {
    log(`failed definition_invalid: ${defect}`);
    throw new DevUpFailed("definition_invalid", defect);
  }

  const stopGraceMs = options.stopGraceMs ?? DEV_UP_STOP_GRACE_MS;
  const signals: DevUpSignals = options.signals ?? process;

  /** In start order; stopped from the end. */
  const started: Started[] = [];
  let halt: Halt | undefined;
  const halted = new AbortController();
  const requestHalt = (request: Halt): void => {
    if (halt !== undefined) return;
    halt = request;
    halted.abort();
  };

  const haltRequested = new Promise<undefined>((resolve) => {
    halted.signal.addEventListener(
      "abort",
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });

  const onSignal = (): void => {
    requestHalt({ reason: "signal" });
  };
  // The process is going whatever happens next: nothing started may outlive it.
  const onProcessExit = (): void => {
    for (const piece of started) piece.killNow();
  };
  for (const signal of DEV_UP_STOP_SIGNALS) signals.on(signal, onSignal);
  process.once("exit", onProcessExit);

  let stopping: Promise<boolean> | undefined;
  /** Stops everything started, last first. Resolves `false` when a piece could not be stopped. */
  const stopAll = (): Promise<boolean> => {
    stopping ??= (async () => {
      let clean = true;
      for (const piece of started.toReversed()) {
        try {
          await piece.stop();
          log(`stopped ${piece.name}`);
        } catch (error) {
          clean = false;
          log(`stop failed ${piece.name}: ${identify(error)}`);
        }
      }
      for (const signal of DEV_UP_STOP_SIGNALS) signals.off(signal, onSignal);
      process.off("exit", onProcessExit);
      return clean;
    })();
    return stopping;
  };

  const fail = (
    reason: DevUpFailure,
    detail: string,
    extra: { piece?: string; findings?: readonly { finding: string; field: string }[]; cause?: unknown } = {},
  ): DevUpFailed => new DevUpFailed(reason, detail, extra);

  /** Between steps: a signal or a command that exited ends the start. */
  const checkpoint = (): void => {
    if (halt === undefined) return;
    if (halt.reason === "command_exited") {
      throw fail("command_exited", `start command ${halt.piece} exited`, { piece: halt.piece });
    }
    throw fail("interrupted", "stopped before the stack was up");
  };

  const seed = async (
    manifest: Readonly<EnvironmentManifest>,
    openSeedPort: NonNullable<DevUpOptions["openSeedPort"]>,
  ): Promise<SeedSummary> => {
    let opened: DevSeedPort;
    try {
      opened = await openSeedPort();
    } catch (error) {
      throw fail("seed_failed", `openSeedPort threw ${identify(error)}`, { piece: "seed", cause: error });
    }
    let failure: unknown = undefined;
    try {
      const summary = await runSeed(manifest, opened.port);
      log(
        `seeded identities=${String(summary.identities.length)} clients=${String(summary.clients.length)} removed=${String(summary.removedIdentities.length + summary.removedClients.length)}`,
      );
      return summary;
    } catch (error) {
      failure = error;
      if (error instanceof SeedRefused) {
        throw fail("seed_refused", error.reason, { piece: "seed", cause: error });
      }
      throw fail("seed_failed", `the seed port threw ${identify(error)}`, { piece: "seed", cause: error });
    } finally {
      try {
        await opened.close?.();
      } catch (error) {
        // The seed's own failure already says what went wrong; a failing close never replaces it.
        if (failure === undefined) {
          throw fail("seed_failed", `openSeedPort's close threw ${identify(error)}`, { piece: "seed", cause: error });
        }
      }
    }
  };

  /** Resolves with the running piece, or `undefined` for a one-shot step, which has completed. */
  const startCommand = async (command: DevStartCommand): Promise<DevStackPiece | undefined> => {
    let attempt: (() => Promise<boolean>) | undefined;
    try {
      if (command.ready !== undefined) attempt = readinessAttempt({ ...command, ready: command.ready });
    } catch (error) {
      if (!(error instanceof DevProbeCertificateUnreadable)) throw error;
      throw fail("probe_certificate_unreadable", error.message, { piece: command.name, cause: error });
    }

    let child: DevChild;
    try {
      child = await spawnStartCommand(command, write);
    } catch (error) {
      if (!(error instanceof DevChildSpawnFailed)) throw error;
      throw fail("command_spawn_failed", `start command ${command.name} could not be spawned (${error.code ?? "no code"})`, {
        piece: command.name,
        cause: error,
      });
    }
    const piece: Started = {
      name: command.name,
      stop: () => child.stop(stopGraceMs),
      killNow: () => {
        child.killNow();
      },
    };
    started.push(piece);

    if (command.oneShot === true) {
      log(`started ${command.name} pid=${String(child.pid)}`);
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        child.exited,
        haltRequested,
        ...(command.timeoutMs === undefined
          ? []
          : [
              new Promise<"timed_out">((resolve) => {
                timer = setTimeout(() => {
                  resolve("timed_out");
                }, command.timeoutMs);
              }),
            ]),
      ]);
      clearTimeout(timer);
      // A halt or a timeout while the step still runs: the stop that follows reaches it.
      checkpoint();
      if (outcome === "timed_out") {
        throw fail("probe_timed_out", `one-shot step ${command.name} had not exited in time`, { piece: command.name });
      }
      const exit = await child.exited;
      started.splice(started.indexOf(piece), 1);
      if (exit.code !== 0) {
        log(`exited ${command.name}: ${exit.signal ?? `code ${String(exit.code)}`}`);
        throw fail("command_exited", `one-shot step ${command.name} did not exit 0`, { piece: command.name });
      }
      log(`completed ${command.name}`);
      return undefined;
    }

    void child.exited.then((exit) => {
      if (stopping !== undefined) return;
      log(`exited ${command.name}: ${exit.signal ?? `code ${String(exit.code)}`}`);
      requestHalt({ reason: "command_exited", piece: command.name });
    });
    log(`started ${command.name} pid=${String(child.pid)}`);

    if (command.ready !== undefined && attempt !== undefined) {
      const readiness = await waitUntilReady(attempt, command.ready.timeoutMs, child, halted.signal);
      if (readiness === "timed_out") {
        throw fail("probe_timed_out", `start command ${command.name} was not ready in time`, { piece: command.name });
      }
      if (readiness === "exited") {
        throw fail("command_exited", `start command ${command.name} exited before it was ready`, {
          piece: command.name,
        });
      }
      checkpoint();
      log(`ready ${command.name}`);
    }
    return { name: command.name, kind: "command", address: commandAddress(command, child.pid), pid: child.pid };
  };

  const bringUp = async (): Promise<Omit<DevStack, "stop" | "stopped">> => {
    let source: unknown;
    try {
      source = await options.loadManifest();
    } catch (error) {
      throw fail("manifest_load_failed", `loadManifest threw ${identify(error)}`, { cause: error });
    }

    let manifest: Readonly<EnvironmentManifest>;
    try {
      manifest = loadEnvironmentManifest(source, { productionHostnames: options.productionHostnames });
    } catch (error) {
      if (!(error instanceof EnvironmentManifestRefused)) throw error;
      const findings = error.findings.map(({ finding, field }) => ({ finding, field }));
      for (const { finding, field } of findings) log(`manifest refused: ${finding} at ${field}`);
      throw fail("manifest_refused", `${String(findings.length)} finding(s), contracts/guides/environments.md "Closed within an environment"`, {
        findings,
      });
    }
    if (manifest.environment !== "local") {
      throw fail("environment_not_local", "the manifest's environment is not local");
    }
    log("manifest valid: environment local");
    const openSeedPort = options.openSeedPort;
    if (manifest.seed !== undefined && openSeedPort === undefined) {
      throw fail("definition_invalid", "openSeedPort is absent and the manifest carries a seed");
    }
    checkpoint();

    const running: DevStackPiece[] = [];
    let standIn: StandInIdentityProvider | undefined;
    if (manifest.identity_provider.kind === "local_stand_in") {
      if (options.standIn === undefined) {
        throw fail("definition_invalid", "standIn is absent and the manifest's identity provider is local_stand_in");
      }
      try {
        standIn = await startStandInIdentityProvider({
          manifest,
          port: options.standIn.port,
          emailDomain: options.standIn.emailDomain,
          additionalClaims: options.standIn.additionalClaims,
          onEvent: (event) => {
            write(`[stand-in] ${JSON.stringify(event)}`);
          },
        });
      } catch (error) {
        if (error instanceof StandInRefused) {
          throw fail("stand_in_refused", error.reason, { piece: "stand-in", cause: error });
        }
        throw fail("stand_in_failed", `the stand-in threw ${identify(error)}`, { piece: "stand-in", cause: error });
      }
      const provider = standIn;
      started.push({ name: "stand-in", stop: () => provider.close(), killNow: () => undefined });
      running.push({ name: "stand-in", kind: "stand-in", address: provider.issuer });
      checkpoint();
    }

    // A manifest with no seed has nothing to write: no port is opened.
    const seedStep = async (): Promise<SeedSummary | undefined> => {
      if (manifest.seed === undefined || openSeedPort === undefined) {
        log("seed skipped: the manifest carries none");
        return undefined;
      }
      return seed(manifest, openSeedPort);
    };
    const seedAfter = options.commands.findLastIndex((command) => command.beforeSeed);
    let summary = seedAfter === -1 ? await seedStep() : undefined;
    checkpoint();
    for (const [index, command] of options.commands.entries()) {
      const piece = await startCommand(command);
      if (piece !== undefined) running.push(piece);
      checkpoint();
      if (index === seedAfter) {
        summary = await seedStep();
        checkpoint();
      }
    }

    log("running:");
    const width = Math.max(0, ...running.map((piece) => piece.name.length));
    for (const piece of running) log(`  ${piece.name.padEnd(width)}  ${piece.address}`);
    return { manifest, running, standIn, seed: summary };
  };

  let up: Omit<DevStack, "stop" | "stopped">;
  try {
    up = await bringUp();
  } catch (error) {
    const failure =
      error instanceof DevUpFailed
        ? error
        : fail("internal_error", `an unexpected ${identify(error)}`, { cause: error });
    log(`failed ${failure.reason}${failure.piece === undefined ? "" : ` ${failure.piece}`}`);
    await stopAll();
    throw failure;
  }

  const stopped = new Promise<DevStackExit>((resolve) => {
    const onHalt = (): void => {
      const request = halt as Halt;
      log(`stopping: ${request.reason}`);
      void stopAll().then((clean) => {
        if (!clean) resolve({ code: 1, reason: "stop_failed" });
        else if (request.reason === "command_exited") resolve({ code: 1, reason: request.reason, piece: request.piece });
        else resolve({ code: 0, reason: request.reason });
      });
    };
    // A command may have exited between the last step and here.
    if (halted.signal.aborted) onHalt();
    else halted.signal.addEventListener("abort", onHalt, { once: true });
  });

  return Object.freeze({
    ...up,
    running: Object.freeze(up.running),
    stop(): Promise<DevStackExit> {
      requestHalt({ reason: "stopped" });
      return stopped;
    },
    stopped,
  });
}

/**
 * The start commands an adopter declares for the local real stack
 * (`contracts/guides/environments.md` "The local real stack"), run as child processes: spawned
 * without a shell, their output passed through under the command's name, their
 * readiness probed on loopback, and stopped as a process group so nothing a
 * command started outlives it.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, isIP } from "node:net";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { LOOPBACK_HOSTS } from "../seed/local-only.js";

/**
 * When a command counts as up. `http` is a loopback `http` URL that answers
 * `2xx`. `https` is the `https` URL of an app that ends TLS itself, at its
 * local hostname: the probe connects to loopback (`127.0.0.1` and `::1`, so
 * an app bound to either is found) whatever the name resolves to, trusts only the certificates in the PEM file `ca` names (the local
 * certificate authority's, or the app's own self-signed one), checks the
 * certificate against the URL's hostname, and wants `2xx`. `tcp` is a port on
 * `127.0.0.1` that accepts a connection. `timeoutMs` is how long the command
 * has to get there.
 */
export type DevReadinessProbe =
  | { http: string; timeoutMs: number }
  | { https: string; ca: string; timeoutMs: number }
  | { tcp: number; timeoutMs: number };

/**
 * One declared start command: a long-running process that stops on `SIGTERM`,
 * or with `oneShot` a step that runs to completion before the next command starts.
 */
export interface DevStartCommand {
  /** Its name in the output prefix and the running list: lower-case letters, digits and `-`. */
  name: string;
  /** The executable, resolved on `PATH`. Never a shell line. */
  command: string;
  args?: readonly string[] | undefined;
  /** The working directory; the caller's when absent. */
  cwd?: string | undefined;
  /**
   * The child's whole environment, a plain object: it inherits no other
   * variable, so a secret named here reaches this command alone. `command` is
   * resolved on the `PATH` given here, or on the system's default path when
   * it names none. Absent: the child inherits the caller's environment.
   */
  env?: Readonly<Record<string, string>> | undefined;
  /**
   * `true` for a one-shot step (a migration, a role reconcile, a command that
   * starts a detached container): the next command waits until it exits. Exit
   * `0` completes the step and the stack carries on; any other exit fails the
   * start. It takes no `ready` and is not in the running list.
   */
  oneShot?: boolean | undefined;
  /**
   * For a one-shot step alone: how long it has to exit. One still running
   * then fails the start. Absent: the step has as long as it takes.
   */
  timeoutMs?: number | undefined;
  /** Absent: the command counts as up once it is spawned. */
  ready?: DevReadinessProbe | undefined;
  /**
   * Whether the seed needs this command up, or this one-shot step complete,
   * first. Commands start in declared order, and the seed runs once the last
   * command that says `true` is ready.
   */
  beforeSeed: boolean;
}

export const DEV_COMMAND_NAME_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const PROBE_INTERVAL_MS = 100;
const PROBE_ATTEMPT_MS = 1_000;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parsedUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** The parsed `http` probe URL, or `null` when it is not `http` on loopback, free of credentials. */
function probeUrl(value: unknown): URL | null {
  const url = parsedUrl(value);
  if (url === null || url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
  return url.username === "" && url.password === "" ? url : null;
}

/**
 * The parsed `https` probe URL, or `null` when it is not `https`, carries
 * credentials, or names an address that is not loopback. A hostname is the
 * app's local one: the probe connects to loopback and never resolves it.
 */
function httpsProbeUrl(value: unknown): URL | null {
  const url = parsedUrl(value);
  if (url === null || url.protocol !== "https:") return null;
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0 && !LOOPBACK_HOSTS.has(url.hostname)) return null;
  return url.username === "" && url.password === "" ? url : null;
}

/** A plain object of names to strings: a `Map` or a class instance has no entries a spawn would read. */
function isEnvironment(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.entries(value).every(([name, entry]) => /^[^=\0]+$/.test(name) && typeof entry === "string" && !entry.includes("\0"))
  );
}

/**
 * What is wrong with a command's declaration, naming the field and never its
 * value; `null` when it may be spawned.
 */
export function startCommandDefect(command: DevStartCommand, field: string): string | null {
  if (typeof command !== "object" || command === null) return `${field} is not a start command`;
  if (typeof command.name !== "string" || !DEV_COMMAND_NAME_SHAPE.test(command.name)) {
    return `${field}.name is not lower-case letters, digits or "-" (32 at most)`;
  }
  if (typeof command.command !== "string" || command.command === "") return `${field}.command is empty`;
  if (
    command.args !== undefined &&
    !(Array.isArray(command.args) && command.args.every((arg) => typeof arg === "string"))
  ) {
    return `${field}.args is not a list of strings`;
  }
  if (command.cwd !== undefined && (typeof command.cwd !== "string" || command.cwd === "")) {
    return `${field}.cwd is empty`;
  }
  if (command.env !== undefined && !isEnvironment(command.env)) {
    return `${field}.env is not a plain object of variable names to strings`;
  }
  if (command.timeoutMs !== undefined) {
    if (command.oneShot !== true) return `${field}.timeoutMs is given for a command that is not a one-shot step`;
    if (!isPositiveInteger(command.timeoutMs)) return `${field}.timeoutMs is not a positive whole number`;
  }
  if (command.oneShot !== undefined && typeof command.oneShot !== "boolean") {
    return `${field}.oneShot is not true or false`;
  }
  if (typeof command.beforeSeed !== "boolean") return `${field}.beforeSeed is not true or false`;
  const ready = command.ready;
  if (ready === undefined) return null;
  if (command.oneShot === true) return `${field}.ready is given for a one-shot step, which is up when it exits 0`;
  if (typeof ready !== "object" || ready === null) return `${field}.ready is not a probe`;
  if (!isPositiveInteger(ready.timeoutMs)) return `${field}.ready.timeoutMs is not a positive whole number`;
  const http = "http" in ready;
  const https = "https" in ready;
  const tcp = "tcp" in ready;
  if (Number(http) + Number(https) + Number(tcp) !== 1) {
    return `${field}.ready does not name exactly one of http, https and tcp`;
  }
  if (http && probeUrl(ready.http) === null) {
    return `${field}.ready.http is not an http URL on 127.0.0.1, [::1] or localhost`;
  }
  if (https && httpsProbeUrl(ready.https) === null) {
    return `${field}.ready.https is not an https URL at a hostname, 127.0.0.1 or [::1]`;
  }
  if (https !== "ca" in ready) return `${field}.ready.ca goes with an https probe, and only with one`;
  if (https && (typeof ready.ca !== "string" || ready.ca === "")) return `${field}.ready.ca is empty`;
  if (tcp && !(isPositiveInteger(ready.tcp) && ready.tcp <= 65_535)) {
    return `${field}.ready.tcp is not a port from 1 to 65535`;
  }
  return null;
}

/** Where a command is reached, for the running list: its probe's target without a query, or its process id. */
export function commandAddress(command: DevStartCommand, pid: number): string {
  const ready = command.ready;
  if (ready === undefined) return `pid ${String(pid)}`;
  if ("tcp" in ready) return `tcp://127.0.0.1:${String(ready.tcp)}`;
  const url = "https" in ready ? httpsProbeUrl(ready.https) : probeUrl(ready.http);
  return url === null ? `pid ${String(pid)}` : `${url.origin}${url.pathname}`;
}

/** How a child ended: its exit code, or the signal that ended it. */
export interface DevChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface DevChild {
  readonly name: string;
  readonly pid: number;
  /** Resolves when the process has exited; never rejects. */
  readonly exited: Promise<DevChildExit>;
  hasExited(): boolean;
  /** `SIGTERM` to the process group, `SIGKILL` after `graceMs`; resolves once the process is gone. */
  stop(graceMs: number): Promise<void>;
  /** `SIGKILL` to the process group, without waiting: for the process's own exit. */
  killNow(): void;
}

/** The spawn failed: the executable is missing or may not be run. `code` is the system's error code. */
export class DevChildSpawnFailed extends Error {
  readonly code: string | undefined;

  constructor(name: string, code: string | undefined) {
    super(`start command ${name} could not be spawned${code === undefined ? "" : ` (${code})`}`);
    this.name = "DevChildSpawnFailed";
    this.code = code;
  }
}

/** A system error code such as `ENOENT`: an identifier, safe to print. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : undefined;
}

/** A process group of its own, so a stop reaches what the command started. POSIX only. */
const GROUPED = process.platform !== "win32";

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (GROUPED) process.kill(-pid, signal);
    else child.kill(signal);
  } catch (error) {
    // `ESRCH`: already gone, the answer a stop is after. `EPERM`: a group
    // holding only exited processes not yet collected, on some systems.
    const code = errorCode(error);
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function passThrough(stream: NodeJS.ReadableStream | null, name: string, write: (line: string) => void): void {
  if (stream === null) return;
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
    write(`[${name}] ${line}`);
  });
}

/**
 * Spawns one start command, without a shell, and resolves once the process
 * exists. Its standard output and error are passed to `write` a line at a
 * time under `[name]`. Throws `DevChildSpawnFailed` when it cannot be run.
 */
export async function spawnStartCommand(command: DevStartCommand, write: (line: string) => void): Promise<DevChild> {
  const child = spawn(command.command, [...(command.args ?? [])], {
    cwd: command.cwd,
    env: command.env === undefined ? undefined : { ...command.env },
    shell: false,
    detached: GROUPED,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let exit: DevChildExit | undefined;
  const exited = new Promise<DevChildExit>((resolve) => {
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      // Whatever the command left in its group goes with it.
      signalGroup(child, "SIGKILL");
      resolve(exit);
    });
  });

  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error) => {
      reject(new DevChildSpawnFailed(command.name, errorCode(error)));
    });
  });
  // A later error (a signal that could not be sent) is answered by the exit.
  child.on("error", () => undefined);

  passThrough(child.stdout, command.name, write);
  passThrough(child.stderr, command.name, write);

  const pid = child.pid as number;
  return {
    name: command.name,
    pid,
    exited,
    hasExited: () => exit !== undefined,
    async stop(graceMs: number): Promise<void> {
      if (exit !== undefined) return;
      signalGroup(child, "SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<"grace">((resolve) => {
        timer = setTimeout(() => {
          resolve("grace");
        }, graceMs);
      });
      const outcome = await Promise.race([exited, grace]);
      clearTimeout(timer);
      if (outcome === "grace") signalGroup(child, "SIGKILL");
      await exited;
    },
    killNow(): void {
      if (exit === undefined) signalGroup(child, "SIGKILL");
    },
  };
}

/** A probe's refusal is its expected answer while the command starts; `probe_timed_out` reports the one that never comes up. */
const PROBE_LOGGER: Logger = { internal: () => undefined };

function httpAnswers(url: string): Promise<boolean> {
  // A refused connection is the expected answer of a command not yet up; the next probe is the retry.
  return fetchWithDeadline(url, {
    redirect: "manual",
    deadlineMs: PROBE_ATTEMPT_MS,
    retry: false,
    target: "dev_readiness_probe",
    logger: PROBE_LOGGER,
  }).then(
    (response) => response.status >= 200 && response.status < 300,
    () => false,
  );
}

function tcpAccepts(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const settle = (accepted: boolean): void => {
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(PROBE_ATTEMPT_MS, () => {
      settle(false);
    });
    socket.once("connect", () => {
      settle(true);
    });
    socket.once("error", () => {
      settle(false);
    });
  });
}

/**
 * One `GET` over TLS to one loopback address: whether the first line of the
 * answer is a `2xx` status. It settles within `PROBE_ATTEMPT_MS` whatever the
 * server does, a slow answer included.
 */
function httpsAnswersAt(host: string, url: URL, ca: Buffer): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = tlsConnect({
      host,
      port: url.port === "" ? 443 : Number(url.port),
      // The name is what the certificate is checked against; an address is checked as itself.
      servername: isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 ? url.hostname : undefined,
      ca,
    });
    let answer = "";
    const settle = (up: boolean): void => {
      clearTimeout(deadline);
      socket.destroy();
      resolve(up);
    };
    const deadline = setTimeout(() => {
      settle(false);
    }, PROBE_ATTEMPT_MS);
    socket.once("secureConnect", () => {
      socket.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
      const end = answer.indexOf("\r\n");
      if (end !== -1) settle(/^HTTP\/1\.[01] 2\d\d(?: |$)/.test(answer.slice(0, end)));
      else if (answer.length > 1_024) settle(false);
    });
    // A refused connection or a certificate the file does not vouch for: not up.
    socket.once("error", () => {
      settle(false);
    });
    socket.once("close", () => {
      settle(false);
    });
  });
}

/**
 * The loopback addresses an `https` probe dials: the literal the URL names,
 * or both for a hostname, which is never resolved and whose app may listen on
 * either.
 */
function httpsProbeAddresses(url: URL): readonly string[] {
  if (url.hostname === "[::1]") return ["::1"];
  if (url.hostname === "127.0.0.1") return ["127.0.0.1"];
  return ["127.0.0.1", "::1"];
}

async function httpsAnswers(url: URL, ca: Buffer): Promise<boolean> {
  const answers = await Promise.all(httpsProbeAddresses(url).map((host) => httpsAnswersAt(host, url, ca)));
  return answers.includes(true);
}

/** The file an `https` probe names could not be read, or holds no certificate. `code` is the system's error code. */
export class DevProbeCertificateUnreadable extends Error {
  readonly code: string | undefined;

  constructor(name: string, code: string | undefined) {
    super(`the certificate start command ${name}'s probe trusts could not be read${code === undefined ? "" : ` (${code})`}`);
    this.name = "DevProbeCertificateUnreadable";
    this.code = code;
  }
}

/**
 * One attempt of the command's probe, as a function. An `https` probe's
 * certificate file is read here, once; throws `DevProbeCertificateUnreadable`
 * when it cannot be.
 */
export function readinessAttempt(command: DevStartCommand & { ready: DevReadinessProbe }): () => Promise<boolean> {
  const probe = command.ready;
  if ("tcp" in probe) return () => tcpAccepts(probe.tcp);
  if ("http" in probe) return () => httpAnswers(probe.http);
  let ca: Buffer;
  try {
    ca = readFileSync(probe.ca);
    new X509Certificate(ca);
  } catch (error) {
    throw new DevProbeCertificateUnreadable(command.name, errorCode(error));
  }
  const url = new URL(probe.https);
  return () => httpsAnswers(url, ca);
}

export type DevReadiness = "ready" | "exited" | "timed_out" | "halted";

/**
 * Makes `attempt` until the command is up, it exits, `timeoutMs` passes or
 * `halt` aborts, whichever comes first.
 */
export async function waitUntilReady(
  attempt: () => Promise<boolean>,
  timeoutMs: number,
  child: DevChild,
  halt: AbortSignal,
): Promise<DevReadiness> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (halt.aborted) return "halted";
    if (child.hasExited()) return "exited";
    const up = await attempt();
    if (halt.aborted) return "halted";
    if (child.hasExited()) return "exited";
    if (up) return "ready";
    if (Date.now() >= deadline) return "timed_out";
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        halt.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, PROBE_INTERVAL_MS);
      halt.addEventListener("abort", done, { once: true });
      void child.exited.then(done);
    });
  }
}

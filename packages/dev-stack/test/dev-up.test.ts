/**
 * The one command (`contracts/guides/environments.md` "The local real stack") against stub start
 * commands, small node scripts spawned as children: the order of a clean
 * start, each way a start fails, a signal, and that every child it started is
 * gone afterwards.
 */
// real time: the stack's child processes, probes and timeouts run on the wall clock, and each wait gives up at a wall-clock deadline.
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import {
  DEV_STACK_EXIT,
  DEV_STACK_USAGE,
  DevUpFailed,
  DEV_UP_STOP_SIGNALS,
  InMemorySeedPort,
  devUp,
  runDevStackCli,
} from "../src/index.js";
import type { DevStack, DevStartCommand, DevUpFailure, DevUpOptions } from "../src/index.js";
import { localCertificate } from "./fixtures/local-certificate.js";

const STUB = fileURLToPath(new URL("./fixtures/stub-command.mjs", import.meta.url));

function localManifest(): EnvironmentManifest {
  return {
    environment: "local",
    issuer: "https://kernel.dev.acme.test",
    apps: [{ name: "ledger", base_url: "https://ledger.dev.acme.test" }],
    resources: ["https://ledger.dev.acme.test"],
    clients: [{ id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] }],
    hostnames: ["kernel.dev.acme.test", "ledger.dev.acme.test"],
    identity_provider: {
      kind: "local_stand_in",
      relying_party: { client_id: "kernel-local", redirect_uri: "https://kernel.dev.acme.test/authorize/callback" },
    },
    seed: {
      identities: [
        { id: "admin", purpose: "Operator paths", grants: ["admin"] },
        { id: "no-grant", purpose: "Refusal paths", grants: [] },
      ],
      clients: [{ id: "desktop-host", purpose: "Connector and agent flows", grants: ["ledger:read"] }],
    },
    secrets: [],
  };
}

function productionManifest(): EnvironmentManifest {
  return {
    environment: "production",
    issuer: "https://kernel.acme.example.com",
    apps: [{ name: "ledger", base_url: "https://ledger.acme.example.com" }],
    resources: ["https://ledger.acme.example.com"],
    clients: [],
    hostnames: ["kernel.acme.example.com", "ledger.acme.example.com"],
    identity_provider: {
      kind: "tenant",
      tenant: "acme-production",
      relying_party: { client_id: "kernel", redirect_uri: "https://kernel.acme.example.com/authorize/callback" },
    },
    secrets: [],
  };
}

/** The lowest port the OS hands out to a port-0 listener or an outbound connection: Linux's configured floor, elsewhere IANA's 49152. */
const EPHEMERAL_FLOOR = ((): number => {
  try {
    const floor = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]);
    return Number.isInteger(floor) ? floor : 49_152;
  } catch {
    return 49_152;
  }
})();
/** Below it, above the ports local services commonly take. */
const DRAWN_FROM = 10_000;
const drawn = new Set<number>();

/** Whether a listener can bind `port` at `host` now. */
async function bindable(port: number, host: string): Promise<boolean> {
  const server = createServer();
  return new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** Fewer free numbers than this below the ephemeral range, and the draw takes what a port-0 listener is given instead. */
const DRAWN_SPAN_MIN = 1_000;

/**
 * A port nothing listens on now at `host`, drawn below the ephemeral range:
 * the OS gives none of those to another process's port-0 listener or
 * outbound connection, so between this check and the stub's own bind only a
 * process asking for this very number could take it. On a machine whose
 * ephemeral range starts within `DRAWN_SPAN_MIN` of `DRAWN_FROM`, it is the
 * port a port-0 listener was given, which the OS may hand out again.
 */
async function freePort(host = "127.0.0.1"): Promise<number> {
  if (EPHEMERAL_FLOOR - DRAWN_FROM < DRAWN_SPAN_MIN) return portZeroDraw(host);
  for (;;) {
    const port = DRAWN_FROM + Math.floor(Math.random() * (EPHEMERAL_FLOOR - DRAWN_FROM));
    if (drawn.has(port) || !(await bindable(port, host))) continue;
    drawn.add(port);
    return port;
  }
}

/** The port a listener at `host` is given for port 0, released again. */
async function portZeroDraw(host: string): Promise<number> {
  const server = createServer();
  // eslint-disable-next-line hygiene/listen-zero-then-close -- the fallback freePort's comment names: a machine with no room below the ephemeral range.
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Whether this machine has the IPv6 loopback address. */
async function hasIpv6Loopback(): Promise<boolean> {
  const server = createServer();
  return new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => server.close(() => resolve(true)));
  });
}
const IPV6_LOOPBACK = await hasIpv6Loopback();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let directory = "";
let log = "";
let lines: string[] = [];
let signals = new EventEmitter();
let seedPort = new InMemorySeedPort();
let seedClosed = 0;
const stacks: DevStack[] = [];

/** `[event, name, pid]` for each line the stubs wrote. */
function recorded(): [string, string, number][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [event = "", name = "", pid = ""] = line.split(" ");
      return [event, name, Number(pid)];
    });
}

function startedPids(): number[] {
  return recorded()
    .filter(([event]) => event === "start")
    .map(([, , pid]) => pid);
}

/** A wait on a child's state retries on the state and gives up at 5 s with its own failed assertion. */
const UNTIL = { timeout: 5_000, interval: 10 };

/** Every process a stub recorded is gone; a process just killed may take a moment to be collected. */
async function expectAllGone(): Promise<void> {
  await vi.waitFor(() => expect(startedPids().filter(isAlive)).toEqual([]), UNTIL);
}

/** A command with no probe counts as up once spawned; this waits until `count` stubs have run far enough to record it. */
async function stubsRecorded(count: number): Promise<void> {
  await vi.waitFor(() => expect(startedPids()).toHaveLength(count), UNTIL);
}

async function stopsRecorded(count: number): Promise<void> {
  await vi.waitFor(() => expect(recorded().filter(([event]) => event === "stop")).toHaveLength(count), UNTIL);
}

function stub(
  name: string,
  mode: string,
  extra: Partial<DevStartCommand> & { port?: number; more?: string[] } = {},
): DevStartCommand {
  const { port, more = [], ...command } = extra;
  return {
    name,
    command: process.execPath,
    args: [STUB, log, name, mode, ...(port === undefined ? (more.length === 0 ? [] : ["-"]) : [String(port)]), ...more],
    beforeSeed: false,
    ...command,
  };
}

function options(overrides: Partial<DevUpOptions> = {}): DevUpOptions {
  return {
    loadManifest: () => localManifest(),
    productionHostnames: ["kernel.acme.example.com"],
    standIn: { port: 0 },
    commands: [],
    openSeedPort: () => ({
      port: seedPort,
      close: () => {
        seedClosed += 1;
      },
    }),
    stopGraceMs: 2_000,
    write: (line) => lines.push(line),
    signals,
    ...overrides,
  };
}

async function up(overrides: Partial<DevUpOptions> = {}): Promise<DevStack> {
  const stack = await devUp(options(overrides));
  stacks.push(stack);
  return stack;
}

async function failure(overrides: Partial<DevUpOptions>): Promise<DevUpFailed> {
  try {
    stacks.push(await devUp(options(overrides)));
  } catch (error) {
    if (error instanceof DevUpFailed) return error;
    throw error;
  }
  throw new Error("the stack came up");
}

const own = (): string[] => lines.filter((line) => line.startsWith("[dev-stack] "));
const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));

beforeEach(() => {
  // Resolved, so a message carrying the real path (macOS's `/private/var`) cannot slip past `not.toContain(directory)`.
  directory = realpathSync(mkdtempSync(join(tmpdir(), "dev-stack-")));
  log = join(directory, "stubs.log");
  lines = [];
  signals = new EventEmitter();
  seedPort = new InMemorySeedPort();
  seedClosed = 0;
});

afterEach(async () => {
  await Promise.all(stacks.splice(0).map((stack) => stack.stop()));
  // Nothing a failed assertion left behind outlives the test.
  for (const pid of startedPids()) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("a clean start", () => {
  it("validates, starts the stand-in, runs the commands in order with the seed after the last it needs, and lists what runs", async () => {
    const [databasePort, kernelPort] = [await freePort(), await freePort()];
    let startedAtSeed: string[] = [];
    const stack = await up({
      commands: [
        stub("database", "tcp", { port: databasePort, ready: { tcp: databasePort, timeoutMs: 10_000 }, beforeSeed: true }),
        stub("kernel", "http", {
          port: kernelPort,
          ready: { http: `http://127.0.0.1:${String(kernelPort)}/health?probe=1`, timeoutMs: 10_000 },
        }),
        stub("worker", "idle"),
      ],
      openSeedPort: () => {
        startedAtSeed = recorded().map(([, name]) => name);
        return { port: seedPort, close: () => void (seedClosed += 1) };
      },
    });

    await stubsRecorded(3);
    expect(startedAtSeed).toEqual(["database"]);
    expect(recorded().map(([event, name]) => `${event} ${name}`)).toEqual([
      "start database",
      "start kernel",
      "start worker",
    ]);
    const order = [
      "manifest valid",
      "stand_in.listening",
      "started database",
      "ready database",
      "seeded identities=2 clients=1",
      "started kernel",
      "ready kernel",
      "started worker",
      "[dev-stack] running:",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);

    const pids = startedPids();
    expect(stack.running).toEqual([
      { name: "stand-in", kind: "stand-in", address: stack.standIn?.issuer },
      { name: "database", kind: "command", address: `tcp://127.0.0.1:${String(databasePort)}`, pid: pids[0] },
      { name: "kernel", kind: "command", address: `http://127.0.0.1:${String(kernelPort)}/health`, pid: pids[1] },
      { name: "worker", kind: "command", address: `pid ${String(pids[2])}`, pid: pids[2] },
    ]);
    for (const piece of stack.running) {
      expect(own().some((line) => line.includes(piece.name) && line.endsWith(piece.address))).toBe(true);
    }

    expect(stack.manifest.environment).toBe("local");
    expect(stack.standIn?.relyingParty).toEqual(localManifest().identity_provider.relying_party);
    expect((await fetch(stack.standIn?.endpoints.discovery ?? "")).status).toBe(200);
    expect([...seedPort.identities.keys()]).toEqual(["admin", "no-grant"]);
    expect([...seedPort.clients.keys()]).toEqual(["desktop-host"]);
    expect(stack.seed?.identities.map((entry) => entry.change)).toEqual(["created", "created"]);
    expect(seedClosed).toBe(1);

    expect(lines).toContain("[database] hello from database");
    expect(lines).toContain("[kernel] warning from kernel");
  });

  it("stops everything in reverse order and leaves no child", async () => {
    const stack = await up({ commands: [stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")] });
    const discovery = stack.standIn?.endpoints.discovery ?? "";
    await stubsRecorded(2);

    expect(await stack.stop()).toEqual({ code: 0, reason: "stopped" });
    expect(await stack.stopped).toEqual({ code: 0, reason: "stopped" });
    await stopsRecorded(2);

    const stops = ["stopped kernel", "stopped database", "stopped stand-in"].map(at);
    expect(stops).toEqual([...stops].sort((a, b) => a - b));
    expect(stops).not.toContain(-1);
    expect(recorded().filter(([event]) => event === "stop").map(([, name]) => name)).toEqual(["kernel", "database"]);
    await expectAllGone();
    await expect(fetch(discovery)).rejects.toThrow();
    expect(DEV_UP_STOP_SIGNALS.map((signal) => signals.listenerCount(signal))).toEqual([0, 0, 0]);
  });

  it("seeds before any command when none says the seed needs it", async () => {
    let startedAtSeed: string[] | undefined;
    await up({
      commands: [stub("kernel", "idle")],
      openSeedPort: () => {
        startedAtSeed = recorded().map(([, name]) => name);
        return { port: seedPort };
      },
    });
    expect(startedAtSeed).toEqual([]);
  });

  it("starts no stand-in for a manifest that federates to a tenant", async () => {
    const { seed: _seed, ...unseeded } = localManifest();
    const manifest = { ...unseeded, identity_provider: { ...unseeded.identity_provider, kind: "tenant", tenant: "acme-test" } };
    const stack = await up({ loadManifest: () => manifest, standIn: undefined, commands: [stub("kernel", "idle")] });
    expect(stack.standIn).toBeUndefined();
    expect(stack.running.map((piece) => piece.name)).toEqual(["kernel"]);
  });

  it("a tenant manifest with no seed comes up without a seed port", async () => {
    const { seed: _seed, ...unseeded } = localManifest();
    const manifest = { ...unseeded, identity_provider: { ...unseeded.identity_provider, kind: "tenant", tenant: "acme-test" } };
    const stack = await up({
      loadManifest: () => manifest,
      standIn: undefined,
      openSeedPort: undefined,
      commands: [stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")],
    });
    expect(stack.seed).toBeUndefined();
    expect(stack.standIn).toBeUndefined();
    expect(stack.running.map((piece) => piece.name)).toEqual(["database", "kernel"]);
    expect(own().filter((line) => line.includes("seed"))).toEqual(["[dev-stack] seed skipped: the manifest carries none"]);
    expect(at("started database")).toBeLessThan(at("seed skipped"));
    expect(at("seed skipped")).toBeLessThan(at("started kernel"));
  });

  it("a seed port given for a manifest with no seed is never opened", async () => {
    const { seed: _seed, ...unseeded } = localManifest();
    const manifest = { ...unseeded, identity_provider: { ...unseeded.identity_provider, kind: "tenant", tenant: "acme-test" } };
    let opened = 0;
    const stack = await up({
      loadManifest: () => manifest,
      standIn: undefined,
      openSeedPort: () => {
        opened += 1;
        return { port: seedPort };
      },
    });
    expect(stack.seed).toBeUndefined();
    expect(opened).toBe(0);
  });

  it("an https local app has a readiness probe that trusts a named local certificate, and its https address in the running list", async () => {
    const hostname = "ledger.dev.acme.test";
    const { certificate, key } = localCertificate(hostname);
    const [certificatePath, keyPath] = [join(directory, "local.pem"), join(directory, "local-key.pem")];
    writeFileSync(certificatePath, certificate);
    writeFileSync(keyPath, key);
    const port = await freePort();
    const address = `https://${hostname}:${String(port)}/health`;

    const stack = await up({
      commands: [
        stub("ledger", "https", {
          port,
          more: [keyPath, certificatePath],
          ready: { https: `${address}?probe=1`, ca: certificatePath, timeoutMs: 10_000 },
        }),
      ],
    });

    expect(at("ready ledger")).toBeGreaterThan(-1);
    expect(stack.running.at(-1)).toEqual({ name: "ledger", kind: "command", address, pid: startedPids()[0] });
    expect(own().some((line) => line.includes("ledger") && line.endsWith(address))).toBe(true);
  });

  it.skipIf(!IPV6_LOOPBACK)("an https probe at a hostname finds an app that listens on ::1 alone", async () => {
    const { certificate, key } = localCertificate("localhost");
    const [certificatePath, keyPath] = [join(directory, "local.pem"), join(directory, "local-key.pem")];
    writeFileSync(certificatePath, certificate);
    writeFileSync(keyPath, key);
    const port = await freePort("::1");
    const address = `https://localhost:${String(port)}/health`;

    const stack = await up({
      commands: [
        stub("kernel", "https", { port, more: [keyPath, certificatePath, "::1"], ready: { https: address, ca: certificatePath, timeoutMs: 10_000 } }),
      ],
    });
    expect(stack.running.at(-1)?.address).toBe(address);
  });

  it("a start command given its own environment holds that and nothing of the caller's", async () => {
    const more = ["KERNEL_SECRET", "DESK_SECRET", "PATH"];
    await up({
      commands: [
        stub("kernel", "env", { more, env: { KERNEL_SECRET: "kernel-only" } }),
        stub("desk", "env", { more, env: { DESK_SECRET: "desk-only" } }),
        stub("worker", "env", { more }),
      ],
    });
    await vi.waitFor(() => expect(lines.filter((line) => line.endsWith("] reported"))).toHaveLength(3), UNTIL);

    const reported = (name: string): string[] =>
      lines.filter((line) => line.startsWith(`[${name}] `) && line.includes("=")).map((line) => line.slice(name.length + 3));
    expect(reported("kernel")).toEqual(["KERNEL_SECRET=kernel-only", "DESK_SECRET=<absent>", "PATH=<absent>"]);
    expect(reported("desk")).toEqual(["KERNEL_SECRET=<absent>", "DESK_SECRET=desk-only", "PATH=<absent>"]);
    // With no environment of its own a command inherits the caller's.
    expect(reported("worker")).toEqual(["KERNEL_SECRET=<absent>", "DESK_SECRET=<absent>", "PATH=<present>"]);
    expect(own().join("\n")).not.toMatch(/kernel-only|desk-only/);
  });

  it("a one-shot step runs to completion between commands without halting the stack", async () => {
    let recordedAtSeed: string[] = [];
    const stack = await up({
      commands: [
        stub("database", "idle"),
        stub("migrate", "done", { oneShot: true, beforeSeed: true }),
        stub("kernel", "idle"),
      ],
      openSeedPort: () => {
        recordedAtSeed = recorded().map(([, name]) => name);
        return { port: seedPort };
      },
    });
    await stubsRecorded(3);

    expect(recordedAtSeed).toContain("migrate");
    expect(recordedAtSeed).not.toContain("kernel");
    const order = ["started database", "started migrate", "completed migrate", "seeded identities=2", "started kernel", "[dev-stack] running:"].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(stack.running.map((piece) => piece.name)).toEqual(["stand-in", "database", "kernel"]);

    // Its exit is its completion: the stack stays up until it is asked to stop.
    await vi.waitFor(() => expect(lines).toContain("[migrate] hello from migrate"));
    // real time: the stack's chance to stop on its own before the case asserts it is still running.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await Promise.race([stack.stopped, Promise.resolve("running")])).toBe("running");
    expect(await stack.stop()).toEqual({ code: 0, reason: "stopped" });
    expect(own().join("\n")).not.toMatch(/exited migrate|stopped migrate/);
    await expectAllGone();
  });
});

describe("a refused start", () => {
  it("refuses a manifest with a finding, printing each finding and its field and never a value", async () => {
    const manifest = localManifest();
    manifest.issuer = "https://<local-kernel-host>";
    manifest.clients[0]!.redirect_uris = ["http://127.0.0.1:*/callback"];
    const refused = await failure({ loadManifest: () => manifest, commands: [stub("database", "idle")] });

    expect(refused.reason).toBe("manifest_refused");
    expect(refused.findings).toEqual([
      { finding: "placeholder", field: "issuer" },
      { finding: "wildcard", field: "clients[0].redirect_uris[0]" },
    ]);
    expect(lines).toContain("[dev-stack] manifest refused: placeholder at issuer");
    expect(lines).toContain("[dev-stack] manifest refused: wildcard at clients[0].redirect_uris[0]");
    expect(lines.join("\n") + refused.message).not.toMatch(/local-kernel-host|127\.0\.0\.1/);
    expect(recorded()).toEqual([]);
    expect(seedPort.identities.size).toBe(0);
  });

  it("refuses a valid manifest that is not local", async () => {
    const refused = await failure({
      loadManifest: () => productionManifest(),
      productionHostnames: [],
      commands: [stub("database", "idle")],
    });
    expect(refused.reason).toBe("environment_not_local");
    expect(recorded()).toEqual([]);
    expect(lines.some((line) => line.startsWith("[stand-in]"))).toBe(false);
  });

  it("reports a loader that throws by its class, not its message", async () => {
    const refused = await failure({
      loadManifest: () => {
        throw new RangeError("LOCAL_KERNEL_PORT=hunter2 is not a port");
      },
    });
    expect(refused.reason).toBe("manifest_load_failed");
    expect(refused.message).toContain("RangeError");
    expect(lines.join("\n") + refused.message).not.toContain("hunter2");
  });

  it.each<[string, Partial<DevUpOptions>]>([
    ["a reserved name", { commands: [{ name: "stand-in", command: "node", beforeSeed: false }] }],
    ["a repeated name", { commands: [stub("kernel", "idle"), stub("kernel", "idle")] }],
    ["a name that is not a plain token", { commands: [{ name: "Kernel API", command: "node", beforeSeed: false }] }],
    ["a command with no executable", { commands: [{ name: "kernel", command: "", beforeSeed: false }] }],
    ["a command that does not say whether the seed needs it", { commands: [{ name: "kernel", command: "node" } as DevStartCommand] }],
    ["a probe off loopback", { commands: [stub("kernel", "idle", { ready: { http: "http://kernel.dev.acme.test/health", timeoutMs: 100 } })] }],
    ["an https probe", { commands: [stub("kernel", "idle", { ready: { http: "https://127.0.0.1:8443/health", timeoutMs: 100 } })] }],
    ["an https probe that names no certificate", { commands: [stub("kernel", "idle", { ready: { https: "https://localhost:8443/health", timeoutMs: 100 } as never })] }],
    ["an https probe at an address off loopback", { commands: [stub("kernel", "idle", { ready: { https: "https://192.0.2.1:8443/health", ca: "local.pem", timeoutMs: 100 } })] }],
    ["a probe that names two targets", { commands: [stub("kernel", "idle", { ready: { tcp: 5432, http: "http://127.0.0.1:5432/", timeoutMs: 100 } as never })] }],
    ["an environment that is not names to strings", { commands: [stub("kernel", "idle", { env: { PORT: 3001 } as never })] }],
    ["an environment that is a Map, not a plain object", { commands: [stub("kernel", "idle", { env: new Map([["PORT", "3001"]]) as never })] }],
    ["a timeout on a command that is not a one-shot step", { commands: [stub("kernel", "idle", { timeoutMs: 100 })] }],
    ["a one-shot step whose timeout is not a whole number", { commands: [stub("migrate", "done", { oneShot: true, timeoutMs: 0.5 })] }],
    ["a one-shot step with a probe", { commands: [stub("migrate", "done", { oneShot: true, ready: { tcp: 5432, timeoutMs: 100 } })] }],
    ["no seed port for a manifest that carries a seed", { openSeedPort: undefined }],
    ["a write that is not a function", { write: 42 as never }],
    ["signals without both on and off", { signals: { on: () => undefined } as never }],
    ["signals that are null", { signals: null as never }],
    ["a probe with no timeout", { commands: [stub("kernel", "idle", { ready: { tcp: 5432 } as never })] }],
    ["a port that is not one", { commands: [stub("kernel", "idle", { ready: { tcp: 70_000, timeoutMs: 100 } })] }],
    ["no stand-in settings for the local sign-in", { standIn: undefined }],
  ])("refuses a definition with %s, before anything runs", async (_name, overrides) => {
    const refused = await failure(overrides);
    expect(refused.reason).toBe("definition_invalid");
    expect(recorded()).toEqual([]);
  });
});

describe("a failed start stops everything it started", () => {
  const expectFailure = async (
    commands: DevStartCommand[],
    reason: DevUpFailure,
    piece: string,
    overrides: Partial<DevUpOptions> = {},
  ): Promise<DevUpFailed> => {
    const failed = await failure({ commands, ...overrides });
    expect([failed.reason, failed.piece]).toEqual([reason, piece]);
    expect(lines).toContain(`[dev-stack] failed ${reason} ${piece}`);
    expect(at("stopped stand-in")).toBeGreaterThan(-1);
    await expectAllGone();
    expect(DEV_UP_STOP_SIGNALS.map((signal) => signals.listenerCount(signal))).toEqual([0, 0, 0]);
    return failed;
  };

  it("a command that exits before it is ready", async () => {
    const port = await freePort();
    await expectFailure(
      [stub("database", "idle", { beforeSeed: true }), stub("kernel", "exit", { ready: { tcp: port, timeoutMs: 10_000 } }), stub("worker", "idle")],
      "command_exited",
      "kernel",
    );
    expect(recorded().map(([, name]) => name)).not.toContain("worker");
    expect(lines).toContain("[dev-stack] exited kernel: code 3");
    expect(at("stopped kernel")).toBeLessThan(at("stopped database"));
    expect(at("stopped database")).toBeLessThan(at("stopped stand-in"));
  });

  it("a probe that never comes up", async () => {
    const port = await freePort();
    await expectFailure(
      [stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle", { ready: { http: `http://127.0.0.1:${String(port)}/health`, timeoutMs: 300 } })],
      "probe_timed_out",
      "kernel",
    );
    expect(at("stopped kernel")).toBeLessThan(at("stopped database"));
  });

  it("a probe that answers, but not 2xx", async () => {
    const port = await freePort();
    await expectFailure(
      [stub("kernel", "http", { port, ready: { http: `http://127.0.0.1:${String(port)}/missing`, timeoutMs: 600 } })],
      "probe_timed_out",
      "kernel",
    );
  });

  it("a command that cannot be spawned", async () => {
    const failed = await expectFailure(
      [stub("database", "idle"), { name: "kernel", command: join(directory, "no-such-executable"), beforeSeed: false }],
      "command_spawn_failed",
      "kernel",
    );
    expect(failed.message).toContain("ENOENT");
    expect(failed.message).not.toContain(directory);
  });

  it("a seed port that throws, reported by class and never by message", async () => {
    const failed = await expectFailure([stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")], "seed_failed", "seed", {
      openSeedPort: () => ({
        port: Object.assign(new InMemorySeedPort(), {
          ensureIdentity: () => Promise.reject(new TypeError("postgres://seed:hunter2@127.0.0.1 refused")),
        }),
        close: () => void (seedClosed += 1),
      }),
    });
    expect(failed.message).toContain("TypeError");
    expect(lines.join("\n") + failed.message).not.toContain("hunter2");
    expect(seedClosed).toBe(1);
    expect(recorded().map(([, name]) => name)).not.toContain("kernel");
  });

  it("a seed that fails and a close that throws report the seed's failure alone", async () => {
    const failed = await expectFailure([stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")], "seed_failed", "seed", {
      openSeedPort: () => ({
        port: Object.assign(new InMemorySeedPort(), {
          ensureIdentity: () => Promise.reject(new TypeError("postgres://seed:hunter2@127.0.0.1 refused")),
        }),
        close: () => Promise.reject(new RangeError("close failed")),
      }),
    });
    expect(failed.message).toContain("TypeError");
    expect(failed.message).not.toContain("close");
    expect(lines.join("\n") + failed.message).not.toContain("hunter2");
  });

  it("a close that throws after a clean seed is a seed failure naming the close", async () => {
    const failed = await expectFailure([stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")], "seed_failed", "seed", {
      openSeedPort: () => ({ port: seedPort, close: () => Promise.reject(new RangeError("close failed")) }),
    });
    expect(failed.message).toContain("close");
    expect(failed.message).toContain("RangeError");
    expect(failed.message).not.toContain("close failed");
  });

  it("a one-shot step that does not exit 0", async () => {
    await expectFailure(
      [stub("database", "idle"), stub("migrate", "exit", { oneShot: true, beforeSeed: true }), stub("kernel", "idle")],
      "command_exited",
      "migrate",
    );
    expect(lines).toContain("[dev-stack] exited migrate: code 3");
    expect(recorded().map(([, name]) => name)).not.toContain("kernel");
    expect(seedPort.identities.size).toBe(0);
  });

  it("a one-shot step that has not exited within its timeout", async () => {
    const begun = Date.now();
    await expectFailure(
      [stub("database", "idle"), stub("migrate", "sleep", { oneShot: true, timeoutMs: 400, beforeSeed: true }), stub("kernel", "idle")],
      "probe_timed_out",
      "migrate",
    );
    expect(Date.now() - begun).toBeLessThan(5_000);
    expect(recorded().map(([, name]) => name)).not.toContain("kernel");
    expect(at("stopped migrate")).toBeLessThan(at("stopped database"));
    expect(seedPort.identities.size).toBe(0);
  });

  it("an https probe of an app that answers a byte at a time: each attempt ends, and so does the start", async () => {
    const hostname = "ledger.dev.acme.test";
    const { certificate, key } = localCertificate(hostname);
    const [certificatePath, keyPath] = [join(directory, "local.pem"), join(directory, "local-key.pem")];
    writeFileSync(certificatePath, certificate);
    writeFileSync(keyPath, key);
    const port = await freePort();
    const begun = Date.now();
    await expectFailure(
      [stub("ledger", "https-drip", { port, more: [keyPath, certificatePath], ready: { https: `https://${hostname}:${String(port)}/health`, ca: certificatePath, timeoutMs: 1_500 } })],
      "probe_timed_out",
      "ledger",
    );
    expect(Date.now() - begun).toBeLessThan(6_000);
  });

  it("an https probe whose certificate file cannot be read, before the command is spawned", async () => {
    const failed = await expectFailure(
      [stub("ledger", "idle", { ready: { https: "https://ledger.dev.acme.test:8443/health", ca: join(directory, "no-such.pem"), timeoutMs: 10_000 } })],
      "probe_certificate_unreadable",
      "ledger",
    );
    expect(failed.message).toContain("ENOENT");
    expect(failed.message).not.toContain(directory);
    expect(recorded()).toEqual([]);
  });

  it("an https probe whose named certificate does not vouch for the app's", async () => {
    const hostname = "ledger.dev.acme.test";
    const [served, other] = [localCertificate(hostname), localCertificate(hostname)];
    const [certificatePath, keyPath, otherPath] = [join(directory, "local.pem"), join(directory, "local-key.pem"), join(directory, "other.pem")];
    writeFileSync(certificatePath, served.certificate);
    writeFileSync(keyPath, served.key);
    writeFileSync(otherPath, other.certificate);
    const port = await freePort();
    await expectFailure(
      [stub("ledger", "https", { port, more: [keyPath, certificatePath], ready: { https: `https://${hostname}:${String(port)}/health`, ca: otherPath, timeoutMs: 600 } })],
      "probe_timed_out",
      "ledger",
    );
  });

  it("an https probe at a hostname the app's certificate is not for", async () => {
    const { certificate, key } = localCertificate("ledger.dev.acme.test");
    const [certificatePath, keyPath] = [join(directory, "local.pem"), join(directory, "local-key.pem")];
    writeFileSync(certificatePath, certificate);
    writeFileSync(keyPath, key);
    const port = await freePort();
    await expectFailure(
      [stub("ledger", "https", { port, more: [keyPath, certificatePath], ready: { https: `https://desk.dev.acme.test:${String(port)}/health`, ca: certificatePath, timeoutMs: 600 } })],
      "probe_timed_out",
      "ledger",
    );
  });

  it("a stand-in that cannot bind its port", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    try {
      const failed = await failure({
        standIn: { port: (taken.address() as AddressInfo).port },
        commands: [stub("database", "idle")],
      });
      expect([failed.reason, failed.piece]).toEqual(["stand_in_failed", "stand-in"]);
      expect(failed.message).toContain("EADDRINUSE");
      expect(recorded()).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});

describe("after it is up", () => {
  it("SIGTERM stops everything and is not a failure", async () => {
    const stack = await up({ commands: [stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle")] });
    await stubsRecorded(2);
    signals.emit("SIGTERM");
    expect(await stack.stopped).toEqual({ code: 0, reason: "signal" });
    expect(lines).toContain("[dev-stack] stopping: signal");
    expect(recorded().filter(([event]) => event === "stop").map(([, name]) => name)).toEqual(["kernel", "database"]);
    await expectAllGone();
  });

  it("SIGINT does the same", async () => {
    const stack = await up({ commands: [stub("kernel", "idle")] });
    signals.emit("SIGINT");
    signals.emit("SIGINT");
    expect(await stack.stopped).toEqual({ code: 0, reason: "signal" });
    await expectAllGone();
  });

  it("SIGHUP, the terminal closing, does the same: a command in its own session would outlive it", async () => {
    const stack = await up({ commands: [stub("kernel", "idle")] });
    expect(DEV_UP_STOP_SIGNALS.map((signal) => signals.listenerCount(signal))).toEqual([1, 1, 1]);
    signals.emit("SIGHUP");
    expect(await stack.stopped).toEqual({ code: 0, reason: "signal" });
    await expectAllGone();
  });

  it("a command that exits takes the stack down, as a failure", async () => {
    const stack = await up({ commands: [stub("database", "idle", { beforeSeed: true }), stub("kernel", "exit-later")] });
    expect(await stack.stopped).toEqual({ code: 1, reason: "command_exited", piece: "kernel" });
    expect(lines).toContain("[dev-stack] exited kernel: code 4");
    await expectAllGone();
  });

  it("kills a command that ignores SIGTERM, and whatever a command left in its process group", async () => {
    const stack = await up({ commands: [stub("stubborn", "stubborn"), stub("parent", "parent")], stopGraceMs: 300 });
    // Both stubs and the process the second one spawned.
    await stubsRecorded(3);
    expect(recorded().filter(([event]) => event === "start").map(([, name]) => name).sort()).toEqual([
      "parent",
      "parent-child",
      "stubborn",
    ]);
    expect(await stack.stop()).toEqual({ code: 0, reason: "stopped" });
    expect(recorded().map(([event, name]) => `${event} ${name}`)).toContain("ignored stubborn");
    await expectAllGone();
  });
});

describe("a signal before it is up", () => {
  it("ends the start, stops what had started and rejects as interrupted", async () => {
    const port = await freePort();
    const starting = failure({
      commands: [stub("database", "idle", { beforeSeed: true }), stub("kernel", "idle", { ready: { tcp: port, timeoutMs: 30_000 } })],
    });
    await vi.waitFor(() => expect(at("started kernel")).toBeGreaterThan(-1), UNTIL);
    signals.emit("SIGINT");
    const failed = await starting;
    expect(failed.reason).toBe("interrupted");
    expect(at("ready kernel")).toBe(-1);
    await expectAllGone();
  });
});

describe("the command line", () => {
  const moduleSource = (commands: DevStartCommand[]): string => `
    const store = new Map();
    const port = {
      listSeededIdentities: async () => [],
      listSeededClients: async () => [],
      ensureIdentity: async (record) => (store.set(record.id, record), "created"),
      ensureClient: async (record) => (store.set(record.id, record), "created"),
      removeIdentity: async () => undefined,
      removeClient: async () => undefined,
    };
    export default async () => ({
      loadManifest: () => (${JSON.stringify(localManifest())}),
      productionHostnames: [],
      standIn: { port: 0 },
      commands: ${JSON.stringify(commands)},
      openSeedPort: () => ({ port }),
      stopGraceMs: 2000,
    });
  `;
  const run = (argv: string[]): Promise<number> =>
    runDevStackCli(argv, { cwd: directory, write: (line) => lines.push(line), signals });

  it("prints its usage for anything but `up`", async () => {
    expect(await run([])).toBe(DEV_STACK_EXIT.unusable);
    expect(await run(["down"])).toBe(DEV_STACK_EXIT.unusable);
    expect(await run(["up", "a.js", "b.js"])).toBe(DEV_STACK_EXIT.unusable);
    expect(lines).toEqual([DEV_STACK_USAGE, DEV_STACK_USAGE, DEV_STACK_USAGE]);
  });

  it("refuses a module it cannot load, or one that exports no definition", async () => {
    expect(await run(["up"])).toBe(DEV_STACK_EXIT.unusable);
    writeFileSync(join(directory, "empty.mjs"), "export const nothing = 1;\n");
    expect(await run(["up", "empty.mjs"])).toBe(DEV_STACK_EXIT.unusable);
    expect(lines.join("\n")).not.toContain(directory);
  });

  it("names the app and the reason when the definition's appStackCommands refuses it", async () => {
    const app = join(directory, "apps", "notes");
    mkdirSync(join(app, "dev"), { recursive: true });
    writeFileSync(join(app, "dev", "stack.mjs"), "export const stack = [];\n");
    const source = pathToFileURL(fileURLToPath(new URL("../src/index.ts", import.meta.url))).href;
    writeFileSync(
      join(directory, "apps-stack.mjs"),
      `import { appStackCommands } from ${JSON.stringify(source)};\nexport default async () => ({ commands: await appStackCommands([{ name: "notes", directory: ${JSON.stringify(app)}, local: { port: 3002, stack: "dev/stack.mjs" } }], {}) });\n`,
    );
    expect(await run(["up", "apps-stack.mjs"])).toBe(DEV_STACK_EXIT.unusable);
    expect(lines.at(-1)).toMatch(/^\[dev-stack\] failed definition_invalid notes: .*notes's local\.stack exports no appStack function/);
  });

  it("`up <module>` runs the module's definition until a signal, and exits 0", async () => {
    writeFileSync(join(directory, "stack.mjs"), moduleSource([stub("kernel", "idle")]));
    const exit = run(["up", "stack.mjs"]);
    await vi.waitFor(() => expect(at("[dev-stack] running:")).toBeGreaterThan(-1), { ...UNTIL, timeout: 10_000 });
    await stubsRecorded(1);
    signals.emit("SIGTERM");
    expect(await exit).toBe(DEV_STACK_EXIT.stopped);
    await expectAllGone();
  });

  it("exits 1 when the start fails", async () => {
    writeFileSync(join(directory, "stack.mjs"), moduleSource([stub("kernel", "exit", { ready: { tcp: await freePort(), timeoutMs: 10_000 } })]));
    expect(await run(["up", "stack.mjs"])).toBe(DEV_STACK_EXIT.failed);
    await expectAllGone();
  });
});

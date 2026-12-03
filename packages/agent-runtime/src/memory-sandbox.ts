// SECURITY: the agent sandbox stand-in substitutes secrets at egress and refuses undeclared hosts, `contracts/security.md` "Security-sensitive paths".
/**
 * The core's in-memory agent sandbox (`SEC-31a`), for local runs and tests:
 * deterministic, no process, no real network. Its code is a script, a JSON
 * array of steps it interprets:
 *
 * - `{ "print": text }`, `{ "eprint": text }`: a line on stdout or stderr;
 * - `{ "repeat": text, "times": n }`: `text` n times on stdout;
 * - `{ "env": true }`: prints the environment the code sees, which is empty;
 * - `{ "read": path }`: prints an input file; `{ "write": path, "text": text }`: an output file;
 * - `{ "fetch": host, "authorization"?: text, "body"?: text }`: one request to
 *   `host`, its reply printed. A secret is named by the placeholder
 *   `{{secret:<name>}}`, which the stand-in replaces with the value from its
 *   accessor only towards the host the run declared it for;
 * - `{ "sleep": seconds }`: simulated time; past the wall clock the run stops, exit 124;
 * - `{ "exit": n }`.
 *
 * Egress to a host the run did not declare never reaches `network`: it is
 * refused, listed and logged `agent_sandbox_egress_refused`. Every secret
 * value read in a run is scrubbed from what the run returns, so a reply that
 * echoes one never reaches output. Output is capped at
 * `AGENT_SANDBOX_OUTPUT_MAX_BYTES`, and a `repeat` is built no further than
 * that, so a flood never fills memory. It passes the sandbox kit
 * (`runAgentSandboxKit`), with `MEMORY_AGENT_SANDBOX_PROBES` as its probes.
 */
import { AGENT_SANDBOX_OUTPUT_MAX_BYTES, capAgentSandboxResult } from "@yourfriendaaron/capability";
import type { AgentSandbox, AgentSandboxFile, AgentSandboxResult, AgentSandboxRun, AgentSandboxSecrets, Logger } from "@yourfriendaaron/capability";

/** One request a stand-in run sent: what the outside world received. */
export interface MemorySandboxRequest {
  readonly host: string;
  readonly authorization?: string;
  readonly body?: string;
}

export interface MemoryAgentSandboxOptions {
  /** The typed configuration accessor's secrets (`SEC-04`). */
  readonly secrets: AgentSandboxSecrets;
  readonly logger: Logger;
  /** The outside world a declared host's request reaches; absent, every reply is empty. */
  readonly network?: (request: MemorySandboxRequest) => string | Promise<string>;
}

export interface MemoryAgentSandbox extends AgentSandbox {
  /** Every run, in order, as the port received it. */
  readonly runs: AgentSandboxRun[];
}

/** How a stand-in script names a secret it never holds. */
export function memorySandboxSecretPlaceholder(name: string): string {
  return `{{secret:${name}}}`;
}

const PLACEHOLDER = /\{\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\}\}/g;

type Step = Record<string, unknown>;

function parseScript(code: string): Step[] | undefined {
  try {
    const parsed: unknown = JSON.parse(code);
    if (!Array.isArray(parsed) || !parsed.every((step) => typeof step === "object" && step !== null && !Array.isArray(step))) return undefined;
    return parsed as Step[];
  } catch {
    return undefined;
  }
}

export function createMemoryAgentSandbox(options: MemoryAgentSandboxOptions): MemoryAgentSandbox {
  const runs: AgentSandboxRun[] = [];
  return {
    runs,
    async run(args: AgentSandboxRun): Promise<AgentSandboxResult> {
      runs.push(args);
      const stdout: string[] = [];
      const stderr: string[] = [];
      const written = new Map<string, string>();
      const inputs = new Map(args.files.map((file) => [file.path, file.content]));
      const refusals: string[] = [];
      // Each value read this run, scrubbed from everything the run returns.
      const read = new Map<string, string>();
      const declared = new Map(args.egress.map((entry) => [entry.host, entry]));
      let slept = 0;
      let exit = 0;
      // Output is built no further than a byte past the cap, so a flood never holds more than that in memory.
      let room = AGENT_SANDBOX_OUTPUT_MAX_BYTES + 1;
      const repeatWithin = (text: string, times: number): string => {
        const bytes = Buffer.byteLength(text);
        if (bytes === 0 || times <= 0 || room <= 0) return "";
        const kept = Math.min(times, Math.ceil(room / bytes));
        room -= kept * bytes;
        return text.repeat(kept);
      };

      // Only the secret declared for this host is substituted; any other placeholder stays as written.
      const substitute = (text: string | undefined, host: string): string | undefined => {
        if (text === undefined) return undefined;
        const named = declared.get(host)?.secret;
        return text.replace(PLACEHOLDER, (whole, name: string) => {
          if (name !== named) return whole;
          const value = options.secrets.read(name);
          if (value === undefined || value === "") return whole;
          read.set(name, value);
          return value;
        });
      };

      const steps = parseScript(args.code);
      if (steps === undefined) {
        stderr.push("The memory agent sandbox runs a JSON array of steps.");
        exit = 2;
      }
      for (const step of steps ?? []) {
        if (typeof step["print"] === "string") stdout.push(step["print"]);
        else if (typeof step["eprint"] === "string") stderr.push(step["eprint"]);
        else if (typeof step["repeat"] === "string" && Number.isSafeInteger(step["times"])) stdout.push(repeatWithin(step["repeat"], step["times"] as number));
        else if (step["env"] === true) stdout.push(JSON.stringify({}));
        else if (typeof step["read"] === "string") {
          const content = inputs.get(step["read"]) ?? written.get(step["read"]);
          if (content === undefined) stderr.push("No such file.");
          else stdout.push(content);
        } else if (typeof step["write"] === "string" && typeof step["text"] === "string") written.set(step["write"], step["text"]);
        else if (typeof step["fetch"] === "string") {
          const host = step["fetch"];
          if (!declared.has(host)) {
            refusals.push(host);
            stderr.push("Egress refused: the host is not declared.");
            options.logger.internal("agent_sandbox_egress_refused", { refusals: 1 });
            continue;
          }
          const authorization = substitute(typeof step["authorization"] === "string" ? step["authorization"] : undefined, host);
          const body = substitute(typeof step["body"] === "string" ? step["body"] : undefined, host);
          const request: MemorySandboxRequest = {
            host,
            ...(authorization === undefined ? {} : { authorization }),
            ...(body === undefined ? {} : { body }),
          };
          stdout.push(options.network === undefined ? "" : await options.network(request));
        } else if (typeof step["sleep"] === "number" && step["sleep"] >= 0) {
          slept += step["sleep"];
          if (slept > args.wall_clock_s) {
            stderr.push("Stopped at the wall clock.");
            exit = 124;
            break;
          }
        } else if (Number.isSafeInteger(step["exit"])) {
          exit = step["exit"] as number;
          break;
        } else {
          stderr.push("Unknown step.");
          exit = 2;
          break;
        }
      }

      const scrub = (text: string): string => {
        let out = text;
        for (const [name, value] of read) out = out.split(value).join(memorySandboxSecretPlaceholder(name));
        return out;
      };
      const files: AgentSandboxFile[] = [...written].map(([path, content]) => ({ path: scrub(path), content: scrub(content) }));
      const result: AgentSandboxResult = {
        stdout: scrub(stdout.join("\n")),
        stderr: scrub(stderr.join("\n")),
        files,
        exit,
        egress_refusals: refusals,
      };
      return capAgentSandboxResult(result).result;
    },
  };
}

/**
 * The sandbox kit's probes in the stand-in's script (`runAgentSandboxKit`):
 * an adapter for another runtime writes the same seven in its own language.
 */
export const MEMORY_AGENT_SANDBOX_PROBES = {
  print: (text: string): string => JSON.stringify([{ print: text }]),
  env: (): string => JSON.stringify([{ env: true }]),
  fetch: (host: string, secret?: string): string =>
    JSON.stringify([
      secret === undefined
        ? { fetch: host }
        : { fetch: host, authorization: `Bearer ${memorySandboxSecretPlaceholder(secret)}`, body: memorySandboxSecretPlaceholder(secret) },
    ]),
  write: (path: string, text: string): string => JSON.stringify([{ write: path, text }]),
  read: (path: string): string => JSON.stringify([{ read: path }]),
  flood: (bytes: number): string => JSON.stringify([{ repeat: "x", times: bytes }]),
  sleep: (seconds: number): string => JSON.stringify([{ sleep: seconds }]),
} as const;

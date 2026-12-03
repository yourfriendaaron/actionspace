/**
 * The CLI surface, derived from the registry with no logic of its own
 * (`CAP-13`, `CAP-03`). `--idempotency-key` (`API-13`) and
 * `--correlation-id` (`API-09`) never reach the input.
 */

import type { AuthzContext } from "../context.js";
import type { Invoke } from "../pipeline.js";
import type { Registry } from "../registry.js";
import { DomainError } from "../errors.js";
import type { Logger } from "../ports.js";
import { coerceScalars } from "./coerce.js";
import { acceptCorrelationId } from "./correlation.js";
import { failureAnswer, idempotencyKeyFrom } from "./edge.js";

export interface CliDeps {
  registry: Registry;
  invoke: Invoke;
  /** Built from a token, like every other surface. */
  authenticate: () => Promise<AuthzContext>;
  typeBaseUri: string;
  newCorrelationId: () => string;
  newRequestId: () => string;
  /** Results and help, never log lines (`OBS-01`). */
  write: (line: string) => void;
  writeError: (line: string) => void;
  /** Every 5xx and 401 is logged (`OBS-05`). */
  logger: Logger;
}

export interface CliResult {
  exitCode: number;
}

/** Strings and booleans only; schema-driven coercion is in `runCli`. */
export function parseArgs(args: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || !arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const IDEMPOTENCY_FLAG = "idempotency-key";
/** An inbound id with the platform prefix is honoured, as on every surface (`API-09`, `ERR-02`). */
const CORRELATION_FLAG = "correlation-id";

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  const [name, ...rest] = argv;
  const available = deps.registry.offeredOn("cli");

  if (name === undefined || name === "--help") {
    for (const cap of available.sort((a, b) => a.name.localeCompare(b.name))) {
      deps.write(`${cap.name}\t${cap.summary}`);
    }
    return { exitCode: name === undefined ? 2 : 0 };
  }

  const cap = available.find((c) => c.name === name);
  if (cap === undefined) {
    deps.writeError(`No capability named ${name} is exposed on the CLI surface.`);
    return { exitCode: 2 };
  }

  // `API-19`.
  const { [IDEMPOTENCY_FLAG]: key, [CORRELATION_FLAG]: inbound, ...args } = parseArgs(rest);
  const correlation_id =
    acceptCorrelationId(typeof inbound === "string" ? inbound : undefined) ?? deps.newCorrelationId();
  const idempotency_key = idempotencyKeyFrom(key);
  try {
    const ctx = await deps.authenticate();
    const input = coerceScalars(cap.input, args);
    const out = await deps.invoke(cap, input, ctx, {
      correlation_id,
      request_id: deps.newRequestId(),
      surface: "cli",
      // Present means passed on, empty included: step 4a refuses a malformed key.
      ...(idempotency_key === undefined ? {} : { idempotency_key }),
    });
    deps.write(JSON.stringify(out, null, 2));
    return { exitCode: 0 };
  } catch (err) {
    // `ERR-01`.
    const { envelope } = failureAnswer(deps.logger, { surface: "cli", err, correlation_id, typeBaseUri: deps.typeBaseUri });
    deps.writeError(JSON.stringify(envelope));
    return { exitCode: err instanceof DomainError && err.status < 500 ? 1 : 70 };
  }
}

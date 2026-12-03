/**
 * The `dev-stack` command line: `dev-stack up [<module>]` loads the adopter's
 * stack definition from a module and runs `devUp` until it stops. The module
 * is the adopter's: it reads machine-local values through the adopter's typed
 * configuration accessor (`SEC-04`); nothing here reads the environment.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { errorCode } from "./children.js";
import { DevUpFailed, devUp } from "./dev-up.js";
import type { DevUpOptions, DevUpSignals } from "./dev-up.js";

export const DEV_STACK_USAGE = "usage: dev-stack up [<module>]";

/** The module `dev-stack up` loads when none is named, resolved against the working directory. */
export const DEV_STACK_DEFAULT_MODULE = "dev-stack.config.js";

/** Exit codes: a clean stop, a failure, and a command line or module that could not be used. */
export const DEV_STACK_EXIT = { stopped: 0, failed: 1, unusable: 2 } as const;

export interface DevStackCliContext {
  /** The directory the module path resolves against. */
  cwd: string;
  /** Receives every output line. Defaults to standard output. */
  write?: ((line: string) => void) | undefined;
  /** Where the stop signals (`DEV_UP_STOP_SIGNALS`) are heard. Defaults to `process`. */
  signals?: DevUpSignals | undefined;
}

/**
 * Runs the command line and resolves with the exit code once the stack has
 * stopped. The module's default export is a `DevUpOptions`, or a function
 * (which may be `async`) returning one.
 */
export async function runDevStackCli(argv: readonly string[], context: DevStackCliContext): Promise<number> {
  const write =
    context.write ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`);
    });
  const [verb, modulePath = DEV_STACK_DEFAULT_MODULE, ...rest] = argv;
  if (verb !== "up" || rest.length > 0) {
    write(DEV_STACK_USAGE);
    return DEV_STACK_EXIT.unusable;
  }

  let options: DevUpOptions;
  try {
    const loaded = (await import(pathToFileURL(resolve(context.cwd, modulePath)).href)) as { default?: unknown };
    const exported = loaded.default;
    options = (typeof exported === "function" ? await (exported as () => unknown)() : exported) as DevUpOptions;
  } catch (error) {
    if (error instanceof DevUpFailed) {
      // The pack's own refusal (appStackCommands'): its reason, the app or piece and its own words, which quote no configuration.
      write(`[dev-stack] failed ${error.reason}${error.piece === undefined ? "" : ` ${error.piece}`}: ${error.message}`);
      return DEV_STACK_EXIT.unusable;
    }
    // The class and system code only: a module's error message may quote configuration.
    const name = error instanceof Error ? error.name : typeof error;
    write(`[dev-stack] failed: the stack definition module could not be loaded (${[name, errorCode(error)].filter(Boolean).join(" ")})`);
    return DEV_STACK_EXIT.unusable;
  }
  if (typeof options !== "object" || options === null) {
    write("[dev-stack] failed: the module's default export is not a stack definition");
    return DEV_STACK_EXIT.unusable;
  }

  try {
    const stack = await devUp({
      ...options,
      write: context.write ?? options.write,
      signals: context.signals ?? options.signals,
    });
    return (await stack.stopped).code;
  } catch (error) {
    if (!(error instanceof DevUpFailed)) throw error;
    // Stopped on request before it was up: nothing failed.
    return error.reason === "interrupted" ? DEV_STACK_EXIT.stopped : DEV_STACK_EXIT.failed;
  }
}

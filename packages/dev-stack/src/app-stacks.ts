/**
 * The apps' start commands from their declarations (`ARCH-26`): the stack
 * definition passes the discovered apps, in their dependency order, and names
 * none. Each app that declares `local.stack` owns a module in its directory
 * whose `appStack(machine, app)` returns that app's start commands; the
 * expansion runs them app by app, in the order given. An app without one
 * contributes nothing.
 */

import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEV_COMMAND_NAME_SHAPE } from "./cli/children.js";
import type { DevStartCommand } from "./cli/children.js";
import { DEV_UP_RESERVED_NAMES, DevUpFailed } from "./cli/dev-up.js";

/** What the expansion reads of an app's declaration: `discoverApps` returns it. */
export interface DevStackApp {
  readonly name: string;
  /** The app's directory, absolute. */
  readonly directory: string;
  readonly local: { readonly port: number; readonly stack?: string | undefined };
}

/** What an app's `local.stack` module exports. */
export type AppStack<Machine, App extends DevStackApp = DevStackApp> = (
  machine: Machine,
  app: App,
) => readonly DevStartCommand[] | Promise<readonly DevStartCommand[]>;

/**
 * Every declared app's start commands, in the order `apps` lists them, which
 * `discoverApps` makes the dependency order. Refuses, with `DevUpFailed`
 * `definition_invalid` naming the app, a module outside the app's directory,
 * one that does not export `appStack`, one that returns no list, and a
 * command whose name is reserved (`DEV_UP_RESERVED_NAMES`) or another app's
 * command's, so the stack definition's refusal names the app at fault.
 */
export async function appStackCommands<Machine, App extends DevStackApp>(
  apps: readonly App[],
  machine: Machine,
): Promise<DevStartCommand[]> {
  const commands: DevStartCommand[] = [];
  const owners = new Map<string, string>(DEV_UP_RESERVED_NAMES.map((name) => [name, "dev-stack"]));
  for (const app of apps) {
    const stack = app.local.stack;
    if (stack === undefined) continue;
    const path = resolve(app.directory, stack);
    const inside = relative(app.directory, path);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
      throw new DevUpFailed("definition_invalid", `${app.name}'s local.stack is outside its directory`, { piece: app.name });
    }
    const module = (await import(pathToFileURL(path).href)) as { appStack?: unknown };
    if (typeof module.appStack !== "function") {
      throw new DevUpFailed("definition_invalid", `${app.name}'s local.stack exports no appStack function`, { piece: app.name });
    }
    const own: unknown = await (module.appStack as AppStack<Machine, App>)(machine, app);
    if (!Array.isArray(own)) {
      throw new DevUpFailed("definition_invalid", `${app.name}'s appStack returned no list of start commands`, { piece: app.name });
    }
    for (const command of own as DevStartCommand[]) {
      if (typeof command?.name !== "string" || !DEV_COMMAND_NAME_SHAPE.test(command.name)) {
        throw new DevUpFailed("definition_invalid", `${app.name}'s appStack returned a command with no valid name`, { piece: app.name });
      }
      const owner = owners.get(command.name);
      if (owner !== undefined) {
        throw new DevUpFailed("definition_invalid", `${app.name}'s appStack returned the command ${command.name}, ${owner === "dev-stack" ? "a name dev-stack reserves" : `which ${owner === app.name ? "it already returned" : `${owner}'s appStack returned too`}`}`, { piece: app.name });
      }
      owners.set(command.name, app.name);
      commands.push(command);
    }
  }
  return commands;
}

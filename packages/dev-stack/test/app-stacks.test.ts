/**
 * The apps' start commands from their declarations (`ARCH-26`): each app's
 * `local.stack` module, in the order the declarations give, and none for an
 * app without one.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DevUpFailed, appStackCommands } from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "app-stacks-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const app = (name: string, port: number, stack?: string, module?: string) => {
  const directory = join(root, "apps", name);
  mkdirSync(join(directory, "dev"), { recursive: true });
  if (stack !== undefined && module !== undefined) writeFileSync(join(directory, stack), module);
  return { name, directory, local: { port, ...(stack === undefined ? {} : { stack }) } };
};

const stackModule = `export function appStack(machine, app) {
  return [{ name: app.name, command: "pnpm", args: ["--filter", app.name, "dev"], env: { PORT: String(app.local.port), HOST: machine.host }, beforeSeed: app.name === "kernel" }];
}`;

describe("appStackCommands", () => {
  it("refuses a command name another app's appStack returned, naming the second app", async () => {
    const fixed = "export const appStack = () => [{ name: 'web', command: 'x', beforeSeed: false }];";
    const failure = await appStackCommands([app("first", 3010, "dev/stack.js", fixed), app("second", 3011, "dev/stack.js", fixed)], {}).catch((error: unknown) => error);
    expect(failure).toMatchObject({ reason: "definition_invalid", piece: "second", message: expect.stringMatching(/first's appStack returned too/) as unknown });
  });

  it("runs each declared app's appStack, in the order given, with the machine and the app", async () => {
    const apps = [app("kernel", 3001, "dev/stack.js", stackModule), app("notes", 3002), app("ledger", 3003, "dev/stack.mjs", stackModule)];
    const commands = await appStackCommands(apps, { host: "127.0.0.1" });
    expect(commands.map((command) => [command.name, command.env?.["PORT"], command.env?.["HOST"], command.beforeSeed])).toEqual([
      ["kernel", "3001", "127.0.0.1", true],
      ["ledger", "3003", "127.0.0.1", false],
    ]);
  });

  it.each([
    ["outside its directory", () => ({ ...app("outside", 3004), local: { port: 3004, stack: "../kernel/dev/stack.js" } }), /outside its directory/],
    ["exporting no appStack", () => app("bare", 3005, "dev/stack.js", "export const stack = [];"), /exports no appStack/],
    ["returning no list", () => app("odd", 3006, "dev/stack.js", "export const appStack = () => ({});"), /no list/],
    ["returning an unnamed command", () => app("unnamed", 3007, "dev/stack.js", "export const appStack = () => [{ command: 'x', beforeSeed: false }];"), /no valid name/],
    ["returning a reserved command name", () => app("reserver", 3008, "dev/stack.js", "export const appStack = () => [{ name: 'seed', command: 'x', beforeSeed: false }];"), /a name dev-stack reserves/],
  ])("refuses a module %s, naming the app", async (_, make, message) => {
    const declared = make();
    const failure = await appStackCommands([declared], {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DevUpFailed);
    expect(failure).toMatchObject({ reason: "definition_invalid", piece: declared.name, message: expect.stringMatching(message) as unknown });
  });
});

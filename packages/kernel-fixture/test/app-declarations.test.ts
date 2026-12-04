/**
 * The two-app reference (`ARCH-26`): a repository whose shared composition
 * names no app takes its second app as one new directory under `apps/`, and
 * nothing outside it changes. Discovery, the kernel's definitions and grants,
 * the manifest's entries, the local stack's commands, the cold start and the
 * repository checks all pick it up.
 */

import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkAppDeclarations, checkAppsDeclared, checkSharedFilesNameNoApp, readAppDeclarations, readRepository } from "@yourfriendaaron/conformance";
import { configureKernelIdentity, kernelIdentity, resetKernelIdentity } from "@yourfriendaaron/kernel/identity/policy";
import { KERNEL_APP } from "@yourfriendaaron/kernel/identity/scopes";
import { coldStart, compose } from "./app-declarations-composition.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/app-declarations/", import.meta.url));
const COMPOSITION = fileURLToPath(new URL("./app-declarations-composition.ts", import.meta.url));

const root = mkdtempSync(join(tmpdir(), "app-declarations-reference-"));
cpSync(join(FIXTURE, "repository"), root, { recursive: true });
cpSync(COMPOSITION, join(root, "scripts", "composition.ts"));
afterAll(() => {
  resetKernelIdentity();
  rmSync(root, { recursive: true, force: true });
});

/** Every file outside `apps/<except>/`, with a digest of its bytes. */
function filesOutside(except: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      const at = relative(root, path);
      if (at === join("apps", except)) continue;
      if (statSync(path).isDirectory()) walk(path);
      else files.set(at, createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(root);
  return files;
}

function repositoryFindings(): string[] {
  const tree = readRepository(root);
  return [checkAppDeclarations(tree), checkAppsDeclared(tree), checkSharedFilesNameNoApp(tree)].flatMap((result) => result.findings.map((finding) => finding.message));
}

const configure = (kernel: Awaited<ReturnType<typeof compose>>["kernel"]): void =>
  configureKernelIdentity({ issuer: () => "https://apps.acme.example", manifest: () => ({}) as never, ...kernel });

describe("the two-app reference", () => {
  it("composes the first app from its declaration", async () => {
    const local = await compose(root, "local");
    expect(local.apps.map((app) => app.name)).toEqual(["kernel", "notes"]);
    expect(local.kernel.apps.map((app) => app.name)).toEqual(["notes"]);
    expect(local.manifest.clients.map((client) => client.id)).toEqual(["notes"]);
    expect(local.commands.map((command) => command.name)).toEqual(["kernel", "notes-migrate", "notes"]);
    configure(local.kernel);
    expect(repositoryFindings()).toEqual([]);
  });

  it("takes the second app as one new directory and no edit outside it", async () => {
    const before = filesOutside("ledger");
    cpSync(join(FIXTURE, "second"), join(root, "apps"), { recursive: true });
    expect(filesOutside("ledger")).toEqual(before);

    const local = await compose(root, "local");
    expect(local.apps.map((app) => app.name)).toEqual(["kernel", "notes", "ledger"]);
    expect(local.kernel.apps.map((app) => [app.name, app.label])).toEqual([
      ["notes", "Notes"],
      ["ledger", "Ledger"],
    ]);
    expect(local.kernel.machineGrants).toEqual([
      // The kernel folds the spend feed's and the model credential report's scopes into each app's grant (CAP-18d).
      { app: "notes", scopes: ["notes:read", "kernel:spend.write", "kernel:model_credential.report"] },
      { connector: "notes-connector", scopes: ["notes:read"] },
      { app: "ledger", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"] },
    ]);
    expect(local.manifest.clients.map((client) => client.redirect_uris[0])).toEqual([
      "https://notes.acme.localhost:4102/auth/callback",
      "https://ledger.acme.localhost:4103/auth/callback",
    ]);
    expect(local.commands.map((command) => [command.name, command.env?.["DATABASE"]])).toEqual([
      ["kernel", "postgres://127.0.0.1:5432/kernel"],
      ["notes-migrate", "postgres://127.0.0.1:5432/notes"],
      ["notes", "postgres://127.0.0.1:5432/notes"],
      ["ledger", "postgres://127.0.0.1:5432/ledger"],
    ]);
    configure(local.kernel);
    expect(kernelIdentity().scopesForApp("ledger")).toEqual(["ledger:read", "ledger:post"]);

    // Production waits for the app's first deploy, which flips `production.deploy`.
    const production = await compose(root, "production");
    expect(production.kernel.apps.map((app) => app.name)).toEqual(["notes"]);
    expect(production.manifest.hostnames).toEqual(["apps.acme.example", "notes.acme.example"]);
    // The agent surface is a resource in every environment; the connector's client only where its declaration lists redirect URIs.
    expect(production.manifest.resources).toEqual(["https://apps.acme.example", "https://notes.acme.example", "https://notes.acme.example/mcp"]);
    expect(production.manifest.clients.map((client) => [client.id, client.kind])).toEqual([
      ["notes", "app"],
      ["notes-connector", "agent"],
    ]);

    const input = coldStart(root, "ledger", "local");
    expect([input.app, input.redirectUris(), input.serviceScopes()]).toEqual(["ledger", ["https://ledger.acme.localhost:4103/auth/callback"], ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"]]);
    expect(() => coldStart(root, "ledger", "production")).toThrow(/declared for production: notes/);
    expect(repositoryFindings()).toEqual([]);
  });

  it("holds the kernel's declaration to the kernel package's own identifier, and no app to it", () => {
    const declaration = (name: string, kind: string): string =>
      JSON.stringify({ name, kind, label: name, local: { port: 4200 + name.length }, production: { origin: `https://${name}.acme.example`, deploy: true }, database: name });
    const read = (files: Record<string, string>) =>
      readAppDeclarations({ root, directories: Object.keys(files).map((path) => path.split("/")[1] ?? ""), file: (path) => files[path] }).failures;
    expect(read({ [`apps/${KERNEL_APP}/app.json`]: declaration(KERNEL_APP, "kernel"), "apps/notes/app.json": declaration("notes", "app") })).toEqual([]);
    expect(read({ "apps/core/app.json": declaration("core", "kernel"), [`apps/${KERNEL_APP}/app.json`]: declaration(KERNEL_APP, "app") }).map((failure) => failure.file).sort()).toEqual(["apps/*/app.json", "apps/core/app.json", `apps/${KERNEL_APP}/app.json`]);
  });

  it("refuses the first hard-coded app name in a shared file", () => {
    const tree = readRepository(root);
    const shared = new Map(tree.shared);
    shared.set("scripts/deploy.ts", "for (const app of [\"notes\", \"ledger\"]) deploy(app);");
    expect(checkSharedFilesNameNoApp({ ...tree, shared }).findings.map((finding) => finding.app).sort()).toEqual(["ledger", "notes"]);
  });
});

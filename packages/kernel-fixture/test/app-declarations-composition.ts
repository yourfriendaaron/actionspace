/**
 * A repository's shared composition, built from the app declarations alone
 * (`ARCH-26`): the kernel's app definitions and machine grants, the
 * environment manifest's entries, the local stack's start commands and the
 * cold start for the app named at run time. It names no app, so adding one is
 * a new directory under `apps/`. The reference test runs it and scans its
 * source as a shared file.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverApps } from "@yourfriendaaron/conformance/app-declarations";
import type { DiscoveredApp } from "@yourfriendaaron/conformance/app-declarations";
import { appStackCommands } from "@yourfriendaaron/dev-stack";
import type { DevStartCommand } from "@yourfriendaaron/dev-stack";
import { declaredColdStart, declaredKernelApps, declaredManifestEntries } from "@yourfriendaaron/kernel/declared-apps";
import type { DeclaredEnvironment, DeclaredManifestEntries, KernelAppParts } from "@yourfriendaaron/kernel/declared-apps";
import type { ColdStartInput } from "@yourfriendaaron/kernel/composition";
import type { KernelAppDefinition } from "@yourfriendaaron/kernel/identity/app-definition";
import type { ConnectorDefinition, MachineGrantDefinition } from "@yourfriendaaron/kernel/identity/policy";

export interface Composition {
  apps: DiscoveredApp[];
  kernel: { apps: KernelAppDefinition[]; machineGrants: MachineGrantDefinition[]; connectors: () => readonly ConnectorDefinition[] };
  manifest: DeclaredManifestEntries;
  commands: DevStartCommand[];
}

export const machine = {
  databaseOf: (app: DiscoveredApp): string => `postgres://127.0.0.1:5432/${app.database}`,
};

/** Each app keeps its kernel parts beside its declaration. */
const kernelParts = (app: DiscoveredApp): KernelAppParts => JSON.parse(readFileSync(join(app.directory, "kernel.json"), "utf8")) as KernelAppParts;

export async function compose(root: string, environment: DeclaredEnvironment): Promise<Composition> {
  const apps = discoverApps(root);
  return {
    apps,
    kernel: declaredKernelApps(apps, kernelParts, { environment }),
    manifest: declaredManifestEntries(apps, {
      environment,
      callbackPath: "/auth/callback",
      localOrigin: (app) => `https://${app.name}.acme.localhost:${app.local.port}`,
    }),
    commands: await appStackCommands(apps, machine),
  };
}

/** The cold start's input for the app its command line names, its service principal holding the grant its kernel parts list. */
export function coldStart(root: string, named: string | undefined, environment: DeclaredEnvironment): ColdStartInput {
  const apps = discoverApps(root);
  return declaredColdStart(apps, named, {
    kernel: declaredKernelApps(apps, kernelParts, { environment }),
    environment,
    redirectUris: (app) => [environment === "production" ? `${app.production.origin}/auth/callback` : `https://${app.name}.acme.localhost:${app.local.port}/auth/callback`],
    outputDir: (app) => join(root, ".secrets", app.name),
  });
}

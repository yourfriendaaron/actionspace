/**
 * The declared apps (`ARCH-26`), read from `apps/` at the repository root,
 * and what each keeps beside its declaration for the kernel: `kernel.json`,
 * its scopes, ceiling, roles and its service principal's list (`IDN-11`), and
 * `capability-snapshot.json`, its committed registry snapshot (`CAP-14`). The
 * kernel names no app; a new app is a new directory under `apps/`. The
 * deployed kernel carries every `apps/*\/app.json` and these two files of each
 * app beside it, at the same paths.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverApps } from "@yourfriendaaron/capability/app-declarations";
import type { DiscoveredApp } from "@yourfriendaaron/capability/app-declarations";
import { declaredIn } from "@yourfriendaaron/kernel/declared-apps";
import type { DeclaredEnvironment, KernelAppParts } from "@yourfriendaaron/kernel/declared-apps";
import { readRoleSplit, roleCreatedBy } from "@yourfriendaaron/runtime-pg";

/** The repository root: this module sits at `apps/kernel/src/config/`, and built at `apps/kernel/dist/config/`. */
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** Every declared app, the kernel first, each after what it depends on. */
export const DECLARED_APPS: readonly DiscoveredApp[] = discoverApps(REPOSITORY_ROOT);

/** The kernel's own declaration. */
export function kernelDeclaration(): DiscoveredApp {
  const kernel = DECLARED_APPS.find((app) => app.kind === "kernel");
  if (kernel === undefined) throw new Error("no app under apps/ is declared kind kernel");
  return kernel;
}

/** What `app` supplies the kernel beyond its declaration. */
export function kernelParts(app: DiscoveredApp): KernelAppParts {
  return JSON.parse(readFileSync(join(app.directory, "kernel.json"), "utf8")) as KernelAppParts;
}

/** Each app's committed registry snapshot, as the regen wrote it, for the apps that have one. */
export function capabilitySnapshots(): Record<string, Record<string, unknown>[]> {
  const snapshots: Record<string, Record<string, unknown>[]> = {};
  for (const app of DECLARED_APPS) {
    const file = join(app.directory, "capability-snapshot.json");
    if (app.kind === "app" && existsSync(file)) snapshots[app.name] = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
  }
  return snapshots;
}

/** The apps whose migrations `environment`'s database holds, in the order they apply: production leaves out an app declared not to deploy. */
export function migratedApps(apps: readonly DiscoveredApp[], environment: DeclaredEnvironment): DiscoveredApp[] {
  return apps.filter((app) => app.kind === "app" && declaredIn(app, environment));
}

/** An app's role-name prefix: its name, `-` as `_`, as its role split writes it. */
export function rolePrefix(app: string): string {
  return app.replaceAll("-", "_");
}

/**
 * Whether an app runs the capability runtime on the kernel's control tables:
 * its role split makes its audit drain role, so the migrate must grant it,
 * and a grant to a role the split did not make fails the migrate.
 */
export function runsOnControlTables(app: DiscoveredApp): boolean {
  const split = readRoleSplit(join(app.directory, "migrations"));
  if (split === undefined) return false;
  const drain = `${rolePrefix(app.name)}_audit_drain`;
  return split.statements.some((statement, ordinal) => roleCreatedBy(statement, { file: split.name, ordinal: ordinal + 1 }) === drain);
}

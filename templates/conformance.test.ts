/**
 * TEMPLATE — the conformance pack's repository checks over every app
 * (`CAP-14`; `contracts/guides/enforcement.md`). Copy to
 * `test/conformance.test.ts` at the repository root and add that path to the
 * test runner's `include`. It names no app (`ARCH-26`): a new `apps/<app>` is
 * read from its first commit, and an app's own options live in its directory,
 * in `apps/<app>/test/conformance-options.ts`, whose default export is its
 * `RepositoryAppOptions` and whose optional `toolNameScopeSets` export lists
 * its callers' scope sets.
 *
 * `checkRepository` requires each app's `capability-snapshot.json` and
 * `surface-matrix.json`, then runs the attestation, visibility-option,
 * surface-record, source-reach, search-projection, search-declaration,
 * migration, local-only script, viewport meta, page-spec axe and sign-in journey checks; its report names the app, the check
 * and the rule of every finding.
 *
 * An app that defines a search is held to two of them from its first
 * searchable resource type. `checkSearchProjection` reads `src/`: every
 * write on a searchable resource type awaits `project`, `markDeleted` or
 * `remove` with `{ handle: ctx.db }`, in its handler or in a function the
 * handler calls by name (`DATA-01`, `DATA-14`); a write the source walk
 * cannot read is listed with its reason (below). `checkSearchDeclarations`
 * needs the declarations (below). The app's ranking is held by its golden
 * set, which needs a database and so runs in the live tier: copy
 * `templates/golden-set.ts` and `templates/golden-set.test.ts` to
 * `apps/<app>/test/live/`.
 *
 * FILL IN only when a finding asks for it:
 * - `auditValidator`, once `apps/kernel` exists: the function the kernel
 *   validates an audit envelope with (`AUD-09`).
 * - `automaticGrants`, once `apps/kernel` exists: the automatic grants list
 *   the kernel's composition passes to `configureKernelIdentity`, imported
 *   from it, `[]` where it declares none, so each is held to its app's
 *   `SECURITY.md` "Automatic grants" (`AUTHZ-14`).
 * - `environment`, once `apps/kernel` exists: each committed environment
 *   manifest as the typed configuration accessor returns it, with its file
 *   and the departures the boot hands the loader, and
 *   `validateEnvironmentManifest` and `environmentManifestHostnames` of
 *   `@yourfriendaaron/capability` (`WF-21b`). A manifest that still holds a
 *   placeholder is left out.
 * Each `<app options>` entry below is a field of that app's options module.
 * - `<app options>.searchDeclarations`, once the app defines its search: every
 *   `searchResourceType()` declaration it hands `defineSearch`, imported from
 *   the app's source (`import { SEARCHABLE } from
 *   "../src/capabilities/search/search.js"`), so each searchable
 *   resource type the snapshot names is held to its card renderer and deep
 *   link (`CAP-20`).
 * - `<app options>.searchProjection.notOwed`: `{ capability, reason }` for a
 *   write on a searchable resource type whose search write the walk cannot
 *   read: the call sits in a helper imported by package name. A run that
 *   makes none calls `ctx.searchWriteNotOwed(reason)` in its handler, which
 *   the walk reads and needs no entry. An entry with no reason, or for a
 *   capability whose search write or declaration is read, is refused
 *   (`DATA-01`).
 * - `<app options>.reach`: `notOwed` entries, each with its reason, for a path
 *   the source walk finds that never runs (by `capability`, or by `through`
 *   where several capabilities reach one helper), and `factories` for a
 *   `define` block with a computed name (`CAP-08`).
 * - `<app options>.reach.wrappers`: the app's own wrappers of ingested text
 *   beside `wrapExternal`, so a list on `mcp` returning a body is seen
 *   (`MCP-10`).
 * - `<app options>.scripts`: for a script under `apps/<app>/scripts/` that does
 *   not make the `assertLocalOnly` call itself, a `guardedIn` entry naming
 *   the module it loads that does, a `notOwed` entry with the reason it
 *   seeds no test identity, client or fixture, grants to none and mints no
 *   token for a seeded identity, or a `fixture` entry with the reason it
 *   seeds or mints only into a database it created itself and binds loopback
 *   only (`SEC-20`).
 * - `scripts`: `{ directories: [...] }` naming a directory outside
 *   `apps/<app>/scripts/` that an image build copies, with its own `notOwed`,
 *   `fixture` and `guardedIn` entries, a path relative to the repository (`SEC-20`).
 *   The root `scripts/` of workflow tools is not read unless named.
 * - `<app options>.agentDefinitions` and `.contactKinds`, once the
 *   app's snapshot shows an agent definition and it lists a contact message
 *   kind or registers `record_consent`: every `AgentDefinition` the app
 *   exports and every `defineContactKind` result, imported from the app's
 *   source, so each kind an agent can reach is held to a disclosure label for
 *   every locale it renders (`CNT-10`), `record_consent` to no agent
 *   (`CNT-04`), and each read set to the app's own resource types (`CAP-30e`).
 * - the kernel's `<app options>.surfaceOmissions`: `KERNEL_SURFACE_OMISSIONS` from
 *   `@yourfriendaaron/kernel/conformance`, the kernel's own record of each
 *   surface its capabilities leave off (`CAP-15`). `writeSurfaceRecord` writes
 *   each kernel capability's line in the README's surface record from it, so
 *   the README's hand-written rows are only for capabilities the app declares.
 * - `<app options>.pageSpecAxe.notOwed`: `{ spec, reason }` for a Playwright
 *   page spec, relative to the app, that owes no axe pass: a soak of a page
 *   another spec checks (`DSN-23`).
 * - `appNames.allowed`: `{ path, reason }` for a shared file that must name
 *   an app, such as a product page listing them for its readers (`ARCH-26`).
 *   Code that needs a list of apps reads the declarations instead.
 * Fix what a finding reports before reaching for any of them.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { expect, it } from "vitest";
import { checkRepository, readRepository, readWarnFirst } from "@yourfriendaaron/conformance";
import type { RepositoryAppOptions, RepositoryOptions } from "@yourfriendaaron/conformance";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

interface AppOptionsModule {
  default?: RepositoryAppOptions;
  toolNameScopeSets?: readonly (readonly string[])[];
}

/** Each app's own options, from its directory: this file names no app. */
async function appOptions(): Promise<Pick<RepositoryOptions, "apps" | "toolNameScopeSets">> {
  const apps: Record<string, RepositoryAppOptions> = {};
  const toolNameScopeSets: Record<string, readonly (readonly string[])[]> = {};
  const directory = join(ROOT, "apps");
  const names = existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  for (const name of names.sort()) {
    const file = join(directory, name, "test", "conformance-options.ts");
    if (!existsSync(file)) continue;
    const own = (await import(pathToFileURL(file).href)) as AppOptionsModule;
    if (own.default !== undefined) apps[name] = own.default;
    if (own.toolNameScopeSets !== undefined) toolNameScopeSets[name] = own.toolNameScopeSets;
  }
  return { apps, toolNameScopeSets };
}

it("every app passes the pack's repository checks", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const options: RepositoryOptions = {
    // The `visibility-declared` option is read from the config that lints each app (`CAP-19`).
    lintConfig: (file) => eslint.calculateConfigForFile(file) as Promise<{ rules?: Record<string, unknown> }>,
    // A check a `goes_red` entry lists reports warnings, not failures, until the installed contracts reach its `error` (`WF-19a`).
    warnFirst: readWarnFirst(ROOT),
    // The base each app's snapshot is compared with, as the snapshot test reads it (`CAP-14`).
    snapshotBase: process.env["SNAPSHOT_BASE"],
    // Once an app's callers hold narrower scope sets than all of its scopes, its
    // options module exports them as `toolNameScopeSets`, so no `mcp`
    // description names a tool one of those sets does not offer (`MCP-25`).
    ...(await appOptions()),
  };
  // The tree is read once, with the paths the options name; every check runs over it.
  const verdict = await checkRepository(readRepository(ROOT, options), options);
  expect(verdict.ok, verdict.report).toBe(true);
});

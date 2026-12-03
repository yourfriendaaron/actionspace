/**
 * What reaching a database looks like to a rule that reads imports: a driver,
 * an ORM, a repository module, or a database-handle export of a package that
 * also exports what every layer uses. Matching is by specifier and by imported
 * name, so a repository under an unlisted name (`store`, `dao`) is added
 * through the rule's options.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { valueNames } from "./imports.js";
import { type LayoutContext, matchesFile } from "./layout.js";
import { importTarget } from "./paths.js";

export const PERSISTENCE_IMPORTS = [
  "pg", "postgres", "mysql", "mysql2", "sqlite3", "better-sqlite3", "ioredis", "redis",
  "drizzle-orm", "drizzle-orm/**", "@prisma/client", "prisma", "typeorm", "sequelize",
  "kysely", "kysely/**", "mongoose", "knex",
  "**/src/db", "**/src/db/**", "**/db/schema", "**/repositories/**", "**/repository",
  "**/*repository", "**/*-repository", "**/*.repository",
];

/** Per package, the exports that hand out a database handle; its other exports (`runMain`, `createLogger`) pass. */
export const PERSISTENCE_HANDLES: Readonly<Record<string, readonly string[]>> = {
  "@yourfriendaaron/runtime-pg": ["createPgDomainHandles", "pgHandleOf"],
};

/**
 * Anchored globs cannot see past a module extension, so the target is tried
 * with and without it; a resolved target is read below the repository.
 */
export function isPersistenceImport(context: LayoutContext, source: string, deny: readonly string[]): boolean {
  const target = importTarget(context.filename, source);
  return matchesFile(context, deny, target) || matchesFile(context, deny, target.replace(/\.(?:m|c)?[jt]sx?$/, ""));
}

/** The handle exports an import brings as values: named ones, or every one when it brings the whole module. */
export function persistenceHandles(
  source: string,
  node: TSESTree.Node,
  handles: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  if (!Object.hasOwn(handles, source)) return [];
  const listed = handles[source] ?? [];
  const brought = valueNames(node);
  return brought === undefined ? listed : listed.filter((name) => brought.includes(name));
}

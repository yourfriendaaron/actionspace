/**
 * What a migration file is, for every reader of one: the append-only guard
 * over a pull request's changes and `checkRepository` over a tree. A numbered
 * migration is a `.sql` file directly inside a `migrations` directory, outside
 * tests, fixtures and examples; `role-split.sql` beside it holds grants and is
 * no migration. An app keeps its migrations in `src/db/migrations/` or
 * `migrations/`.
 */

/** A path under a `migrations` directory: the directory with its trailing `/`, then the rest. */
export const MIGRATIONS_PATH = /^(.*?(?:^|\/)migrations\/)(.+)$/;
const MIGRATION_FILE = /(?:^|\/)migrations\/[^/]+\.sql$/;
const NOT_A_MIGRATION = /(?:^|\/)(?:tests?|fixtures|examples)\/|(?:^|\/)role-split\.sql$/;

/** Where an app keeps its migrations and `role-split.sql`, relative to the app. */
export const MIGRATION_DIRECTORIES = ["src/db/migrations", "migrations"] as const;

/** A numbered migration file: a `.sql` directly inside a `migrations` directory, outside tests, fixtures and examples. */
export function isMigrationFile(path: string): boolean {
  return MIGRATION_FILE.test(path) && !NOT_A_MIGRATION.test(path);
}

/** A path under a `migrations` directory, at any depth, that the append-only guard reads. */
export function isMigrationsPath(path: string): boolean {
  return MIGRATIONS_PATH.test(path) && !NOT_A_MIGRATION.test(path);
}

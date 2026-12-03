/** The kernel's configuration, its one door to the environment (`SEC-04`). */

/** CREDENTIAL. The migration login's connection string, its password included; never logged (`SEC-05`). */
export function migrationDatabaseUrl(): string {
  const url = process.env["KERNEL_MIGRATION_DATABASE_URL"];
  if (url === undefined || url === "") throw new Error("KERNEL_MIGRATION_DATABASE_URL is not set: the migrate has nothing to connect to");
  return url;
}

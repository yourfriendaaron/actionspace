/**
 * The static-password adapter for the database credential port
 * (`database.ts`): the connection URL carries its own password, which the
 * pool presents unchanged for every connection. For a host whose database
 * takes a password, and for a local or test database.
 *
 * SECRET: the URL carries the password; it reaches the driver and nothing
 * else (`SEC-05`). Rotation is the host's: a new URL and a restart (`SEC-18`).
 */

import type { DatabaseCredential } from "../../database.js";

export function createStaticCredential(): DatabaseCredential {
  return { connection: (url: string) => ({ connectionString: url }) };
}

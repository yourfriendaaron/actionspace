/**
 * The local stack's configuration, the kernel's one door to the environment
 * for it (`SEC-04`): the machine-local ports, the certificate the listener
 * ends TLS with, where the cold start writes, and the run's secrets. The
 * local stack has one database login, which assumes each role of the split.
 *
 * SECURITY: the secrets and the database URL are read here and handed on as
 * accessors; none is logged (`SEC-05`).
 */
import { readFileSync } from "node:fs";
import { DECLARED_APPS } from "./apps.js";
import type { LocalPorts } from "./environments.js";
import { migrationDatabaseUrl } from "./database.js";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set: the local kernel cannot start without it`);
  return value;
}

function port(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error(`${name} is not a TCP port`);
  return parsed;
}

/** SECRET. 32 bytes, hex. */
function key(name: string): Buffer {
  const value = Buffer.from(required(name), "hex");
  if (value.length !== 32) throw new Error(`${name} is not 32 bytes of hex`);
  return value;
}

/** Each declared app's loopback port: `<APP>_PORT` (the name upper-cased, `-` as `_`), its declared port where unset. */
export function localPorts(): LocalPorts {
  return Object.fromEntries(DECLARED_APPS.map((app) => [app.name, port(`${app.name.toUpperCase().replaceAll("-", "_")}_PORT`, app.local.port)]));
}

/** CREDENTIAL. The local login's URL assuming `role`, with the search path the role split names. */
export function localDatabaseUrl(role: string): string {
  const url = new URL(migrationDatabaseUrl());
  url.searchParams.set("options", `-c role=${role} -c search_path=kernel,public`);
  return url.toString();
}

/** The PEM key and certificate the listener ends TLS with. */
export function localTls(): { key: Buffer; cert: Buffer } {
  return { key: readFileSync(required("KERNEL_TLS_KEY_FILE")), cert: readFileSync(required("KERNEL_TLS_CERT_FILE")) };
}

/** Where the cold start writes the named app's web client and its secret. */
export function coldStartDir(): string {
  return required("KERNEL_COLD_START_DIR");
}

/** SECRET. The run's three keys. */
export const localSecrets = {
  signingKeyEncryptionKey: (): Buffer => key("KERNEL_SIGNING_KEY_ENCRYPTION_KEY"),
  protocolStateSecret: (): Buffer => key("KERNEL_PROTOCOL_STATE_SECRET"),
  clientSecretMacKey: (): Buffer => key("KERNEL_CLIENT_SECRET_MAC_KEY"),
};

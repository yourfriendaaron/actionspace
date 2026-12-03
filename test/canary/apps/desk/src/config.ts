/**
 * desk's server configuration, its one door to the environment (`SEC-04`):
 * its own origin and the kernel's, the certificate it ends TLS with on
 * loopback, the session key, and the web client the kernel's cold start wrote.
 *
 * SECURITY: the client secret and the session key are read here and handed
 * on as accessors; neither is logged (`SEC-05`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set: desk's server cannot start without it`);
  return value;
}

/** desk's own origin, `https://host:port`: its token audience and the `Origin` an unsafe method carries. */
export function deskOrigin(): string {
  return new URL(required("DESK_ORIGIN")).origin;
}

/**
 * The loopback port the listener binds: `DESK_LISTEN_PORT`, else the origin's own. A second copy behind the same
 * origin, as two hosts behind one front door, binds a port of its own and still answers as the origin.
 */
export function listenPort(): number {
  const raw = process.env["DESK_LISTEN_PORT"];
  const port = Number(raw === undefined || raw === "" ? new URL(deskOrigin()).port : raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DESK_LISTEN_PORT, or DESK_ORIGIN's port, is not a port between 1 and 65535");
  return port;
}

/** The kernel's issuer, no trailing slash. */
export function kernelOrigin(): string {
  return new URL(required("KERNEL_ORIGIN")).origin;
}

/** The PEM key and certificate the loopback listener ends TLS with. */
export function deskTls(): { key: Buffer; cert: Buffer } {
  return { key: readFileSync(required("DESK_TLS_KEY_FILE")), cert: readFileSync(required("DESK_TLS_CERT_FILE")) };
}

/** SECRET. The 32-byte key the session cookies are sealed with, hex. */
export function sessionKey(): Buffer {
  const key = Buffer.from(required("DESK_SESSION_KEY"), "hex");
  if (key.length !== 32) throw new Error("DESK_SESSION_KEY is not 32 bytes of hex");
  return key;
}

/** desk's web client as the kernel's cold start wrote it: its id, and its secret as an accessor. */
export function webClient(): { clientId: string; clientSecret: () => string } {
  const dir = required("DESK_COLD_START_DIR");
  const manifest = JSON.parse(readFileSync(join(dir, "cold-start.json"), "utf8")) as { web_client: { client_id: string; secret_file: string } };
  const file = join(dir, manifest.web_client.secret_file);
  return { clientId: manifest.web_client.client_id, clientSecret: () => readFileSync(file, "utf8") };
}

/** CREDENTIAL. desk's runtime login's connection string, its password included. */
export function databaseUrl(): string {
  return required("DESK_DATABASE_URL");
}

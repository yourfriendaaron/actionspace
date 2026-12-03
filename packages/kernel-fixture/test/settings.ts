/**
 * The fixture kernel's settings, as a deployment's configuration would hand
 * them: one manifest, the Google client, the database URLs and the secrets.
 * Every value is synthetic (`SEC-20`).
 */

import { randomBytes } from "node:crypto";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import type { FixtureKernelSettings } from "../src/kernel.js";
import { AUTHORIZE_ENDPOINT, JWKS_URI, TOKEN_ENDPOINT } from "./fixture-google.js";
import type { FixtureGoogle } from "./fixture-google.js";

export const ISSUER = "https://kernel.fixture.example.com";
export const NOTES_BASE_URL = "https://notes.fixture.example.com";
export const NOTES_CALLBACK = `${NOTES_BASE_URL}/auth/callback`;
export const HOSTED_DOMAIN = "example.com";
export const GOOGLE_CLIENT_ID = "kernel-fixture.apps.googleusercontent.test";
export const GOOGLE_CLIENT_SECRET = "fixture-google-client-secret";

export const MANIFEST: EnvironmentManifest = {
  environment: "production",
  issuer: ISSUER,
  apps: [
    { name: "kernel", base_url: ISSUER },
    { name: "notes", base_url: NOTES_BASE_URL },
  ],
  resources: [ISSUER, NOTES_BASE_URL],
  clients: [{ id: "notes", kind: "app", redirect_uris: [NOTES_CALLBACK] }],
  hostnames: ["kernel.fixture.example.com", "notes.fixture.example.com"],
  identity_provider: {
    kind: "tenant",
    tenant: HOSTED_DOMAIN,
    relying_party: { client_id: GOOGLE_CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` },
  },
  secrets: [{ name: "GOOGLE_CLIENT_SECRET", store: "vault" }],
};

export interface SettingsInput {
  databaseUrl: string;
  migrationDatabaseUrl: string;
  databaseRoles: NonNullable<FixtureKernelSettings["databaseRoles"]>;
  outputDir: string;
  /** Absent, the kernel is composed with no identity provider. */
  google?: FixtureGoogle;
  logLines?: string[];
}

export function fixtureSettings(input: SettingsInput): FixtureKernelSettings {
  const keys = { signing: randomBytes(32), state: randomBytes(32), mac: randomBytes(32) };
  const google = input.google;
  return {
    manifest: MANIFEST,
    ...(google === undefined
      ? {}
      : {
          google: {
            clientId: GOOGLE_CLIENT_ID,
            clientSecret: () => GOOGLE_CLIENT_SECRET,
            hostedDomain: HOSTED_DOMAIN,
            authorizeEndpoint: AUTHORIZE_ENDPOINT,
            tokenEndpoint: TOKEN_ENDPOINT,
            jwksUri: JWKS_URI,
            jwksFetch: (url: string, options: RequestInit) => google.fetch(url, options),
          },
        }),
    databaseUrl: () => input.databaseUrl,
    migrationDatabaseUrl: () => input.migrationDatabaseUrl,
    databaseRoles: input.databaseRoles,
    secrets: {
      signingKeyEncryptionKey: () => keys.signing,
      protocolStateSecret: () => keys.state,
      clientSecretMacKey: () => keys.mac,
    },
    build: { revision: "0f1e2d3c4b5a6978", lock: "a1b2c3d4e5f6" },
    coldStart: { redirectUris: [NOTES_CALLBACK], outputDir: () => input.outputDir },
    ...(input.logLines === undefined
      ? {}
      : {
          logger: (build?: string) =>
            createKernelLogger({ ...(build === undefined ? {} : { build }), write: (line) => input.logLines?.push(line) }),
        }),
  };
}

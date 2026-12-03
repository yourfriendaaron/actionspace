/**
 * The committed environment manifests (`WF-21`), as the typed configuration
 * accessor returns them to the kernel's boot (`SEC-04`), built from the app
 * declarations (`ARCH-26`). Production runs on hostnames reserved for
 * examples; local is the seeded stand-in on loopback, whose ports are
 * machine-local values (`WF-22`), so its manifest is built from them and
 * committed at the declared ports.
 */
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { declaredManifestEntries } from "@yourfriendaaron/kernel/declared-apps";
import { DECLARED_APPS, kernelDeclaration, kernelParts } from "./apps.js";

/** The path every app serves its sign-in callback at (`IDN-09`). */
export const CALLBACK_PATH = "/auth/callback";

const issuer = kernelDeclaration().production.origin;

/** The production manifest: the kernel and each deployed app, each app's web client, and the secrets by name. */
export const PRODUCTION: EnvironmentManifest = {
  environment: "production",
  issuer,
  ...declaredManifestEntries(DECLARED_APPS, { environment: "production", callbackPath: CALLBACK_PATH }),
  identity_provider: {
    kind: "tenant",
    tenant: "canary-production",
    relying_party: {
      client_id: "11111111-2222-4333-8444-555555555555",
      redirect_uri: `${issuer}/authorize/callback`,
    },
  },
  secrets: [{ name: "KERNEL_MIGRATION_DATABASE_URL", store: "vault", rotation: "90 days" }],
};

/** The loopback port each declared app listens on, by app name. */
export type LocalPorts = Readonly<Record<string, number>>;

/** The ports the committed local manifest names: each declaration's `local.port`. A run on a busy machine passes its own. */
export const DEFAULT_LOCAL_PORTS: LocalPorts = Object.fromEntries(DECLARED_APPS.map((app) => [app.name, app.local.port]));

/** The kernel's relying-party client id at the stand-in identity provider. */
export const LOCAL_RELYING_PARTY_CLIENT_ID = "canary-kernel";

/** An app's loopback port at `ports`, its declared port where `ports` names none. */
export function localPort(ports: LocalPorts, app: { name: string; local: { port: number } }): number {
  return ports[app.name] ?? app.local.port;
}

/** An app's origin on loopback at `ports`. */
export function localOrigin(ports: LocalPorts, app: { name: string; local: { port: number } }): string {
  return `https://localhost:${String(localPort(ports, app))}`;
}

/**
 * The local manifest on `ports`: every declared app over TLS on loopback,
 * each app's web client, and the stand-in identity provider with one seeded
 * member who holds every role the apps define.
 */
export function localManifest(ports: LocalPorts): EnvironmentManifest {
  const local = localOrigin(ports, kernelDeclaration());
  const roles = DECLARED_APPS.filter((app) => app.kind === "app").flatMap((app) => kernelParts(app).roles.map((role) => role.name));
  return {
    environment: "local",
    issuer: local,
    ...declaredManifestEntries(DECLARED_APPS, { environment: "local", callbackPath: CALLBACK_PATH, localOrigin: (app) => localOrigin(ports, app) }),
    identity_provider: {
      kind: "local_stand_in",
      relying_party: { client_id: LOCAL_RELYING_PARTY_CLIENT_ID, redirect_uri: `${local}/authorize/callback` },
    },
    seed: {
      identities: [{ id: "member", purpose: "A member who holds every app's role and reads and writes its records", grants: roles }],
      clients: [],
    },
    secrets: [],
  };
}

/** Every committed manifest, with the file it is committed in. */
export const ENVIRONMENT_MANIFESTS: readonly { file: string; manifest: EnvironmentManifest }[] = [
  { file: "apps/kernel/src/config/environments.ts#PRODUCTION", manifest: PRODUCTION },
  { file: "apps/kernel/src/config/environments.ts#localManifest", manifest: localManifest(DEFAULT_LOCAL_PORTS) },
];

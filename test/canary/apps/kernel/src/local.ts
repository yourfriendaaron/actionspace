/**
 * The local real stack's kernel (`contracts/guides/environments.md` "The
 * local real stack"): the kernel package composed from configuration alone,
 * signing seeded identities in through the dev-stack pack's stand-in identity
 * provider, on the database the deploy's migrate left. In order: the stand-in
 * starts, the composition is set, the reconcile and the cold start run as the
 * migration owner, the seeded member is given every app's role, and the
 * kernel serves until SIGTERM, when the stand-in stops too. Every app comes
 * from its declaration (`ARCH-26`); the cold start registers the app the
 * command line names: `node apps/kernel/dist/local.js <app>`.
 *
 * SECURITY: the stand-in checks no credential; it starts only for the local
 * manifest (`assertStandInAllowed`) and binds loopback. The secrets and the
 * database URLs are read only through the accessors handed to the package
 * (`SEC-04`), never logged (`SEC-05`).
 */
import { canonicalize, loadEnvironmentManifest, Registry, sha256Hex } from "@yourfriendaaron/capability";
import { DEFAULT_STAND_IN_EMAIL_DOMAIN, startStandInIdentityProvider } from "@yourfriendaaron/dev-stack";
import { createStaticCredential } from "@yourfriendaaron/kernel/adapters/static-credential/credential";
import { declareKernelCapabilities } from "@yourfriendaaron/kernel/capabilities/declare";
import { declaredColdStart, declaredKernelApps } from "@yourfriendaaron/kernel/declared-apps";
import { runColdStart } from "@yourfriendaaron/kernel/commands/cold-start";
import { reconcile } from "@yourfriendaaron/kernel/commands/reconcile";
import { DEFAULT_KERNEL_DATABASE_ROLES } from "@yourfriendaaron/kernel/commands/role-split";
import { configureKernelComposition } from "@yourfriendaaron/kernel/composition";
import { openPool } from "@yourfriendaaron/kernel/database";
import { createKernelUserStore } from "@yourfriendaaron/kernel/db/identity/users";
import { createGrantStore, grantRole } from "@yourfriendaaron/kernel/domain/grants";
import { configureKernelIdentity } from "@yourfriendaaron/kernel/identity/policy";
import { createOidcVerifier, taggingKeyResolver } from "@yourfriendaaron/kernel/identity/provider";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { main } from "@yourfriendaaron/kernel/main";
import { createClientSecretMac } from "@yourfriendaaron/kernel/protocol/client-secret-mac";
import { configureKernelSurfaces } from "@yourfriendaaron/kernel/surfaces/config";
import { runMain } from "@yourfriendaaron/runtime-pg";
import { createRemoteJWKSet } from "jose";
import { capabilitySnapshots, DECLARED_APPS, kernelDeclaration, kernelParts } from "./config/apps.js";
import { CALLBACK_PATH, localManifest, localOrigin, localPort } from "./config/environments.js";
import { coldStartDir, localDatabaseUrl, localPorts, localSecrets, localTls } from "./config/local.js";

/** Every declared app as the kernel serves it, and each service principal's committed list (`IDN-11`). */
const KERNEL_APPS = declaredKernelApps(DECLARED_APPS, kernelParts, { environment: "local" });

/** The app each role belongs to, for the seed's grants. */
const ROLE_APP = new Map(KERNEL_APPS.apps.flatMap((app) => app.roles.map((role) => [role.name, app.name] as const)));

const logger = createKernelLogger();

/** The registry digest the build stamp's third part names: the kernel's capabilities, declared into a scratch registry. */
async function registryDigest(): Promise<string> {
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  return (await sha256Hex(canonicalize(registry.serialize()))).slice(0, 12);
}

async function start(): Promise<void> {
  const ports = localPorts();
  const manifest = loadEnvironmentManifest(localManifest(ports), { productionHostnames: [] });
  const issuer = manifest.issuer;
  const coldStart = declaredColdStart(DECLARED_APPS, process.argv[2], {
    kernel: KERNEL_APPS,
    environment: "local",
    redirectUris: (app) => [`${localOrigin(ports, app)}${CALLBACK_PATH}`],
    outputDir: coldStartDir,
  });

  const standIn = await startStandInIdentityProvider({ manifest, port: 0 });
  try {
    const relyingParty = manifest.identity_provider.relying_party;
    const verifier = createOidcVerifier({
      issuers: [standIn.issuer],
      audience: () => relyingParty.client_id,
      keys: taggingKeyResolver(createRemoteJWKSet(new URL(standIn.endpoints.jwks))),
      algorithms: ["RS256"],
      subject: (payload) => (typeof payload.sub === "string" && payload.sub !== "" ? payload.sub : undefined),
      gate: () => undefined,
      email: (payload) => (typeof payload["email"] === "string" ? payload["email"] : undefined),
    });

    configureKernelIdentity({
      issuer: () => issuer,
      manifest: () => manifest,
      apps: KERNEL_APPS.apps,
      capabilitySnapshots: capabilitySnapshots(),
      machineGrants: KERNEL_APPS.machineGrants,
      connectors: KERNEL_APPS.connectors,
    });
    configureKernelSurfaces({
      productName: "Canary",
      errorTypeBaseUri: () => `${issuer}/errors`,
      audience: () => issuer,
      port: () => localPort(ports, kernelDeclaration()),
      // The admin pages' files: the canary serves none of those pages, so nothing is read from here.
      assets: {
        consentStylesheet: new URL("../assets/consent.css", import.meta.url),
        adminStylesheet: new URL("../assets/admin.css", import.meta.url),
        liveScript: new URL("../assets/admin-live.js", import.meta.url),
        fonts: new URL("../assets/fonts/", import.meta.url),
        icons: [],
      },
      identityProvider: () => verifier,
      logger: () => logger,
    });
    const buildStamp = `0000000000000000.000000000000.${await registryDigest()}`;
    const registry = new Registry();
    configureKernelComposition({
      buildStamp: () => buildStamp,
      signingKeyEncryptionKey: localSecrets.signingKeyEncryptionKey,
      protocolStateSecret: localSecrets.protocolStateSecret,
      clientSecretMacKeys: () => ({ current: localSecrets.clientSecretMacKey(), previous: undefined }),
      trustedProxyHops: 0,
      database: () => ({ url: localDatabaseUrl(DEFAULT_KERNEL_DATABASE_ROLES.runtime), credential: createStaticCredential() }),
      migrationDatabaseUrl: () => localDatabaseUrl(DEFAULT_KERNEL_DATABASE_ROLES.owner),
      provider: () => ({
        authorizeEndpoint: standIn.endpoints.authorization,
        tokenEndpoint: standIn.endpoints.token,
        clientId: relyingParty.client_id,
        // The stand-in reads no client secret (`IDN-10`).
        clientSecret: "stand-in-reads-no-secret",
        redirectUri: relyingParty.redirect_uri,
        scopes: ["openid", "email", "profile"],
      }),
      capabilities: { registry, declare: (stores, into) => declareKernelCapabilities(stores, into) },
      logger: () => logger,
      listener: () => ({ host: "127.0.0.1", tls: localTls() }),
      coldStart,
    });

    // The deploy's steps after its migrate, as the migration owner.
    await reconcile(logger);
    const owner = openPool({ url: localDatabaseUrl(DEFAULT_KERNEL_DATABASE_ROLES.owner), credential: createStaticCredential(), logger });
    try {
      await runColdStart({ db: owner.db });
      // The seeded member exists and holds each role the manifest grants before their first sign-in; the stand-in's subject is the seed id.
      for (const identity of manifest.seed?.identities ?? []) {
        const { row } = await createKernelUserStore(owner.db).upsertByExternalSubject({
          idpSub: identity.id,
          email: `${identity.id}@${DEFAULT_STAND_IN_EMAIL_DOMAIN}`,
          displayName: identity.id,
          newSubject: `usr_seed${identity.id}`,
          seenAt: new Date(),
        });
        for (const role of identity.grants) {
          const appName = ROLE_APP.get(role);
          if (appName === undefined) throw new Error(`the seed grants ${role}, which no declared app defines`);
          await grantRole(createGrantStore(owner.db), { userSubject: row.subject, appName, roleName: role, grantedBy: "operator:seed" });
        }
      }
    } finally {
      await owner.close();
    }

    await main(["node", "local", "serve"], logger);
  } finally {
    await standIn.close();
  }
}

await runMain(start, { logger, event: "boot_failed" });

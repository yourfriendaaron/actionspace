/**
 * The operator cold start: mints one app's web client and service principal
 * through the real pipeline, so both are authorized and audited, binds the
 * principal to the app its audit rows name, and seals the secrets to files. The app, its callbacks, its principal's scopes and the
 * output directory are the composition's (`ColdStartInput`).
 *
 * There is no token yet, so the context is an operator context with
 * `token: null` (`AUD-06` 6d), subject `operator:cold-start`, and only the two
 * scopes the capabilities require (`AUTHZ-03`). The helpers here serve every
 * tokenless operator run.
 *
 * SECURITY: secrets go only to `0600` files created with `wx`, so a re-run
 * refuses rather than overwriting an unread secret; stdout carries identifiers
 * only (`SEC-05`).
 */

import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RegisteredCapability } from "@yourfriendaaron/capability";
import { operatorContext } from "@yourfriendaaron/capability/operator";
import type { OperatorContext } from "@yourfriendaaron/capability/operator";
import { requireComposed } from "../composition.js";
import { createAuditStore } from "../db/audit/store.js";
import type { KernelDatabase } from "../db-client.js";
import { assertManifestIssuer } from "../environment.js";
import { foldedMachineScopes, kernelIdentity } from "../identity/policy.js";
import { KERNEL_SCOPES } from "../identity/scopes.js";
import { newCorrelationId, newRequestId } from "../ids.js";
import { createPool } from "../main.js";
import { createKernelRuntime } from "../runtime.js";
import type { KernelRuntime } from "../runtime.js";

/** Names the act, and cannot be mistaken for a `usr_`/`svc_` subject. */
export const OPERATOR_SUBJECT = "operator:cold-start";

/** The scopes the cold start's capabilities gate on, and nothing else (`AUTHZ-03`). */
const OPERATOR_SCOPES: readonly string[] = [KERNEL_SCOPES.CLIENT_WRITE, KERNEL_SCOPES.PRINCIPAL_WRITE];

/** An audit row's identifiers (`AUD-06`), for the manifest. No envelope content. */
export interface ColdStartAuditRef {
  envelope_id: string;
  correlation_id: string;
  request_id: string;
}

/**
 * The identifiers the cold start leaves behind: what it minted, and the audit
 * rows that explain the minting. Identifiers only: never a secret, never a
 * hash, never an envelope body (`SEC-05`).
 */
export interface ColdStartManifest {
  app: string;
  web_client: {
    client_id: string;
    redirect_uris: string[];
    secret_file: string;
    audit: ColdStartAuditRef;
  };
  service_principal: {
    id: string;
    name: string;
    scopes: string[];
    secret_file: string;
    audit: ColdStartAuditRef;
  };
  generated_at: string;
}

export interface ColdStartDeps {
  /** The app's database. */
  db: KernelDatabase;
  now?: () => Date;
}

/**
 * Tokenless: `token: null` reaches the envelope's `principal.jti` (`AUD-06a`).
 * The audit write validator admits `null` only for this subject and the
 * actions it lists for it. `scopes` is the run's own minimum (`AUTHZ-03`).
 */
export function coldOperatorContext(scopes: readonly string[]): OperatorContext {
  return operatorContext({
    principal: { sub: OPERATOR_SUBJECT, type: "service" },
    acting_for: { sub: OPERATOR_SUBJECT, type: "service" },
    roles: [],
    scopes: [...scopes],
    claims: "fresh",
    token: null,
  });
}

/** Operator-facing refusal; the `wx` flag on write is the race-proof one. */
export async function assertAbsent(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    return;
  }
  throw new Error(
    `refusing to run: ${path} already exists. A re-run mints NEW secrets and cannot recover the old ones; move the output directory aside deliberately first`,
  );
}

/** `wx`, mode `0600`, no trailing newline: the file's bytes are the secret. */
export async function writeExclusive(path: string, contents: string): Promise<void> {
  await writeFile(path, contents, { flag: "wx", mode: 0o600 });
}

export function capability(runtime: KernelRuntime, name: string): RegisteredCapability {
  const cap = runtime.registry.get(name);
  if (cap === undefined) {
    throw new Error(`the kernel registry has no capability named ${name}`);
  }
  return cap;
}

/**
 * The audit row the pipeline wrote for one invocation. A missing row throws: a
 * run that is not audited must not be trusted.
 */
export async function auditRef(
  db: KernelDatabase,
  action: string,
  correlationId: string,
  requestId: string,
): Promise<ColdStartAuditRef> {
  const rows = await createAuditStore({ query: (text, values) => db.query(text, values) }).list({
    correlation_id: correlationId,
    action,
  });
  const row = rows[0];
  if (row === undefined) {
    throw new Error(
      `the ${action} audit row is not in the log; the cold start is not auditable and must not be trusted`,
    );
  }
  return { envelope_id: row.id, correlation_id: correlationId, request_id: requestId };
}

/** The app's exact callbacks; a composition that lists none is refused before anything is minted. */
function redirectUrisOf(app: string, redirectUris: () => readonly string[]): readonly string[] {
  const uris = redirectUris();
  if (uris.length === 0) {
    throw new Error(`the cold start lists no redirect URI for ${app}`);
  }
  return uris;
}

/**
 * Output files are refused before a connection is used; each secret is
 * written the moment it is returned; the manifest is written last, after both
 * audit rows are read back.
 */
export async function runColdStart(deps: ColdStartDeps): Promise<ColdStartManifest> {
  const now = deps.now ?? (() => new Date());
  const input = requireComposed("coldStart", "the cold start has no app to mint for");
  const outputDir = input.outputDir();
  const appName = input.app;
  const redirectUris = redirectUrisOf(appName, input.redirectUris);
  const webClientSecretFile = `${appName}-web-client-secret`;
  const servicePrincipalSecretFile = `${appName}-client-secret`;
  const manifestFile = "cold-start.json";

  for (const name of [webClientSecretFile, servicePrincipalSecretFile, manifestFile]) {
    await assertAbsent(join(outputDir, name));
  }
  await mkdir(outputDir, { recursive: true, mode: 0o700 });

  const runtime = await createKernelRuntime({ db: deps.db, now });
  const ctx = coldOperatorContext(OPERATOR_SCOPES);

  const webMeta = {
    correlation_id: newCorrelationId(),
    request_id: newRequestId(),
    surface: "cli" as const,
  };
  const web = (await runtime.invoke(
    capability(runtime, "register_web_client"),
    { app: appName, redirect_uris: [...redirectUris] },
    ctx,
    webMeta,
  )) as { client_id: string; app: string; redirect_uris: string[]; client_secret: string };
  await writeExclusive(join(outputDir, webClientSecretFile), web.client_secret);
  const webAudit = await auditRef(
    deps.db,
    "kernel.register_web_client",
    webMeta.correlation_id,
    webMeta.request_id,
  );

  const principalMeta = {
    correlation_id: newCorrelationId(),
    request_id: newRequestId(),
    surface: "cli" as const,
  };
  const principal = (await runtime.invoke(
    capability(runtime, "create_service_principal"),
    // What the reconcile keeps (`foldedMachineScopes`), so the first principal holds it before any reconcile runs (`CAP-18d`).
    { name: appName, scopes: foldedMachineScopes(input.serviceScopes(), kernelIdentity().apps.find((app) => app.name === appName)?.spendPolicy === true) },
    ctx,
    principalMeta,
  )) as { id: string; name: string; scopes: string[]; client_secret: string };
  await writeExclusive(join(outputDir, servicePrincipalSecretFile), principal.client_secret);
  const principalAudit = await auditRef(
    deps.db,
    "kernel.create_service_principal",
    principalMeta.correlation_id,
    principalMeta.request_id,
  );

  // The principal writes the app's audit rows, which the kernel holds to its binding.
  await runtime.invoke(
    capability(runtime, "bind_service_app"),
    { service_id: principal.id, app: appName },
    ctx,
    { correlation_id: principalMeta.correlation_id, request_id: newRequestId(), surface: "cli" as const },
  );

  const manifest: ColdStartManifest = {
    app: appName,
    web_client: {
      client_id: web.client_id,
      redirect_uris: web.redirect_uris,
      secret_file: webClientSecretFile,
      audit: webAudit,
    },
    service_principal: {
      id: principal.id,
      name: principal.name,
      scopes: principal.scopes,
      secret_file: servicePrincipalSecretFile,
      audit: principalAudit,
    },
    generated_at: now().toISOString(),
  };
  await writeExclusive(join(outputDir, manifestFile), `${JSON.stringify(manifest, null, 2)}\n`);

  // eslint-disable-next-line actionspace/no-raw-console -- the manifest line is the cold start's report output, identifiers only, never a log event
  process.stdout.write(`${JSON.stringify(manifest)}\n`);
  return manifest;
}

/** The command: the manifest check, a pool, the run. The manifest line is its output, not a log event. */
export async function coldStart(): Promise<void> {
  // Before a connection opens: the manifest is this environment's own (`WF-21a`).
  assertManifestIssuer();
  const { db, close } = createPool();
  try {
    await runColdStart({ db });
  } finally {
    await close();
  }
}

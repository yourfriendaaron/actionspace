/**
 * The kernel's runtime: where the pipeline's ports become real
 * implementations over the database the composition hands it, so every
 * surface reaches a handler through the same pipeline (`CAP-01`, `AUD-10`).
 * Its secrets, build stamp, registry and host parameters are read from
 * `configureKernelComposition`, its issuer from `configureKernelIdentity` and
 * its audience and error base from `configureKernelSurfaces`.
 *
 * - The audit destination is the kernel's own log, written directly: an outbox
 *   draining back to the kernel would recurse. The pipeline's rows and
 *   `create_audit_entry` share one validating door (`appendAuditEntry`, `AUD-13`).
 * - The freeze is never cached here; the pipeline's cache owns staleness (`AUTHZ-08`).
 * - One JWT verifier, on the key set `/jwks.json` publishes, read in process
 *   from the signing-key store rather than fetched over the network (`SEC-02`).
 * - The registry-digest readiness check runs at construction (`AUD-06` 6c).
 * - No timer or held connection: `tick` is a function a scheduler calls (`ARCH-21`).
 *
 * SECURITY: secrets are read only through the composition's accessors and
 * never logged or put in an error (`SEC-05`).
 */

import {
  clientMetadataEnabled,
  clientMetadataFetchEnvelope,
  createClientMetadataResolver,
} from "./protocol/client-metadata.js";
import type { ClientMetadataAccess, ClientMetadataAuditSink } from "./protocol/client-metadata.js";
import { AccountDirectoryUnavailable, createAccountGate } from "./identity/account-standing.js";
import type { AccountDirectory } from "./identity/account-standing.js";
import {
  assertRegistryDigestMatches,
  canonicalize,
  createInvoker,
  isDelegated,
  Registry,
  runSteps,
  sha256Hex,
} from "@yourfriendaaron/capability";
import type {
  AuditEmitter,
  AuditEnvelope,
  AuditOutbox,
  AuthzContext,
  CapabilityRuntimePorts,
  FreezeStore,
  Invoke,
  Logger,
  MessageProvider,
  UnitOfWork,
} from "@yourfriendaaron/capability";
import { createKernelVerifier } from "@yourfriendaaron/capability/jwt";
import type { RestDeps } from "@yourfriendaaron/capability/rest";
import type { Queryable } from "@yourfriendaaron/runtime-pg";
import { automaticGrantApplies } from "@yourfriendaaron/capability/automatic-grant";
import type { AutomaticGrant } from "@yourfriendaaron/capability/automatic-grant";
import {
  assertRateLimitGrammar,
  createPgBudgetLedger,
  createPgIdempotencyStore,
  createPgNotificationDrainStore,
  createPgRateLimiter,
  notificationsTables,
  pruneNotifications,
  pruneRateLimitAdmits,
} from "@yourfriendaaron/runtime-pg";
import { declareKernelCapabilities } from "./capabilities/declare.js";
import { MANDATE_CAPABILITY_NAMES } from "./capabilities/mandates/mandates.js";
import { recoverAgentModelSpend } from "./domain/agent-ledger.js";
import { kernelComposition } from "./composition.js";
import type { KernelCapabilityStores, KernelComposition, SignedInSink, SignedInSinkDeps } from "./composition.js";
import type { AccessNotificationSettings } from "./domain/access-notifications.js";
import { applyAutomaticGrants, createAccessStore, createAutomaticGrantStore, redeemInvites } from "./domain/authorization.js";
import { personName } from "./domain/people-directory.js";
import { createAuditStore } from "./db/audit/store.js";
import { createClientAuthLimiter } from "./db/identity/client-auth-limiter.js";
import { createDisplayStore } from "./db/identity/displays.js";
import { createGrantStore } from "./db/identity/grants.js";
import { createSigningKeyService, createSigningKeyStore } from "./db/identity/keys.js";
import type { RotationReport, SigningKeyService } from "./db/identity/keys.js";
import {
  createAuthorizationCodeStore,
  createClientStore,
  createConsentStore,
  createRefreshTokenStore,
  createServicePrincipalStore,
} from "./db/identity/protocol.js";
import { createTokenRetention } from "./db/identity/token-retention.js";
import { createKernelAddressLookup } from "./db/identity/addresses.js";
import { createKernelUserStore, fillMissingDisplayName, insertKernelUserIfAbsent } from "./db/identity/users.js";
import { createIdentityAssertionStore } from "./db/identity/identity-assertions.js";
import { ALIAS_LOOKUP_DEADLINE_MS, createIssuerKeys, identityAssertionAliases } from "./protocol/identity-assertion.js";
import type { IdentityAssertionAccess } from "./protocol/token-types.js";
import { createBudgetSpendReportRetention } from "./db/runtime/budget-spend-report-retention.js";
import { createBudgetSpendRetention } from "./db/runtime/budget-spend-retention.js";
import { createFreezeStore } from "./db/runtime/freeze.js";
import { createIdempotencyRetention } from "./db/runtime/idempotency-retention.js";
import { createKernelHandles } from "./db/runtime/units.js";
import { createAgentStore } from "./db/agents/store.js";
import { createCloudAgentDirectory, firstKernelAdmin } from "./domain/cloud-agents.js";
import { inTransaction } from "./db-client.js";
import type { KernelDatabase } from "./db-client.js";
import {
  appendAuditEntry,
  automaticGrantEnvelope,
  consentRenewalEnvelope,
  consentSubmissionEnvelope,
  fitOwnRow,
  inviteRedemptionEnvelope,
  sessionEndEnvelope,
  signInRefusalEnvelope,
  withBoundedResourceId,
} from "./domain/audit.js";
import { INBOX_NAMES, createInboxStore, runInboxDrain } from "./domain/inbox.js";
import type { InboxTransaction } from "./domain/inbox.js";
import { kernelNotificationStep, kernelTickReport } from "./domain/kernel-notifications.js";
import { createOnConfirmDelivery } from "./domain/inbox-delivery.js";
import { createInboxConfirmation } from "./protocol/inbox-confirmation.js";
import { MANDATE_TIMING, createMandateStore, runMandateTick } from "./domain/mandates.js";
import type { MandateTransaction } from "./domain/mandates.js";
import { stepUpRefusal } from "./domain/confirmations.js";
import { createMandateSignSurface, MANDATE_FLOW_FIELD } from "./surfaces/mandate-sign.js";
import { createMandateSigning } from "./protocol/mandate-signing.js";
import type { MandateSignSurface } from "./surfaces/mandate-sign.js";
import { newRunId, prefixedId } from "./id/ulid.js";
import { newCorrelationId, newRequestId } from "./ids.js";
import { kernelIdentity } from "./identity/policy.js";
import type { SignInRefusal } from "./identity/provider.js";
import { createKernelLogger } from "./log-events.js";
import { createClientSecretMac } from "./protocol/client-secret-mac.js";
import { createClientSecretChecker } from "./protocol/client-secret.js";
import { unservedAdminPages } from "./surfaces/admin-shell.js";
import { kernelSurfaces } from "./surfaces/config.js";
import { createInboxAuthenticate, createInboxSurface } from "./surfaces/inbox.js";
import type { InboxSurface } from "./surfaces/inbox.js";
import { defaultEstablishSession } from "./surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps, ProviderConfig } from "./surfaces/protocol-surface.js";

/** The tables `@yourfriendaaron/runtime-pg` runs against: one app, one schema (`ARCH-02`). */
const KERNEL_RUNTIME_TABLES = {
  rate_limit_admit: "kernel.rate_limit_admit",
  budget_spend: "kernel.budget_spend",
  idempotency_key: "kernel.idempotency_key",
} as const;

export interface KernelRuntimeDeps {
  /** The app's database; `src/` imports no driver. */
  db: KernelDatabase;
  now?: () => Date;
  mintId?: () => string;
  /** The sign-in leg's coordinates (`IDN-10`); only the serving process supplies them. */
  provider?: ProviderConfig;
  /** Absent, the runtime builds the catalogued logger stamped with the validated build. */
  logger?: Logger;
  /**
   * Where a row with no unit to ride (a denial, an error after rollback) is
   * written. Absent, each is its own transaction on `db`. A runner whose `db`
   * is one enclosing transaction (`enclosedIn`) supplies this to write those
   * rows after the enclosing transaction ends, so a rolled-back run still
   * keeps them (`AUD-03`): `write` appends the row in its own transaction on
   * the database it is handed.
   */
  unitlessAudit?: (write: (target: KernelDatabase) => Promise<void>) => Promise<void>;
  /**
   * `message_provider`: the service integration the tick's
   * `drain_kernel_notifications` step sends through (`NTF-08`). Absent, the
   * composition's `messageProvider`; with neither, the step is skipped and logged.
   */
  message_provider?: MessageProvider;
}

export interface KernelRuntime {
  registry: Registry;
  ports: CapabilityRuntimePorts;
  invoke: Invoke;
  verifyToken(token: string): Promise<AuthzContext>;
  /** The signing-key service; the first-run `generateAndActivate` belongs to the host. */
  signingKeys: SigningKeyService;
  /** The REST adapter's dependencies minus `authenticate`, which `src/surfaces/server.ts` adds. */
  rest: Omit<RestDeps, "authenticate">;
  protocol: ProtocolSurfaceDeps;
  /** The inbox pages and the step-up's completion (as-fsy.6); `src/surfaces/server.ts` mounts them. Absent when the registry holds no `list_inbox_items`. */
  inbox?: InboxSurface;
  /** The mandate signing page and its step-up's completion (as-8wp.3); `src/surfaces/server.ts` mounts it. Absent when the registry holds no `draft_mandate`. */
  mandates?: MandateSignSurface;
  /**
   * The scheduled work (`ARCH-21`): signing-key rotation and retention, and the
   * idempotency (`API-13`), rate-limit admit (`CAP-17`), spend-ledger and spend-record (`CAP-18`, `DATA-20`)
   * and authorization-code and refresh-token retention deletes, the agent ledger's recovery (`ARCH-22`) the inbox drain (as-fsy.6), the mandate step (as-8wp.3) and the kernel's own notification drain (`drain_kernel_notifications`, `NTF-08`), whose outcome rides on the report. One `runSteps` job; every step runs even if an earlier
   * one failed, then the run rejects with `JobStepsFailed`.
   */
  tick(now?: Date): Promise<RotationReport>;
}

export interface SignInRefusalSinkDeps {
  db: KernelDatabase;
  /** The deployment unit the row came from (`AUD-06`): `kernel`. */
  app: string;
  build_stamp: string;
  now: () => Date;
}

/**
 * The sink the sign-in gate's refusals land through (`AUD-03`). Exported so a test can drive it end to end. Each refusal is its own
 * row in its own transaction (`AUD-13`): a burst of denials must stay visible.
 */
export function createSignInRefusalSink(
  deps: SignInRefusalSinkDeps,
): (refusal: SignInRefusal, correlationId?: string) => Promise<void> {
  return async (refusal: SignInRefusal, correlationId?: string): Promise<void> => {
    // Share the callback's correlation id when it has one (`ERR-02`).
    const cor = correlationId ?? newCorrelationId();
    const envelope = await withBoundedResourceId(
      await signInRefusalEnvelope({
        id: prefixedId("aud"),
        ts: deps.now().toISOString(),
        app: deps.app,
        build_stamp: deps.build_stamp,
        requestId: newRequestId(),
        correlationId: cor,
        refusal,
      }),
    );
    await inTransaction(deps.db, (tx) =>
      appendAuditEntry(createAuditStore(tx), envelope),
    );
  };
}

export interface SessionEndSinkDeps {
  db: KernelDatabase;
  /** The deployment unit the row came from (`AUD-06`): `kernel`. */
  app: string;
  build_stamp: string;
  now: () => Date;
}

/**
 * The sink a sign-out's session end lands through (`AUD-03`): one
 * `kernel.end_session` row, in its own transaction, for the subject the
 * verified session cookie or revoked family named; `kernel.renew_session`
 * when a scope renewal ended the family.
 */
export function createSessionEndSink(
  deps: SessionEndSinkDeps,
): (subject: string, correlationId?: string, kind?: "signed_out" | "renewed") => Promise<void> {
  return async (subject, correlationId, kind = "signed_out"): Promise<void> => {
    const envelope = sessionEndEnvelope({
      kind,
      id: prefixedId("aud"),
      ts: deps.now().toISOString(),
      app: deps.app,
      build_stamp: deps.build_stamp,
      requestId: newRequestId(),
      correlationId: correlationId ?? newCorrelationId(),
      subject,
    });
    await inTransaction(deps.db, (tx) => appendAuditEntry(createAuditStore(tx), envelope));
  };
}

/** The composition's access notification switches; each absent is off. */
function accessNotificationSettings(composition: Pick<KernelComposition, "welcomeNotifications" | "roleChangeAlerts">): AccessNotificationSettings {
  return {
    ...(composition.welcomeNotifications === true ? { welcome: true } : {}),
    ...(composition.roleChangeAlerts === undefined ? {} : { alerts: composition.roleChangeAlerts }),
  };
}

/** The ops address the alert goes to, when the composition names one. */
function opsAlertAddress(composition: Pick<KernelComposition, "roleChangeAlerts">): string | undefined {
  const alerts = composition.roleChangeAlerts;
  return typeof alerts === "object" ? alerts.address : undefined;
}

/**
 * The sign-in hook Authorization's invites are owed, wired whenever the
 * composition passes no `onSignedIn`: each invite held for the person's
 * address is redeemed, then each automatic grant declared for its domain
 * applied (`AUTHZ-14`), in one transaction with a `kernel.redeem_invite` row
 * per invite and a `kernel.automatic_grant` row per role granted (`AUD-03`).
 * A throw fails the sign-in closed.
 */
export function createInviteRedemptionSink(deps: SignedInSinkDeps): SignedInSink {
  return async (user, correlationId) => {
    const at = deps.now();
    const correlation = correlationId ?? newCorrelationId();
    await inTransaction(deps.db, async (tx) => {
      await redeemHeldInvites(tx, deps, user, at, correlation);
      await grantAutomaticRoles(tx, deps, user, at, correlation, kernelIdentity().automaticGrants);
    });
  };
}

/** Each invite held for the person's address redeemed in the caller's transaction, one `kernel.redeem_invite` row per invite. */
async function redeemHeldInvites(
  tx: Queryable,
  deps: Pick<SignedInSinkDeps, "app" | "build_stamp">,
  user: { subject: string; email: string },
  at: Date,
  correlation: string,
  surface: "ui" | "rest" = "ui",
): Promise<void> {
  const redeemed = await redeemInvites(
    { access: createAccessStore(tx), grants: createGrantStore(tx) },
    { subject: user.subject, email: user.email, now: at },
  );
  for (const invite of redeemed) {
    await appendAuditEntry(
      createAuditStore(tx),
      inviteRedemptionEnvelope({
        surface,
        id: prefixedId("aud"),
        ts: at.toISOString(),
        app: deps.app,
        build_stamp: deps.build_stamp,
        requestId: newRequestId(),
        correlationId: correlation,
        subject: user.subject,
        grantId: invite.grantId,
        roleName: invite.roleName,
        invitedBy: invite.invitedBy,
        granted: invite.granted,
      }),
    );
  }
}

/** The automatic grants in the caller's transaction, one `kernel.automatic_grant` row per role granted. */
async function grantAutomaticRoles(
  tx: Queryable,
  deps: Pick<SignedInSinkDeps, "app" | "build_stamp">,
  user: { subject: string; email: string },
  at: Date,
  correlation: string,
  declarations: readonly AutomaticGrant[],
  surface: "ui" | "rest" = "ui",
): Promise<void> {
  if (declarations.length === 0) return;
  const applied = await applyAutomaticGrants(
    { access: createAccessStore(tx), grants: createGrantStore(tx), automatic: createAutomaticGrantStore(tx) },
    { subject: user.subject, email: user.email, now: at, declarations },
  );
  for (const grant of applied) {
    if (grant.outcome !== "granted" || grant.grantId === undefined) continue;
    await appendAuditEntry(
      createAuditStore(tx),
      automaticGrantEnvelope({
        surface,
        id: prefixedId("aud"),
        ts: at.toISOString(),
        app: deps.app,
        build_stamp: deps.build_stamp,
        requestId: newRequestId(),
        correlationId: correlation,
        subject: user.subject,
        grantId: grant.grantId,
        roleName: grant.declaration.role,
        decidedIn: grant.declaration.decided_in,
        reason: grant.declaration.reason,
      }),
    );
  }
}

/**
 * The automatic grants alone (`AUTHZ-14`), in their own transaction: what the
 * runtime runs after a composition's own `onSignedIn`, so an adopter's sign-in
 * hook never turns the declarations off. Applying them twice costs nothing:
 * each is spent once per person.
 */
export function createAutomaticGrantSink(deps: SignedInSinkDeps): SignedInSink {
  return async (user, correlationId) => {
    const declarations = kernelIdentity().automaticGrants;
    if (!declarations.some((declaration) => automaticGrantApplies(declaration, user.email))) return;
    const at = deps.now();
    const correlation = correlationId ?? newCorrelationId();
    await inTransaction(deps.db, (tx) => grantAutomaticRoles(tx, deps, user, at, correlation, declarations));
  };
}

/**
 * The identity-assertion grant's first sign-in (`IdentityAssertionAccess.firstSignIn`):
 * the person's kernel user inserted, never updated, each invite held for the
 * address it signs in with redeemed (`AUTHZ-14`) with a `kernel.redeem_invite`
 * row per invite, and their automatic grants applied with a
 * `kernel.automatic_grant` row per role, in one transaction. A composition
 * with its own `onSignedIn` owns invites (`redeemInvites: false`), and that
 * hook waits for a provider sign-in. A row a concurrent sign-in wrote first
 * is returned as it stands.
 */
export function createAssertionFirstSignIn(
  deps: SignedInSinkDeps,
  options: { redeemInvites: boolean } = { redeemInvites: true },
): NonNullable<IdentityAssertionAccess["firstSignIn"]> {
  return async ({ idpSub, email, now: at, correlationId }) =>
    inTransaction(deps.db, async (tx) => {
      const { row, created } = await insertKernelUserIfAbsent(tx, {
        idpSub,
        email,
        newSubject: prefixedId("usr", at.getTime()),
        seenAt: at,
      });
      if (created) {
        const correlation = correlationId ?? newCorrelationId();
        if (options.redeemInvites) await redeemHeldInvites(tx, deps, row, at, correlation, "rest");
        await grantAutomaticRoles(tx, deps, row, at, correlation, kernelIdentity().automaticGrants, "rest");
      }
      return row;
    });
}

/**
 * The identity-assertion grant's name lookup (`IdentityAssertionAccess.nameUnnamed`):
 * the name the provider's directory holds for the person, stored only while
 * they have none (`fillMissingDisplayName`). A directory that does not answer
 * within `ALIAS_LOOKUP_DEADLINE_MS`, the grant's own directory deadline, is logged
 * (`directory_name_unavailable`) and the exchange goes on unnamed. The name is
 * kept as `personName` keeps any person's name.
 */
export function createAssertionNameFill(
  deps: { db: SignedInSinkDeps["db"]; logger: Logger },
  directory: AccountDirectory,
): NonNullable<IdentityAssertionAccess["nameUnnamed"]> {
  return async (person) => {
    if (directory.displayNameOf === undefined) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let name: string | undefined;
    try {
      name = await Promise.race([
        directory.displayNameOf(person.idpSub, { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new AccountDirectoryUnavailable("display name lookup deadline passed"));
          }, ALIAS_LOOKUP_DEADLINE_MS);
        }),
      ]);
    } catch (error) {
      deps.logger.internal("directory_name_unavailable", {
        provider: directory.provider,
        reason: error instanceof Error ? error.name : "unknown",
      });
      return;
    } finally {
      clearTimeout(timer);
    }
    const kept = personName(name);
    if (kept === undefined) return;
    await inTransaction(deps.db, (tx) => fillMissingDisplayName(tx, person.subject, kept));
  };
}

/** The composition's sign-in hook followed by the automatic grants; with none, the package's sink, which applies both. */
export function signedInSink(
  composed: ((deps: SignedInSinkDeps) => SignedInSink) | undefined,
  deps: SignedInSinkDeps,
): SignedInSink {
  if (composed === undefined) return createInviteRedemptionSink(deps);
  const own = composed(deps);
  const automatic = createAutomaticGrantSink(deps);
  return async (user, correlationId) => {
    await own(user, correlationId);
    await automatic(user, correlationId);
  };
}

/**
 * The sink a covering-approval code issue lands through (`AUD-03`): one
 * `kernel.renew_consent` row, in its own transaction, for the session's subject.
 */
export function createConsentRenewalSink(
  deps: SessionEndSinkDeps,
): (subject: string, clientId: string, correlationId?: string) => Promise<void> {
  return async (subject: string, clientId: string, correlationId?: string): Promise<void> => {
    const envelope = consentRenewalEnvelope({
      id: prefixedId("aud"),
      ts: deps.now().toISOString(),
      app: deps.app,
      build_stamp: deps.build_stamp,
      requestId: newRequestId(),
      correlationId: correlationId ?? newCorrelationId(),
      subject,
      clientId,
    });
    // The id names the client by its document URL, which can pass `AUD-06`'s bound.
    const fitted = await withBoundedResourceId(envelope);
    await inTransaction(deps.db, (tx) => appendAuditEntry(createAuditStore(tx), fitted));
  };
}

/**
 * The sink a consent page's approval lands through (`AUD-03`): one
 * `kernel.submit_consent` row, in its own transaction, for the session's subject.
 */
export function createConsentSubmissionSink(
  deps: SessionEndSinkDeps,
): (subject: string, clientId: string, grantedScopeCount: number, correlationId?: string) => Promise<void> {
  return async (
    subject: string,
    clientId: string,
    grantedScopeCount: number,
    correlationId?: string,
  ): Promise<void> => {
    const envelope = consentSubmissionEnvelope({
      id: prefixedId("aud"),
      ts: deps.now().toISOString(),
      app: deps.app,
      build_stamp: deps.build_stamp,
      requestId: newRequestId(),
      correlationId: correlationId ?? newCorrelationId(),
      subject,
      clientId,
      grantedScopeCount,
    });
    // The id names the client by its document URL, which can pass `AUD-06`'s bound.
    const fitted = await withBoundedResourceId(envelope);
    await inTransaction(deps.db, (tx) => appendAuditEntry(createAuditStore(tx), fitted));
  };
}

/** Each metadata-document fetch's audit row (`kernel.fetch_client_metadata`), in its own transaction. */
export function createClientMetadataFetchSink(deps: SessionEndSinkDeps): ClientMetadataAuditSink {
  return async (outcome, correlationId) => {
    const envelope = clientMetadataFetchEnvelope({
      id: prefixedId("aud"),
      ts: deps.now().toISOString(),
      app: deps.app,
      build_stamp: deps.build_stamp,
      requestId: newRequestId(),
      correlationId: correlationId ?? newCorrelationId(),
      outcome,
    });
    await inTransaction(deps.db, (tx) => appendAuditEntry(createAuditStore(tx), envelope));
  };
}

export async function createKernelRuntime(deps: KernelRuntimeDeps): Promise<KernelRuntime> {
  const now = deps.now ?? (() => new Date());
  const db = deps.db;
  const client = { query: (text: string, values?: readonly unknown[]) => db.query(text, values) };

  const composition = kernelComposition();
  const grantStore = createGrantStore(client);
  const freeze: FreezeStore = createFreezeStore(client);
  const signingKeys: SigningKeyService = createSigningKeyService(
    createSigningKeyStore(client),
    composition.signingKeyEncryptionKey(),
    {
      now,
      ...(deps.mintId === undefined ? {} : { mintId: deps.mintId }),
    },
  );

  // Read at boot: the runtime refuses to start without the current key.
  const clientSecretMac = createClientSecretMac(
    composition.clientSecretMacKeys(),
    kernelIdentity().clientSecretMacLabels,
  );

  const idempotencyRetention = createIdempotencyRetention(client);

  const budgetSpendRetention = createBudgetSpendRetention(client);

  // The spend record mirrors each app's ledger, so it shares its 12-month window.
  const budgetSpendReportRetention = createBudgetSpendReportRetention(client);

  // Codes, refresh tokens and family revocations, a family at a time (`JWT-16`).
  const tokenRetention = createTokenRetention(client);

  // Once per registry: a registry refuses a duplicate name, so a second
  // construction reuses the first declarations.
  // The agent registry the inbox reads: a confirmer is never a cloud agent, and a
  // lapsed act's handoff falls back to the agent's sponsor (as-fsy.3, as-fsy.6).
  const cloudAgents =
    composition.cloudAgents?.() ?? createCloudAgentDirectory(createAgentStore(client), { kernelAdmin: () => firstKernelAdmin(client) });
  const { registry, declare } = composition.capabilities ?? packageCapabilities();
  if (registry.all().length === 0) {
    // Handlers write through the invocation's unit, never this pool (`AUD-10`).
    declare(
      {
        freeze,
        clientSecretMac,
        cloudAgents,
        ...(composition.mandateReviewDays === undefined ? {} : { mandateReviewDays: composition.mandateReviewDays }),
        // Bound at call time: the logger is stamped with the build, whose registry half these declarations decide.
        logger: { internal: (event, fields) => logger.internal(event, fields) },
        // Read when a handler writes its own row, after boot has checked the stamp against the registry.
        buildStamp: () => composition.buildStamp(),
        // Read when an invite is made, so the surfaces' configuration at that time decides.
        inviteEmailDomain: () => kernelSurfaces().inviteEmailDomain?.(),
        // Read when a search runs, so the surfaces' configuration at that time decides.
        peopleDirectory: () => kernelSurfaces().peopleDirectory,
        // Bound to each invocation's unit, so a rotation and its audit row commit together (`AUD-10`).
        // Declared once per registry, so the system clock stamps a rotation, as it stamps every other admin change.
        signingKeys: (unit) => createSigningKeyService(createSigningKeyStore(unit), composition.signingKeyEncryptionKey()),
        // The adopter's two opt-in switches, read at each access change; both unset stages nothing.
        accessNotifications: () => accessNotificationSettings(composition),
        ...(composition.secretStore === undefined ? {} : { secretStore: composition.secretStore() }),
      },
      registry,
    );
  }

  // Validate every descriptor's rate-limit grammar at boot, not at first call.
  assertRateLimitGrammar(registry.all());

  // `AUD-06` 6c: the stamp's registry half must match the served registry's
  // canonical digest.
  const build_stamp = composition.buildStamp();
  assertRegistryDigestMatches({
    build_stamp,
    registry_digest: await sha256Hex(canonicalize(registry.serialize())),
  });

  // One door for every row the kernel's own pipeline emits (`AUD-13`).
  const append = async (handle: unknown, envelope: AuditEnvelope): Promise<void> => {
    await appendAuditEntry(createAuditStore(handle as Queryable), await fitOwnRow(envelope));
  };

  const unitless = async (envelope: AuditEnvelope): Promise<void> => {
    const write = (target: KernelDatabase) => inTransaction(target, (tx) => append(tx, envelope));
    await (deps.unitlessAudit === undefined ? write(db) : deps.unitlessAudit(write));
  };

  const outbox: AuditOutbox = {
    async stage(args: { envelope: AuditEnvelope; unit?: UnitOfWork }): Promise<void> {
      // Inside the unit, so the row commits with the business write (`AUD-10`).
      if (args.unit !== undefined) {
        await append(args.unit.handle, args.envelope);
        return;
      }
      // No unit (a denial, an error after rollback, a read): its own transaction.
      await unitless(args.envelope);
    },
  };

  const audit: AuditEmitter = {
    // `AUD-10`'s synchronous fallback; the pipeline prefers `outbox`.
    emit: (envelope: AuditEnvelope) => unitless(envelope),
  };

  // A throwing writer cannot fail a step or a pipeline path (`OBS-07`).
  const logger = deps.logger ?? (composition.logger ?? defaultLogger)(build_stamp);
  const ports: CapabilityRuntimePorts = {
    app: "kernel",
    build_stamp,
    freeze,
    limiter: createPgRateLimiter({
      client: async () => client,
      // The advisory lock is transaction-scoped, so each take owns a connection.
      connect: async () => {
        const connection = await db.connect();
        return {
          query: (text, values) => connection.client.query(text, values),
          release: () => connection.release(),
        };
      },
      handleOf,
      tables: KERNEL_RUNTIME_TABLES,
      now,
    }),
    budget: createPgBudgetLedger({ client: async () => client, handleOf, tables: KERNEL_RUNTIME_TABLES, now }),
    // Wired so a capability declaring `idempotency: "key"` is served (`CAP-23`).
    idempotency: createPgIdempotencyStore({
      client: async () => client,
      handleOf,
      tables: KERNEL_RUNTIME_TABLES,
      now,
    }),
    audit,
    outbox,
    handles: createKernelHandles(db),
    logger,
    now,
    newId: () => prefixedId("aud"),
  };

  // `{ registry }`: an unwired port refuses boot rather than first invocation.
  const invoke = createInvoker(ports, { registry: registry });

  const issuer = kernelIdentity().issuer();
  const verifier = createKernelVerifier({
    issuer,
    audience: kernelSurfaces().audience(),
    // The document `/jwks.json` serves, read from the store: it trusts the key set it advertises.
    keySet: () => signingKeys.jwks(now()),
    logger,
  });

  const verifyToken = (token: string): Promise<AuthzContext> =>
    // `fresh`: verified on this request (`IDN-09`).
    verifier.verify(token, "fresh");

  const rest: Omit<RestDeps, "authenticate"> = {
    registry: registry,
    invoke,
    // `API-20`: the stamp `AUD-06c` reads, and the registry's own level (`CAP-14`).
    build: { stamp: build_stamp },
    typeBaseUri: kernelSurfaces().errorTypeBaseUri(),
    newCorrelationId,
    newRequestId,
    trustedProxyHops: composition.trustedProxyHops,
    logger,
  };

  const users = createKernelUserStore(client);
  const onSignInRefused = createSignInRefusalSink({ db, app: "kernel", build_stamp, now });
  const signedInDeps = { db, app: "kernel", build_stamp, now, logger };
  const onSignedIn = signedInSink(composition.onSignedIn, signedInDeps);
  const onSessionEnded = createSessionEndSink({ db, app: "kernel", build_stamp, now });
  const onConsentRenewed = createConsentRenewalSink({ db, app: "kernel", build_stamp, now });
  const onConsentSubmitted = createConsentSubmissionSink({ db, app: "kernel", build_stamp, now });
  // `MCP-21`: clients by metadata document only from the composition's allowlisted origins.
  const clientMetadataConfig = composition.clientMetadata;
  const clientMetadata: ClientMetadataAccess | undefined =
    clientMetadataConfig === undefined || !clientMetadataEnabled(clientMetadataConfig)
      ? undefined
      : {
          resolver: createClientMetadataResolver(clientMetadataConfig, { limiter: ports.limiter, logger, now }),
          record: createClientMetadataFetchSink({ db, app: "kernel", build_stamp, now }),
        };
  // Auto-connect (`protocol/identity-assertion.ts`): the composition's one
  // trusted issuer, its keys fetched through the metadata documents' SSRF pin.
  const identityAssertionConfig = composition.identityAssertion;
  // `IDN-10`: every mint that names a person asks the provider whether the
  // account is still enabled, when the composition names its directory.
  const accountDirectory = composition.accountDirectory?.({ logger });
  const aliases = identityAssertionConfig === undefined ? undefined : identityAssertionAliases(identityAssertionConfig, accountDirectory);
  const identityAssertion: IdentityAssertionAccess | undefined =
    identityAssertionConfig === undefined || clientMetadata === undefined
      ? undefined
      : {
          issuer: identityAssertionConfig.issuer,
          keyFor: createIssuerKeys(identityAssertionConfig, { logger, now }),
          store: createIdentityAssertionStore(client),
          ...(aliases === undefined
            ? {}
            : { aliases, firstSignIn: createAssertionFirstSignIn(signedInDeps, { redeemInvites: composition.onSignedIn === undefined }) }),
          ...(accountDirectory?.displayNameOf === undefined
            ? {}
            : { nameUnnamed: createAssertionNameFill({ db, logger }, accountDirectory) }),
        };
  // One set of stores for both flows: `/authorize` issues the code `/token`
  // redeems and the family it founds, so the two legs read and write the same
  // client, consent, grant and token rows through the same objects (`JWT-16`).
  const protocolStores = {
    clients: createClientStore(client),
    servicePrincipals: createServicePrincipalStore(client),
    consents: createConsentStore(client),
    codes: createAuthorizationCodeStore(client),
    refreshTokens: createRefreshTokenStore(client),
    displays: createDisplayStore(client),
    grants: grantStore,
  };
  const accounts =
    accountDirectory === undefined
      ? undefined
      : createAccountGate(accountDirectory, logger);
  const protocol: ProtocolSurfaceDeps = {
    signingKeys,
    authorize: {
      ...protocolStores,
      ...(clientMetadata === undefined ? {} : { clientMetadata }),
      granters: () => createAccessStore(client).granters(),
      now,
    },
    token: {
      ...protocolStores,
      users,
      ...(accounts === undefined ? {} : { accounts }),
      activeSigningKey: (at: Date) => signingKeys.activeKey(at),
      // Shared state in PostgreSQL, so the limit holds across replicas.
      clientSecrets: createClientSecretChecker(createClientAuthLimiter(db, { now }), clientSecretMac),
      // The `subject_token` is kernel-minted: same verifier (`SEC-02`).
      verifySubjectToken: async (token: string) => {
        const ctx = await verifyToken(token);
        // A cloud agent's token, or one derived from it, carries its envelope
        // into the exchange, which checks it stands and copies it (as-fsy.4).
        return {
          sub: ctx.principal.sub,
          principalType: ctx.principal.type,
          ...(isDelegated(ctx) ? { actSub: ctx.acting_for.sub } : {}),
          ...(ctx.envelope_id === undefined ? {} : { envelopeId: ctx.envelope_id }),
          ...(ctx.token.iat === undefined ? {} : { issuedAt: new Date(ctx.token.iat * 1000) }),
        };
      },
      agents: createAgentStore(client),
      mandates: createMandateStore(client),
      now,
      issuer,
      ...(clientMetadata === undefined ? {} : { clientMetadata }),
      ...(identityAssertion === undefined ? {} : { identityAssertion }),
    },
    stateSecret: composition.protocolStateSecret(),
    establishSession: defaultEstablishSession({
      users,
      onRefused: onSignInRefused,
      ...(onSignedIn === undefined ? {} : { onSignedIn }),
    }),
    onSessionEnded,
    onConsentRenewed,
    onConsentSubmitted,
    // The pipeline's limiter: shared state in PostgreSQL, so the windows hold across replicas.
    authorizeLimit: { limiter: ports.limiter, trustedProxyHops: composition.trustedProxyHops },
    ...(deps.provider === undefined ? {} : { provider: deps.provider }),
    // The device flow enrolls displays alone: served only when they are declared (`contracts/scope.md`).
    deviceFlow: registry.get("enroll_display") !== undefined,
    unservedAdminPages: unservedAdminPages(registry),
    logger,
    now,
  };

  // The inbox (as-fsy.6): one transaction per unit of work, its audit rows through the kernel's one door (`AUD-13`).
  const inboxTransaction: InboxTransaction = (work) =>
    inTransaction(db, (tx) => work({ store: createInboxStore(tx), audit: (envelope) => append(tx, envelope) }));
  const inboxDirectory = cloudAgents;
  const inboxDelivery = createOnConfirmDelivery({
    activeSigningKey: (at: Date) => signingKeys.activeKey(at),
    issuer,
    now,
    logger,
  });
  const inbox = createInboxSurface({
    protocol,
    origin: new URL(issuer).origin,
    confirmation: createInboxConfirmation({
      transaction: inboxTransaction,
      directory: inboxDirectory,
      delivery: inboxDelivery,
      verifyProviderToken: () => kernelSurfaces().identityProvider(),
      acceptedAcr: () => protocol.provider?.stepUp?.acceptedAcr,
      users,
      app: "kernel",
      build_stamp,
      logger,
      now,
    }),
    listCapability: INBOX_NAMES.list_capability,
    authenticate: createInboxAuthenticate({ protocol, audience: kernelSurfaces().audience(), verifyToken, logger }),
    registry,
    invoke,
    newCorrelationId,
    newRequestId,
    logger,
  });

  // Mandates (as-8wp.3): one transaction per unit of work, its audit rows through the kernel's one door (`AUD-13`).
  const mandateReviewDays = composition.mandateReviewDays ?? MANDATE_TIMING.review_days_default;
  const mandateTransaction: MandateTransaction = (work) =>
    inTransaction(db, (tx) =>
      work({
        mandates: createMandateStore(tx),
        agents: createAgentStore(tx),
        grants: createGrantStore(tx),
        inbox: createInboxStore(tx),
        isCloudAgent: (sub) => cloudAgents.isCloudAgent(sub),
        audit: (envelope) => append(tx, envelope),
      }),
    );
  const mandateSigning = createMandateSigning({
    transaction: mandateTransaction,
    stepUp: (idToken, expected) =>
      stepUpRefusal(
        {
          verify: kernelSurfaces().identityProvider(),
          acceptedAcr: protocol.provider?.stepUp?.acceptedAcr,
          users,
          now: now(),
        },
        idToken,
        expected,
      ),
    reviewDays: () => mandateReviewDays,
    app: "kernel",
    build_stamp,
    now,
  });
  const mandates = createMandateSignSurface({
    protocol,
    origin: new URL(issuer).origin,
    signing: mandateSigning,
    logger,
    newCorrelationId,
  });

  // The kernel's own notifications (`NTF-08`): runtime-pg's drain store on the kernel
  // schema, outside a transaction so no send holds one, and the kernel's own lookup.
  const kernelNotificationTables = notificationsTables("kernel");
  const kernelNotificationStore = createPgNotificationDrainStore({ client: async () => client, tables: kernelNotificationTables });
  const kernelAddresses = createKernelAddressLookup(client, { opsAddress: () => opsAlertAddress(composition) });
  const messageProvider = deps.message_provider ?? composition.messageProvider?.();
  const kernelOrigin = new URL(issuer).origin;

  // An optional area's pages are served only when the composition declared it
  // (`contracts/scope.md`): the inbox with its list, the signing page with the mandate draft.
  const servedInbox = registry.get(INBOX_NAMES.list_capability) === undefined ? undefined : inbox;
  const servedMandates = registry.get(MANDATE_CAPABILITY_NAMES.draft) === undefined ? undefined : mandates;

  // The step-up returns through `/authorize/callback`, the provider's one registered redirect (`JWT-16`).
  // The flow is the kernel's own signed state: one carrying a mandate is a signature, any other a confirmation.
  // With neither page served there is no step-up to finish, and a flow without its page's field is refused there.
  if (servedInbox !== undefined || servedMandates !== undefined) {
    protocol.onStepUp = (c, returned) =>
      servedMandates !== undefined && (servedInbox === undefined || typeof returned.flow[MANDATE_FLOW_FIELD] === "string")
        ? servedMandates.onStepUp(c, returned)
        : (servedInbox as InboxSurface).onStepUp(c, returned);
  }

  return {
    registry: registry,
    ports,
    invoke,
    verifyToken,
    signingKeys,
    rest,
    protocol,
    ...(servedInbox === undefined ? {} : { inbox: servedInbox }),
    ...(servedMandates === undefined ? {} : { mandates: servedMandates }),
    async tick(at: Date = now()): Promise<RotationReport> {
      // Steps are independent; a failed one does not skip the rest. `at` pins every one.
      const tickStarted = now().getTime();
      const { results } = await runSteps(
        "kernel_tick",
        [
          {
            name: "signing_key_rotation",
            run: async (report) => {
              // Called daily; rotates only when the active key is over thirty days old. One
              // transaction, so the rotation lock an administrator's rotation also takes holds to commit.
              const rotation = await inTransaction(db, (tx) =>
                createSigningKeyService(createSigningKeyStore(tx), composition.signingKeyEncryptionKey(), {
                  now,
                  ...(deps.mintId === undefined ? {} : { mintId: deps.mintId }),
                }).rotateIfDue(at),
              );
              // Identifiers only (`SEC-05`).
              logger.internal("signing_key_rotation_tick", {
                rotated: rotation.rotated,
                ...(rotation.reason === undefined ? {} : { reason: rotation.reason }),
                ...(rotation.keyId === undefined ? {} : { kid: rotation.keyId }),
                retired: rotation.retiredKeyIds.length,
              });
              report(rotation);
              return {};
            },
          },
          {
            name: "signing_key_retention",
            run: async () => {
              // 90-day window on `retired_at`; a live key is never pruned.
              const prunedKeys = await signingKeys.pruneRetired(at);
              if (prunedKeys > 0) logger.internal("signing_key_retention_tick", { deleted: prunedKeys });
              return { deleted: prunedKeys };
            },
          },
          {
            name: "idempotency_retention",
            run: async () => {
              const purged = await idempotencyRetention(at);
              if (purged > 0) logger.internal("idempotency_retention_tick", { deleted: purged });
              return { deleted: purged };
            },
          },
          {
            name: "rate_limit_admit_retention",
            run: async () => {
              // Admits past the grammar's longest window, which no tier counts: the
              // rows of a key that stopped taking, as `/authorize`'s per-caller keys do.
              const pruned = await pruneRateLimitAdmits({
                client: async () => client,
                tables: KERNEL_RUNTIME_TABLES,
                now: () => at,
              });
              if (pruned > 0) logger.internal("rate_limit_admit_retention_tick", { deleted: pruned });
              return { deleted: pruned };
            },
          },
          {
            name: "budget_spend_retention",
            run: async () => {
              const swept = await budgetSpendRetention(at);
              if (swept > 0) logger.internal("budget_spend_retention_tick", { deleted: swept });
              return { deleted: swept };
            },
          },
          {
            name: "budget_spend_report_retention",
            run: async () => {
              const recorded = await budgetSpendReportRetention(at);
              if (recorded > 0) logger.internal("budget_spend_report_retention_tick", { deleted: recorded });
              return { deleted: recorded };
            },
          },
          {
            name: "token_retention",
            run: async () => {
              // 90-day window; a family still in use keeps every row (`JWT-16`).
              // Display codes carry a one-day window of their own.
              const tokens = await tokenRetention(at);
              const deleted =
                tokens.refreshTokens +
                tokens.refreshFamilyRevocations +
                tokens.authorizationCodes +
                tokens.displayRefreshTokens +
                tokens.displayRefreshFamilyRevocations +
                tokens.displayCodes +
                tokens.identityAssertionIds;
              // Counts only (`OBS-09`); the logger drops any key naming a token or an
              // authorization, so the field names say "rows".
              if (deleted > 0) {
                logger.internal("token_retention_tick", {
                  deleted,
                  refresh_rows: tokens.refreshTokens,
                  refresh_family_revocations: tokens.refreshFamilyRevocations,
                  code_rows: tokens.authorizationCodes,
                  display_refresh_rows: tokens.displayRefreshTokens,
                  display_refresh_family_revocations: tokens.displayRefreshFamilyRevocations,
                  display_code_rows: tokens.displayCodes,
                  identity_assertion_id_rows: tokens.identityAssertionIds,
                });
              }
              return { deleted };
            },
          },
          {
            name: "agent_ledger_recovery",
            run: async () => {
              // `ARCH-22`: a round still held an hour past its deadline is released (as-fsy.5).
              const released = await recoverAgentModelSpend(db, { now: at });
              if (released > 0) logger.internal("agent_ledger_recovery_tick", { released });
              return { released };
            },
          },
          {
            name: "inbox_drain",
            run: async () => {
              // `ARCH-22`: lapses staged acts into handoffs and redelivers outcomes (`INBOX_TIMING`).
              const drained = await runInboxDrain(
                { transaction: inboxTransaction, directory: inboxDirectory, delivery: inboxDelivery, logger, app: "kernel", build_stamp },
                at,
              );
              if (drained.lapsed + drained.delivered + drained.delivery_failed > 0) {
                logger.internal("inbox_drain_finished", { ...drained });
              }
              return { ...drained };
            },
          },
          {
            name: "mandate_review",
            run: async () => {
              // `ARCH-22`: expires ended mandates, posts reviews and daily digests (`MANDATE_TIMING`, `IDN-15c`).
              const ticked = await runMandateTick(
                { transaction: mandateTransaction, logger, reviewDays: mandateReviewDays, app: "kernel", build_stamp },
                at,
              );
              if (ticked.expired + ticked.reviews_posted + ticked.reviews_overdue + ticked.digests_posted > 0) {
                logger.internal("mandate_tick_finished", { ...ticked });
              }
              return { ...ticked };
            },
          },
          kernelNotificationStep(
            {
              store: kernelNotificationStore,
              provider: messageProvider,
              addresses: kernelAddresses,
              origin: kernelOrigin,
              logger,
              // `ARCH-22e`: `at` plus the time since the tick began, so the drain's run budget still binds.
              now: () => new Date(at.getTime() + (now().getTime() - tickStarted)),
              prune: () => pruneNotifications({ client: async () => client, tables: kernelNotificationTables, now: () => at }),
              // One row per run that claimed or settled a row, through the kernel's one door (`AUD-13`).
              audit: (envelope) => inTransaction(db, (tx) => append(tx, envelope)),
              app: "kernel",
              build_stamp,
            },
            newCorrelationId,
          ),
        ],
        { logger, newRunId, now },
      );
      // `runSteps` rejected unless every step resolved, so the rotation step reported its own report.
      return kernelTickReport<RotationReport>(results);
    },
  };
}

/** The one narrowing of the opaque `UnitOfWork.handle`. */
function handleOf(unit: UnitOfWork): Queryable {
  return unit.handle as Queryable;
}

function defaultLogger(build?: string): Logger {
  return createKernelLogger(build === undefined ? {} : { build });
}

let ownRegistry: Registry | undefined;

/** The registry a composition that passes none runs on: one per process, the kernel's capabilities alone. */
function packageCapabilities(): {
  registry: Registry;
  declare: (stores: KernelCapabilityStores, registry: Registry) => void;
} {
  ownRegistry ??= new Registry();
  return { registry: ownRegistry, declare: (stores, registry) => declareKernelCapabilities(stores, registry) };
}


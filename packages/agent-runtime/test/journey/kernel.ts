/**
 * The kernel journey J1 runs against, in memory: the kernel's own domain code
 * (agent definitions, cloud agents, request records, envelopes and their
 * introspection, the inbox, confirmation and its drain, the audit envelope
 * check) over in-memory stores, its inbox page served by the protocol
 * surface, and step-up at the dev stack's stand-in identity provider.
 *
 * Stand-ins where the kernel's HTTP edge would be, each named:
 *
 * - the per-act token exchange mints an opaque token the app's verifier
 *   stand-in resolves, with the scopes the kernel's request-record branch
 *   mints (the agent's grant intersected with the requester's live grant,
 *   `protocol/token.ts` `requestRecordExchange`). A signed JWT's `iat` is
 *   checked against the wall clock, which simulated days run ahead of;
 * - the model-spend ledger is the capability package's in-memory one;
 * - an outcome reaches the app's `on_confirm` capability in process, under
 *   the kernel's service subject and the one scope it requires, as
 *   `domain/inbox-delivery.ts` mints it for the REST call.
 *
 * Two clocks: the inbox, envelopes and ledger run on the journey's simulated
 * clock; the step-up's sign-in exchange runs on the wall clock, which the
 * stand-in provider stamps `auth_time` with (`checkStepUp`).
 */
import { createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { createInvoker, createMemoryModelSpendLedger, InvalidToken, loadEnvironmentManifest, Registry } from "@yourfriendaaron/capability";
import type {
  AgentTokenPort,
  AuditEnvelope,
  AuthzContext,
  EnvelopePort,
  EnvironmentManifest,
  InboxPort,
  MemoryModelSpendLedger,
} from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "../../../capability/src/testing.js";
import { STAND_IN_ACR, startStandInIdentityProvider } from "../../../dev-stack/src/index.js";
import type { StandInIdentityProvider } from "../../../dev-stack/src/index.js";
import { memoryAgentStore } from "../../../kernel/test/agent-fixture.js";
import type { MemoryAgentStore } from "../../../kernel/test/agent-fixture.js";
import { countingLimiter, fixtureSessionCookie, fixtureSigningKey, fixtureSurfacesConfig, memoryStores } from "../../../kernel/test/client-metadata-fixture.js";
import { declareInboxCapabilities } from "../../../kernel/src/capabilities/inbox/inbox.js";
import { createAgentRequest } from "../../../kernel/src/domain/agent-requests.js";
import { registerAgentDefinition } from "../../../kernel/src/domain/agent-definitions.js";
import { validateEnvelope } from "../../../kernel/src/domain/audit.js";
import { activateCloudAgent, createCloudAgent, createCloudAgentDirectory } from "../../../kernel/src/domain/cloud-agents.js";
import { introspectEnvelope, readEnvelope, revokeEnvelope } from "../../../kernel/src/domain/envelopes.js";
import type { EnvelopeStores } from "../../../kernel/src/domain/envelopes.js";
import { INBOX_NAMES, postInboxItem, runInboxDrain } from "../../../kernel/src/domain/inbox.js";
import type { InboxDrainReport, InboxTransaction, OutcomeDelivery } from "../../../kernel/src/domain/inbox.js";
import type { GrantRow, GrantStore, RoleRow } from "../../../kernel/src/db/identity/grants.js";
import { configureKernelIdentity, resetKernelIdentity } from "../../../kernel/src/identity/policy.js";
import { KERNEL_AGENT_SPONSOR_SCOPES } from "../../../kernel/src/identity/scopes.js";
import { createOidcVerifier } from "../../../kernel/src/identity/provider.js";
import { createKernelLogger } from "../../../kernel/src/log-events.js";
import { createClientSecretMac } from "../../../kernel/src/protocol/client-secret-mac.js";
import { createInboxConfirmation } from "../../../kernel/src/protocol/inbox-confirmation.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../../../kernel/src/surfaces/config.js";
import { createInboxSurface } from "../../../kernel/src/surfaces/inbox.js";
import { createProtocolSurface, readKernelSession } from "../../../kernel/src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../../../kernel/src/surfaces/protocol-surface.js";
import { GRANT_WATCHER, GRANT_WATCHER_GRANT } from "../../../kernel-fixture/src/agents/grant-watcher.js";
import { FUNDING_APP } from "../../../kernel-fixture/src/capabilities/funding-grant/app.js";
import { FUNDING_NAMES } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_PEOPLE } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";
import { memoryInboxStore } from "./inbox-store.js";
import type { MemoryInboxStore } from "./inbox-store.js";

export const ISSUER = "https://kernel.fixture.test";
export const FUNDING_BASE = "https://funding.fixture.test";
const CLIENT_ID = "kernel-local";
const STATE_SECRET = Buffer.alloc(32, 11);
const BUILD_STAMP = "0000000.000000000000.000000000000";
const KERNEL_AGENT_SPONSOR = "kernel.agent_sponsor";

/** The stand-in provider's identity ids, mapped to kernel subjects. */
const IDENTITIES: Record<string, string> = {
  grant_manager: J1_PEOPLE.grant_manager,
  finance_officer: J1_PEOPLE.finance_officer,
};

/** The kernel's grants in memory: the funding app's roles and the kernel's sponsor role, given and taken by the journey. */
export interface JourneyGrants extends GrantStore {
  give(subject: string, role: string): void;
  take(subject: string, role: string): void;
}

function journeyGrants(): JourneyGrants {
  const roles: RoleRow[] = [
    ...FUNDING_APP.roles.map((role) => ({
      id: `role_${role.name}`,
      appId: "app_funding",
      appName: FUNDING_APP.name,
      name: role.name,
      defaultScopes: [...(role.scopes ?? FUNDING_APP.scopes)],
    })),
    {
      id: "role_kernel_agent_sponsor",
      appId: "app_kernel",
      appName: "kernel",
      name: KERNEL_AGENT_SPONSOR,
      defaultScopes: [...KERNEL_AGENT_SPONSOR_SCOPES],
    },
  ];
  const held: GrantRow[] = [];
  const role = (name: string): RoleRow => {
    const found = roles.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`no journey role ${name}`);
    return found;
  };
  const unused = () => Promise.reject(new Error("not used by the journey"));
  const people = new Set<string>(Object.values(J1_PEOPLE));
  return {
    give(subject, name) {
      const found = role(name);
      held.push({ userSubject: subject, appId: found.appId, appName: found.appName, roleId: found.id, roleName: found.name, grantedBy: "operator:seed", grantedAt: new Date(0) });
    },
    take(subject, name) {
      const index = held.findIndex((row) => row.userSubject === subject && row.roleName === name);
      if (index >= 0) held.splice(index, 1);
    },
    findAppByName: unused,
    findUserBySubject: async (subject) => (people.has(subject) ? { subject } : undefined),
    upsertApp: unused,
    listRoles: async () => roles,
    findRole: unused,
    upsertRole: unused,
    grantRole: unused,
    revokeRole: unused,
    countHoldersForUpdate: unused,
    listGrantsForSubject: async (subject) => held.filter((row) => row.userSubject === subject),
    listScopesForSubject: async (subject, app) => [
      ...new Set(held.filter((row) => row.userSubject === subject && row.appName === app).flatMap((row) => role(row.roleName).defaultScopes)),
    ],
    listRoleNamesForSubject: async (subject, app) =>
      [...new Set(held.filter((row) => row.userSubject === subject && (app === undefined || row.appName === app)).map((row) => row.roleName))].sort(),
  };
}

/** The kernel's view of one cloud agent's on-request work: who it is and what it may do. */
export interface AgentRecords {
  readonly agent_sub: string;
  readonly definition_hash: string;
  readonly request_id: string;
  readonly envelope_id: string;
}

export interface JourneyKernel {
  readonly grants: JourneyGrants;
  readonly agents: MemoryAgentStore;
  readonly inbox: MemoryInboxStore;
  readonly ledger: MemoryModelSpendLedger;
  readonly envelope: EnvelopePort;
  readonly token: AgentTokenPort;
  readonly inboxPort: InboxPort;
  /** The app's verifier stand-in: an exchanged token's context, refused once past its `exp`. */
  readonly verifier: { verify(token: string, claims: "fresh"): Promise<AuthzContext> };
  /** Every audit row the kernel holds: its own, and each the app's outbox shipped (`appendAudit`). */
  readonly audit: AuditEnvelope[];
  readonly page: ReturnType<typeof createProtocolSurface>;
  readonly provider: StandInIdentityProvider;
  /** The cloud agent the definition registers, sponsored and active, and the officer's request record. */
  readonly watcher: AgentRecords;
  /** The kernel's door for an app's audit rows: the envelope check, then the log. */
  appendAudit(row: AuditEnvelope): void;
  /** One run of the inbox drain on the kernel's `tick`. */
  drain(): Promise<InboxDrainReport>;
  /** Signs `subject` into the kernel's session, as their browser holds it. */
  sessionCookie(subject: string): string;
  close(): Promise<void>;
}

export interface JourneyKernelOptions {
  /** The simulated clock. */
  now: () => Date;
  /** Where an outcome goes: the app's `on_confirm` capability, in process. */
  delivery: OutcomeDelivery;
}

function standInManifest(): EnvironmentManifest {
  return loadEnvironmentManifest(
    {
      environment: "local",
      issuer: ISSUER,
      apps: [{ name: FUNDING_NAMES.app, base_url: FUNDING_BASE }],
      resources: [FUNDING_BASE],
      clients: [],
      hostnames: ["kernel.fixture.test", "funding.fixture.test"],
      identity_provider: { kind: "local_stand_in", relying_party: { client_id: CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` } },
      seed: {
        identities: Object.keys(IDENTITIES).map((id) => ({ id, purpose: `Journey J1 ${id.replace("_", " ")}`, grants: [] })),
        clients: [],
      },
      secrets: [],
    },
    { productionHostnames: [] },
  ) as EnvironmentManifest;
}

export async function startJourneyKernel(options: JourneyKernelOptions): Promise<JourneyKernel> {
  const { now } = options;
  const silent = createKernelLogger({ write: () => undefined });
  configureKernelIdentity({
    issuer: () => ISSUER,
    manifest: () =>
      ({
        apps: [
          { name: "kernel", base_url: ISSUER },
          { name: FUNDING_NAMES.app, base_url: FUNDING_BASE },
        ],
        resources: [ISSUER, FUNDING_BASE],
      }) as unknown as EnvironmentManifest,
    apps: [FUNDING_APP],
  });

  // --- People and their roles. The sponsor and the requester hold the kernel's sponsor role.
  const grants = journeyGrants();
  grants.give(J1_PEOPLE.finance_officer, FUNDING_NAMES.role_finance_officer);
  grants.give(J1_PEOPLE.finance_officer, KERNEL_AGENT_SPONSOR);
  grants.give(J1_PEOPLE.grant_manager, FUNDING_NAMES.role_grant_manager);
  grants.give(J1_PEOPLE.sponsor, KERNEL_AGENT_SPONSOR);
  grants.give(J1_PEOPLE.purchaser, FUNDING_NAMES.role_requester);

  // --- The grant watcher: registered at deploy, created by its sponsor, activated.
  const agents = memoryAgentStore();
  const ledger = createMemoryModelSpendLedger({ now });
  const start = now();
  const { hash } = await registerAgentDefinition(agents, {
    definition: GRANT_WATCHER,
    grant: GRANT_WATCHER_GRANT,
    capabilityMappings: [],
    callerApp: FUNDING_NAMES.app,
    registeredBy: FUNDING_NAMES.service_sub,
    now: start,
  });
  const created = await createCloudAgent(
    {
      agents,
      isUser: async (subject) => (await grants.findUserBySubject(subject)) !== undefined,
      setModelBudget: async (budget) => ledger.setBudget(budget.agent_sub, budget.currency, budget.per_day_micro),
    },
    createClientSecretMac({ current: randomBytes(32) }),
    { definitionHash: hash, name: "Grant X watcher", sponsorSub: J1_PEOPLE.sponsor, createdBy: J1_PEOPLE.sponsor, now: start },
  );
  await activateCloudAgent(agents, { id: created.agent.id, now: start });
  const envelopeStores: EnvelopeStores = { agents, principals: { findById: async (id) => agents.principals.get(id) }, grants };

  // --- The kernel's audit log and the inbox, one transaction per unit of work.
  const audit: AuditEnvelope[] = [];
  const appendAudit = (row: AuditEnvelope): void => {
    validateEnvelope(row);
    audit.push(row);
  };
  const inbox = memoryInboxStore({
    grants,
    bindings: new Map([[FUNDING_NAMES.service_sub, FUNDING_NAMES.app]]),
  });
  const transaction: InboxTransaction = (work) => work({ store: inbox, audit: async (row) => appendAudit(row) });
  const directory = createCloudAgentDirectory(agents);

  // --- The ports an app's agent authority reaches.
  const envelope: EnvelopePort = {
    introspect: ({ envelope_id }) => introspectEnvelope(envelopeStores, { envelopeId: envelope_id, callerApp: FUNDING_NAMES.app, now: now() }),
    revoke: async ({ envelope_id, reason }) => {
      await revokeEnvelope(envelopeStores, { envelopeId: envelope_id, reason, caller: { app: FUNDING_NAMES.app }, now: now() });
    },
  };
  const issued = new Map<string, { agent: string; requester: string; envelope_id: string; scopes: string[]; exp: number }>();
  const token: AgentTokenPort = {
    async exchange({ request_id, envelope_id, agent_sub, audience }) {
      const state = await readEnvelope(envelopeStores, envelope_id, now());
      if (state === undefined || !state.active || state.request?.id !== request_id || state.agent.id !== agent_sub || audience !== FUNDING_NAMES.app) {
        throw new Error("invalid_grant: the request record does not stand for this agent and app.");
      }
      // The request-record branch's scopes: the agent's grant intersected with the requester's live grant.
      const live = new Set(await grants.listScopesForSubject(state.accountableSub, FUNDING_NAMES.app));
      const scopes = GRANT_WATCHER_GRANT.filter((scope) => live.has(scope));
      const access_token = `tok_${randomUUID()}`;
      const exp = Math.floor(now().getTime() / 1000) + 300;
      issued.set(access_token, { agent: agent_sub, requester: state.accountableSub, envelope_id, scopes, exp });
      return { access_token, exp };
    },
  };
  const verifier = {
    async verify(presented: string, claims: "fresh"): Promise<AuthzContext> {
      const held = issued.get(presented);
      if (held === undefined || held.exp * 1000 <= now().getTime()) throw new InvalidToken(undefined, "claims_invalid");
      return buildAuthzContext({
        principal: { sub: held.agent, type: "agent" },
        acting_for: { sub: held.requester, type: "user" },
        roles: [],
        scopes: held.scopes,
        claims,
        envelope_id: held.envelope_id,
        token: { jti: presented, iss: ISSUER, aud: FUNDING_BASE, exp: held.exp },
      });
    },
  };
  const inboxPort: InboxPort = {
    post: (item) => postInboxItem(inbox, directory, { serviceId: FUNDING_NAMES.service_sub, item, now: now() }),
  };

  // --- The officer asks the agent to watch grant X until it closes: the request record and its envelope.
  const closesAt = new Date(start.getTime() + 30 * 24 * 3600 * 1000);
  const founded = await createAgentRequest(
    { agents, grants },
    {
      agentId: created.agent.id,
      requesterSub: J1_PEOPLE.finance_officer,
      capabilities: GRANT_WATCHER.offered_capabilities,
      readSet: GRANT_WATCHER.read_set,
      endsAt: closesAt,
      now: start,
    },
  );

  // --- The inbox page, with step-up at the stand-in provider.
  const provider = await startStandInIdentityProvider({ manifest: standInManifest(), port: 0 });
  // The stand-in's published keys, read from its JWKS endpoint on each verification.
  const providerKeys = async (header: { kid?: string }) => {
    const { keys } = (await (await fetch(provider.endpoints.jwks)).json()) as { keys: (import("node:crypto").webcrypto.JsonWebKey & { kid?: string })[] };
    const key = keys.find((candidate) => candidate.kid === header.kid);
    if (key === undefined) throw new Error("the stand-in provider publishes no key with that kid");
    return createPublicKey({ key, format: "jwk" });
  };
  const verifyIdToken = createOidcVerifier({
    issuers: [provider.issuer],
    audience: () => CLIENT_ID,
    keys: providerKeys,
    algorithms: ["RS256"],
    subject: (payload) => payload.sub,
    gate: () => undefined,
    email: (payload) => `${String(payload.sub)}@stand-in.test`,
  });
  configureKernelSurfaces({ ...fixtureSurfacesConfig(ISSUER), identityProvider: () => verifyIdToken });
  const stores = memoryStores({
    clients: [],
    principals: [],
    scopes: () => [],
    users: Object.values(IDENTITIES).map((subject) => ({ subject, email: `${subject}@fixture.test` })),
  });
  const users = {
    ...stores.users,
    findByExternalSubject: async (idpSub: string) => {
      const subject = IDENTITIES[idpSub];
      return subject === undefined
        ? undefined
        : { subject, idpSub, email: `${idpSub}@stand-in.test`, displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0) };
    },
  };
  const signing = await fixtureSigningKey();
  const stepUp = { acrValues: [STAND_IN_ACR.phishing_resistant], acceptedAcr: [STAND_IN_ACR.phishing_resistant] };
  const protocol: ProtocolSurfaceDeps = {
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: stores,
    token: { ...stores, users, activeSigningKey: async () => signing.material, clientSecrets: { check: async () => false } as never, issuer: ISSUER },
    stateSecret: STATE_SECRET,
    provider: {
      authorizeEndpoint: provider.endpoints.authorization,
      tokenEndpoint: provider.endpoints.token,
      clientId: CLIENT_ID,
      clientSecret: "not-read-by-the-stand-in",
      redirectUri: `${ISSUER}/authorize/callback`,
      stepUp,
    },
    establishSession: async () => {
      throw new Error("a step-up starts no session");
    },
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    // The sign-in exchange runs on the wall clock the stand-in stamps `auth_time` with.
    now: () => new Date(),
  };
  const registry = new Registry();
  declareInboxCapabilities({ directory, store: () => inbox, now }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({ domain, read_only, handle: {}, commit: async () => undefined, rollback: async () => undefined }),
    },
  });
  const person = (subject: string): AuthzContext =>
    buildAuthzContext({
      principal: { sub: subject, type: "user" },
      acting_for: { sub: subject, type: "user" },
      roles: [],
      scopes: [INBOX_NAMES.scope_read],
      claims: "fresh",
      token: { jti: `tok_page_${subject}`, iss: ISSUER, aud: ISSUER, exp: 4102444800 },
    });
  let pageRequests = 0;
  const surface = createInboxSurface({
    protocol,
    origin: ISSUER,
    confirmation: createInboxConfirmation({
      transaction,
      directory,
      delivery: options.delivery,
      verifyProviderToken: () => verifyIdToken,
      acceptedAcr: () => stepUp.acceptedAcr,
      users,
      app: "kernel",
      build_stamp: BUILD_STAMP,
      logger: silent,
      now,
    }),
    listCapability: INBOX_NAMES.list_capability,
    authenticate: async (c, correlationId) => person((await readKernelSession(protocol, c, silent, correlationId))?.subject ?? "usr_nobody"),
    registry,
    invoke,
    newCorrelationId: () => `cor_inbox_page_${String(++pageRequests)}`,
    newRequestId: () => `req_inbox_page_${String(pageRequests)}`,
    logger: silent,
  });
  protocol.onStepUp = (c, returned) => surface.onStepUp(c, returned);
  const page = createProtocolSurface(protocol);
  surface.mount(page);

  return {
    grants,
    agents,
    inbox,
    ledger,
    envelope,
    token,
    inboxPort,
    verifier,
    audit,
    page,
    provider,
    watcher: { agent_sub: created.agent.id, definition_hash: hash, request_id: founded.request.id, envelope_id: founded.envelope.id },
    appendAudit,
    drain: () => runInboxDrain({ transaction, directory, delivery: options.delivery, logger: silent, app: "kernel", build_stamp: BUILD_STAMP }, now()),
    sessionCookie: (subject) => fixtureSessionCookie(STATE_SECRET, subject),
    async close() {
      await provider.close().catch(() => undefined);
      resetKernelSurfaces();
      resetKernelIdentity();
    },
  };
}

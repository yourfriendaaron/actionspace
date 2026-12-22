/**
 * Mandates in the kernel (as-8wp.3, `IDN-15`), offline over in-memory stores,
 * the real pipeline, the real signing page and the stand-in identity
 * provider's step-up:
 *
 * - `register_agent_definition` stores each mandate bounds schema with its
 *   SHA-256;
 * - `draft_mandate` by the grantor or an app acting for them, refused for
 *   another grantor, a grantor lacking an entry's authority and a malformed
 *   grant; an unsigned draft lapses with its challenge at 24 hours;
 * - `sign_mandate` at `/mandates/:id/sign` behind sign-in and the step-up,
 *   its challenge single use and bound to the SHA-256 of the grant's RFC 8785
 *   bytes, refused for an agent, a bearer token, a replay, an expired
 *   challenge, changed bytes, a missing step-up and a grantor who lost the
 *   authority; required roles are snapshotted at signing;
 * - revoke, replace, fleets fixed at signing, `list_mandates`;
 * - the tick's review cadence, the 14-day overdue posts and notifications,
 *   the daily digest and expiry;
 * - no capability that drafts, widens, extends or replaces a mandate is
 *   reachable by a cloud agent;
 * - with the identity provider down, drafting works and signing answers 503.
 */

import { createRemoteJWKSet } from "jose";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Registry,
  boundsSchemaSha256,
  createInvoker,
  isDemoted,
  loadEnvironmentManifest,
  mandateGrantJcs,
  mandateGrantSha256,
} from "@yourfriendaaron/capability";
import type {
  AuditEnvelope,
  AuthzContext,
  AuthzFields,
  EnvelopeIntrospection,
  EnvironmentManifest,
  MandateGrant,
  RegisteredCapability,
} from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { STAND_IN_ACR, startStandInIdentityProvider } from "../../dev-stack/src/index.js";
import type { StandInIdentityProvider } from "../../dev-stack/src/index.js";
// From source: the pack's built entry is not a test dependency of the kernel.
import { checkNotAgentReachable } from "../../conformance/src/agent-authority.js";
import { declareAgentCapabilities } from "../src/capabilities/agents/agents.js";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { declareMandateCapabilities } from "../src/capabilities/mandates/mandates.js";
import type { MandateCapabilityStores } from "../src/capabilities/mandates/mandates.js";
import { stepUpRefusal } from "../src/domain/confirmations.js";
import { MANDATE_DIGEST, MANDATE_NAMES, MANDATE_REVIEW_OVERDUE, MANDATE_TIMING, loadMandate, mandateChainId, mandateRowStands, runMandateTick, signMandate } from "../src/domain/mandates.js";
import { governingMandate, mitigationDue } from "../src/domain/envelopes.js";
import type { MandateTransaction } from "../src/domain/mandates.js";
import type { CloudAgentDirectory } from "../src/domain/inbox.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { mandateSignPage } from "../src/surfaces/mandate-sign-page.js";
import { createOidcVerifier } from "../src/identity/provider.js";
import type { StepUpConfig } from "../src/identity/provider.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createKernelLogger } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createMandateSigning } from "../src/protocol/mandate-signing.js";
import { createMandateSignSurface } from "../src/surfaces/mandate-sign.js";
import { createProtocolSurface } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import {
  ADMIN,
  AGENT_GRANT,
  DEFINITION,
  NOTES_SERVICE,
  REQUESTER,
  SPONSOR,
  STRANGER,
  memoryAgentCapabilityStores,
  memoryAgentStore,
  memoryGrants,
  memoryKernelInbox,
  memoryMandateStore,
} from "./agent-fixture.js";
import type { MemoryAgentStore, MemoryGrants, MemoryKernelInbox, MemoryMandateStore } from "./agent-fixture.js";
import { countingLimiter, fixtureSessionCookie, fixtureSigningKey, fixtureSurfacesConfig, memoryStores } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";
import { validateEnvelope } from "../src/db/audit/write.js";

// The secret MAC reads the identity configuration, so it is set before the fixture rows.
configureFixtureIdentity();

const STATE_SECRET = Buffer.alloc(32, 13);
const CLIENT_ID = "kernel-local";
const MAC = createClientSecretMac({ current: Buffer.alloc(32, 7) });
const DAY = 24 * 3600 * 1000;

/** The grantor holds `notes.user`, whose scopes reach the entry's capability. */
const GRANTOR = REQUESTER;

/** Kernel subject by stand-in identity: the stand-in's `sub` is the seed id. */
const PEOPLE: Record<string, string> = { grantor: GRANTOR, other: STRANGER };

/** The notes app with the capabilities a mandate entry names and their scopes. */
const MANDATE_NOTES_APP = {
  ...NOTES_APP,
  capabilities: [
    { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write" },
    { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read" },
  ],
};

const MANDATED_DEFINITION = { ...DEFINITION, version: "2.0.0", authority_modes: ["on_request", "mandated"] as ("on_request" | "mandated")[] };

const BOUNDS_SCHEMA = {
  type: "object",
  properties: { max_notes: { type: "integer", minimum: 1, maximum: 50 } },
  required: ["max_notes"],
  additionalProperties: false,
};

const DIRECTORY: CloudAgentDirectory = {
  isCloudAgent: async (sub) => sub.startsWith("agt_"),
  sponsorOf: async () => undefined,
  requestedBy: async () => false,
};

interface Harness {
  app: Hono;
  protocol: ProtocolSurfaceDeps;
  provider: StandInIdentityProvider;
  agents: MemoryAgentStore;
  grants: MemoryGrants;
  mandates: MemoryMandateStore;
  inbox: MemoryKernelInbox;
  audits: AuditEnvelope[];
  logs: string[];
  transaction: MandateTransaction;
  call(name: string, input: unknown, ctx: AuthzContext): Promise<Record<string, unknown>>;
  capability(name: string): RegisteredCapability;
  clock: { now: Date };
  /** The envelopes the pipeline's agent admission reads, by id; absent, the envelope is inactive. */
  envelopes: Map<string, EnvelopeIntrospection>;
}

let running: StandInIdentityProvider[] = [];

function context(fields: Partial<AuthzFields> & Pick<AuthzFields, "principal">): AuthzContext {
  return buildAuthzContext({
    acting_for: { sub: fields.principal.sub, type: fields.principal.type },
    roles: [],
    scopes: [],
    claims: "fresh",
    token: { jti: "tok_fixture", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
    ...fields,
  }) as unknown as AuthzContext;
}

const MANDATE_SCOPES = [KERNEL_SCOPES.MANDATE_DRAFT, KERNEL_SCOPES.MANDATE_REVOKE, KERNEL_SCOPES.MANDATE_READ, KERNEL_SCOPES.MANDATE_REVIEW];
const person = (sub: string) => context({ principal: { sub, type: "user" }, scopes: MANDATE_SCOPES });
const admin = () => context({ principal: { sub: ADMIN, type: "user" }, scopes: [...MANDATE_SCOPES, KERNEL_SCOPES.CLOUD_AGENT_MANAGE] });
/** The notes app acting for the grantor, as a delegated token names them. */
const appFor = (sub: string) =>
  context({ principal: { sub: NOTES_SERVICE, type: "service" }, acting_for: { sub, type: "user" }, scopes: MANDATE_SCOPES });

function standInManifest(): EnvironmentManifest {
  return loadEnvironmentManifest(
    {
      environment: "local",
      issuer: ISSUER,
      apps: [],
      resources: [],
      clients: [],
      hostnames: ["kernel.fixture.test"],
      identity_provider: { kind: "local_stand_in", relying_party: { client_id: CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` } },
      seed: {
        identities: [
          { id: "grantor", purpose: "Grantor", grants: [] },
          { id: "other", purpose: "Another person", grants: [] },
        ],
        clients: [],
      },
      secrets: [],
    },
    { productionHostnames: [] },
  ) as EnvironmentManifest;
}

async function harness(options: { stepUp?: StepUpConfig | null; reviewDays?: number } = {}): Promise<Harness> {
  configureFixtureIdentity({ apps: [MANDATE_NOTES_APP], manifest: () => MANIFEST as EnvironmentManifest });
  const provider = await startStandInIdentityProvider({ manifest: standInManifest(), port: 0 });
  running.push(provider);
  const verify = createOidcVerifier({
    issuers: [provider.issuer],
    audience: () => CLIENT_ID,
    keys: createRemoteJWKSet(new URL(provider.endpoints.jwks)),
    algorithms: ["RS256"],
    subject: (payload) => payload.sub,
    gate: () => undefined,
    email: (payload) => `${String(payload.sub)}@stand-in.test`,
  });
  configureKernelSurfaces({ ...fixtureSurfacesConfig(ISSUER), identityProvider: () => verify });

  const clock = { now: new Date() };
  const agents = memoryAgentStore();
  const grants = memoryGrants([SPONSOR, GRANTOR, STRANGER, ADMIN]);
  grants.give(GRANTOR, "notes", "notes.user");
  const mandates = memoryMandateStore(agents);
  const inbox = memoryKernelInbox([SPONSOR, GRANTOR, STRANGER, ADMIN]);
  const audits: AuditEnvelope[] = [];
  const logs: string[] = [];
  const isCloudAgent = (sub: string) => DIRECTORY.isCloudAgent(sub);
  const mandateStores: MandateCapabilityStores = {
    mandates,
    agents,
    grants,
    inbox,
    isCloudAgent,
    boundApp: async (serviceId) => (serviceId === NOTES_SERVICE ? "notes" : undefined),
  };
  const transaction: MandateTransaction = (work) =>
    work({ mandates, agents, grants, inbox, isCloudAgent, audit: async (envelope) => {
        // The kernel's one audit door checks every row it takes (`AUD-06`), so a row it would refuse fails here too.
        validateEnvelope(envelope);
        audits.push(envelope);
      },
    });

  const registry = new Registry();
  const agentStores = memoryAgentCapabilityStores({ agents, grants, mandates, bindings: { [NOTES_SERVICE]: "notes" } });
  declareAgentCapabilities({ mac: MAC, stores: () => agentStores, now: () => clock.now }, registry);
  declareMandateCapabilities(
    {
      directory: DIRECTORY,
      stores: () => mandateStores,
      now: () => clock.now,
      ...(options.reviewDays === undefined ? {} : { reviewDays: () => options.reviewDays as number }),
    },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => clock.now });
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  const envelopes = new Map<string, EnvelopeIntrospection>();
  runtime.ports.agent_authority = {
    envelope: {
      introspect: async ({ envelope_id }) =>
        envelopes.get(envelope_id) ?? ({ active: false, envelope_id } as unknown as EnvelopeIntrospection),
      revoke: async () => undefined,
    },
    token: { exchange: async () => Promise.reject(new Error("not used by these tests")) } as never,
    ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
    inbox: { post: async () => ({ inbox_item_id: "ibx_unused" }) },
  };
  const invoke = createInvoker(runtime.ports, { registry });
  const capability = (name: string): RegisteredCapability => {
    const found = registry.all().find((cap) => cap.name === name);
    if (found === undefined) throw new Error(`no capability ${name}`);
    return found;
  };
  const call = (name: string, input: unknown, ctx: AuthzContext) =>
    invoke(capability(name), input, ctx, { correlation_id: "cor_01", request_id: "req_01", surface: "rest" }) as Promise<Record<string, unknown>>;

  const stores = memoryStores({
    clients: [],
    principals: [],
    scopes: () => [],
    users: Object.values(PEOPLE).map((subject) => ({ subject, email: `${subject}@fixture.test` })),
  });
  const users = {
    ...stores.users,
    findByExternalSubject: async (idpSub: string) => {
      const subject = PEOPLE[idpSub];
      return subject === undefined
        ? undefined
        : { subject, idpSub, email: `${idpSub}@stand-in.test`, displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0) };
    },
  };
  const signing = await fixtureSigningKey();
  const stepUp =
    options.stepUp === null
      ? undefined
      : (options.stepUp ?? { acrValues: [STAND_IN_ACR.phishing_resistant], acceptedAcr: [STAND_IN_ACR.phishing_resistant] });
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
      ...(stepUp === undefined ? {} : { stepUp }),
    },
    establishSession: async () => {
      throw new Error("a step-up starts no session");
    },
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    now: () => clock.now,
  };
  const surface = createMandateSignSurface({
    protocol,
    origin: ISSUER,
    signing: createMandateSigning({
      transaction,
      // The provider's auth_time is the wall clock's, so the by-hand check reads the wall clock too.
      stepUp: (idToken, expected) =>
        stepUpRefusal({ verify, acceptedAcr: protocol.provider?.stepUp?.acceptedAcr, users, now: new Date() }, idToken, expected),
      reviewDays: () => options.reviewDays ?? MANDATE_TIMING.review_days_default,
      app: "kernel",
      build_stamp: "0000000.000000000000.000000000000",
      now: () => clock.now,
    }),
    logger: createKernelLogger({ write: (line) => void logs.push(line) }),
    newCorrelationId: () => "cor_mandate_test",
  });
  protocol.onStepUp = (c, returned) => surface.onStepUp(c, returned);
  const app = createProtocolSurface(protocol);
  surface.mount(app);
  return { app, protocol, provider, agents, grants, mandates, inbox, audits, logs, transaction, call, capability, clock, envelopes };
}

/** Registers the mandated definition with its bounds schema; returns its hash. */
async function registerMandated(h: Harness): Promise<string> {
  const out = await h.call(
    "register_agent_definition",
    { definition: MANDATED_DEFINITION, grant: AGENT_GRANT, mandate_bounds: { "notes.write_note": BOUNDS_SCHEMA } },
    context({ principal: { sub: NOTES_SERVICE, type: "service" }, scopes: [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER] }),
  );
  return String(out["hash"]);
}

/** `count` active agents of the definition, each sponsored by `SPONSOR`. */
async function activeAgents(h: Harness, hash: string, count = 1): Promise<string[]> {
  const ids: string[] = [];
  const manage = context({ principal: { sub: ADMIN, type: "user" }, scopes: [KERNEL_SCOPES.CLOUD_AGENT_MANAGE, KERNEL_SCOPES.CLOUD_AGENT_SPONSOR, KERNEL_SCOPES.PRINCIPAL_WRITE] });
  for (let index = 0; index < count; index += 1) {
    const created = await h.call("create_cloud_agent", { definition_hash: hash, name: `tidier ${String(index)}`, sponsor_sub: SPONSOR }, manage);
    const id = (created["agent"] as { id: string }).id;
    await h.call("activate_cloud_agent", { id }, manage);
    ids.push(id);
  }
  return ids;
}

async function grantOf(h: Harness, hash: string, agentIds: string[], overrides: Partial<MandateGrant> = {}): Promise<MandateGrant> {
  return {
    version: 1,
    grantor_sub: GRANTOR,
    agents: {
      definition_name: MANDATED_DEFINITION.name,
      definition_hash: hash,
      ...(agentIds.length > 1 ? { fleet_name: "tidiers" } : {}),
      agent_ids: agentIds,
    },
    entries: [
      {
        capability: "notes.write_note",
        bounds_schema_sha256: await boundsSchemaSha256(BOUNDS_SCHEMA),
        bounds: { max_notes: 5 },
        targets: [],
        per_act: { currency: "USD", amount_micro: 1_000_000 },
        frequency: { count: 10, window: "day" },
        caps: [{ window: "utc_month", currency: "USD", amount_micro: 10_000_000 }],
        mitigation: [],
      },
    ],
    caps: [{ window: "day", count: 20 }],
    releasable_slots: [],
    assurance: "strict",
    task_limits: { max_concurrent_tasks: 2, max_tasks_per_day: 20, max_rounds_per_task: 10, wall_clock_seconds: 600 },
    not_before: h.clock.now.toISOString(),
    not_after: new Date(h.clock.now.getTime() + 365 * DAY).toISOString(),
    notification: "each_act",
    read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
    ...overrides,
  };
}

type View = { id: string; chain_id: string; state: string; sign_url: string | null; required_roles: string[] | null; predecessor_id: string | null };

async function draft(h: Harness, grant: MandateGrant, ctx: AuthzContext = person(GRANTOR)): Promise<View> {
  return (await h.call("draft_mandate", { grant }, ctx))["mandate"] as View;
}

/** A drafted mandate over one fresh active agent: the hash, the agents and the draft. */
async function drafted(h: Harness, overrides: Partial<MandateGrant> = {}, count = 1) {
  const hash = await registerMandated(h);
  const agentIds = await activeAgents(h, hash, count);
  const grant = await grantOf(h, hash, agentIds, overrides);
  return { hash, agentIds, grant, mandate: await draft(h, grant) };
}

const cookieOf = (subject: string) => fixtureSessionCookie(STATE_SECRET, subject);

/** The challenge and hash the signing page's form carries. */
async function formOf(h: Harness, id: string, subject = GRANTOR): Promise<{ challenge: string; grant_sha256: string; html: string }> {
  const page = await h.app.request(`/mandates/${id}/sign`, { headers: { cookie: cookieOf(subject) } });
  expect(page.status).toBe(200);
  const html = await page.text();
  const challenge = /name="challenge" value="([^"]+)"/.exec(html)?.[1];
  const grantSha256 = /name="grant_sha256" value="([^"]+)"/.exec(html)?.[1];
  if (challenge === undefined || grantSha256 === undefined) throw new Error("the page offers no signature");
  return { challenge, grant_sha256: grantSha256, html };
}

function postForm(h: Harness, path: string, subject: string, fields: Record<string, string>) {
  return h.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie: cookieOf(subject) },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Press Sign, sign in at the stand-in as `identity`, and return the kernel's answer to the provider's redirect. */
async function signWithStepUp(
  h: Harness,
  id: string,
  form: { challenge: string; grant_sha256: string },
  options: { identity?: string; beforeCallback?: () => Promise<void> } = {},
): Promise<{ response: Response; authorize: URL }> {
  const started = await postForm(h, `/mandates/${id}/sign`, GRANTOR, { challenge: form.challenge, grant_sha256: form.grant_sha256 });
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get("location") ?? "");
  const flow = /^([^=]+=[^;]+)/.exec(started.headers.get("set-cookie") ?? "")?.[1] ?? "";
  const chooser = await fetch(authorize, { redirect: "manual" });
  const html = await chooser.text();
  const fields = new URLSearchParams();
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields.set(match[1]!, match[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  }
  fields.set("identity", options.identity ?? "grantor");
  const chosen = await fetch(h.provider.endpoints.authorization, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: fields.toString(),
    redirect: "manual",
  });
  const back = new URL(chosen.headers.get("location") ?? "");
  await options.beforeCallback?.();
  const response = await h.app.request(`${back.pathname}${back.search}`, { headers: { cookie: `${flow}; ${cookieOf(GRANTOR)}` } });
  return { response, authorize };
}

/** Drafts and signs a mandate; returns its id and the agents it covers. */
async function signed(h: Harness, overrides: Partial<MandateGrant> = {}, count = 1) {
  const made = await drafted(h, overrides, count);
  const { response } = await signWithStepUp(h, made.mandate.id, await formOf(h, made.mandate.id));
  expect(response.status).toBe(200);
  return made;
}

async function shutDown(): Promise<void> {
  await Promise.all(running.splice(0).map((provider) => provider.close().catch(() => undefined)));
  resetKernelSurfaces();
  resetKernelIdentity();
}

beforeEach(() => {
  running = [];
});

afterEach(shutDown);

describe("a definition's mandate bounds (IDN-15)", () => {
  it("stores each bounds schema with the SHA-256 of its RFC 8785 bytes, and refuses bounds for a capability it does not offer", async () => {
    const h = await harness();
    const hash = await registerMandated(h);
    expect(h.agents.definitions.get(hash)?.mandateBounds).toEqual({
      "notes.write_note": { schema: BOUNDS_SCHEMA, sha256: await boundsSchemaSha256(BOUNDS_SCHEMA) },
    });
    const as = context({ principal: { sub: NOTES_SERVICE, type: "service" }, scopes: [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER] });
    await expect(
      h.call(
        "register_agent_definition",
        { definition: { ...MANDATED_DEFINITION, version: "3.0.0" }, grant: AGENT_GRANT, mandate_bounds: { "notes.delete_note": BOUNDS_SCHEMA } },
        as,
      ),
    ).rejects.toMatchObject({ status: 422 });
    // Another bounds map under the same bytes is the same conflict as another grant.
    await expect(
      h.call("register_agent_definition", { definition: MANDATED_DEFINITION, grant: AGENT_GRANT, mandate_bounds: {} }, as),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("drafting a mandate", () => {
  it("drafts for the grantor, by the grantor or an app acting for them, carrying the page to sign it on", async () => {
    const h = await harness();
    const { hash, agentIds, mandate } = await drafted(h);
    expect(mandate).toMatchObject({ state: "draft", required_roles: null, predecessor_id: null });
    expect(mandate.chain_id).toBe(mandate.id);
    expect(mandate.sign_url).toBe(`${ISSUER}/mandates/${mandate.id}/sign`);
    const byApp = await draft(h, await grantOf(h, hash, agentIds), appFor(GRANTOR));
    expect(byApp.state).toBe("draft");
    expect(await mandateChainId(h.mandates, byApp.id)).toBe(byApp.id);
  });

  it("refuses another grantor, a grantor lacking an entry's authority, a recurring bound with one cap, and a missing window end", async () => {
    const h = await harness();
    const hash = await registerMandated(h);
    const agentIds = await activeAgents(h, hash);
    const grant = await grantOf(h, hash, agentIds);
    await expect(draft(h, grant, person(STRANGER))).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const [entry] = grant.entries;
    await expect(draft(h, { ...grant, entries: [{ ...entry!, per_act: undefined }] })).rejects.toMatchObject({ status: 422, code: "invalid_input" });
    await expect(draft(h, { ...grant, entries: [{ ...entry!, caps: [] }] })).rejects.toMatchObject({ status: 422, code: "invalid_input" });
    const { not_before: _start, ...noStart } = grant;
    const { not_after: _end, ...noEnd } = grant;
    await expect(draft(h, noStart as MandateGrant)).rejects.toMatchObject({ status: 422, code: "invalid_input" });
    await expect(draft(h, noEnd as MandateGrant)).rejects.toMatchObject({ status: 422, code: "invalid_input" });
    // Bounds outside the schema the definition registered.
    await expect(draft(h, { ...grant, entries: [{ ...entry!, bounds: { max_notes: 500 } }] })).rejects.toMatchObject({ status: 422 });
    h.grants.take(GRANTOR, "notes", "notes.user");
    await expect(draft(h, grant)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(h.mandates.rows.size).toBe(0);
  });

  it("lapses an unsigned draft with its challenge at 24 hours", async () => {
    const h = await harness();
    const { mandate } = await drafted(h);
    h.clock.now = new Date(h.clock.now.getTime() + MANDATE_TIMING.challenge_seconds * 1000 + 1000);
    const page = await h.app.request(`/mandates/${mandate.id}/sign`, { headers: { cookie: cookieOf(GRANTOR) } });
    expect(await page.text()).not.toContain('name="challenge"');
    const report = await runMandateTick({ transaction: h.transaction, logger: createKernelLogger({ write: () => undefined }), reviewDays: 90, app: "kernel", build_stamp: "0000000.000000000000.000000000000" }, h.clock.now);
    expect(report.expired).toBe(1);
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("expired");
    expect(h.audits.map((row) => [row.action, row.extra?.["kernel.lapsed_draft"]])).toEqual([[MANDATE_NAMES.expire_action, true]]);
  });
});

describe("signing a mandate on the kernel's page behind a step-up (IDN-13a, IDN-15a)", () => {
  it("shows a person the identity provider reports disabled no draft, and answers 503 while it gives no answer past the grace (IDN-09c)", async () => {
    const h = await harness();
    const { mandate } = await drafted(h);
    h.protocol.token.accounts = { provider: "fixture", verdict: async () => "refused" };
    const refused = await h.app.request(`/mandates/${mandate.id}/sign`, { headers: { cookie: cookieOf(GRANTOR) } });
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toContain(h.provider.endpoints.authorization);
    h.protocol.token.accounts = { provider: "fixture", verdict: async () => "unavailable" };
    const unanswered = await h.app.request(`/mandates/${mandate.id}/sign`, { headers: { cookie: cookieOf(GRANTOR) } });
    expect(unanswered.status).toBe(503);
    expect(await unanswered.text()).not.toContain('name="challenge"');
  });

  it("renders the grant from its RFC 8785 bytes, signs after max_age=0 and acr_values, and snapshots the roles relied on", async () => {
    const h = await harness();
    const { grant, mandate } = await drafted(h);
    const form = await formOf(h, mandate.id);
    expect(form.grant_sha256).toBe(await mandateGrantSha256(grant));
    expect(form.html).toContain(mandateGrantJcs(grant).replace(/"/g, "&quot;"));
    const { response, authorize } = await signWithStepUp(h, mandate.id, form);
    expect(authorize.searchParams.get("max_age")).toBe("0");
    expect(authorize.searchParams.get("acr_values")).toBe(STAND_IN_ACR.phishing_resistant);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Your mandate for note_tidier stands until");
    const row = h.mandates.rows.get(mandate.id)!;
    expect(row).toMatchObject({ state: "active", requiredRoles: ["notes.user"] });
    expect(row.challengeSpentAt).toBeDefined();
    expect(row.reviewDueAt?.getTime()).toBe(h.clock.now.getTime() + 90 * DAY);
    expect(h.audits.map((audit) => [audit.action, audit.principal.sub, audit.principal.jti, audit.extra?.["kernel.grant_sha256"]])).toEqual([
      [MANDATE_NAMES.sign_action, GRANTOR, null, form.grant_sha256],
    ]);
  });

  describe("what the page says the person allows", () => {
    /** The page's words for a grant, without the raw bytes under them. */
    const said = async (overrides: Partial<MandateGrant>, entry: Partial<MandateGrant["entries"][number]> = {}): Promise<string> => {
      const h = await harness();
      const grant = await grantOf(h, "a".repeat(64), ["agt_01HQX9K3M2N4P5R6S7T8V9W0X4"], overrides);
      const jcs = mandateGrantJcs({ ...grant, entries: grant.entries.map((row) => ({ ...row, ...entry })) });
      const html = mandateSignPage({ kind: "draft", mandateId: "mdt_01HQX9K3M2N4P5R6S7T8V9W0X4", jcs, state: "draft" });
      return html.slice(html.indexOf("<main"), html.indexOf("<details>")).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
    };

    it("states every cap, each amount to its last digit", async () => {
      const words = await said(
        {
          caps: [
            { window: "day", count: 20 },
            { window: "iso_week", currency: "EUR", amount_micro: 4_000, exposure_micro: 1_996_000, count: 1 },
            { window: "mandate_life", currency: "USD", amount_micro: Number.MAX_SAFE_INTEGER },
          ],
        },
        {
          per_act: { currency: "USD", amount_micro: 1 },
          frequency: { count: 1, window: "iso_week" },
          caps: [{ window: "utc_month", currency: "USD", amount_micro: 10_000_000 }],
        },
      );
      for (const line of [
        "At most 0.000001 USD each time",
        "At most 1 time per week",
        "at most 10.00 USD spent per month",
        "at most 20 acts per day",
        "at most 0.004 EUR spent, at most 1.996 EUR exposed, at most 1 act per week",
        "at most 9007199254.740991 USD spent over the mandate's life",
      ]) {
        expect(words.replaceAll("&#x27;", "'"), line).toContain(`|${line}|`);
      }
    });

    it("states what the agents read, what they may send out, how they are held and how much they work", async () => {
      const words = await said({
        releasable_slots: [{ resource_type: "notes.shared_note", field: "due_date" }],
        read_set: { resource_types: ["notes.note", "notes.shared_note"], data_classes: ["public", "internal"] },
        task_limits: { max_concurrent_tasks: 1, max_tasks_per_day: 20, max_rounds_per_task: 10, wall_clock_seconds: 93_605 },
      });
      for (const line of [
        "note, shared note in Notes",
        "Only what you may see yourself, and only information classed as public or internal",
        "shared note in Notes: due date",
        "Strictly: an act that reaches outside goes only to targets already on record, with its details filled in from set fields",
        "1 task at once, 20 tasks a day",
        "Each task stops after 1 day 2 hours 5 seconds, or after 10 rounds with the AI model",
      ]) {
        expect(words, line).toContain(`|${line}|`);
      }
      for (const name of ["read_set", "releasable", "strict|", "wall_clock", "notes.note"]) expect(words).not.toContain(name);
    });

    it("says a mandate that reads nothing reads nothing, and one held by policy follows the app's rules", async () => {
      const words = await said({ assurance: "policy", read_set: { resource_types: [], data_classes: [] } });
      expect(words).toContain("|No records|");
      expect(words).toContain("|By rules: an act that reaches outside passes the rules and checks its app declares|");
      expect(words).not.toContain("What they may send out");
      expect(await said({ read_set: { resource_types: ["notes.note"], data_classes: [] } })).toContain("|No records|");
    });
  });

  it("refuses a replayed challenge and an expired one", async () => {
    const h = await harness();
    const { mandate } = await drafted(h);
    const form = await formOf(h, mandate.id);
    expect((await signWithStepUp(h, mandate.id, form)).response.status).toBe(200);
    // A second step-up carrying the same challenge, completed past the page.
    h.mandates.rows.set(mandate.id, { ...h.mandates.rows.get(mandate.id)!, state: "draft" });
    const replay = await signWithStepUp(h, mandate.id, form);
    expect(replay.response.status).toBe(409);
    expect(await replay.response.text()).toContain("This signature was already used.");

    h.clock.now = new Date(Date.now() - MANDATE_TIMING.challenge_seconds * 1000 - 60_000);
    const late = await drafted(h);
    h.clock.now = new Date();
    const row = h.mandates.rows.get(late.mandate.id)!;
    const expired = await signWithStepUp(h, late.mandate.id, { challenge: row.challengeId, grant_sha256: row.grantSha256 });
    expect(expired.response.status).toBe(409);
    expect(await expired.response.text()).toContain("The time to sign this mandate has passed.");
    expect(h.mandates.rows.get(late.mandate.id)?.state).toBe("draft");
  });

  it("refuses grant bytes changed after display, and a hash the page never showed", async () => {
    const h = await harness();
    const { grant, mandate } = await drafted(h);
    const form = await formOf(h, mandate.id);
    const row = h.mandates.rows.get(mandate.id)!;
    h.mandates.rows.set(mandate.id, { ...row, grant: { ...grant, caps: [{ window: "day", count: 2000 }] } });
    const changed = await signWithStepUp(h, mandate.id, form);
    expect(changed.response.status).toBe(409);
    expect(await changed.response.text()).toContain("The mandate changed after you opened it.");
    h.mandates.rows.set(mandate.id, row);
    const forged = await signWithStepUp(h, mandate.id, { challenge: form.challenge, grant_sha256: "c".repeat(64) });
    expect(forged.response.status).toBe(409);
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("draft");
    expect(h.mandates.rows.get(mandate.id)?.challengeSpentAt).toBeUndefined();
  });

  it("refuses a missing step-up: none configured, and a weaker sign-in than the one accepted", async () => {
    const unconfigured = await harness({ stepUp: null });
    const first = await drafted(unconfigured);
    const started = await postForm(unconfigured, `/mandates/${first.mandate.id}/sign`, GRANTOR, await formOf(unconfigured, first.mandate.id));
    expect(started.status).toBe(503);
    expect(unconfigured.mandates.rows.get(first.mandate.id)?.state).toBe("draft");
    await shutDown();

    const weak = await harness({ stepUp: { acrValues: [STAND_IN_ACR.single_factor], acceptedAcr: [STAND_IN_ACR.phishing_resistant] } });
    const second = await drafted(weak);
    const single = await signWithStepUp(weak, second.mandate.id, await formOf(weak, second.mandate.id));
    expect(single.response.status).toBe(403);
    expect(await single.response.text()).toContain("Signing needs a stronger sign-in than the one you used.");
    expect(weak.mandates.rows.get(second.mandate.id)?.state).toBe("draft");
  });

  it("refuses a step-up as someone else, and a grantor whose authority went since the draft (forbidden)", async () => {
    const h = await harness();
    const { mandate } = await drafted(h);
    const other = await signWithStepUp(h, mandate.id, await formOf(h, mandate.id), { identity: "other" });
    expect(other.response.status).toBe(403);
    expect(await other.response.text()).toContain("You signed in as someone else.");
    h.grants.take(GRANTOR, "notes", "notes.user");
    const demoted = await signWithStepUp(h, mandate.id, await formOf(h, mandate.id));
    expect(demoted.response.status).toBe(403);
    expect(await demoted.response.text()).toContain("You no longer hold the access this mandate hands on.");
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("draft");
  });

  it("refuses signing by the cloud agent and by an agent-controlled MCP client: no token reaches the page", async () => {
    const h = await harness();
    const { agentIds, mandate } = await drafted(h);
    const form = await formOf(h, mandate.id);
    // The agent's own session sees no draft and signs nothing.
    const page = await h.app.request(`/mandates/${mandate.id}/sign`, { headers: { cookie: cookieOf(agentIds[0]!) } });
    expect(page.status).toBe(404);
    expect((await postForm(h, `/mandates/${mandate.id}/sign`, agentIds[0]!, form)).status).toBe(404);
    // A bearer token, as an MCP host sends, with no session.
    const bearer = await h.app.request(`/mandates/${mandate.id}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer an-agent-or-client-token", "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      body: new URLSearchParams(form).toString(),
    });
    expect(bearer.status).toBe(404);
    // And the domain refuses an agent signer even on a row naming it.
    const row = h.mandates.rows.get(mandate.id)!;
    h.mandates.rows.set(mandate.id, { ...row, grantorSub: agentIds[0]! });
    await expect(
      signMandate(
        h.transaction,
        { mandateId: mandate.id, challengeId: row.challengeId, displayedHash: row.grantSha256, subject: agentIds[0]!, now: new Date(), correlationId: "c", reviewDays: 90 },
        { app: "kernel", build_stamp: "0000000.000000000000.000000000000" },
      ),
    ).rejects.toMatchObject({ reason: "signer_is_agent" });
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("draft");
    expect(h.mandates.rows.get(mandate.id)?.challengeSpentAt).toBeUndefined();
  });

  it("with the identity provider down, drafting works and signing answers 503", async () => {
    const h = await harness();
    const { hash, agentIds, mandate } = await drafted(h);
    const { response } = await signWithStepUp(h, mandate.id, await formOf(h, mandate.id), { beforeCallback: () => h.provider.close() });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("sign-in cannot be reached right now.");
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("draft");
    await expect(draft(h, await grantOf(h, hash, agentIds))).resolves.toMatchObject({ state: "draft" });
  });

  it("with the identity provider down, a running mandated task opens its envelope and its next act stands", async () => {
    const h = await harness();
    const { agentIds, mandate } = await signed(h);
    await h.provider.close();
    const service = context({ principal: { sub: NOTES_SERVICE, type: "service" }, scopes: [KERNEL_SCOPES.AGENT_ENVELOPE_OPEN, KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT] });
    const opened = await h.call("open_mandated_envelope", { mandate_id: mandate.id, agent_id: agentIds[0], task_id: "tsk_running" }, service);
    const answer = (await h.call("introspect_agent_envelope", { envelope_id: opened["envelope_id"] }, service)) as unknown as EnvelopeIntrospection;
    // Nothing on an act's path asks the identity provider: the envelope stands, under the mandate, for the grantor.
    expect(answer).toMatchObject({ active: true, mode: "mandated", authority_id: mandate.id, accountable_sub: GRANTOR, mandate: { state: "active" } });
    expect(isDemoted(answer)).toBe(false);
  });
});

describe("a mandate's lifecycle: revoked or replaced, never edited (IDN-15b)", () => {
  it("revokes without a step-up by the grantor, a covered agent's sponsor or a kernel admin; anyone else is forbidden", async () => {
    const h = await harness();
    const first = await signed(h);
    await expect(h.call("revoke_mandate", { id: first.mandate.id }, person(STRANGER))).rejects.toMatchObject({ status: 403 });
    expect(await h.call("revoke_mandate", { id: first.mandate.id }, person(GRANTOR))).toMatchObject({ outcome: "revoked", mandate: { state: "revoked" } });
    expect(await h.call("revoke_mandate", { id: first.mandate.id }, person(GRANTOR))).toMatchObject({ outcome: "already_revoked" });
    expect(h.mandates.rows.get(first.mandate.id)).toMatchObject({ state: "revoked", revokedBy: GRANTOR });

    const grant = await grantOf(h, first.hash, first.agentIds);
    const second = await draft(h, grant);
    expect(await h.call("revoke_mandate", { id: second.id }, person(SPONSOR))).toMatchObject({ outcome: "revoked" });
    const third = await draft(h, grant);
    expect(await h.call("revoke_mandate", { id: third.id }, admin())).toMatchObject({ outcome: "revoked" });
  });

  it("replaces with a new signed mandate naming its predecessor and keeping its chain", async () => {
    const h = await harness();
    const first = await signed(h);
    const grant = await grantOf(h, first.hash, first.agentIds, { replaces: first.mandate.id, caps: [{ window: "day", count: 10 }] });
    // A replacement names its predecessor in its own bytes.
    await expect(h.call("replace_mandate", { id: first.mandate.id, grant: { ...grant, replaces: undefined } }, person(GRANTOR))).rejects.toMatchObject({
      status: 422,
    });
    await expect(h.call("replace_mandate", { id: first.mandate.id, grant }, person(STRANGER))).rejects.toMatchObject({ status: 403 });
    const next = (await h.call("replace_mandate", { id: first.mandate.id, grant }, person(GRANTOR)))["mandate"] as View;
    expect(next).toMatchObject({ state: "draft", predecessor_id: first.mandate.id, chain_id: first.mandate.id });
    expect(h.mandates.rows.get(first.mandate.id)?.state).toBe("active");
    const { response } = await signWithStepUp(h, next.id, await formOf(h, next.id));
    expect(response.status).toBe(200);
    expect(h.mandates.rows.get(first.mandate.id)?.state).toBe("replaced");
    expect(h.mandates.rows.get(next.id)?.state).toBe("active");
    expect(await mandateChainId(h.mandates, next.id)).toBe(first.mandate.id);
    // A replaced mandate is neither replaced again nor revoked.
    await expect(h.call("replace_mandate", { id: first.mandate.id, grant }, person(GRANTOR))).rejects.toMatchObject({ status: 409 });
    await expect(h.call("revoke_mandate", { id: first.mandate.id }, person(GRANTOR))).rejects.toMatchObject({ status: 409 });
  });

  it("covers a fleet: a named list of active agents of one definition, fixed at signing", async () => {
    const h = await harness();
    const hash = await registerMandated(h);
    const fleet = await activeAgents(h, hash, 3);
    const grant = await grantOf(h, hash, fleet);
    expect(grant.agents.fleet_name).toBe("tidiers");
    await expect(draft(h, { ...grant, agents: { ...grant.agents, fleet_name: undefined } })).rejects.toMatchObject({ status: 422 });
    const other = (await h.call(
      "register_agent_definition",
      { definition: { ...MANDATED_DEFINITION, version: "4.0.0" }, grant: AGENT_GRANT, mandate_bounds: { "notes.write_note": BOUNDS_SCHEMA } },
      context({ principal: { sub: NOTES_SERVICE, type: "service" }, scopes: [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER] }),
    ))["hash"] as string;
    const [stranger] = await activeAgents(h, other);
    await expect(draft(h, { ...grant, agents: { ...grant.agents, agent_ids: [...fleet, stranger!] } })).rejects.toMatchObject({ status: 422 });
    const mandate = await draft(h, grant);
    expect(h.mandates.rows.get(mandate.id)?.agentIds).toEqual(fleet);
    // An agent retired before signing: the fleet no longer stands as drafted.
    await h.agents.retire(fleet[2]!, new Date());
    const { response } = await signWithStepUp(h, mandate.id, await formOf(h, mandate.id));
    expect(response.status).toBe(422);
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("draft");
  });

  it("reads an active mandate past not_after as expired, and the tick writes it", async () => {
    const h = await harness();
    const { mandate } = await signed(h, {});
    const row = h.mandates.rows.get(mandate.id)!;
    const after = new Date(row.notAfter.getTime() + 1000);
    expect((await loadMandate(h.mandates, mandate.id, after))?.state).toBe("expired");
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("active");
    await runMandateTick({ transaction: h.transaction, logger: createKernelLogger({ write: () => undefined }), reviewDays: 90, app: "kernel", build_stamp: "0000000.000000000000.000000000000" }, after);
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("expired");
  });

  it("governs and stands for no envelope one second past not_after on the row's own state, still active, and owes its mitigation (IDN-15, CAP-31c)", async () => {
    const h = await harness();
    const { mandate } = await signed(h, {});
    const row = h.mandates.rows.get(mandate.id)!;
    const after = new Date(row.notAfter.getTime() + 1000);
    // The row as the store holds it before the tick: no effectiveState read upstream.
    expect(row.state).toBe("active");
    expect(mandateRowStands(row, after)).toBe(false);
    expect(governingMandate({ mandate: row, replacement: undefined }, after)).toBeUndefined();
    expect(mitigationDue({ mandate: row, replacement: undefined }, { pausedAt: undefined }, after)).toBe(true);
    // Inside its window it governs, stands and owes nothing; one not yet begun governs without standing, and owes nothing either.
    const inside = new Date(row.notBefore.getTime() + 1000);
    expect(mandateRowStands(row, inside)).toBe(true);
    expect(governingMandate({ mandate: row, replacement: undefined }, inside)).toBe(row);
    const before = new Date(row.notBefore.getTime() - 1000);
    expect(mandateRowStands(row, before)).toBe(false);
    expect(mitigationDue({ mandate: row, replacement: undefined }, { pausedAt: undefined }, before)).toBe(false);
  });
});

describe("list_mandates (kernel:mandates.read)", () => {
  it("lists a person's own and their agents' mandates, an app's agents', and every one for a kernel admin", async () => {
    const h = await harness();
    const { mandate } = await signed(h);
    const ids = async (ctx: AuthzContext, input: Record<string, unknown> = {}) =>
      ((await h.call("list_mandates", input, ctx))["items"] as View[]).map((item) => item.id);
    expect(await ids(person(GRANTOR))).toEqual([mandate.id]);
    expect(await ids(person(SPONSOR))).toEqual([mandate.id]);
    expect(await ids(person(STRANGER))).toEqual([]);
    expect(await ids(admin())).toEqual([mandate.id]);
    expect(await ids(context({ principal: { sub: NOTES_SERVICE, type: "service" }, scopes: MANDATE_SCOPES }))).toEqual([mandate.id]);
    expect(await ids(person(GRANTOR), { state: ["revoked"] })).toEqual([]);
  });
});

describe("reviews on the kernel tick (IDN-15c, ARCH-22)", () => {
  const tick = (h: Harness, at: Date, reviewDays = 90) =>
    runMandateTick({ transaction: h.transaction, logger: createKernelLogger({ write: () => undefined }), reviewDays, app: "kernel", build_stamp: "0000000.000000000000.000000000000" }, at);

  it("posts a review to the grantor at each cadence, and complete_mandate_review records the confirmation", async () => {
    const h = await harness({ reviewDays: 30 });
    const { mandate } = await signed(h);
    const signedAt = h.clock.now.getTime();
    expect(h.mandates.rows.get(mandate.id)?.reviewDueAt?.getTime()).toBe(signedAt + 30 * DAY);
    expect((await tick(h, new Date(signedAt + 29 * DAY), 30)).reviews_posted).toBe(0);
    expect((await tick(h, new Date(signedAt + 30 * DAY), 30)).reviews_posted).toBe(1);
    expect((await tick(h, new Date(signedAt + 30 * DAY + 1000), 30)).reviews_posted).toBe(0);
    const items = [...h.inbox.items.values()];
    expect(items.map((item) => [item.kind, item.recipientSub, item.status])).toEqual([["mandate_review", GRANTOR, "open"]]);

    h.clock.now = new Date(signedAt + 31 * DAY);
    await expect(h.call("complete_mandate_review", { id: mandate.id }, person(SPONSOR))).rejects.toMatchObject({ status: 403 });
    await h.call("complete_mandate_review", { id: mandate.id }, person(GRANTOR));
    expect(h.mandates.rows.get(mandate.id)).toMatchObject({ lastReviewedAt: h.clock.now, state: "active" });
    expect(h.mandates.rows.get(mandate.id)?.reviewDueAt?.getTime()).toBe(signedAt + 61 * DAY);
    // The next cadence posts the next review.
    expect((await tick(h, new Date(signedAt + 61 * DAY), 30)).reviews_posted).toBe(1);
  });

  it("after 14 days unanswered posts to the grantor and the sponsor and stages kernel.mandate_review_overdue for each, authority unchanged", async () => {
    const h = await harness();
    const { mandate } = await signed(h);
    const due = h.mandates.rows.get(mandate.id)!.reviewDueAt!.getTime();
    await tick(h, new Date(due));
    expect((await tick(h, new Date(due + 13 * DAY))).reviews_overdue).toBe(0);
    expect((await tick(h, new Date(due + 14 * DAY))).reviews_overdue).toBe(1);
    expect((await tick(h, new Date(due + 15 * DAY))).reviews_overdue).toBe(0);
    const overdue = [...h.inbox.items.values()].filter((item) => item.refId.includes(":overdue:"));
    expect(overdue.map((item) => item.recipientSub).sort()).toEqual([GRANTOR, SPONSOR].sort());
    expect(h.inbox.notifications.map((row) => [row.kind, row.recipientSub]).sort()).toEqual(
      [
        [MANDATE_NAMES.review_overdue_notification, GRANTOR],
        [MANDATE_NAMES.review_overdue_notification, SPONSOR],
      ].sort(),
    );
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("active");
    expect(h.mandates.rows.get(mandate.id)?.reviewOverdueAt).toBeDefined();
  });

  it("stages the overdue and digest notifications for a definition name one over the kinds' cap, the name cut to fit", async () => {
    const h = await harness();
    const long = `w${"a".repeat(64)}`;
    const { mandate } = await signed(h, { notification: "daily_digest" });
    h.mandates.rows.get(mandate.id)!.definitionName = long;
    const due = h.mandates.rows.get(mandate.id)!.reviewDueAt!.getTime();
    await tick(h, new Date(due));
    await tick(h, new Date(due + 14 * DAY));
    const kinds = new Map([MANDATE_REVIEW_OVERDUE, MANDATE_DIGEST].map((kind) => [kind.name, kind]));
    const staged = h.inbox.notifications.filter((row) => kinds.has(row.kind));
    expect(new Set(staged.map((row) => row.kind))).toEqual(new Set(kinds.keys()));
    for (const row of staged) {
      expect(kinds.get(row.kind)!.parameters.safeParse(row.parameters).success).toBe(true);
      expect((row.parameters as { definition_name: string }).definition_name).toHaveLength(64);
    }
  });

  it("posts a daily_digest mandate's mandate_digest item and a staged kernel notification once a day", async () => {
    const h = await harness();
    const { mandate } = await signed(h, { notification: "daily_digest" });
    const at = new Date(h.clock.now.getTime() + 1000);
    expect((await tick(h, at)).digests_posted).toBe(1);
    expect((await tick(h, new Date(at.getTime() + 1000))).digests_posted).toBe(0);
    expect((await tick(h, new Date(at.getTime() + DAY))).digests_posted).toBe(1);
    const digests = [...h.inbox.items.values()].filter((item) => item.kind === "mandate_digest");
    expect(digests).toHaveLength(2);
    expect(digests.every((item) => item.recipientSub === GRANTOR && item.refId.startsWith(mandate.id))).toBe(true);
    expect(h.inbox.notifications.filter((row) => row.kind === MANDATE_NAMES.digest_notification)).toHaveLength(2);
    expect(h.mandates.rows.get(mandate.id)?.state).toBe("active");
  });
});

describe("no cloud agent reaches a mandate (IDN-15d)", () => {
  const WRITES = ["draft_mandate", "replace_mandate", "revoke_mandate", "complete_mandate_review", "register_agent_definition"];

  it("declares agent_reachable: false on every mandate capability and on the definition write, none offered on mcp", async () => {
    const h = await harness();
    for (const name of [...WRITES, "list_mandates"]) {
      expect(h.capability(name).agent_reachable).toBe(false);
      expect(h.capability(name).surfaces).not.toContain("mcp");
    }
  });

  it("passes the conformance check over every kernel capability: each mandate or grant write is out of an agent's reach", () => {
    configureFixtureIdentity();
    const registry = new Registry();
    declareKernelCapabilities({ freeze: { isFrozen: async () => false }, clientSecretMac: MAC }, registry);
    const rows = registry.serialize();
    expect(rows.filter((row) => row.resource_type === "kernel.mandate").map((row) => row.name).sort()).toEqual(
      ["complete_mandate_review", "draft_mandate", "list_mandates", "replace_mandate", "revoke_mandate"],
    );
    const verdict = checkNotAgentReachable({ snapshot: rows });
    expect(verdict.findings).toEqual([]);
  });

  it("refuses an agent token, and an app acting inside an agent's task, on each mandate capability even holding its scope", async () => {
    const h = await harness();
    const { agentIds, grant, mandate } = await signed(h);
    const ENVELOPE = "env_01K9ENVE10PE000000000000000";
    const bare = context({ principal: { sub: agentIds[0]!, type: "agent" }, acting_for: { sub: GRANTOR, type: "user" }, scopes: MANDATE_SCOPES });
    const agent = context({
      principal: { sub: agentIds[0]!, type: "agent" },
      acting_for: { sub: GRANTOR, type: "user" },
      scopes: MANDATE_SCOPES,
      envelope_id: ENVELOPE,
    } as Partial<AuthzFields> & Pick<AuthzFields, "principal">);
    const inTask = context({
      principal: { sub: NOTES_SERVICE, type: "service" },
      acting_for: { sub: GRANTOR, type: "user" },
      scopes: MANDATE_SCOPES,
      envelope_id: ENVELOPE,
    } as Partial<AuthzFields> & Pick<AuthzFields, "principal">);
    const calls: [string, unknown][] = [
      ["draft_mandate", { grant }],
      ["replace_mandate", { id: mandate.id, grant: { ...grant, replaces: mandate.id } }],
      ["revoke_mandate", { id: mandate.id }],
      ["complete_mandate_review", { id: mandate.id }],
      ["list_mandates", { page: 1, page_size: 20 }],
    ];
    // Out of agents' reach (`agent_reachable: false`), each is refused at step 3c, before admission or the handler (403).
    for (const ctx of [bare, agent, inTask]) {
      for (const [name, input] of calls) await expect(h.call(name, input, ctx)).rejects.toMatchObject({ status: 403 });
    }
    // An envelope naming every mandate capability admits the call, and the handler refuses it (forbidden).
    h.envelopes.set(ENVELOPE, {
      active: true,
      envelope_id: ENVELOPE,
      agent_sub: agentIds[0]!,
      mode: "on_request",
      request_id: "req_unused",
      requester_sub: GRANTOR,
      tenant: "fixture",
      capabilities: calls.map(([name]) => `kernel.${name}`),
      read_set: { resource_types: ["kernel.mandate"], data_classes: ["confidential"] },
      exp: Math.floor(Date.now() / 1000) + 3600,
      paused: false,
      requester_roles: [],
      required_roles: [],
    });
    for (const ctx of [agent, inTask]) {
      for (const [name, input] of calls) await expect(h.call(name, input, ctx)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    }
    expect([...h.mandates.rows.values()].map((row) => row.state)).toEqual(["active"]);
  });
});

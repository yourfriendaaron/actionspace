/**
 * Cloud agents in the kernel (as-fsy.3, as-fsy.4), offline over in-memory
 * stores and the real pipeline, mint and verifier:
 *
 * - an agent definition version registers by content hash, for the caller's
 *   own app, with a grant that holds no kernel or human-only scope;
 * - a cloud agent is created with a required sponsor and an optional
 *   maintainer, in draft, then active, with its daily model budget set; its
 *   client-credential token carries `principal_type: "agent"`, validates
 *   against the conformance claim schema, and holds nothing beyond its
 *   definition's grant;
 * - pause by the sponsor, the maintainer or an administrator sets the flag
 *   and audits; removing the sponsor pauses the agent until a nominee accepts;
 * - a requester's request record founds an envelope, with the roles it relies
 *   on; introspection reports pause, demotion and revocation to the apps the
 *   envelope names and nothing to any other;
 * - the request-record exchange mints `sub` the agent, `act.sub` the requester
 *   and `envelope_id`; the subject-token branch copies the envelope and
 *   refuses one that does not stand; the envelope survives a cross-app
 *   derived token and an enqueued job, and admission holds every call to it.
 */

import { exportJWK, jwtVerify } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import {
  NotFound,
  Registry,
  canonicalize,
  createInvoker,
  createMemoryAgentTokenPort,
  enqueuedIdentity,
  isDemoted,
  runJob,
  sha256Hex,
} from "@yourfriendaaron/capability";
import type {
  AgentAuthorityPorts,
  AuthzContext,
  AuthzFields,
  EnvelopeIntrospection,
  MandateGrant,
  InvocationMeta,
  RegisteredCapability,
} from "@yourfriendaaron/capability";
import { createKernelVerifier } from "@yourfriendaaron/capability/jwt";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
// From source: the pack's built entry is not a test dependency of the kernel.
import { KernelJwtClaimsSchema } from "../../conformance/src/schemas/index.js";
import { z } from "zod";
import { declareAgentCapabilities } from "../src/capabilities/agents/agents.js";
import type { ClientRow, ServicePrincipalRow } from "../src/db/identity/protocol.js";
import { agentDefinitionHash } from "../src/domain/agent-definitions.js";
import { introspectEnvelope } from "../src/domain/envelopes.js";
import { createCloudAgentDirectory } from "../src/domain/cloud-agents.js";
import { confirmerRefusal, handoffRecipient, postInboxItem } from "../src/domain/inbox.js";
import type { InboxStore } from "../src/domain/inbox.js";
import type { NewInboxItem } from "../src/db/inbox/inbox.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { OAuthError, hashClientSecret } from "../src/protocol/oauth.js";
import type { TokenDeps, TokenRequest } from "../src/protocol/token.js";
import { TOKEN_EXCHANGE_GRANT, clientCredentialsGrant, handleTokenRequest } from "../src/protocol/token.js";
import {
  ADMIN,
  AGENT_GRANT,
  DEFINITION,
  MAINTAINER,
  NOMINEE,
  NOTES_SERVICE,
  REQUESTER,
  SPONSOR,
  STRANGER,
  memoryAgentCapabilityStores,
  memoryAgentStore,
  memoryGrants,
  memoryMandateStore,
} from "./agent-fixture.js";
import type { MemoryAgentStore, MemoryGrants, MemoryMandateStore } from "./agent-fixture.js";
import { fixtureSigningKey, memoryStores } from "./client-metadata-fixture.js";
import { APP_AUDIENCE, ISSUER, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

// The secret hash reads the identity configuration, so it is set before the fixture rows.
configureFixtureIdentity();

const SECRET = "fixture-agent-secret";
const CRM_SERVICE = "svc_01K9CRMSERV1CE00000000000";
const MAC = createClientSecretMac({ current: Buffer.alloc(32, 7) });

const NOTES_CLIENT: ClientRow = {
  id: "app_01K9N0TES00000000000000000",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: ["https://app.fixture.test/callback"],
  isAgentClient: false,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};

/** The notes app's own service principal: the acting party of a cross-app exchange. */
const NOTES_PRINCIPAL: ServicePrincipalRow = {
  id: NOTES_SERVICE,
  name: "notes worker",
  scopes: ["notes:read", "notes:write"],
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
  revokedAt: undefined,
};

let agents: MemoryAgentStore;
let grants: MemoryGrants;
let stores: ReturnType<typeof memoryAgentCapabilityStores>;
let registry: Registry;
let rows: ReturnType<typeof memoryRuntimePorts>["memory"]["rows"];
let invokeKernel: ReturnType<typeof createInvoker>;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;
let clock: Date;

const meta: InvocationMeta = { correlation_id: "cor_01", request_id: "req_01", surface: "rest" };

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

/** A minted token's claims, read only after its signature verifies (`SEC-02`). */
async function verified(token: string): Promise<unknown> {
  return (await jwtVerify(token, signing.publicKey, { issuer: ISSUER })).payload;
}

const person = (sub: string, scopes: string[]) => context({ principal: { sub, type: "user" }, scopes });
const admin = () => person(ADMIN, [KERNEL_SCOPES.CLOUD_AGENT_MANAGE, KERNEL_SCOPES.CLOUD_AGENT_SPONSOR, KERNEL_SCOPES.PRINCIPAL_WRITE]);
const service = (sub: string, scopes: string[]) => context({ principal: { sub, type: "service" }, scopes });

function capability(name: string): RegisteredCapability {
  const found = registry.all().find((cap) => cap.name === name);
  if (found === undefined) throw new Error(`no capability ${name}`);
  return found;
}

const call = (name: string, input: unknown, ctx: AuthzContext) =>
  invokeKernel(capability(name), input, ctx, meta) as Promise<Record<string, unknown>>;

async function register(): Promise<string> {
  const out = await call(
    "register_agent_definition",
    { definition: DEFINITION, grant: AGENT_GRANT },
    service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]),
  );
  return String(out["hash"]);
}

async function activeAgent(): Promise<string> {
  const hash = await register();
  const created = await call("create_cloud_agent", { definition_hash: hash, name: "note tidier", sponsor_sub: SPONSOR, maintainer_sub: MAINTAINER }, admin());
  const id = String((created["agent"] as { id: string }).id);
  await call("activate_cloud_agent", { id }, admin());
  return id;
}

async function request(agentId: string, overrides: Record<string, unknown> = {}) {
  return call(
    "create_agent_request",
    {
      agent_id: agentId,
      capabilities: ["notes.write_note"],
      read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
      ends_at: new Date(clock.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
      ...overrides,
    },
    person(REQUESTER, [KERNEL_SCOPES.AGENT_REQUEST_CREATE]),
  );
}

function tokenDeps(overrides: Partial<TokenDeps> = {}): TokenDeps {
  const base = memoryStores({ clients: [NOTES_CLIENT], principals: [NOTES_PRINCIPAL], scopes: () => [], users: [] });
  return {
    ...base,
    servicePrincipals: {
      ...base.servicePrincipals,
      findById: async (id) => agents.principals.get(id) ?? (await base.servicePrincipals.findById(id)),
    },
    grants,
    users: {
      ...base.users,
      findBySubject: async (subject) =>
        [REQUESTER, SPONSOR].includes(subject)
          ? { subject, idpSub: subject, email: "person@fixture.test", displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0) }
          : undefined,
    },
    agents,
    activeSigningKey: async () => signing.material,
    clientSecrets: { check: async (_id, secret) => secret === SECRET },
    issuer: ISSUER,
    now: () => clock,
    ...overrides,
  };
}

const form = (fields: Partial<TokenRequest>): TokenRequest =>
  ({
    grantType: TOKEN_EXCHANGE_GRANT,
    clientId: undefined,
    clientSecret: SECRET,
    code: undefined,
    codeVerifier: undefined,
    redirectUri: undefined,
    refreshToken: undefined,
    scope: "notes:read notes:write",
    resource: APP_AUDIENCE,
    subjectToken: undefined,
    subjectTokenType: undefined,
    actSub: undefined,
    ...fields,
  }) as TokenRequest;

async function refusal(promise: Promise<unknown>): Promise<OAuthError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** The agent's secret is the fixture's: the store holds only what `create_cloud_agent` wrote. */
function useFixtureSecret(agentId: string): void {
  const row = agents.principals.get(agentId);
  if (row === undefined) throw new Error("no agent principal");
  agents.principals.set(agentId, { ...row, clientSecretHash: hashClientSecret(SECRET) });
}

beforeEach(async () => {
  configureFixtureIdentity();
  clock = new Date();
  signing = await fixtureSigningKey();
  agents = memoryAgentStore();
  grants = memoryGrants([SPONSOR, MAINTAINER, REQUESTER, NOMINEE, STRANGER, ADMIN]);
  grants.give(REQUESTER, "notes", "notes.user");
  stores = memoryAgentCapabilityStores({ agents, grants, bindings: { [NOTES_SERVICE]: "notes", [CRM_SERVICE]: "crm" } });
  registry = new Registry();
  declareAgentCapabilities({ mac: MAC, stores: () => stores, now: () => clock }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => clock });
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  rows = runtime.memory.rows;
  invokeKernel = createInvoker(runtime.ports, { registry });
});

describe("the agent registry (as-fsy.3)", () => {
  it("registers a definition version by the sha-256 of its canonical JSON, once", async () => {
    const hash = await register();
    expect(hash).toBe(await sha256Hex(canonicalize(DEFINITION)));
    expect(hash).toBe(await agentDefinitionHash(DEFINITION));
    expect(agents.definitions.get(hash)).toMatchObject({ app: "notes", grantScopes: AGENT_GRANT });
    const again = await call(
      "register_agent_definition",
      { definition: DEFINITION, grant: [...AGENT_GRANT].reverse() },
      service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]),
    );
    expect(again).toEqual({ hash, outcome: "already_registered" });
  });

  it("refuses another grant for the same bytes, another app's definition, a kernel scope and a person", async () => {
    await register();
    const as = service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]);
    await expect(call("register_agent_definition", { definition: DEFINITION, grant: ["notes:read"] }, as)).rejects.toMatchObject({ status: 409 });
    await expect(
      call("register_agent_definition", { definition: DEFINITION, grant: AGENT_GRANT }, service(CRM_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER])),
    ).rejects.toMatchObject({ status: 403 });
    const v2 = { ...DEFINITION, version: "2.0.0" };
    await expect(call("register_agent_definition", { definition: v2, grant: ["kernel:grant.read"] }, as)).rejects.toMatchObject({ status: 422 });
    await expect(call("register_agent_definition", { definition: v2, grant: ["notes:owner"] }, as)).rejects.toMatchObject({ status: 422 });
    await expect(
      call("register_agent_definition", { definition: v2, grant: AGENT_GRANT }, person(ADMIN, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER])),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it("registers a definition a contact's inbound message triggers, and refuses a trigger kind it does not know (CNT-08)", async () => {
    const as = service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]);
    const contacted = { ...DEFINITION, version: "3.0.0", trigger_kinds: ["mention", "contact_message"] };
    const out = await call("register_agent_definition", { definition: contacted, grant: AGENT_GRANT }, as);
    expect(out).toMatchObject({ outcome: "registered" });
    expect(out).toMatchObject({ hash: await agentDefinitionHash(contacted as typeof DEFINITION) });
    await expect(
      call("register_agent_definition", { definition: { ...DEFINITION, version: "4.0.0", trigger_kinds: ["webhook"] }, grant: AGENT_GRANT }, as),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a definition whose max_rounds leaves no round to call a tool before the closing round (MCP-31)", async () => {
    const as = service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]);
    const rounds = (max_rounds: number, version: string) => ({ ...DEFINITION, version, limits: { ...DEFINITION.limits, max_rounds } });
    await expect(call("register_agent_definition", { definition: rounds(1, "5.0.0"), grant: AGENT_GRANT }, as)).rejects.toMatchObject({ status: 422 });
    expect(await call("register_agent_definition", { definition: rounds(2, "5.0.1"), grant: AGENT_GRANT }, as)).toMatchObject({ outcome: "registered" });
  });

  it("answers already_registered only for the same capability mappings: another set under the same bytes is the same conflict", async () => {
    const as = service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]);
    const mappings = [
      { from: "notes.write_note", to: ["crm.create_note", "desk.note_write"] },
      { from: "notes.read_note", to: ["crm.read_note"] },
    ];
    const first = await call("register_agent_definition", { definition: DEFINITION, grant: AGENT_GRANT, capability_mappings: mappings }, as);
    // The same mappings, presented in another order, are the same registration.
    const reordered = [...mappings].reverse().map((mapping) => ({ from: mapping.from, to: [...mapping.to].reverse() }));
    const again = await call("register_agent_definition", { definition: DEFINITION, grant: AGENT_GRANT, capability_mappings: reordered }, as);
    expect(again).toEqual({ hash: first["hash"], outcome: "already_registered" });
    // Another set of mappings under the same bytes is a conflict, like another grant.
    await expect(
      call("register_agent_definition", { definition: DEFINITION, grant: AGENT_GRANT, capability_mappings: [{ from: "notes.write_note", to: ["crm.create_note"] }] }, as),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("a cloud agent's lifecycle and people (as-fsy.3)", () => {
  it("is created with a required sponsor and an optional maintainer, in draft, then active, with its model budget", async () => {
    const hash = await register();
    await expect(call("create_cloud_agent", { definition_hash: hash, name: "note tidier" }, admin())).rejects.toMatchObject({ status: 422 });
    await expect(
      call("create_cloud_agent", { definition_hash: hash, name: "note tidier", sponsor_sub: "usr_unknown" }, admin()),
    ).rejects.toMatchObject({ status: 422 });

    const created = await call("create_cloud_agent", { definition_hash: hash, name: "note tidier", sponsor_sub: SPONSOR }, admin());
    const agent = created["agent"] as { id: string; lifecycle: string; sponsor_sub: string; maintainer_sub: string | null };
    expect(agent).toMatchObject({ lifecycle: "draft", sponsor_sub: SPONSOR, maintainer_sub: null });
    expect(agent.id).toMatch(/^agt_/);
    expect(String(created["client_secret"])).toMatch(/^[0-9a-f]{64}$/);
    expect(agents.principals.get(agent.id)?.scopes).toEqual(AGENT_GRANT);
    expect(stores.budgets).toEqual([{ agent_sub: agent.id, currency: "USD", per_day_micro: DEFINITION.limits.model_budget_per_day_micro }]);
    // The secret is never in the audit row (`SEC-05`).
    expect(JSON.stringify(rows)).not.toContain(String(created["client_secret"]));

    expect(await call("activate_cloud_agent", { id: agent.id }, admin())).toMatchObject({ outcome: "activated", agent: { lifecycle: "active" } });
    expect(await call("activate_cloud_agent", { id: agent.id }, admin())).toMatchObject({ outcome: "already_active" });
  });

  it("is paused by its sponsor, its maintainer or an administrator, each audited, and by nobody else", async () => {
    const id = await activeAgent();
    const sponsor = person(SPONSOR, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]);
    const maintainer = person(MAINTAINER, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]);
    await expect(call("pause_cloud_agent", { id }, person(STRANGER, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]))).rejects.toBeInstanceOf(NotFound);

    expect(await call("pause_cloud_agent", { id }, sponsor)).toMatchObject({ outcome: "paused", agent: { pause_reason: "paused" } });
    expect(agents.agents.get(id)?.pausedAt).toEqual(clock);
    expect(await call("resume_cloud_agent", { id }, maintainer)).toMatchObject({ outcome: "resumed", agent: { paused_at: null } });
    expect(await call("pause_cloud_agent", { id }, admin())).toMatchObject({ outcome: "paused" });

    const audited = rows.filter((row) => row.action === "kernel.pause_cloud_agent" || row.action === "kernel.resume_cloud_agent");
    expect(audited.map((row) => [row.action, row.result, row.principal.sub])).toEqual([
      ["kernel.pause_cloud_agent", "error", STRANGER],
      ["kernel.pause_cloud_agent", "success", SPONSOR],
      ["kernel.resume_cloud_agent", "success", MAINTAINER],
      ["kernel.pause_cloud_agent", "success", ADMIN],
    ]);
  });

  it("pauses when its sponsor is removed, until the nominee, and only the nominee, accepts", async () => {
    const id = await activeAgent();
    expect(await call("remove_agent_sponsor", { id }, admin())).toMatchObject({
      outcome: "removed",
      agent: { sponsor_sub: null, pause_reason: "sponsor_left" },
    });
    await expect(call("resume_cloud_agent", { id }, admin())).rejects.toMatchObject({ status: 409 });
    await call("nominate_agent_sponsor", { id, nominee_sub: NOMINEE }, admin());
    await expect(
      call("accept_agent_sponsorship", { id }, person(STRANGER, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR])),
    ).rejects.toBeInstanceOf(NotFound);
    expect(await call("accept_agent_sponsorship", { id }, person(NOMINEE, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]))).toMatchObject({
      agent: { sponsor_sub: NOMINEE, nominee_sub: null, paused_at: null, pause_reason: null },
    });
  });

  it("keeps a person's pause through the sponsor's departure and the nominee's acceptance", async () => {
    const id = await activeAgent();
    await call("pause_cloud_agent", { id }, admin());
    expect(await call("remove_agent_sponsor", { id }, admin())).toMatchObject({ agent: { sponsor_sub: null, pause_reason: "paused" } });
    // No resume while nobody sponsors it.
    await expect(call("resume_cloud_agent", { id }, admin())).rejects.toMatchObject({ status: 409 });
    await call("nominate_agent_sponsor", { id, nominee_sub: NOMINEE }, admin());
    expect(await call("accept_agent_sponsorship", { id }, person(NOMINEE, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]))).toMatchObject({
      agent: { sponsor_sub: NOMINEE, pause_reason: "paused" },
    });
    expect(await call("resume_cloud_agent", { id }, admin())).toMatchObject({ outcome: "resumed", agent: { paused_at: null } });
  });
});

describe("a cloud agent's own token (as-fsy.3)", () => {
  it("carries principal_type agent, validates against the conformance claim schema, and holds nothing beyond its definition's grant", async () => {
    const id = await activeAgent();
    useFixtureSecret(id);
    // A grant row widened outside the definition's grant mints none of the extra.
    const row = agents.principals.get(id);
    if (row === undefined) throw new Error("no principal");
    agents.principals.set(id, { ...row, scopes: [...row.scopes, "crm:read"] });
    const answer = await clientCredentialsGrant(
      tokenDeps(),
      form({ grantType: "client_credentials", clientId: id, scope: "notes:read notes:write notes:owner crm:read" }),
    );
    const claims = KernelJwtClaimsSchema.parse(await verified(answer.access_token));
    expect(claims).toMatchObject({ sub: id, principal_type: "agent", scopes: ["notes:read", "notes:write"] });
    expect(claims.act).toBeUndefined();
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(300);
  });

  it("is refused while the agent is draft or retired", async () => {
    const hash = await register();
    const created = await call("create_cloud_agent", { definition_hash: hash, name: "note tidier", sponsor_sub: SPONSOR }, admin());
    const id = (created["agent"] as { id: string }).id;
    useFixtureSecret(id);
    const mint = () => clientCredentialsGrant(tokenDeps(), form({ grantType: "client_credentials", clientId: id, scope: "notes:read" }));
    expect((await refusal(mint())).code).toBe("invalid_grant");
    await call("activate_cloud_agent", { id }, admin());
    await expect(mint()).resolves.toMatchObject({ scope: "notes:read" });
    await call("retire_cloud_agent", { id }, admin());
    expect((await refusal(mint())).code).toBe("invalid_grant");
  });
});

describe("request records and envelopes (as-fsy.4)", () => {
  it("founds an envelope on the requester's request, snapshotting the roles it relies on", async () => {
    const id = await activeAgent();
    const out = await request(id);
    expect(out).toMatchObject({ mode: "on_request", required_roles: ["notes.user"] });
    const envelope = agents.envelopes.get(String(out["envelope_id"]));
    expect(envelope).toMatchObject({ agentId: id, requestId: out["request_id"], tenant: "default", capabilities: ["notes.write_note"] });
    expect(agents.requests.get(String(out["request_id"]))).toMatchObject({ requesterSub: REQUESTER, app: "notes" });
  });

  it("only narrows the definition: a set or read set past it, a far end date, or a requester relying on no role is refused", async () => {
    const id = await activeAgent();
    await expect(request(id, { capabilities: ["notes.delete_note"] })).rejects.toMatchObject({ status: 422 });
    await expect(request(id, { read_set: { resource_types: ["notes.note"], data_classes: ["restricted"] } })).rejects.toMatchObject({ status: 422 });
    await expect(request(id, { ends_at: new Date(clock.getTime() + 31 * 24 * 3600 * 1000).toISOString() })).rejects.toMatchObject({ status: 422 });
    grants.take(REQUESTER, "notes", "notes.user");
    await expect(request(id)).rejects.toMatchObject({ status: 403 });
  });

  it("answers introspection to an app the envelope names, with pause, demotion and revocation, and nothing to another", async () => {
    const id = await activeAgent();
    const envelopeId = String((await request(id))["envelope_id"]);
    const introspect = (sub = NOTES_SERVICE) =>
      call("introspect_agent_envelope", { envelope_id: envelopeId }, service(sub, [KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT])) as Promise<EnvelopeIntrospection & Record<string, unknown>>;

    const live = await introspect();
    expect(live).toMatchObject({
      active: true,
      agent_sub: id,
      requester_sub: REQUESTER,
      capabilities: ["notes.write_note"],
      paused: false,
      requester_roles: ["notes.user"],
      required_roles: ["notes.user"],
    });
    expect(await introspect(CRM_SERVICE)).toMatchObject({ active: false, agent_sub: "", capabilities: [] });

    await call("pause_cloud_agent", { id }, admin());
    expect(await introspect()).toMatchObject({ active: true, paused: true });
    grants.take(REQUESTER, "notes", "notes.user");
    expect(isDemoted(await introspect())).toBe(true);

    await call("revoke_agent_envelope", { envelope_id: envelopeId, reason: "take_over" }, person(REQUESTER, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    expect(await introspect()).toMatchObject({ active: false });
  });

  it("answers paused from a sponsor's removal until the nominee accepts, so the agent's next act stops", async () => {
    const id = await activeAgent();
    const envelopeId = String((await request(id))["envelope_id"]);
    const introspect = () =>
      call("introspect_agent_envelope", { envelope_id: envelopeId }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT])) as Promise<
        EnvelopeIntrospection & Record<string, unknown>
      >;
    await call("remove_agent_sponsor", { id }, admin());
    expect(await introspect()).toMatchObject({ active: true, paused: true });
    await call("nominate_agent_sponsor", { id, nominee_sub: NOMINEE }, admin());
    expect(await introspect()).toMatchObject({ paused: true });
    await call("accept_agent_sponsorship", { id }, person(NOMINEE, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]));
    expect(await introspect()).toMatchObject({ active: true, paused: false });
  });

  it("answers an expired envelope inactive", async () => {
    const id = await activeAgent();
    const envelopeId = String((await request(id))["envelope_id"]);
    clock = new Date(clock.getTime() + 8 * 24 * 3600 * 1000);
    const answer = await introspectEnvelope(stores, { envelopeId, callerApp: "notes", now: clock });
    expect(answer.active).toBe(false);
  });
});

describe("the per-act exchange and the envelope through every token path (as-fsy.4)", () => {
  async function founded() {
    const id = await activeAgent();
    useFixtureSecret(id);
    const out = await request(id);
    return { id, requestId: String(out["request_id"]), envelopeId: String(out["envelope_id"]) };
  }

  const exchange = (id: string, requestId: string, envelopeId: string, overrides: Partial<TokenRequest> = {}) =>
    handleTokenRequest(tokenDeps(), form({ clientId: id, requestId, envelopeId, ...overrides }));

  it("mints sub the agent, act.sub the requester and envelope_id, on a standing request record", async () => {
    const { id, requestId, envelopeId } = await founded();
    const answer = await exchange(id, requestId, envelopeId);
    const claims = KernelJwtClaimsSchema.parse(await verified(answer.access_token));
    expect(claims).toMatchObject({
      sub: id,
      principal_type: "agent",
      act: { sub: REQUESTER, principal_type: "user" },
      envelope_id: envelopeId,
      scopes: ["notes:read", "notes:write"],
    });
    expect(answer.refresh_token).toBeUndefined();
  });

  it("refuses another request, a revoked or expired envelope, and any other branch for an agent", async () => {
    const { id, requestId, envelopeId } = await founded();
    expect((await refusal(exchange(id, "arq_01K9OTHER000000000000000000", envelopeId))).code).toBe("invalid_grant");
    expect((await refusal(exchange(id, requestId, envelopeId, { actSub: REQUESTER }))).code).toBe("invalid_request");
    expect((await refusal(handleTokenRequest(tokenDeps(), form({ clientId: id, actSub: REQUESTER })))).code).toBe("invalid_request");
    expect((await refusal(handleTokenRequest(tokenDeps(), form({ clientId: id, subjectToken: "a-person-token" })))).code).toBe(
      "invalid_request",
    );
    expect((await refusal(exchange(NOTES_SERVICE, requestId, envelopeId))).code).toBe("invalid_request");
    clock = new Date(clock.getTime() + 8 * 24 * 3600 * 1000);
    expect((await refusal(exchange(id, requestId, envelopeId))).code).toBe("invalid_grant");
    clock = new Date();
    await call("revoke_agent_envelope", { envelope_id: envelopeId, reason: "revoked" }, person(REQUESTER, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    expect((await refusal(exchange(id, requestId, envelopeId))).code).toBe("invalid_grant");
  });

  it("copies envelope_id into a token derived on the subject-token branch, and refuses one whose envelope no longer stands", async () => {
    const { id, envelopeId } = await founded();
    const derive = () =>
      handleTokenRequest(
        tokenDeps({
          verifySubjectToken: async () => ({ sub: id, principalType: "agent", actSub: REQUESTER, envelopeId }),
        }),
        form({ clientId: NOTES_SERVICE, subjectToken: "the-agent-token", scope: "notes:read" }),
      );
    const claims = KernelJwtClaimsSchema.parse(await verified((await derive()).access_token));
    expect(claims).toMatchObject({ sub: NOTES_SERVICE, principal_type: "service", act: { sub: REQUESTER }, envelope_id: envelopeId });

    const mismatched = handleTokenRequest(
      tokenDeps({ verifySubjectToken: async () => ({ sub: id, principalType: "agent", actSub: STRANGER, envelopeId }) }),
      form({ clientId: NOTES_SERVICE, subjectToken: "the-agent-token", scope: "notes:read" }),
    );
    expect((await refusal(mismatched)).code).toBe("invalid_grant");
    const bare = handleTokenRequest(
      tokenDeps({ verifySubjectToken: async () => ({ sub: id, principalType: "agent", actSub: REQUESTER }) }),
      form({ clientId: NOTES_SERVICE, subjectToken: "the-agent-token", scope: "notes:read" }),
    );
    expect((await refusal(bare)).code).toBe("invalid_grant");
    await call("revoke_agent_envelope", { envelope_id: envelopeId, reason: "revoked" }, person(REQUESTER, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    expect((await refusal(derive())).code).toBe("invalid_grant");
  });

  it("holds the agent's call, a cross-app derived token's and an enqueued job's to the same envelope, audited with its mode and id", async () => {
    const { id, requestId, envelopeId } = await founded();
    const jwk = { ...(await exportJWK(signing.publicKey)), kid: signing.material.keyId, alg: "RS256", use: "sig" };
    const verifier = createKernelVerifier({
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      jwksUri: `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [jwk] }))}`,
      logger: { internal: () => undefined },
    });

    // The notes app: its envelope port is the kernel's introspection, for the notes app.
    const app = memoryRuntimePorts({ app: "notes" });
    app.ports.limiter = { take: async () => ({ allowed: true }) };
    const tokens = createMemoryAgentTokenPort({
      mint: async (args) =>
        (await exchange(args.agent_sub, args.request_id ?? "", args.envelope_id)).access_token,
    });
    const authority: AgentAuthorityPorts = {
      envelope: {
        introspect: async (args) => introspectEnvelope(stores, { envelopeId: args.envelope_id, callerApp: "notes", now: clock }),
        revoke: async () => undefined,
      },
      token: tokens,
      ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
      inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
    };
    app.ports.agent_authority = authority;
    const notes = new Registry();
    const note = (name: string, path: string) =>
      notes.define({
        name,
        title: name,
        summary: `Fixture ${name}.`,
        required_scope: "notes:write",
        side_effects: ["write"],
        audit_action: `notes.${name}`,
        data_class: "internal",
        resource_type: "notes.note",
        surfaces: ["rest", "job"],
        rest: { method: "POST", path, success: 201 },
        concurrency: { none: true, reason: "a fixture create" },
        reversal: { none: true, reason: "a fixture create" },
        failure_states: [],
        input: z.strictObject({}),
        output: z.strictObject({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      } as never);
    const write = note("write_note", "/v1/notes");
    const remove = note("delete_note", "/v1/note-deletions");
    const invoke = createInvoker(app.ports, { registry: notes });

    // The agent's own per-act token.
    const { access_token } = await authority.token.exchange({ request_id: requestId, envelope_id: envelopeId, agent_sub: id, audience: APP_AUDIENCE, correlation_id: "cor_01" });
    const agentCtx = await verifier.verify(access_token, "fresh");
    expect(agentCtx.envelope_id).toBe(envelopeId);
    await invoke(write, {}, agentCtx, meta);
    await expect(invoke(remove, {}, agentCtx, meta)).rejects.toMatchObject({ status: 403 });

    // A token the notes app derives from the agent's for a cross-app call.
    const derived = await handleTokenRequest(
      tokenDeps({ verifySubjectToken: async (token) => {
        const ctx = await verifier.verify(token, "fresh");
        return { sub: ctx.principal.sub, principalType: ctx.principal.type, actSub: ctx.acting_for.sub, ...(ctx.envelope_id === undefined ? {} : { envelopeId: ctx.envelope_id }) };
      } }),
      form({ clientId: NOTES_SERVICE, subjectToken: access_token, scope: "notes:write" }),
    );
    const derivedCtx = await verifier.verify(derived.access_token, "fresh");
    expect(derivedCtx).toMatchObject({ principal: { sub: NOTES_SERVICE, type: "service" }, envelope_id: envelopeId });
    await invoke(write, {}, derivedCtx, { ...meta, request_id: "req_02" });
    await expect(invoke(remove, {}, derivedCtx, { ...meta, request_id: "req_03" })).rejects.toMatchObject({ status: 403 });

    // An enqueued job keeps the envelope, exchanges under it, and runs held to it.
    const enqueued = enqueuedIdentity({ ...agentCtx, correlation_id: "cor_01" });
    expect(enqueued.envelope_id).toBe(envelopeId);
    const jobToken = await authority.token.exchange({
      request_id: requestId,
      envelope_id: enqueued.envelope_id ?? "",
      agent_sub: enqueued.principal_sub,
      audience: APP_AUDIENCE,
      correlation_id: enqueued.correlation_id,
    });
    const jobCtx = await verifier.verify(jobToken.access_token, "fresh");
    await runJob(
      { capability: "write_note", input: {}, ctx: jobCtx, correlation_id: enqueued.correlation_id },
      { registry: notes, invoke, newCorrelationId: () => "cor_new", newRequestId: () => "run_01", logger: { internal: () => undefined } },
    );

    const written = app.memory.rows.filter((row) => row.action === "notes.write_note");
    expect(written).toHaveLength(3);
    for (const row of written) {
      expect(row).toMatchObject({ result: "success", acting_for: { sub: REQUESTER }, extra: { authority_mode: "on_request", envelope_id: envelopeId } });
    }
    expect(written.map((row) => row.principal.type)).toEqual(["agent", "service", "agent"]);
    expect(app.memory.rows.filter((row) => row.action === "notes.delete_note").map((row) => row.denied_reason)).toEqual([
      "out_of_scope",
      "out_of_scope",
    ]);

    // A pause stops the next act, with no token revoked.
    await call("pause_cloud_agent", { id }, admin());
    await expect(invoke(write, {}, agentCtx, { ...meta, request_id: "req_04" })).rejects.toMatchObject({ status: 503 });
  });
});

describe("the inbox's view of the agent registry (as-fsy.3, as-fsy.6)", () => {
  /** An inbox store that knows every fixture person, each with a role on notes, and no requester role. */
  const inboxStore = (withRequesterRole: boolean) =>
    ({
      isKernelUser: async (sub: string) => !sub.startsWith("agt_"),
      rolesOf: async (sub: string) => (sub === REQUESTER && !withRequesterRole ? [] : ["notes.user"]),
    }) as unknown as InboxStore;

  it("refuses a cloud agent, any agt_ subject, as a confirmer, and falls a handoff back to the sponsor now", async () => {
    const id = await activeAgent();
    const directory = createCloudAgentDirectory(agents);
    expect(await directory.isCloudAgent(id)).toBe(true);
    expect(await directory.isCloudAgent("agt_01K9UNKNOWN000000000000000")).toBe(true);
    expect(await directory.isCloudAgent(SPONSOR)).toBe(false);

    const item = { app: "notes", agentSub: id, requesterSub: REQUESTER, confirmerRole: "notes.user", fourEyes: false };
    expect(await confirmerRefusal(inboxStore(true), directory, { ...item, agentSub: undefined }, id)).toBe("confirmer_is_agent");
    expect(await confirmerRefusal(inboxStore(true), directory, item, SPONSOR)).toBeUndefined();

    // `CAP-30f`: the requester holds no role on the app any more, and a demoted requester keeps the lapse handoff.
    expect(await handoffRecipient(inboxStore(false), directory, item)).toBe(REQUESTER);
    expect(await handoffRecipient(inboxStore(false), directory, { ...item, path: "mandated" })).toBe(REQUESTER);
    // Once the kernel no longer holds the requester, it goes to the sponsor of the moment.
    const gone = { ...inboxStore(false), isKernelUser: async (sub: string) => sub !== REQUESTER && !sub.startsWith("agt_") } as unknown as InboxStore;
    expect(await handoffRecipient(gone, directory, item)).toBe(SPONSOR);
    await call("remove_agent_sponsor", { id }, admin());
    expect(await handoffRecipient(gone, directory, item)).toBeUndefined();
    await call("nominate_agent_sponsor", { id, nominee_sub: NOMINEE }, admin());
    await call("accept_agent_sponsorship", { id }, person(NOMINEE, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]));
    expect(await handoffRecipient(gone, directory, item)).toBe(NOMINEE);
  });

  it("routes an own-account or mitigation handoff to the sponsor, else a kernel admin (CAP-30f)", async () => {
    const id = await activeAgent();
    const directory = createCloudAgentDirectory(agents, { kernelAdmin: async () => ADMIN });
    const item = { agentSub: id, requesterSub: REQUESTER };
    for (const path of ["own_account", "mitigation"] as const) {
      expect(await handoffRecipient(inboxStore(true), directory, { ...item, path })).toBe(SPONSOR);
    }
    await call("remove_agent_sponsor", { id }, admin());
    for (const path of ["own_account", "mitigation"] as const) {
      expect(await handoffRecipient(inboxStore(true), directory, { ...item, path })).toBe(ADMIN);
    }
    // On request the requester still takes it.
    expect(await handoffRecipient(inboxStore(true), directory, { ...item, path: "on_request" })).toBe(REQUESTER);
    // With no kernel admin known, there is no one past the sponsor.
    expect(await handoffRecipient(inboxStore(true), createCloudAgentDirectory(agents), { ...item, path: "own_account" })).toBeUndefined();
  });

  it("routes an agent task's handoff to the sponsor now when the kernel no longer holds the requester", async () => {
    const id = await activeAgent();
    const directory = createCloudAgentDirectory(agents);
    const people = new Set([REQUESTER, SPONSOR, NOMINEE]);
    const held: NewInboxItem[] = [];
    const store = {
      boundAppOf: async () => "notes",
      isKernelUser: async (sub: string) => people.has(sub),
      rolesOf: async () => [],
      insert: async (row: NewInboxItem) => {
        held.push(row);
        return { row, inserted: true };
      },
    } as unknown as InboxStore;
    const post = (ref: string) =>
      postInboxItem(store, directory, {
        serviceId: NOTES_SERVICE,
        now: clock,
        item: {
          kind: "handoff",
          app: "notes",
          ref_id: ref,
          rendered: "The agent task stopped; the ask and its next step are attached.",
          recipient_sub: REQUESTER,
          deadline: new Date(clock.getTime() + 86_400_000),
          handoff: { ask: "Chase the overdue note.", collected: "The note.", found: "It is overdue.", why_stopped: "The requester left.", recommended_step: "Chase it." },
          agent_sub: id,
          requester_sub: REQUESTER,
          correlation_id: "cor_handoff",
        },
      });

    // A requester the kernel holds receives it, with a role on the app or without one.
    await post("task_held");
    expect(held.at(-1)?.recipientSub).toBe(REQUESTER);

    people.delete(REQUESTER);
    await post("task_requester_gone");
    expect(held.at(-1)).toMatchObject({ kind: "handoff", recipientSub: SPONSOR, requesterSub: REQUESTER, agentSub: id });

    // No sponsor and no accepted nominee: nobody holds it, and the post is refused for the caller to raise.
    await call("remove_agent_sponsor", { id }, admin());
    await expect(post("task_unrouted")).rejects.toBeInstanceOf(NotFound);
    await call("nominate_agent_sponsor", { id, nominee_sub: NOMINEE }, admin());
    await call("accept_agent_sponsorship", { id }, person(NOMINEE, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]));
    await post("task_nominee");
    expect(held.at(-1)?.recipientSub).toBe(NOMINEE);
  });
});

describe("mandated and own-account envelopes (as-8wp.5, IDN-14c, IDN-14d, AUTHZ-15)", () => {
  /** The notes app's capabilities with their scopes, so a mode's token takes the covered ones (`JWT-17`). */
  const NOTES_WITH_CAPABILITIES = {
    ...NOTES_APP,
    capabilities: [
      { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write" },
      { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read" },
    ],
  };
  const MODES_DEFINITION = {
    ...DEFINITION,
    version: "3.0.0",
    authority_modes: ["on_request", "mandated", "own_account"] as ("on_request" | "mandated" | "own_account")[],
    own_account_capabilities: ["notes.list_notes"],
  };
  const open = (name: string, input: Record<string, unknown>, sub = NOTES_SERVICE) => call(name, input, service(sub, [KERNEL_SCOPES.AGENT_ENVELOPE_OPEN]));
  const introspect = (envelopeId: string) =>
    call("introspect_agent_envelope", { envelope_id: envelopeId }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT])) as Promise<
      EnvelopeIntrospection & Record<string, unknown>
    >;
  let mandates: MemoryMandateStore;

  beforeEach(() => {
    configureFixtureIdentity({ apps: [NOTES_WITH_CAPABILITIES] });
    mandates = memoryMandateStore(agents);
    stores = memoryAgentCapabilityStores({ agents, grants, mandates, bindings: { [NOTES_SERVICE]: "notes", [CRM_SERVICE]: "crm" } });
  });

  async function modesAgent(): Promise<{ id: string; hash: string }> {
    // The bounds schema a worker's narrowed bounds are held to (`IDN-14e`).
    const mandate_bounds = { "notes.write_note": { type: "object", properties: { max_notes: { type: "integer", minimum: 1 } }, required: ["max_notes"] } };
    const out = await call("register_agent_definition", { definition: MODES_DEFINITION, grant: AGENT_GRANT, mandate_bounds }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]));
    const hash = String(out["hash"]);
    const created = await call("create_cloud_agent", { definition_hash: hash, name: "mode keeper", sponsor_sub: SPONSOR }, admin());
    const id = String((created["agent"] as { id: string }).id);
    await call("activate_cloud_agent", { id }, admin());
    useFixtureSecret(id);
    return { id, hash };
  }

  /** A mandate the requester signed for the agent, as the signing page leaves it: active, its roles snapshotted. */
  async function signedMandate(
    agentId: string,
    hash: string,
    options: {
      id?: string;
      predecessorId?: string;
      notBefore?: Date;
      entries?: string[];
      targets?: { resource_type: string; id: string; snapshot_sha256: string }[];
      taskLimits?: { max_concurrent_tasks: number; max_tasks_per_day: number };
    } = {},
  ) {
    const id = options.id ?? `mdt_${String(Math.floor(Math.random() * 1e9)).padStart(26, "0").slice(0, 26)}`;
    const notBefore = options.notBefore ?? new Date(clock.getTime() - 60_000);
    const notAfter = new Date(clock.getTime() + 10 * 24 * 3600 * 1000);
    const grant = {
      version: 1,
      grantor_sub: REQUESTER,
      agents: { definition_name: MODES_DEFINITION.name, definition_hash: hash, agent_ids: [agentId] },
      entries: (options.entries ?? ["notes.write_note"]).map((capability) => ({
        capability,
        bounds_schema_sha256: "0".repeat(64),
        bounds: { max_notes: 5 },
        targets: options.targets ?? [],
        caps: [],
        mitigation: [],
      })),
      caps: [],
      releasable_slots: [{ resource_type: "notes.note", field: "title" }],
      assurance: "strict",
      task_limits: { max_concurrent_tasks: 1, max_tasks_per_day: 10, ...options.taskLimits, max_rounds_per_task: 10, wall_clock_seconds: 600 },
      not_before: notBefore.toISOString(),
      not_after: notAfter.toISOString(),
      notification: "each_act",
      read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
    } as unknown as MandateGrant;
    const predecessor = options.predecessorId === undefined ? undefined : await mandates.find(options.predecessorId);
    await mandates.insert({
      id,
      chainId: predecessor?.chainId ?? id,
      predecessorId: options.predecessorId,
      grantorSub: REQUESTER,
      definitionName: MODES_DEFINITION.name,
      definitionHash: hash,
      agentIds: [agentId],
      grant,
      grantSha256: "1".repeat(64),
      notBefore,
      notAfter,
      challengeId: `mch_${id}`,
      challengeExpiresAt: new Date(clock.getTime() + 86_400_000),
      createdBy: REQUESTER,
      createdAt: clock,
    });
    if (options.predecessorId !== undefined) await mandates.markReplaced(options.predecessorId);
    await mandates.sign(id, { challengeId: `mch_${id}`, at: clock, requiredRoles: ["notes.user"], reviewDueAt: new Date(clock.getTime() + 90 * 86_400_000) });
    return { id, notAfter };
  }

  it("refuses a mandated task past the mandate's max_concurrent_tasks or max_tasks_per_day (task_limits)", async () => {
    const { id, hash } = await modesAgent();
    const mandate = await signedMandate(id, hash, { taskLimits: { max_concurrent_tasks: 1, max_tasks_per_day: 2 } });
    const first = await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" });
    await expect(open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_02" })).rejects.toMatchObject({ status: 409 });
    // Its first task ended, the chain runs a second; the day's third is refused though none runs.
    await call("revoke_agent_envelope", { envelope_id: String(first["envelope_id"]), reason: "take_over" }, person(REQUESTER, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    const second = await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_02" });
    await call("revoke_agent_envelope", { envelope_id: String(second["envelope_id"]), reason: "take_over" }, person(REQUESTER, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    await expect(open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_03" })).rejects.toMatchObject({ status: 409 });
  });

  it("opens a mandated envelope for a covered agent and one task, expiring at its wall-clock limit, and introspects its entries and grantor", async () => {
    const { id, hash } = await modesAgent();
    const mandate = await signedMandate(id, hash);
    const opened = await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" });
    // `task_limits.wall_clock_seconds` (600), well inside `not_after`.
    expect(opened).toMatchObject({ mode: "mandated", authority_id: mandate.id, capabilities: ["notes.write_note"], expires_at: new Date(clock.getTime() + 600_000).toISOString() });
    const answer = await introspect(String(opened["envelope_id"]));
    expect(answer).toMatchObject({
      active: true,
      mode: "mandated",
      authority_id: mandate.id,
      request_id: mandate.id,
      accountable_sub: REQUESTER,
      requester_sub: REQUESTER,
      accountable_roles: ["notes.user"],
      required_roles: ["notes.user"],
      entries: [{ capability: "notes.write_note", bounds: { max_notes: 5 }, targets: [], slots: [{ resource_type: "notes.note", field: "title" }], mitigation: [] }],
      mandate: { id: mandate.id, state: "active" },
    });
    expect(isDemoted(answer)).toBe(false);
    // The open is audited under the calling app, naming the mandate and the task.
    expect(rows.at(-2)).toMatchObject({ action: "kernel.open_mandated_envelope", extra: { "kernel.mandate_id": mandate.id, "kernel.task_id": "tsk_01" } });
  });

  it("refuses an agent the mandate does not cover, another app, and a mandate no longer active", async () => {
    const { id, hash } = await modesAgent();
    const other = await modesAgent();
    const mandate = await signedMandate(id, hash);
    await expect(open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: other.id, task_id: "tsk_01" })).rejects.toMatchObject({ status: 404 });
    await expect(open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" }, CRM_SERVICE)).rejects.toMatchObject({ status: 404 });
    await mandates.revoke(mandate.id, REQUESTER, clock);
    await expect(open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" })).rejects.toMatchObject({ status: 409 });
  });

  it("answers inactive before not_before and once the mandate is revoked, and reports a grantor demoted below required_roles", async () => {
    const { id, hash } = await modesAgent();
    const later = await signedMandate(id, hash, { notBefore: new Date(clock.getTime() + 3600_000) });
    const early = String((await open("open_mandated_envelope", { mandate_id: later.id, agent_id: id, task_id: "tsk_01" }))["envelope_id"]);
    expect(await introspect(early)).toMatchObject({ active: false, mandate: { state: "active" } });

    const mandate = await signedMandate(id, hash);
    const envelopeId = String((await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_02" }))["envelope_id"]);
    grants.take(REQUESTER, "notes", "notes.user");
    expect(isDemoted(await introspect(envelopeId))).toBe(true);
    grants.give(REQUESTER, "notes", "notes.user");
    await mandates.revoke(mandate.id, REQUESTER, clock);
    expect(await introspect(envelopeId)).toMatchObject({ active: false, mandate: { state: "revoked" } });
  });

  it("answers a replaced mandate's envelope with its replacement's entries for the app to compare, and takes replaced_wider", async () => {
    const { id, hash } = await modesAgent();
    const first = await signedMandate(id, hash);
    const envelopeId = String((await open("open_mandated_envelope", { mandate_id: first.id, agent_id: id, task_id: "tsk_01" }))["envelope_id"]);
    const second = await signedMandate(id, hash, { predecessorId: first.id, entries: ["notes.write_note", "notes.list_notes"] });
    const answer = await introspect(envelopeId);
    expect(answer).toMatchObject({
      active: true,
      mandate: { id: first.id, state: "replaced", replacement: { id: second.id, state: "active" } },
    });
    expect(answer.mandate?.replacement?.entries.map((entry) => entry.capability)).toEqual(["notes.write_note", "notes.list_notes"]);
    await call("revoke_agent_envelope", { envelope_id: envelopeId, reason: "replaced_wider" }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]));
    expect(agents.envelopes.get(envelopeId)).toMatchObject({ revokedReason: "replaced_wider" });
  });

  it("exchanges a mandated act founded on the mandate: sub the agent, act.sub the grantor, the covered capabilities' scopes", async () => {
    const { id, hash } = await modesAgent();
    const mandate = await signedMandate(id, hash);
    const envelopeId = String((await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" }))["envelope_id"]);
    const answer = await handleTokenRequest(tokenDeps({ mandates }), form({ clientId: id, mandateId: mandate.id, envelopeId }));
    expect(KernelJwtClaimsSchema.parse(await verified(answer.access_token))).toMatchObject({
      sub: id,
      principal_type: "agent",
      act: { sub: REQUESTER, principal_type: "user" },
      envelope_id: envelopeId,
      scopes: ["notes:write"],
    });
    // The founding record as the mode names it, and nothing else.
    expect((await refusal(handleTokenRequest(tokenDeps({ mandates }), form({ clientId: id, requestId: mandate.id, envelopeId })))).code).toBe("invalid_grant");
    expect((await refusal(handleTokenRequest(tokenDeps({ mandates }), form({ clientId: id, envelopeId })))).code).toBe("invalid_grant");
    await mandates.revoke(mandate.id, REQUESTER, clock);
    expect((await refusal(handleTokenRequest(tokenDeps({ mandates }), form({ clientId: id, mandateId: mandate.id, envelopeId })))).code).toBe("invalid_grant");
  });

  it("exchanges a mitigation envelope after its mandate ended for its mitigation acts' scopes alone, refusing a wider ask (JWT-17, CAP-31c)", async () => {
    const { id, hash } = await modesAgent();
    const mandate = await signedMandate(id, hash);
    const actEnvelope = String((await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_01" }))["envelope_id"]);
    // The act's reservation recorded one cleanup act, a read-scoped one; the mitigation envelope carries it alone.
    const reservationId = "rsv_01K9MXTXGATX0N000000000000";
    const mitigationEnvelope = "env_01K9MXTXGATX0N000000000000";
    const act = agents.envelopes.get(actEnvelope)!;
    agents.envelopes.set(mitigationEnvelope, { ...act, id: mitigationEnvelope, capabilities: ["notes.list_notes"], expiresAt: new Date(clock.getTime() + 3600_000) });
    agents.mitigationReservationOf = async (envelope) => (envelope === mitigationEnvelope ? reservationId : undefined);
    agents.findActReservation = async (reservation) =>
      reservation === reservationId
        ? { id: reservationId, app: "notes", agentSub: id, envelopeId: actEnvelope, state: "settled", mitigation: { capabilities: ["notes.list_notes"] } }
        : undefined;
    await mandates.revoke(mandate.id, REQUESTER, clock);

    const exchange = (scope: string, envelope = mitigationEnvelope) =>
      handleTokenRequest(tokenDeps({ mandates }), form({ clientId: id, mandateId: mandate.id, envelopeId: envelope, scope }));
    // The act's own envelope ended with the mandate; the mitigation envelope stands through it.
    expect((await refusal(exchange("notes:read", actEnvelope))).code).toBe("invalid_grant");
    expect((await refusal(exchange("notes:read notes:write"))).code).toBe("invalid_scope");
    expect((await refusal(exchange("notes:write"))).code).toBe("invalid_scope");
    expect(KernelJwtClaimsSchema.parse(await verified((await exchange("notes:read")).access_token))).toMatchObject({
      sub: id,
      principal_type: "agent",
      act: { sub: REQUESTER, principal_type: "user" },
      envelope_id: mitigationEnvelope,
      scopes: ["notes:read"],
    });
  });

  it("opens an own-account envelope at the definition's wall-clock limit, answered for by the sponsor, and exchanges it with no act", async () => {
    const { id } = await modesAgent();
    const opened = await open("open_own_account_envelope", { agent_id: id, task_id: "tsk_own" });
    expect(opened).toMatchObject({
      mode: "own_account",
      authority_id: id,
      capabilities: ["notes.list_notes"],
      expires_at: new Date(clock.getTime() + MODES_DEFINITION.limits.wall_clock_seconds * 1000).toISOString(),
    });
    const envelopeId = String(opened["envelope_id"]);
    expect(await introspect(envelopeId)).toMatchObject({
      active: true,
      mode: "own_account",
      authority_id: id,
      accountable_sub: SPONSOR,
      accountable_roles: [],
      required_roles: [],
    });
    const answer = await handleTokenRequest(tokenDeps(), form({ clientId: id, envelopeId }));
    const claims = KernelJwtClaimsSchema.parse(await verified(answer.access_token));
    expect(claims).toMatchObject({ sub: id, principal_type: "agent", envelope_id: envelopeId, scopes: ["notes:read"] });
    expect((claims as Record<string, unknown>)["act"]).toBeUndefined();
    expect((await refusal(handleTokenRequest(tokenDeps(), form({ clientId: id, requestId: "arq_01K9OTHER000000000000000000", envelopeId })))).code).toBe(
      "invalid_grant",
    );
  });

  it("refuses an own-account capability the definition does not offer at registration, and an own-account open for a definition without the mode", async () => {
    await expect(
      call(
        "register_agent_definition",
        { definition: { ...MODES_DEFINITION, version: "3.1.0", own_account_capabilities: ["notes.delete_note"] }, grant: AGENT_GRANT },
        service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]),
      ),
    ).rejects.toMatchObject({ status: 422 });
    const id = await activeAgent();
    await expect(open("open_own_account_envelope", { agent_id: id, task_id: "tsk_own" })).rejects.toMatchObject({ status: 409 });
  });

  describe("a mandated worker's narrowed entries (as-8wp.6, IDN-14e)", () => {
    const RUN_A = { resource_type: "notes.note", id: "note_run_a", snapshot_sha256: "a".repeat(64) };
    const RUN_B = { resource_type: "notes.note", id: "note_run_b", snapshot_sha256: "b".repeat(64) };

    async function mandatedOrchestrator(): Promise<string> {
      const { id, hash } = await modesAgent();
      const mandate = await signedMandate(id, hash, { targets: [RUN_A, RUN_B] });
      return String((await open("open_mandated_envelope", { mandate_id: mandate.id, agent_id: id, task_id: "tsk_orchestrator" }))["envelope_id"]);
    }
    const worker = (parent: string, task: string, entries?: unknown[]) =>
      open("open_worker_envelope", { parent_envelope_id: parent, task_id: task, orchestrator_task_id: "tsk_orchestrator", ...(entries === undefined ? {} : { entries }) });

    it("lays an asked {} over the orchestrator's bounds, and refuses emptied targets and bounds outside the stored schema", async () => {
      const parent = await mandatedOrchestrator();
      const kept = await worker(parent, "tsk_orchestrator:r1:c0:worker", [{ capability: "notes.write_note", bounds: {} }]);
      expect(await introspect(String(kept["envelope_id"]))).toMatchObject({ entries: [{ bounds: { max_notes: 5 }, targets: [RUN_A, RUN_B] }] });
      // An empty target list is unrestricted: it never narrows the orchestrator's two.
      await expect(worker(parent, "tsk_orchestrator:r2:c0:worker", [{ capability: "notes.write_note", targets: [] }])).rejects.toMatchObject({ status: 422 });
      // No larger than 5, yet below the schema's floor of 1.
      await expect(worker(parent, "tsk_orchestrator:r3:c0:worker", [{ capability: "notes.write_note", bounds: { max_notes: 0 } }])).rejects.toMatchObject({ status: 422 });
    });

    it("stores each kept entry's narrowed bounds and targets, which introspection answers in place of the orchestrator's", async () => {
      const parent = await mandatedOrchestrator();
      const opened = await worker(parent, "tsk_orchestrator:r1:c0:worker", [
        { capability: "notes.write_note", bounds: { max_notes: 1 }, targets: [{ resource_type: "notes.note", id: RUN_A.id }] },
      ]);
      const answer = await introspect(String(opened["envelope_id"]));
      expect(answer).toMatchObject({ active: true, mode: "mandated", entries: [{ capability: "notes.write_note", bounds: { max_notes: 1 }, targets: [RUN_A] }] });
      // The orchestrator keeps its own.
      expect(await introspect(parent)).toMatchObject({ entries: [{ bounds: { max_notes: 5 }, targets: [RUN_A, RUN_B] }] });
      // Left out, an entry keeps the orchestrator's bounds and targets.
      const whole = await worker(parent, "tsk_orchestrator:r1:c1:worker");
      expect(await introspect(String(whole["envelope_id"]))).toMatchObject({ entries: [{ bounds: { max_notes: 5 }, targets: [RUN_A, RUN_B] }] });
    });

    it("refuses a wider entry 422: looser bounds, a target the orchestrator does not hold, an entry it does not keep", async () => {
      const parent = await mandatedOrchestrator();
      const before = agents.envelopes.size;
      for (const entries of [
        [{ capability: "notes.write_note", bounds: { max_notes: 6 } }],
        [{ capability: "notes.write_note", bounds: { max_notes: 1, extra: true } }],
        [{ capability: "notes.write_note", targets: [{ resource_type: "notes.note", id: "note_elsewhere" }] }],
        [{ capability: "notes.list_notes" }],
      ]) {
        await expect(worker(parent, `tsk_wide_${String(agents.envelopes.size)}`, entries)).rejects.toMatchObject({ status: 422 });
      }
      expect(agents.envelopes.size).toBe(before);
    });

    it("never widens a narrowed worker to a replacement's entries: the replacement reads with only the worker's own targets", async () => {
      const { id, hash } = await modesAgent();
      const first = await signedMandate(id, hash, { targets: [RUN_A, RUN_B] });
      const parent = String((await open("open_mandated_envelope", { mandate_id: first.id, agent_id: id, task_id: "tsk_orchestrator" }))["envelope_id"]);
      const narrowed = await worker(parent, "tsk_orchestrator:r3:c0:worker", [
        { capability: "notes.write_note", targets: [{ resource_type: "notes.note", id: RUN_A.id }] },
      ]);
      const RUN_C = { resource_type: "notes.note", id: "note_run_c", snapshot_sha256: "c".repeat(64) };
      await signedMandate(id, hash, { predecessorId: first.id, targets: [RUN_A, RUN_B, RUN_C] });
      const answer = await introspect(String(narrowed["envelope_id"]));
      expect(answer.mandate).toMatchObject({ state: "replaced", replacement: { state: "active", entries: [{ capability: "notes.write_note", targets: [RUN_A] }] } });
      // The orchestrator reads the replacement whole.
      expect((await introspect(parent)).mandate?.replacement?.entries).toMatchObject([{ targets: [RUN_A, RUN_B, RUN_C] }]);
    });

    it("answers a retried open of the same worker task with the envelope it opened, and locks the orchestrator's row for each open", async () => {
      const parent = await mandatedOrchestrator();
      const first = await worker(parent, "tsk_orchestrator:r2:c0:worker");
      const again = await worker(parent, "tsk_orchestrator:r2:c0:worker");
      expect(again["envelope_id"]).toBe(first["envelope_id"]);
      expect((await agents.childEnvelopes(parent)).map((row) => row.id)).toEqual([first["envelope_id"]]);
      expect(agents.locks.filter((id) => id === parent)).toHaveLength(2);
    });
  });
});

describe("a fleet of one definition (as-8wp.6, IDN-13, CAP-25)", () => {
  const sponsor = () => person(SPONSOR, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]);
  const fleetOf = (count: number) =>
    Array.from({ length: count }, (_, n) => ({ name: `fleet agent ${String(n + 1)}`, sponsor_sub: SPONSOR, maintainer_sub: MAINTAINER }));

  async function fleet(count: number): Promise<{ hash: string; ids: string[] }> {
    const hash = await register();
    const created = await call("create_cloud_agent", { definition_hash: hash, agents: fleetOf(count) }, admin());
    const ids = (created["agents"] as { agent: { id: string } }[]).map((one) => one.agent.id);
    await call("activate_cloud_agent", { agents: ids }, admin());
    return { hash, ids };
  }

  it("creates and activates up to 100 agents of one definition in one call, in order, each secret once", async () => {
    const hash = await register();
    const created = await call("create_cloud_agent", { definition_hash: hash, agents: fleetOf(3) }, admin());
    const made = created["agents"] as { agent: { id: string; name: string; lifecycle: string }; client_secret: string }[];
    expect(made.map((one) => [one.agent.name, one.agent.lifecycle])).toEqual([
      ["fleet agent 1", "draft"],
      ["fleet agent 2", "draft"],
      ["fleet agent 3", "draft"],
    ]);
    expect(new Set(made.map((one) => one.client_secret)).size).toBe(3);
    for (const one of made) expect(one.client_secret).toMatch(/^[0-9a-f]{64}$/);
    expect(stores.budgets.map((budget) => budget.agent_sub)).toEqual(made.map((one) => one.agent.id));
    // Every secret is returned once and never audited (`SEC-05`).
    for (const one of made) expect(JSON.stringify(rows)).not.toContain(one.client_secret);

    const ids = made.map((one) => one.agent.id);
    const activated = await call("activate_cloud_agent", { agents: ids }, admin());
    expect((activated["agents"] as { agent: { id: string }; outcome: string }[]).map((one) => [one.agent.id, one.outcome])).toEqual(
      ids.map((id) => [id, "activated"]),
    );
    // The single-agent input stands beside the batch, and both at once is refused.
    expect(await call("activate_cloud_agent", { id: ids[0] }, admin())).toMatchObject({ outcome: "already_active" });
    await expect(call("activate_cloud_agent", { id: ids[0], agents: ids }, admin())).rejects.toMatchObject({ status: 422 });
    await expect(
      call("create_cloud_agent", { definition_hash: hash, name: "one", sponsor_sub: SPONSOR, agents: fleetOf(1) }, admin()),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a batch of 101 before validation, creating nothing (CAP-25)", async () => {
    const hash = await register();
    await expect(call("create_cloud_agent", { definition_hash: hash, agents: fleetOf(101) }, admin())).rejects.toMatchObject({ status: 429 });
    expect(agents.agents.size).toBe(0);
    await expect(
      call("activate_cloud_agent", { agents: Array.from({ length: 101 }, () => "agt_01K9AAAAAAAAAAAAAAAAAAAAAA") }, admin()),
    ).rejects.toMatchObject({ status: 429 });
    const created = await call("create_cloud_agent", { definition_hash: hash, agents: fleetOf(100) }, admin());
    expect(created["agents"]).toHaveLength(100);
  });

  it("is all or nothing: one unknown person or agent and nothing of the batch is written", async () => {
    const hash = await register();
    const agentsBefore = agents.agents.size;
    await expect(
      call("create_cloud_agent", { definition_hash: hash, agents: [...fleetOf(2), { name: "stray", sponsor_sub: "usr_unknown" }] }, admin()),
    ).rejects.toMatchObject({ status: 422 });
    expect(agents.agents.size).toBe(agentsBefore);
    const created = await call("create_cloud_agent", { definition_hash: hash, agents: fleetOf(2) }, admin());
    const ids = (created["agents"] as { agent: { id: string } }[]).map((one) => one.agent.id);
    await call("retire_cloud_agent", { id: ids[1] }, admin());
    await expect(call("activate_cloud_agent", { agents: ids }, admin())).rejects.toMatchObject({ status: 409 });
    expect(agents.agents.get(ids[0] ?? "")?.lifecycle).toBe("draft");
  });

  it("pauses every active agent of a definition, any version, ends their envelopes paused_definition, and pauses no later agent", async () => {
    const { ids } = await fleet(2);
    // Another version of the same definition is the same fleet.
    const v2 = await call(
      "register_agent_definition",
      { definition: { ...DEFINITION, version: "2.0.0" }, grant: AGENT_GRANT },
      service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]),
    );
    const other = await call("create_cloud_agent", { definition_hash: v2["hash"], name: "v2 agent", sponsor_sub: SPONSOR }, admin());
    const otherId = String((other["agent"] as { id: string }).id);
    await call("activate_cloud_agent", { id: otherId }, admin());
    const first = ids[0] ?? "";
    await call("pause_cloud_agent", { id: first }, admin());
    const requested = await request(ids[1] ?? "");
    const envelopeId = String(requested["envelope_id"]);

    const paused = await call("pause_cloud_agent", { app: DEFINITION.app, definition_name: DEFINITION.name }, sponsor());
    expect((paused["agents"] as { agent: { id: string }; outcome: string; envelopes_revoked: number }[]).map((one) => [one.agent.id, one.outcome, one.envelopes_revoked])).toEqual(
      [
        [first, "already_paused", 0],
        [ids[1], "paused", 1],
        [otherId, "paused", 0],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(agents.envelopes.get(envelopeId)).toMatchObject({ revokedReason: "paused_definition" });
    expect(
      await introspectEnvelope(stores, { envelopeId, callerApp: "notes", now: clock }),
    ).toMatchObject({ active: false, paused: true });

    // An agent created afterwards is not paused, and nothing resumes by definition.
    const later = await call("create_cloud_agent", { definition_hash: v2["hash"], name: "later agent", sponsor_sub: SPONSOR }, admin());
    const laterId = String((later["agent"] as { id: string }).id);
    await call("activate_cloud_agent", { id: laterId }, admin());
    expect(agents.agents.get(laterId)?.pausedAt).toBeUndefined();
    await expect(call("resume_cloud_agent", { definition_name: DEFINITION.name }, admin())).rejects.toMatchObject({ status: 422 });
  });

  it("is a kernel admin's, or a sponsor's or maintainer's of every active agent of the definition; anyone else is forbidden", async () => {
    const { hash, ids } = await fleet(2);
    const foreign = await call("create_cloud_agent", { definition_hash: hash, name: "nominee's agent", sponsor_sub: NOMINEE }, admin());
    const foreignId = String((foreign["agent"] as { id: string }).id);
    await call("activate_cloud_agent", { id: foreignId }, admin());
    await expect(call("pause_cloud_agent", { app: DEFINITION.app, definition_name: DEFINITION.name }, sponsor())).rejects.toMatchObject({ status: 403 });
    await expect(
      call("pause_cloud_agent", { app: DEFINITION.app, definition_name: DEFINITION.name }, person(STRANGER, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR])),
    ).rejects.toMatchObject({ status: 403 });
    for (const id of [...ids, foreignId]) expect(agents.agents.get(id)?.pausedAt).toBeUndefined();
    const paused = await call("pause_cloud_agent", { app: DEFINITION.app, definition_name: DEFINITION.name }, admin());
    expect(paused["agents"]).toHaveLength(3);
    await expect(call("pause_cloud_agent", { id: ids[0], definition_name: DEFINITION.name }, admin())).rejects.toMatchObject({ status: 422 });
    // A definition is named with its app: two apps may name theirs alike.
    await expect(call("pause_cloud_agent", { definition_name: DEFINITION.name }, admin())).rejects.toMatchObject({ status: 422 });
  });
});

describe("a worker task's envelope (as-8wp.6, IDN-14e)", () => {
  const WORKER_DEFINITION = {
    ...DEFINITION,
    version: "4.0.0",
    authority_modes: ["on_request", "own_account"] as ("on_request" | "own_account")[],
    offered_capabilities: ["notes.write_note", "notes.list_notes", "notes.read_note"],
    own_account_capabilities: ["notes.write_note", "notes.list_notes"],
    read_set: { resource_types: ["notes.note", "notes.folder"], data_classes: ["internal", "confidential"] },
  } as typeof DEFINITION;
  const open = (name: string, input: Record<string, unknown>, sub = NOTES_SERVICE) => call(name, input, service(sub, [KERNEL_SCOPES.AGENT_ENVELOPE_OPEN]));
  /** The agent's UTC-day remaining and each orchestrator task's bucket, in memory. */
  let remaining: number | undefined;
  let taskBuckets: Map<string, number>;

  beforeEach(() => {
    remaining = 5_000;
    taskBuckets = new Map();
    stores.ledger = {
      agentDayRemaining: async () => remaining,
      taskBucketLimit: async ({ app, taskId, currency }) => taskBuckets.get(`${app}/${taskId}:${currency}`),
      openTaskBucket: async ({ app, taskId, currency, limitMicro }) => {
        taskBuckets.set(`${app}/${taskId}:${currency}`, limitMicro);
      },
    };
  });

  async function orchestrator(): Promise<{ agentId: string; envelopeId: string; exp: string }> {
    const out = await call("register_agent_definition", { definition: WORKER_DEFINITION, grant: AGENT_GRANT }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]));
    const created = await call("create_cloud_agent", { definition_hash: out["hash"], name: "orchestrator", sponsor_sub: SPONSOR }, admin());
    const agentId = String((created["agent"] as { id: string }).id);
    await call("activate_cloud_agent", { id: agentId }, admin());
    const opened = await open("open_own_account_envelope", { agent_id: agentId, task_id: "tsk_orchestrator" });
    return { agentId, envelopeId: String(opened["envelope_id"]), exp: String(opened["expires_at"]) };
  }

  const worker = (parent: string, overrides: Record<string, unknown> = {}) =>
    open("open_worker_envelope", { parent_envelope_id: parent, task_id: `tsk_worker_${String(Math.random()).slice(2, 10)}`, orchestrator_task_id: "tsk_orchestrator", ...overrides });

  it("narrows every field to a subset of the orchestrator's, keeping its mode and authority, expiring no later", async () => {
    const { agentId, envelopeId, exp } = await orchestrator();
    const earlier = Math.floor(clock.getTime() / 1000) + 60;
    const opened = await worker(envelopeId, {
      capabilities: ["notes.list_notes"],
      read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
      exp: earlier,
      allowance: { currency: "USD", limit_micro: 2_000 },
    });
    expect(opened).toMatchObject({
      parent_envelope_id: envelopeId,
      mode: "own_account",
      authority_id: agentId,
      capabilities: ["notes.list_notes"],
      read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
      expires_at: new Date(earlier * 1000).toISOString(),
    });
    expect(agents.envelopes.get(String(opened["envelope_id"]))).toMatchObject({ parentEnvelopeId: envelopeId, agentId });
    expect(taskBuckets.get("notes/tsk_orchestrator:USD")).toBe(2_000);
    // Left out, a field is the orchestrator's.
    const whole = await worker(envelopeId);
    expect(whole).toMatchObject({ capabilities: ["notes.list_notes", "notes.write_note"], expires_at: exp });
    expect(rows.filter((row) => row.action === "kernel.open_worker_envelope" && row.result === "success")).toHaveLength(2);
  });

  it("refuses a request wider than the orchestrator's on any field, opening nothing", async () => {
    const { envelopeId, exp } = await orchestrator();
    const before = agents.envelopes.size;
    const parentExp = Math.floor(new Date(exp).getTime() / 1000);
    for (const wider of [
      { capabilities: ["notes.read_note"] },
      { read_set: { resource_types: ["notes.tag"], data_classes: ["internal"] } },
      { read_set: { resource_types: ["notes.note"], data_classes: ["restricted"] } },
      { exp: parentExp + 3600 },
      { allowance: { currency: "USD", limit_micro: 5_001 } },
    ]) {
      await expect(worker(envelopeId, wider)).rejects.toMatchObject({ status: 422 });
    }
    expect(agents.envelopes.size).toBe(before);
    // A later worker asks no more than the bucket the first opened.
    await worker(envelopeId, { allowance: { currency: "USD", limit_micro: 1_000 } });
    await expect(worker(envelopeId, { allowance: { currency: "USD", limit_micro: 1_001 } })).rejects.toMatchObject({ status: 422 });
    expect(taskBuckets.get("notes/tsk_orchestrator:USD")).toBe(1_000);
  });

  it("refuses a worker's own worker (depth 1), an 11th worker (fan-out 10), and another app's orchestrator", async () => {
    const { envelopeId } = await orchestrator();
    const first = await worker(envelopeId);
    await expect(worker(String(first["envelope_id"]))).rejects.toMatchObject({ status: 409 });
    for (let n = 1; n < 10; n += 1) await worker(envelopeId);
    await expect(worker(envelopeId)).rejects.toMatchObject({ status: 409 });
    await expect(
      call(
        "open_worker_envelope",
        { parent_envelope_id: envelopeId, task_id: "tsk_crm_worker", orchestrator_task_id: "tsk_orchestrator" },
        service(CRM_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_OPEN]),
      ),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it("revokes every worker's envelope with its orchestrator's", async () => {
    const { envelopeId } = await orchestrator();
    const workers = [await worker(envelopeId), await worker(envelopeId)].map((one) => String(one["envelope_id"]));
    const read = (id: string) => introspectEnvelope(stores, { envelopeId: id, callerApp: "notes", now: clock });
    for (const id of workers) expect(await read(id)).toMatchObject({ active: true });
    await call(
      "revoke_agent_envelope",
      { envelope_id: envelopeId, reason: "revoked" },
      service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE]),
    );
    for (const id of workers) {
      expect(await read(id)).toMatchObject({ active: false });
      expect(agents.envelopes.get(id)).toMatchObject({ revokedReason: "revoked" });
    }
    await expect(worker(envelopeId)).rejects.toBeInstanceOf(NotFound);
  });
});

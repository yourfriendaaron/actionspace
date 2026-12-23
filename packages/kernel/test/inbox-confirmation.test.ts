/**
 * Verified confirmation and the inbox (as-fsy.6), against the dev stack's
 * stand-in identity provider, the kernel fixture's provider for step-up:
 *
 * - an app posts a staged act's payload hash and rendered change, and the
 *   kernel holds an inbox pointer for its confirmer, listed through
 *   `list_inbox_items`;
 * - confirmation succeeds only after a fresh step-up (`max_age=0`,
 *   `acr_values`; `acr`, `auth_time` and `nonce` verified by hand) bound to
 *   the single-use challenge for the payload shown, and the outcome reaches
 *   the app's `on_confirm`;
 * - refused: self-confirmation by the cloud agent, a confirmation from an
 *   agent-controlled MCP client (any bearer token), a replayed challenge, an
 *   expired one (24 h), a payload changed after display, a missing or weak
 *   step-up, a provider that reports no `acr`, the requester as sole
 *   confirmer of a four-eyes capability, and any confirmation while the
 *   identity provider is down;
 * - a lapsed staged act becomes a handoff record (ask, collected, found,
 *   why stopped, recommended step) to the accountable person, falling back
 *   to the sponsor, with a notification and an audit row.
 */

import { createRemoteJWKSet } from "jose";
import { prefixedId } from "../src/id/ulid.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidToken, Registry, createInvoker, loadEnvironmentManifest } from "@yourfriendaaron/capability";
import type { AuditEnvelope, AuthzContext, EnvironmentManifest, HandoffRecord, InboxItemPost } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { Hono } from "hono";
import { STAND_IN_ACR, startStandInIdentityProvider } from "../../dev-stack/src/index.js";
import type { StandInIdentityProvider } from "../../dev-stack/src/index.js";
import { declareInboxCapabilities } from "../src/capabilities/inbox/inbox.js";
import type { ConfirmationChallengeRow, InboxItemRow, InboxStore, StagedKernelNotification } from "../src/db/inbox/inbox.js";
import { decideStagedAct } from "../src/domain/confirmations.js";
import {
  INBOX_NAMES,
  INBOX_TIMING,
  inboxTimingRelations,
  postInboxItem,
  runInboxDrain,
} from "../src/domain/inbox.js";
import type { CloudAgentDirectory, InboxTransaction, OutcomeDelivery } from "../src/domain/inbox.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { checkStepUp, createOidcVerifier, stepUp } from "../src/identity/provider.js";
import type { StepUpConfig } from "../src/identity/provider.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createKernelLogger } from "../src/log-events.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createInboxConfirmation } from "../src/protocol/inbox-confirmation.js";
import { createInboxSurface } from "../src/surfaces/inbox.js";
import { createProtocolSurface, readLiveSession, sessionCookieName } from "../src/surfaces/protocol-surface.js";
import { PageSessionUnknownUser } from "../src/protocol/page-token.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { countingLimiter, fixtureSessionCookie, fixtureSigningKey, fixtureSurfacesConfig, memoryStores } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const STATE_SECRET = Buffer.alloc(32, 11);
const CLIENT_ID = "kernel-local";
const GRANTS_BASE = "https://grants.fixture.test";

const MANAGER = "usr_manager";
const OFFICER = "usr_officer";
const OTHER = "usr_other";
const SPONSOR = "usr_sponsor";
const AGENT = "agt_watcher";

/** Kernel subject by stand-in identity: the stand-in's `sub` is the seed id. */
const PEOPLE: Record<string, string> = { manager: MANAGER, officer: OFFICER, other: OTHER };

const GRANTS_APP: KernelAppDefinition = {
  name: "grants",
  label: "Grants",
  scopes: ["grants:hold", "grants:settle"],
  roles: [
    { name: "grants.officer", label: "finance officer", scopes: ["grants:hold"] },
    { name: "grants.manager", label: "grant manager", scopes: ["grants:hold"] },
  ],
  capabilities: [
    {
      name: "hold_purchase_request",
      title: "Hold a purchase request",
      action: "grants.hold_purchase_request",
      requiredScope: "grants:hold",
      confirmation: { confirmer_role: "grants.manager", four_eyes: true, on_confirm: "settle_hold" },
    },
    {
      name: "note_purchase_request",
      title: "Note a purchase request",
      action: "grants.note_purchase_request",
      requiredScope: "grants:hold",
      confirmation: { confirmer_role: "grants.officer", four_eyes: false, on_confirm: "settle_hold" },
    },
    {
      name: "settle_hold",
      title: "Settle a hold",
      action: "grants.settle_hold",
      requiredScope: "grants:settle",
      rest: { method: "POST", path: "/v1/holds/settle" },
    },
  ],
};

const HANDOFF: HandoffRecord = {
  ask: "Watch grant X until close.",
  collected: "Two purchase requests over the remaining balance.",
  found: "Purchase request 12 would overdraw the grant.",
  why_stopped: "The hold was not confirmed in time.",
  recommended_step: "Review purchase request 12 with the grant manager.",
};

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

// --- An in-memory inbox store ------------------------------------------------

interface MemoryInbox {
  store: InboxStore;
  items: Map<string, InboxItemRow>;
  challenges: Map<string, ConfirmationChallengeRow>;
  notifications: StagedKernelNotification[];
  roles: Map<string, string[]>;
  bindings: Map<string, string>;
  people: Set<string>;
}

function memoryInbox(): MemoryInbox {
  const items = new Map<string, InboxItemRow>();
  const challenges = new Map<string, ConfirmationChallengeRow>();
  const notifications: StagedKernelNotification[] = [];
  const roles = new Map<string, string[]>([
    [`${MANAGER}|grants`, ["grants.manager"]],
    [`${OFFICER}|grants`, ["grants.officer", "grants.manager"]],
    [`${OTHER}|grants`, ["grants.officer"]],
  ]);
  const bindings = new Map([["svc_grants", "grants"], ["svc_other", "notes"]]);
  const people = new Set([MANAGER, OFFICER, OTHER, SPONSOR]);
  let seq = 0;
  const byRef = (app: string, kind: string, refId: string) =>
    [...items.values()].find((item) => item.app === app && item.kind === kind && item.refId === refId);
  const store: InboxStore = {
    find: async (id) => (items.has(id) ? { ...items.get(id)! } : undefined),
    findByRef: async (app, kind, refId) => byRef(app, kind, refId),
    insert: async (item) => {
      const held = byRef(item.app, item.kind, item.refId);
      if (held !== undefined) return { row: { ...held }, inserted: false };
      seq += 1;
      const row: InboxItemRow = {
        ...item,
        id: `${item.id}${String(seq)}`,
        status: "open",
        resolvedAt: undefined,
        resolvedBy: undefined,
        outcomeDeliveredAt: undefined,
        deliveryAttempts: 0,
        nextDeliveryAt: undefined,
      };
      items.set(row.id, row);
      return { row: { ...row }, inserted: true };
    },
    replacePayload: async (id, change) => {
      const row = items.get(id);
      if (row === undefined || row.status !== "open") return false;
      items.set(id, Object.assign({}, row, change));
      return true;
    },
    listFor: async (recipient, page) => {
      const all = [...items.values()].filter((item) => item.recipientSub === recipient).reverse();
      return { items: all.slice(page.offset, page.offset + page.limit), total: all.length };
    },
    issueChallenge: async (challenge) => {
      seq += 1;
      const id = `${challenge.id}${String(seq)}`;
      challenges.set(id, { ...challenge, id, spentAt: undefined, spentBy: undefined, voidAt: undefined });
    },
    liveChallenge: async (itemId) =>
      [...challenges.values()].filter((one) => one.inboxItemId === itemId && one.voidAt === undefined && one.spentAt === undefined).at(-1),
    findChallenge: async (id) => (challenges.has(id) ? { ...challenges.get(id)! } : undefined),
    voidChallenges: async (itemId, at) => {
      for (const one of challenges.values()) {
        if (one.inboxItemId === itemId && one.voidAt === undefined && one.spentAt === undefined) one.voidAt = at;
      }
    },
    spendChallenge: async (id, subject, at) => {
      const one = challenges.get(id);
      if (one === undefined || one.spentAt !== undefined || one.voidAt !== undefined || one.expiresAt <= at) return false;
      one.spentAt = at;
      one.spentBy = subject;
      return true;
    },
    resolve: async (id, status, by, at) => {
      const row = items.get(id);
      if (row === undefined || row.status !== "open") return false;
      Object.assign(row, { status, resolvedBy: by, resolvedAt: at, nextDeliveryAt: at });
      return true;
    },
    dueToLapse: async (now) =>
      [...items.values()].filter((item) => item.kind === "staged_act" && item.status === "open" && item.lapsesAt! <= now),
    undelivered: async (now) =>
      [...items.values()].filter(
        (item) => item.kind === "staged_act" && item.status !== "open" && item.outcomeDeliveredAt === undefined && item.nextDeliveryAt! <= now,
      ),
    markDelivered: async (id, at) => {
      const row = items.get(id);
      if (row !== undefined) Object.assign(row, { outcomeDeliveredAt: at, nextDeliveryAt: undefined });
    },
    markDeliveryFailed: async (id, next) => {
      const row = items.get(id);
      if (row !== undefined) Object.assign(row, { deliveryAttempts: row.deliveryAttempts + 1, nextDeliveryAt: next });
    },
    rolesOf: async (subject, app) => roles.get(`${subject}|${app}`) ?? [],
    boundAppOf: async (serviceId) => bindings.get(serviceId),
    isKernelUser: async (subject) => people.has(subject),
    stageNotification: async (notification) => {
      if (!notifications.some((one) => one.kind === notification.kind && one.idempotencyKey === notification.idempotencyKey)) {
        notifications.push(notification);
      }
    },
  };
  return { store, items, challenges, notifications, roles, bindings, people };
}

// --- The kernel with the stand-in provider ---------------------------------

/**
 * Whose standing a staged act's requester has with the agent: a request
 * record (on request), or a mandate they granted (mandated, as-8wp.5). The
 * officer holds each in turn.
 */
const FOUNDED: { by: "request" | "mandate" } = { by: "request" };
const REQUESTERS = new Set([OFFICER]);
const GRANTORS = new Set([OFFICER]);

const DIRECTORY: CloudAgentDirectory = {
  isCloudAgent: async (sub) => sub.startsWith("agt_"),
  sponsorOf: async (agent) => (agent === AGENT ? SPONSOR : undefined),
  requestedBy: async (agent, requester) => agent === AGENT && (FOUNDED.by === "request" ? REQUESTERS : GRANTORS).has(requester),
};

interface Harness {
  app: Hono;
  protocol: ProtocolSurfaceDeps;
  inbox: MemoryInbox;
  provider: StandInIdentityProvider;
  audits: AuditEnvelope[];
  delivered: Parameters<OutcomeDelivery["deliver"]>[0][];
  transaction: InboxTransaction;
  clock: { now: Date };
  /** The inbox surface's log lines, as written. */
  logs: string[];
}

let running: StandInIdentityProvider[] = [];

function standInManifest(): EnvironmentManifest {
  return loadEnvironmentManifest(
    {
      environment: "local",
      issuer: ISSUER,
      apps: [{ name: "grants", base_url: GRANTS_BASE }],
      resources: [GRANTS_BASE],
      clients: [],
      hostnames: ["kernel.fixture.test", "grants.fixture.test"],
      identity_provider: { kind: "local_stand_in", relying_party: { client_id: CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` } },
      seed: {
        identities: [
          { id: "manager", purpose: "Grant manager", grants: [] },
          { id: "officer", purpose: "Finance officer", grants: [] },
          { id: "other", purpose: "Another officer", grants: [] },
        ],
        clients: [],
      },
      secrets: [],
    },
    { productionHostnames: [] },
  ) as EnvironmentManifest;
}

async function harness(options: { stepUp?: StepUpConfig | null; omitAcr?: boolean; verifierFault?: boolean; appDown?: boolean } = {}): Promise<Harness> {
  configureFixtureIdentity({
    apps: [NOTES_APP, GRANTS_APP],
    manifest: () => ({ ...MANIFEST, apps: [...MANIFEST.apps, { name: "grants", base_url: GRANTS_BASE }] }) as EnvironmentManifest,
  });
  const provider = await startStandInIdentityProvider({ manifest: standInManifest(), port: 0, omitAcr: options.omitAcr });
  running.push(provider);
  const verify = createOidcVerifier({
    issuers: [provider.issuer],
    audience: () => CLIENT_ID,
    keys: createRemoteJWKSet(new URL(provider.endpoints.jwks)),
    algorithms: ["RS256"],
    subject: (payload) => payload.sub,
    gate: () => undefined,
    email: (payload) => (typeof payload["preferred_username"] === "string" ? payload["preferred_username"] : `${String(payload.sub)}@stand-in.test`),
  });
  configureKernelSurfaces({ ...fixtureSurfacesConfig(ISSUER), identityProvider: () => verify });

  const inbox = memoryInbox();
  const audits: AuditEnvelope[] = [];
  const delivered: Harness["delivered"] = [];
  const clock = { now: new Date() };
  const logs: string[] = [];
  const transaction: InboxTransaction = (work) => work({ store: inbox.store, audit: async (envelope) => void audits.push(envelope) });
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
  const registry = new Registry();
  declareInboxCapabilities({ directory: DIRECTORY, store: () => inbox.store, now: () => clock.now }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => clock.now });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: {},
        commit: async () => undefined,
        rollback: async () => undefined,
      }),
    },
  });
  const surface = createInboxSurface({
    protocol,
    origin: ISSUER,
    confirmation: createInboxConfirmation({
      transaction,
      directory: DIRECTORY,
      delivery: {
        deliver: async (args) => {
          if (options.appDown === true) throw new Error("app down");
          delivered.push(args);
        },
      },
      verifyProviderToken: () => verify,
      acceptedAcr: () => protocol.provider?.stepUp?.acceptedAcr,
      users,
      app: "kernel",
      build_stamp: "test.build.stamp",
      logger: createKernelLogger({ write: (line) => void logs.push(line) }),
      now: () => clock.now,
    }),
    listCapability: INBOX_NAMES.list_capability,
    // The kernel verifier is not under test here: the session's live person, as the page token would name them.
    authenticate: async (c, correlationId) => {
      const live = await readLiveSession(protocol, c, createKernelLogger({ write: () => undefined }), correlationId);
      if (live === undefined) throw new PageSessionUnknownUser();
      if (options.verifierFault === true) throw new InvalidToken(undefined, "key_set_unavailable");
      return personContext(live.subject);
    },
    registry,
    invoke,
    newCorrelationId: () => "cor_inbox_test",
    newRequestId: () => "req_inbox_test",
    logger: createKernelLogger({ write: (line) => void logs.push(line) }),
  });
  protocol.onStepUp = (c, returned) => surface.onStepUp(c, returned);
  const app = createProtocolSurface(protocol);
  surface.mount(app);
  return { app, inbox, provider, audits, delivered, transaction, clock, logs, protocol };
}

function personContext(subject: string, type: "user" | "service" | "agent" = "user"): AuthzContext {
  return buildAuthzContext({
    principal: { sub: subject, type },
    acting_for: { sub: subject, type },
    roles: [],
    scopes: [KERNEL_SCOPES.INBOX_READ, KERNEL_SCOPES.INBOX_POST],
    claims: "fresh",
    token: { jti: "tok_inbox_01", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

function stagedAct(overrides: Partial<InboxItemPost> = {}): InboxItemPost {
  return {
    kind: "staged_act",
    app: "grants",
    ref_id: "hold_12",
    payload_hash: HASH_A,
    rendered: "Hold purchase request 12 for review.",
    recipient_sub: MANAGER,
    deadline: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    handoff: HANDOFF,
    agent_sub: AGENT,
    requester_sub: OFFICER,
    capability: "hold_purchase_request",
    correlation_id: "cor_stage_01",
    ...overrides,
  };
}

async function post(h: Harness, item: InboxItemPost = stagedAct(), at: Date = h.clock.now): Promise<string> {
  return (await postInboxItem(h.inbox.store, DIRECTORY, { serviceId: "svc_grants", item, now: at })).inbox_item_id;
}

function cookieOf(subject: string): string {
  return fixtureSessionCookie(STATE_SECRET, subject);
}

/** The challenge and hash the item page's Confirm form carries. */
async function formOf(h: Harness, itemId: string, subject = MANAGER): Promise<{ challenge: string; payload_hash: string }> {
  const page = await h.app.request(`/inbox/${itemId}`, { headers: { cookie: cookieOf(subject) } });
  expect(page.status).toBe(200);
  const html = await page.text();
  const challenge = /name="challenge" value="([^"]+)"/.exec(html)?.[1];
  const payloadHash = /name="payload_hash" value="([^"]+)"/.exec(html)?.[1];
  if (challenge === undefined || payloadHash === undefined) throw new Error("the page offers no decision");
  return { challenge, payload_hash: payloadHash };
}

function postForm(h: Harness, path: string, subject: string, fields: Record<string, string>, extra: Record<string, string> = {}) {
  return h.app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "sec-fetch-site": "same-origin",
      cookie: cookieOf(subject),
      ...extra,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

/**
 * Press Confirm, sign in at the stand-in as `identity` (fresh, at the
 * context asked for), and return the kernel's answer to the provider's
 * redirect. `beforeCallback` runs between the provider's answer and the
 * callback, to take the provider down.
 */
async function confirmWithStepUp(
  h: Harness,
  itemId: string,
  form: { challenge: string; payload_hash: string },
  options: { subject?: string; identity?: string; beforeCallback?: () => Promise<void>; cancel?: boolean } = {},
): Promise<{ response: Response; authorize: URL }> {
  const subject = options.subject ?? MANAGER;
  const started = await postForm(h, `/inbox/${itemId}/confirm`, subject, form);
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get("location") ?? "");
  const flow = /^([^=]+=[^;]+)/.exec(started.headers.get("set-cookie") ?? "")?.[1] ?? "";
  const chooser = await fetch(authorize, { redirect: "manual" });
  const html = await chooser.text();
  const fields = new URLSearchParams();
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields.set(match[1]!, match[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  }
  fields.set("identity", options.identity ?? "manager");
  const chosen = await fetch(h.provider.endpoints.authorization, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: fields.toString(),
    redirect: "manual",
  });
  const back = new URL(chosen.headers.get("location") ?? "");
  if (options.cancel === true) {
    // The person pressed Cancel at the provider: the redirect carries an error and no code.
    back.searchParams.delete("code");
    back.searchParams.set("error", "access_denied");
  }
  await options.beforeCallback?.();
  const response = await h.app.request(`${back.pathname}${back.search}`, {
    headers: { cookie: `${flow}; ${cookieOf(subject)}` },
  });
  return { response, authorize };
}

beforeEach(() => {
  running = [];
});

afterEach(async () => {
  await Promise.all(running.map((provider) => provider.close().catch(() => undefined)));
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the inbox refusing a session that fails verification (OBS-05b)", () => {
  const authFailed = (h: Harness) =>
    h.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["event"] === "auth_failed");

  it("writes exactly one auth_failed with the session's reason, and none for a visit with no session", async () => {
    const h = await harness();
    const forged = await h.app.request("/inbox", { headers: { cookie: `${sessionCookieName()}=not-a-signed-session` } });
    expect(forged.status).toBe(302);
    expect(authFailed(h)).toEqual([
      expect.objectContaining({ surface: "web_session", reason: "session_invalid", detail: "session_envelope_invalid", correlation_id: "cor_inbox_test" }),
    ]);
    const bare = await h.app.request("/inbox");
    expect(bare.status).toBe(302);
    expect(authFailed(h)).toHaveLength(1);
  });
});

describe("the inbox holds a staged act as a pointer for its confirmer", () => {
  it("posts the payload hash and rendered change, and lists the pointer for the confirmer alone", async () => {
    const h = await harness();
    const id = await post(h);
    const item = h.inbox.items.get(id)!;
    expect(item).toMatchObject({
      kind: "staged_act",
      app: "grants",
      refId: "hold_12",
      payloadHash: HASH_A,
      recipientSub: MANAGER,
      confirmerRole: "grants.manager",
      fourEyes: true,
      onConfirm: "settle_hold",
      status: "open",
    });
    expect(item.lapsesAt!.getTime() - item.postedAt.getTime()).toBe(INBOX_TIMING.challenge_seconds * 1000);
    expect([...h.inbox.challenges.values()].filter((one) => one.inboxItemId === id)).toHaveLength(1);
    // A repost changes nothing.
    expect(await post(h)).toBe(id);
    expect(h.inbox.challenges.size).toBe(1);

    const listed = await h.app.request("/inbox", { headers: { cookie: cookieOf(MANAGER) } });
    expect(listed.status).toBe(200);
    const html = await listed.text();
    expect(html).toContain("Hold purchase request 12 for review.");
    expect(html).toContain("Change to confirm in Grants");
    const elsewhere = await h.app.request("/inbox", { headers: { cookie: cookieOf(OTHER) } });
    expect(await elsewhere.text()).toContain("Nothing is waiting for you.");
    const foreign = await h.app.request(`/inbox/${id}`, { headers: { cookie: cookieOf(OTHER) } });
    expect(foreign.status).toBe(404);
  });

  it("shows the decide-by line on an open staged act, not on an open contact or overdue-payment pointer item", async () => {
    const h = await harness();
    await post(h);
    await post(h, {
      kind: "undelivered_message",
      app: "grants",
      ref_id: "cmsg_1",
      rendered: "A message was not delivered.",
      recipient_sub: MANAGER,
      deadline: new Date(Date.now() + 3 * 24 * 3600 * 1000),
      correlation_id: "cor_missed_01",
    });
    await post(h, {
      kind: "payment_outcome_overdue",
      app: "grants",
      ref_id: "payout:pyo_1",
      rendered: "A payout through the payment provider has no final outcome past its window.",
      recipient_sub: MANAGER,
      deadline: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      correlation_id: "cor_overdue_01",
    });
    const listed = await h.app.request("/inbox", { headers: { cookie: cookieOf(MANAGER) } });
    const html = await listed.text();
    expect(html).toContain("Message not delivered in Grants");
    expect(html).toContain("Payment outcome overdue in Grants");
    expect(html.match(/Decide by/g)).toEqual(["Decide by"]);
  });

  it("takes the app from the caller's binding, never the item", async () => {
    const h = await harness();
    await expect(
      postInboxItem(h.inbox.store, DIRECTORY, { serviceId: "svc_other", item: stagedAct(), now: h.clock.now }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      postInboxItem(h.inbox.store, DIRECTORY, { serviceId: "svc_unbound", item: stagedAct(), now: h.clock.now }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(h.inbox.items.size).toBe(0);
  });

  it("refuses the cloud agent and any other agent as confirmer, and the requester under four-eyes", async () => {
    const h = await harness();
    for (const recipient of [AGENT, "agt_other"]) {
      await expect(post(h, stagedAct({ recipient_sub: recipient }))).rejects.toMatchObject({
        code: "forbidden",
        detail: "A cloud agent never confirms a staged act.",
      });
    }
    await expect(post(h, stagedAct({ recipient_sub: OFFICER }))).rejects.toMatchObject({
      detail: "The capability requires a confirmer other than the requester.",
    });
    await expect(post(h, stagedAct({ recipient_sub: OTHER }))).rejects.toMatchObject({
      detail: "The confirmer does not hold the role the capability declares.",
    });
    expect(h.inbox.items.size).toBe(0);
    // Without four-eyes the requester may confirm their own agent's act.
    await expect(
      post(h, stagedAct({ ref_id: "note_1", recipient_sub: OFFICER, capability: "note_purchase_request" })),
    ).resolves.toMatch(/^ibx_/);
  });

  it("refuses a staged act whose named requester holds no request record with the agent, so four-eyes reads the kernel's requester", async () => {
    const h = await harness();
    // The real requester confirming their own agent's act by naming a bystander as requester.
    await expect(post(h, stagedAct({ requester_sub: OTHER, recipient_sub: MANAGER }))).rejects.toMatchObject({
      code: "forbidden",
      detail: "The named requester holds no request record or active mandate with the agent.",
    });
    expect(h.inbox.items.size).toBe(0);
  });

  it("refuses a staged act whose deadline is at or before the post, before any write", async () => {
    const h = await harness();
    await expect(post(h, stagedAct({ deadline: h.clock.now }))).rejects.toMatchObject({
      code: "invalid_input",
      issues: [{ path: "deadline", code: "in_past" }],
    });
    await expect(
      post(h, stagedAct({ ref_id: "hold_past", deadline: new Date(h.clock.now.getTime() - 1000) })),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(h.inbox.items.size).toBe(0);
    expect(h.inbox.challenges.size).toBe(0);
  });

  it("serves the post and the list as capabilities: the post for a bound service only, the list for the person's own items", async () => {
    const h = await harness();
    const registry = new Registry();
    declareInboxCapabilities({ directory: DIRECTORY, store: () => h.inbox.store, now: () => h.clock.now }, registry);
    const runtime = memoryRuntimePorts({ app: "kernel", now: () => h.clock.now });
    const invoke = createInvoker({
      ...runtime.ports,
      handles: { begin: async ({ domain, read_only }) => ({ domain, read_only, handle: {}, commit: async () => undefined, rollback: async () => undefined }) },
    });
    const meta = { correlation_id: "cor_cap", request_id: "req_cap", surface: "rest" as const };
    const input = { ...stagedAct(), deadline: stagedAct().deadline.toISOString() };
    const posted = (await invoke(registry.get(INBOX_NAMES.post_capability)!, input, personContext("svc_grants", "service"), meta)) as {
      inbox_item_id: string;
    };
    expect(posted.inbox_item_id).toMatch(/^ibx_/);
    await expect(invoke(registry.get(INBOX_NAMES.post_capability)!, input, personContext(MANAGER), meta)).rejects.toMatchObject({
      code: "not_found",
    });
    const mine = (await invoke(registry.get(INBOX_NAMES.list_capability)!, {}, personContext(MANAGER), meta)) as { total_items: number };
    expect(mine.total_items).toBe(1);
    await expect(invoke(registry.get(INBOX_NAMES.list_capability)!, {}, personContext("svc_grants", "service"), meta)).rejects.toMatchObject({
      code: "not_found",
    });
    // No capability confirms, refuses or answers an item; none is on the agent surface.
    expect(registry.all().map((cap) => cap.name).sort()).toEqual([INBOX_NAMES.list_capability, INBOX_NAMES.post_capability]);
    expect(registry.all().some((cap) => cap.surfaces.includes("mcp"))).toBe(false);
  });
});

// The kernel's inbox reads no mode: a mandated staged act names the grantor as its requester, standing on the
// mandate they granted rather than a request record, and meets the same refusals (as-8wp.5, `AUTHZ-15b`).
const drainDeps = (h: Harness) => ({
  transaction: h.transaction,
  directory: DIRECTORY,
  delivery: { deliver: async (args: Parameters<OutcomeDelivery["deliver"]>[0]) => void h.delivered.push(args) },
  logger: createKernelLogger({ write: () => undefined }),
  app: "kernel",
  build_stamp: "test.build.stamp",
});

describe.each([
  ["on request, the requester founding it", "request"],
  ["mandated, the grantor as requester", "mandate"],
] as const)("confirmation after a fresh step-up, bound to a single-use challenge (%s)", (_label, founded) => {
  beforeEach(() => {
    FOUNDED.by = founded;
  });

  it("confirms after max_age=0 and acr_values, checks acr, auth_time and nonce, and delivers the outcome", async () => {
    const h = await harness();
    const id = await post(h);
    const form = await formOf(h, id);
    expect(form.payload_hash).toBe(HASH_A);
    const { response, authorize } = await confirmWithStepUp(h, id, form);
    expect(authorize.searchParams.get("max_age")).toBe("0");
    expect(authorize.searchParams.get("acr_values")).toBe(STAND_IN_ACR.phishing_resistant);
    expect(authorize.searchParams.get("prompt")).toBe("login");
    expect(authorize.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("The change goes ahead in Grants.");
    expect(h.inbox.items.get(id)).toMatchObject({ status: "confirmed", resolvedBy: MANAGER });
    expect(h.delivered).toEqual([
      {
        app: "grants",
        on_confirm: "settle_hold",
        outcome: { staged_act_id: "hold_12", outcome: "confirmed", confirmer_sub: MANAGER, payload_hash: HASH_A },
        correlation_id: "cor_stage_01",
      },
    ]);
    expect(h.inbox.items.get(id)!.outcomeDeliveredAt).toBeDefined();
    expect(h.audits.map((row) => [row.action, row.principal.sub, row.principal.jti])).toEqual([
      [INBOX_NAMES.confirm_action, MANAGER, null],
    ]);
  });

  it("refuses a replayed challenge: the second use confirms nothing and delivers nothing more", async () => {
    const h = await harness();
    const id = await post(h);
    const form = await formOf(h, id);
    expect((await confirmWithStepUp(h, id, form)).response.status).toBe(200);
    // A second step-up carrying the same challenge, completed past the page.
    h.inbox.items.get(id)!.status = "open";
    h.inbox.items.get(id)!.resolvedAt = undefined;
    const replay = await confirmWithStepUp(h, id, form);
    expect(replay.response.status).toBe(409);
    expect(await replay.response.text()).toContain("This confirmation was already used.");
    expect(h.delivered).toHaveLength(1);
    // And the store spends a challenge once.
    const challenge = [...h.inbox.challenges.values()][0]!;
    expect(await h.inbox.store.spendChallenge(challenge.id, MANAGER, new Date())).toBe(false);
  });

  it("refuses an expired challenge, 24 hours after the post", async () => {
    const h = await harness();
    const postedAt = new Date(Date.now() - (INBOX_TIMING.challenge_seconds + 60) * 1000);
    const id = await post(h, stagedAct(), postedAt);
    const challenge = [...h.inbox.challenges.values()][0]!;
    // The page offers no decision once the challenge has ended.
    const page = await h.app.request(`/inbox/${id}`, { headers: { cookie: cookieOf(MANAGER) } });
    expect(await page.text()).not.toContain('name="challenge"');
    const { response } = await confirmWithStepUp(h, id, { challenge: challenge.id, payload_hash: HASH_A });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("The time to confirm this change has passed.");
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect(h.delivered).toHaveLength(0);
  });

  it("refuses a payload changed after display: the repost voids the challenge the page showed", async () => {
    const h = await harness();
    const id = await post(h);
    const shown = await formOf(h, id);
    expect(await post(h, stagedAct({ payload_hash: HASH_B, rendered: "Hold purchase requests 12 and 13." }))).toBe(id);
    const { response } = await confirmWithStepUp(h, id, shown);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("The change was updated after you opened it.");
    // A hash the page never showed is refused too, on the fresh challenge.
    const fresh = await formOf(h, id);
    expect(fresh.payload_hash).toBe(HASH_B);
    const forged = await confirmWithStepUp(h, id, { challenge: fresh.challenge, payload_hash: HASH_A });
    expect(forged.response.status).toBe(409);
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect(h.delivered).toHaveLength(0);
  });

  it("refuses a missing step-up: no step-up configured, a provider that reports no acr, a weaker acr", async () => {
    const unconfigured = await harness({ stepUp: null });
    const id = await post(unconfigured);
    const started = await postForm(unconfigured, `/inbox/${id}/confirm`, MANAGER, await formOf(unconfigured, id));
    expect(started.status).toBe(503);
    expect(unconfigured.inbox.items.get(id)!.status).toBe("open");
    await Promise.all(running.splice(0).map((provider) => provider.close()));
    resetKernelSurfaces();
    resetKernelIdentity();

    const silent = await harness({ omitAcr: true });
    const silentId = await post(silent);
    const noAcr = await confirmWithStepUp(silent, silentId, await formOf(silent, silentId));
    expect(noAcr.response.status).toBe(403);
    expect(await noAcr.response.text()).toContain("Your sign-in did not show how you signed in.");
    expect(silent.inbox.items.get(silentId)!.status).toBe("open");
    await Promise.all(running.splice(0).map((provider) => provider.close()));
    resetKernelSurfaces();
    resetKernelIdentity();

    const weak = await harness({
      stepUp: { acrValues: [STAND_IN_ACR.single_factor], acceptedAcr: [STAND_IN_ACR.phishing_resistant] },
    });
    const weakId = await post(weak);
    const single = await confirmWithStepUp(weak, weakId, await formOf(weak, weakId));
    expect(single.response.status).toBe(403);
    expect(await single.response.text()).toContain("Confirming needs a stronger sign-in than the one you used.");
    expect(weak.delivered).toHaveLength(0);
  });

  it("refuses a step-up signed in as someone else, and a confirmer whose role went since the post", async () => {
    const h = await harness();
    const id = await post(h);
    const other = await confirmWithStepUp(h, id, await formOf(h, id), { identity: "other" });
    expect(other.response.status).toBe(403);
    expect(await other.response.text()).toContain("You signed in as someone else.");
    h.inbox.roles.set(`${MANAGER}|grants`, []);
    const demoted = await confirmWithStepUp(h, id, await formOf(h, id));
    expect(demoted.response.status).toBe(403);
    expect(h.inbox.items.get(id)!.status).toBe("open");
  });

  it("refuses the requester as sole confirmer of a four-eyes act even when the item names them", async () => {
    const h = await harness();
    const id = await post(h);
    // An item addressed to the requester (a stale or forged row) still confirms nothing.
    h.inbox.items.get(id)!.recipientSub = OFFICER;
    const { response } = await confirmWithStepUp(h, id, await formOf(h, id, OFFICER), { subject: OFFICER, identity: "officer" });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("This change needs someone other than the person who asked for it.");
  });

  it("refuses self-confirmation by the cloud agent at the decision as well as the post", async () => {
    const h = await harness();
    const id = await post(h);
    h.inbox.items.get(id)!.recipientSub = AGENT;
    const challenge = [...h.inbox.challenges.values()][0]!;
    await expect(
      decideStagedAct(
        h.transaction,
        DIRECTORY,
        { inboxItemId: id, challengeId: challenge.id, displayedHash: HASH_A, subject: AGENT, decision: "confirmed", now: new Date(), correlationId: "c" },
        { app: "kernel", build_stamp: "b" },
      ),
    ).rejects.toMatchObject({ reason: "confirmer_is_agent" });
    expect(h.inbox.items.get(id)!.status).toBe("open");
  });

  it("refuses a confirmation from an agent-controlled MCP client: a bearer token reaches no confirmation", async () => {
    const h = await harness();
    const id = await post(h);
    const form = await formOf(h, id);
    // The token an MCP host would send for an input_required answer; no session, no step-up.
    const bearer = { authorization: "Bearer an-agent-or-client-token", "content-type": "application/x-www-form-urlencoded" };
    for (const path of [`/inbox/${id}/confirm`, `/inbox/${id}/decline`]) {
      const answer = await h.app.request(path, { method: "POST", headers: bearer, body: new URLSearchParams(form).toString() });
      expect(answer.status).toBe(404);
    }
    // A forged callback with no flow cookie is refused before any exchange.
    const forged = await h.app.request("/authorize/callback?code=x&state=y", { headers: { authorization: bearer.authorization } });
    expect(forged.status).toBe(400);
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect([...h.inbox.challenges.values()][0]!.spentAt).toBeUndefined();
    expect(h.delivered).toHaveLength(0);
  });

  it("answers a recorded decision as recorded when recording its delivery fails, and leaves it to the drain", async () => {
    for (const marker of ["markDelivered", "markDeliveryFailed"] as const) {
      const h = await harness({ appDown: marker === "markDeliveryFailed" });
      const id = await post(h);
      const form = await formOf(h, id);
      const working = h.inbox.store[marker];
      h.inbox.store[marker] = async () => {
        throw new TypeError("the store is down");
      };
      const { response } = await confirmWithStepUp(h, id, form);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain("Nothing was confirmed");
      expect(h.inbox.items.get(id)).toMatchObject({ status: "confirmed", outcomeDeliveredAt: undefined });
      const lines = h.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["event"] === "inbox_outcome_delivery_failed");
      expect(lines).toEqual([expect.objectContaining({ inbox_item_id: id, attempts: 1, error_name: "TypeError" })]);

      h.inbox.store[marker] = working;
      const redelivered: unknown[] = [];
      const drain = {
        ...drainDeps(h),
        delivery: { deliver: async (input: { outcome: unknown }) => void redelivered.push(input.outcome) },
      };
      const at = h.inbox.items.get(id)!.resolvedAt!;
      expect(await runInboxDrain(drain, at)).toMatchObject({ delivered: 1, delivery_failed: 0 });
      expect(redelivered).toEqual([expect.objectContaining({ outcome: "confirmed", staged_act_id: "hold_12" })]);
      expect(await runInboxDrain(drain, at)).toMatchObject({ delivered: 0 });
    }
  });

  it("declines under the session alone, spending the challenge", async () => {
    const h = await harness();
    const id = await post(h);
    const declined = await postForm(h, `/inbox/${id}/decline`, MANAGER, await formOf(h, id));
    expect(declined.status).toBe(200);
    expect(await declined.text()).toContain("The change will not be made in Grants.");
    expect(h.delivered[0]?.outcome).toMatchObject({ outcome: "refused", confirmer_sub: MANAGER });
    const crossSite = await h.app.request(`/inbox/${id}/decline`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", cookie: cookieOf(MANAGER) },
    });
    expect(crossSite.status).toBe(404);
  });

  it("treats the session of a person the identity provider reports disabled as no session (IDN-09c)", async () => {
    const h = await harness();
    const id = await post(h);
    const form = await formOf(h, id);
    h.protocol.token.accounts = { provider: "fixture", verdict: async () => "refused" };
    const declined = await postForm(h, `/inbox/${id}/decline`, MANAGER, form);
    expect(declined.status).toBe(404);
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect([...h.inbox.challenges.values()][0]!.spentAt).toBeUndefined();
    expect(h.delivered).toHaveLength(0);
    for (const path of [`/inbox/${id}`, "/inbox"]) {
      const page = await h.app.request(path, { headers: { cookie: cookieOf(MANAGER) } });
      expect(page.status, path).toBe(302);
      expect(page.headers.get("location"), path).toContain(h.provider.endpoints.authorization);
    }
  });

  it("answers the inbox's 503, never a sign-in loop, when the kernel's own verifier fails", async () => {
    const h = await harness({ verifierFault: true });
    const page = await h.app.request("/inbox", { headers: { cookie: cookieOf(MANAGER) } });
    expect(page.status).toBe(503);
    expect(page.headers.get("location")).toBeNull();
  });

  it("answers 503 and spends nothing while the identity provider gives no answer past the grace", async () => {
    const h = await harness();
    const id = await post(h);
    const form = await formOf(h, id);
    h.protocol.token.accounts = { provider: "fixture", verdict: async () => "unavailable" };
    const declined = await postForm(h, `/inbox/${id}/decline`, MANAGER, form);
    expect(declined.status).toBe(503);
    expect([...h.inbox.challenges.values()][0]!.spentAt).toBeUndefined();
    expect((await h.app.request(`/inbox/${id}`, { headers: { cookie: cookieOf(MANAGER) } })).status).toBe(503);
  });

  it("answers the styled failure page, no-store, when the item's view fails", async () => {
    const h = await harness();
    const id = await post(h);
    h.inbox.store.find = async () => {
      throw new Error("the store is gone");
    };
    const page = await h.app.request(`/inbox/${id}`, { headers: { cookie: cookieOf(MANAGER) } });
    expect(page.status).toBe(503);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(await page.text()).toContain("Something went wrong.");
    expect(h.inbox.items.get(id)!.status).toBe("open");
  });

  it("logs a refusal's inbox_item_id only when it is a well-formed ibx id", async () => {
    const h = await harness();
    // A well-formed id the inbox does not hold (the test store's own ids carry a sequence suffix).
    const id = prefixedId("ibx");
    const declined = await postForm(h, "/inbox/not-an-inbox-id/decline", MANAGER, { challenge: "cfc_1", payload_hash: HASH_A });
    expect(declined.status).toBe(404);
    const refused = h.logs.map((line) => JSON.parse(line) as { event: string; inbox_item_id: string }).find((line) => line.event === "inbox_confirmation_refused");
    expect(refused).toMatchObject({ inbox_item_id: "malformed" });
    // A well-formed id is logged as itself.
    await postForm(h, `/inbox/${id}/decline`, MANAGER, { challenge: "cfc_1", payload_hash: HASH_A });
    const shaped = h.logs
      .map((line) => JSON.parse(line) as { event: string; inbox_item_id: string })
      .filter((line) => line.event === "inbox_confirmation_refused");
    expect(shaped.at(-1)).toMatchObject({ inbox_item_id: id });
  });

  it("brings a person who cancels the step-up back to the change's page, with nothing confirmed", async () => {
    const h = await harness();
    const id = await post(h);
    const { response } = await confirmWithStepUp(h, id, await formOf(h, id), { cancel: true });
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toMatch(/text\/html/);
    expect(await response.text()).toContain("Your sign-in could not be checked.");
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect(h.delivered).toHaveLength(0);
  });

  it("refuses every confirmation while the identity provider is down, and keeps taking posts", async () => {
    const h = await harness();
    const id = await post(h);
    const { response } = await confirmWithStepUp(h, id, await formOf(h, id), { beforeCallback: () => h.provider.close() });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("sign-in cannot be reached right now.");
    expect(h.inbox.items.get(id)!.status).toBe("open");
    expect(h.delivered).toHaveLength(0);
    // Running agent work is not the provider's: posting needs no sign-in.
    await expect(post(h, stagedAct({ ref_id: "hold_13" }))).resolves.toMatch(/^ibx_/);
  });
});

describe("a lapsed staged act becomes a handoff", () => {
  it("hands the record to the accountable person with a notification, an audit row and the lapsed outcome", async () => {
    const h = await harness();
    const postedAt = new Date("2026-11-02T09:00:00.000Z");
    const id = await post(h, stagedAct({ deadline: new Date("2026-11-30T00:00:00.000Z") }), postedAt);
    const early = await runInboxDrain(drainDeps(h), new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000 - 1));
    expect(early.lapsed).toBe(0);
    const at = new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000);
    const report = await runInboxDrain(drainDeps(h), at);
    expect(report).toEqual({ lapsed: 1, unrouted: 0, delivered: 1, delivery_failed: 0 });
    expect(h.inbox.items.get(id)!.status).toBe("lapsed");
    const handoff = [...h.inbox.items.values()].find((item) => item.kind === "handoff")!;
    expect(handoff).toMatchObject({ recipientSub: OFFICER, handoff: HANDOFF, lapsedFrom: id, app: "grants" });
    expect(Object.keys(handoff.handoff!).sort()).toEqual(["ask", "collected", "found", "recommended_step", "why_stopped"]);
    expect(h.inbox.notifications).toEqual([
      expect.objectContaining({ recipientSub: OFFICER, kind: INBOX_NAMES.handoff_notification, recordId: handoff.id, parameters: { app_label: "Grants" } }),
    ]);
    expect(h.audits.map((row) => [row.action, row.principal.sub])).toEqual([[INBOX_NAMES.lapse_action, INBOX_NAMES.lapse_operator]]);
    expect(h.delivered[0]?.outcome).toEqual({ staged_act_id: "hold_12", outcome: "lapsed", payload_hash: HASH_A });
    // The person sees the handoff in their inbox, with its five parts.
    const page = await h.app.request(`/inbox/${handoff.id}`, { headers: { cookie: cookieOf(OFFICER) } });
    const html = await page.text();
    for (const part of Object.values(HANDOFF)) expect(html).toContain(part);
    // A second run changes nothing.
    expect(await runInboxDrain(drainDeps(h), at)).toEqual({ lapsed: 0, unrouted: 0, delivered: 0, delivery_failed: 0 });
  });

  it("keeps the handoff with a demoted requester (CAP-30f)", async () => {
    const h = await harness();
    const postedAt = new Date("2026-11-02T09:00:00.000Z");
    await post(h, stagedAct(), postedAt);
    h.inbox.roles.set(`${OFFICER}|grants`, []);
    await runInboxDrain(drainDeps(h), new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000));
    const handoff = [...h.inbox.items.values()].find((item) => item.kind === "handoff")!;
    expect(handoff.recipientSub).toBe(OFFICER);
    expect(h.inbox.notifications[0]?.recipientSub).toBe(OFFICER);
  });

  it("falls back to the sponsor when the kernel no longer holds the requester", async () => {
    const h = await harness();
    const postedAt = new Date("2026-11-02T09:00:00.000Z");
    await post(h, stagedAct(), postedAt);
    h.inbox.people.delete(OFFICER);
    await runInboxDrain(drainDeps(h), new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000));
    const handoff = [...h.inbox.items.values()].find((item) => item.kind === "handoff")!;
    expect(handoff.recipientSub).toBe(SPONSOR);
    expect(h.inbox.notifications[0]?.recipientSub).toBe(SPONSOR);
  });

  it("retries an outcome the app did not take, with backoff", async () => {
    const h = await harness();
    const postedAt = new Date("2026-11-02T09:00:00.000Z");
    const id = await post(h, stagedAct(), postedAt);
    const at = new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000);
    const failing = { ...drainDeps(h), delivery: { deliver: async () => Promise.reject(new Error("app down")) } };
    expect((await runInboxDrain(failing, at)).delivery_failed).toBe(1);
    expect(h.inbox.items.get(id)!.nextDeliveryAt!.getTime() - at.getTime()).toBe(INBOX_TIMING.delivery_backoff_base_seconds * 1000);
    expect((await runInboxDrain(drainDeps(h), at)).delivered).toBe(0);
    const later = new Date(at.getTime() + INBOX_TIMING.delivery_backoff_base_seconds * 1000);
    expect((await runInboxDrain(drainDeps(h), later)).delivered).toBe(1);
  });

  it.each(["markDelivered", "markDeliveryFailed"] as const)("delivers the rest of a run when one act's %s fails, and owes that act to the next", async (marker) => {
    const h = await harness();
    const postedAt = new Date("2026-11-02T09:00:00.000Z");
    const first = await post(h, stagedAct(), postedAt);
    const second = await post(h, stagedAct({ ref_id: "hold_13" }), postedAt);
    const at = new Date(postedAt.getTime() + INBOX_TIMING.challenge_seconds * 1000);
    const working = h.inbox.store[marker];
    h.inbox.store[marker] = async (id, when) => {
      if (id === first) throw new TypeError("the store is down");
      return working(id, when);
    };
    const refusing = {
      ...drainDeps(h),
      delivery: {
        deliver: async (args: Parameters<OutcomeDelivery["deliver"]>[0]) => {
          if (marker === "markDeliveryFailed" && args.outcome.staged_act_id === "hold_12") throw new Error("app down");
        },
      },
    };
    expect(await runInboxDrain(refusing, at)).toMatchObject({ lapsed: 2, delivered: 1, delivery_failed: 1 });
    expect(h.inbox.items.get(second)?.outcomeDeliveredAt).toEqual(at);
    expect(h.inbox.items.get(first)?.outcomeDeliveredAt).toBeUndefined();
    h.inbox.store[marker] = working;
    expect((await runInboxDrain(drainDeps(h), at)).delivered).toBe(1);
  });

  it("holds its timing relations (ARCH-22a, ARCH-22d)", () => {
    expect(Object.values(inboxTimingRelations()).every(Boolean)).toBe(true);
  });
});

describe("the step-up's by-hand checks (checkStepUp)", () => {
  const started = new Date("2026-11-02T12:00:00.000Z");
  const fresh = { nonce: "n-1", authTime: started.getTime() / 1000, acr: STAND_IN_ACR.phishing_resistant };
  // The check runs two minutes after the step-up started: a person may take that long at the provider.
  const expected = { nonce: "n-1", startedAt: started, acceptedAcr: [STAND_IN_ACR.phishing_resistant], now: new Date(started.getTime() + 120_000) };

  it("passes a fresh login at an accepted context with the nonce sent, however long the person took at the provider", () => {
    expect(checkStepUp(fresh, expected)).toBeUndefined();
    expect(checkStepUp({ ...fresh, authTime: fresh.authTime + 90 }, expected)).toBeUndefined();
  });

  it("refuses a login older than the step-up, one more than the tolerance into the future, an echoed nonce that differs, and a missing or other acr", () => {
    expect(checkStepUp({ ...fresh, authTime: fresh.authTime - 61 }, expected)).toBe("auth_time_stale");
    const nowSeconds = expected.now.getTime() / 1000;
    expect(checkStepUp({ ...fresh, authTime: nowSeconds + 61 }, expected)).toBe("auth_time_stale");
    expect(checkStepUp({ ...fresh, authTime: nowSeconds + 60 }, expected)).toBeUndefined();
    expect(checkStepUp({ ...fresh, authTime: undefined }, expected)).toBe("auth_time_missing");
    expect(checkStepUp({ ...fresh, nonce: "n-2" }, expected)).toBe("nonce_mismatch");
    expect(checkStepUp({ ...fresh, acr: undefined }, expected)).toBe("acr_missing");
    expect(checkStepUp({ ...fresh, acr: STAND_IN_ACR.single_factor }, expected)).toBe("acr_not_accepted");
  });

  it("asks for a fresh login at the named context", () => {
    expect(stepUp({ maxAge: 0, acrValues: ["urn:a", "urn:b"] })).toEqual({ max_age: "0", acr_values: "urn:a urn:b", prompt: "login" });
  });
});

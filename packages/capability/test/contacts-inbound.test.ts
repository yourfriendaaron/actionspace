/**
 * Inbound is verified and inert (`CONN-20`, `CNT-05`, `CNT-08`): the
 * `/webhooks/<provider>` route verifies a delivery over its raw body before
 * anything parses it, refuses a tampered or stale one with `401` and records
 * nothing, answers a replay `200` and records nothing, takes a delivery id
 * only from signed material, records an opt-out before the inbound row and
 * any trigger, turns an unknown sender into an `unmatched_inbound` row and a
 * coordinator inbox item with no reply, and starts or resumes a recorded
 * contact's task once as a `contact_message` trigger. Over 20 refusals a
 * minute from one source it answers `429`; an erasure nulls inbound bodies.
 */
import { describe, expect, it } from "vitest";
import {
  Conflict,
  Forbidden,
  INBOUND_SCOPE,
  InvalidInput,
  Locked,
  RECORD_INBOUND_DELIVERY,
  contactMessageEffect,
  contactsCoordinatorSub,
  contactsInboxPost,
  createContactEffects,
  createInvoker,
  createWebhookRoute,
  defineRecordInboundDelivery,
  dispatchEffect,
  serveWebhook,
  withContactEffects,
  withInboxEffects,
} from "../src/index.js";
import type { ChannelProvider, ContactMessageTriggers, ContactTaskRoute, ContactsStore, InboundRequest, WebhookAnswer } from "../src/index.js";
import { SCRIPTED_CHANNEL_HEADERS, captureLogger, createMemoryRateLimiter, createScriptedChannelProvider } from "../src/testing.js";
import type { ScriptedChannelProvider } from "../src/testing.js";
import { onMemoryHandleCommit } from "../src/memory-ports.js";
import { ADDRESSES, APP, COORDINATOR, SECRET, contactsWorld, leakSurface, reminder, visitBooked } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";
import { testContext } from "./helpers.js";

const ORIGIN = "https://app.example.test";
const SERVICE = "svc_crm";
const SOURCE = "203.0.113.7";
const STRANGER = "+15550000099";
/** A secret-shaped string the failing store throws with: no log line may carry it. */
const CANARY = "postgres://svc:canary-s3cret@db.example.test/crm";

interface RecordedTrigger {
  readonly provider: string;
  readonly contact_id: string;
  readonly message_ref: string;
  readonly agent_sub: string;
}

interface InboundWorld {
  world: ContactsWorld;
  provider: ScriptedChannelProvider;
  /** The contacts store as `record_inbound_delivery` sees it, logging each call's name in order. */
  calls: string[];
  /** Committed `contact_message` triggers. */
  triggers: RecordedTrigger[];
  routes: Map<string, ContactTaskRoute>;
  /** Makes the trigger port throw, as a database failure mid-request would. */
  failTriggers: { on: boolean };
  /** Freezes every capability the world invokes. */
  frozen: { on: boolean };
  parsed: { count: number };
  post(request: InboundRequest, source?: string): Promise<WebhookAnswer>;
}

/** The contacts world with the webhook route mounted over the scripted provider, invoking `record_inbound_delivery` as the app's service. */
function inboundWorld(options: { mode?: "timestamp" | "no_timestamp" } = {}): InboundWorld {
  const world = contactsWorld({ kinds: [visitBooked, reminder], logger: captureLogger() });
  const now = () => new Date(world.clock.now);
  const provider = createScriptedChannelProvider({ secret: SECRET, mode: options.mode ?? "timestamp", now });
  const parsed = { count: 0 };
  // `parseInbound` counted, so a test sees whether anything parsed a refused delivery.
  const counted = Object.assign(Object.create(provider) as ScriptedChannelProvider, {
    parseInbound: (inbound: Parameters<ScriptedChannelProvider["parseInbound"]>[0]) => {
      parsed.count += 1;
      return provider.parseInbound(inbound);
    },
  });
  const calls: string[] = [];
  const contacts = new Proxy(world.memory.contacts, {
    get(target, name, receiver) {
      const value: unknown = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(name));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as ContactsStore;
  const triggers: RecordedTrigger[] = [];
  const routes = new Map<string, ContactTaskRoute>();
  const failTriggers = { on: false };
  const frozen = { on: false };
  const port: ContactMessageTriggers = {
    async trigger({ provider: name, contact_id, message_ref, db }) {
      calls.push("trigger");
      if (failTriggers.on) throw new Error(`trigger store unreachable at ${CANARY}`);
      const routed = routes.get(contact_id) ?? "none";
      if (routed === "none") return "none";
      if (triggers.some((row) => row.provider === name && row.message_ref === message_ref)) return "duplicate";
      const row = { provider: name, contact_id, message_ref, agent_sub: routed.agent_sub };
      // On the request's unit: kept only when it commits.
      onMemoryHandleCommit(db, () => triggers.push(row));
      return "recorded";
    },
  };
  const record = defineRecordInboundDelivery({
    registry: world.registry,
    app: APP,
    providers: [provider.name],
    kinds: [visitBooked, reminder],
    contacts,
    messages: world.memory.messages,
    triggers: port,
    coordinator_sub: contactsCoordinatorSub((name) => (name === "contacts.coordinator_sub" ? COORDINATOR : undefined)),
    reattest_by: "2027-06-01",
    logger: world.logger,
    now,
  });
  const effects = withContactEffects(
    createContactEffects({ provider, messages: world.memory.messages, contacts: world.memory.contacts, kinds: [visitBooked, reminder], organisation: "Acme Lettings", logger: world.logger, now }),
    withInboxEffects(
      {
        stage: async () => undefined,
        record: async () => undefined,
        sendOther: async (effect) => {
          throw new Error(`no provider ${effect.provider} in this world`);
        },
      },
      {
        inbox: world.inbox,
        load: ({ target, correlation_id }) =>
          contactsInboxPost({ contacts: world.memory.contacts, messages: world.memory.messages }, { app: APP, target, correlation_id, coordinator_sub: COORDINATOR }),
      },
    ),
  );
  const invoke = createInvoker({ ...world.ports, freeze: { isFrozen: async () => frozen.on }, effects }, { registry: world.registry });
  const service = testContext({ principal: { sub: SERVICE, type: "service" }, acting_for: { sub: SERVICE, type: "service" }, roles: [], scopes: [`${APP}:${INBOUND_SCOPE}`] });
  const route = createWebhookRoute({
    providers: [counted],
    public_origin: ORIGIN,
    record: (input, meta) => invoke(record, input, service, { ...meta, surface: "job" }),
    limiter: createMemoryRateLimiter({ now }),
    logger: world.logger,
    now,
  });
  return {
    world,
    provider,
    calls,
    triggers,
    routes,
    failTriggers,
    frozen,
    parsed,
    post: (request, source = SOURCE) =>
      route({ provider: provider.name, headers: request.headers, body: request.body, source, correlation_id: `cor_whk_${String(calls.length)}` }),
  };
}

const inboundRows = (w: InboundWorld) => [...w.world.memory.state.inbound.values()];

/** A recorded tenant whose agent task `tsk_repairs` the route resumes. */
async function routedTenant(w: InboundWorld, args: Parameters<ContactsWorld["tenant"]>[0] = {}): Promise<string> {
  const contact_id = await w.world.tenant(args);
  w.routes.set(contact_id, { resume: "tsk_repairs", agent_sub: "agt_repairs" });
  return contact_id;
}

describe("verification before parsing (CONN-20a)", () => {
  it("answers a tampered delivery 401 before it is parsed for use, records nothing and logs the provider and reason only", async () => {
    const w = inboundWorld();
    await routedTenant(w);
    const signed = await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "no heating" });
    const answered = await w.post(w.provider.tamper(signed));
    expect(answered.status).toBe(401);
    expect(w.parsed.count).toBe(0);
    expect(inboundRows(w)).toEqual([]);
    expect(w.triggers).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(w.world.logger.lines.filter((line) => line.event === "webhook_refused")).toEqual([
      expect.objectContaining({ event: "webhook_refused", fields: { correlation_id: expect.any(String), provider: w.provider.name, reason: "tampered" } }),
    ]);
    expect(JSON.stringify(w.world.logger.lines)).not.toContain("heating");
    expect(JSON.stringify(w.world.logger.lines)).not.toContain(SOURCE);
  });

  it("refuses an unsigned delivery, and one signed for another URL", async () => {
    const w = inboundWorld();
    const signed = await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "hello" });
    const { [SCRIPTED_CHANNEL_HEADERS.hmac]: _mac, ...unsigned } = signed.headers;
    expect((await w.post({ ...signed, headers: unsigned })).status).toBe(401);
    const elsewhere = createScriptedChannelProvider({ secret: SECRET, public_url: "https://evil.example.test/webhooks/scripted-channel", now: () => w.world.clock.now });
    expect((await w.post(await elsewhere.inboundMessage({ from: STRANGER, channel: "sms", text: "hello" }))).status).toBe(401);
    expect(w.parsed.count).toBe(0);
    expect(inboundRows(w)).toEqual([]);
  });

  it("refuses a stale delivery from the timestamp-signing stand-in", async () => {
    const w = inboundWorld({ mode: "timestamp" });
    await routedTenant(w);
    const stale = await w.provider.inboundMessage(
      { from: ADDRESSES.sms, channel: "sms", text: "no heating" },
      { signed_at: new Date(w.world.clock.now.getTime() - 301_000) },
    );
    expect((await w.post(stale)).status).toBe(401);
    expect(w.world.logger.lines.find((line) => line.event === "webhook_refused")).toMatchObject({ fields: { reason: "stale" } });
    expect(w.parsed.count).toBe(0);
    expect(inboundRows(w)).toEqual([]);
    expect(w.triggers).toEqual([]);
  });

  it("answers past 20 refusals a minute from one source 429 with Retry-After, and another source still 401", async () => {
    const w = inboundWorld();
    const forged = w.provider.tamper(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "x" }));
    const answers: number[] = [];
    for (let at = 0; at < 21; at += 1) answers.push((await w.post(forged)).status);
    expect(answers.slice(0, 20).every((status) => status === 401)).toBe(true);
    const throttled = await w.post(forged);
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
    expect(answers[20]).toBe(429);
    expect((await w.post(forged, "198.51.100.4")).status).toBe(401);
    // A verified delivery from the throttled source still lands: the limit counts refusals only.
    expect((await w.post(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "hi" }))).status).toBe(200);
  });
});

describe("the provider's delivery budget (CONN-20c)", () => {
  it("spends no provider slot on a refusal, so unsigned traffic cannot starve a following signed delivery", async () => {
    const w = inboundWorld();
    const route = createWebhookRoute({
      providers: [w.provider],
      public_origin: ORIGIN,
      record: async () => undefined,
      limiter: createMemoryRateLimiter({ now: () => w.world.clock.now }),
      limits: { per_provider: "2/minute", refusals_per_source: "20/minute" },
      logger: w.world.logger,
      now: () => w.world.clock.now,
    });
    const forged = w.provider.tamper(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "x" }));
    const post = (headers: Record<string, string>, body: string) =>
      route({ provider: w.provider.name, headers, body, source: SOURCE, correlation_id: "cor_slot" });
    const answers: number[] = [];
    for (let at = 0; at < 5; at += 1) answers.push((await post(forged.headers, forged.body)).status);
    expect(answers).toEqual([401, 401, 401, 401, 401]);
    const signed = await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "hi" });
    expect((await post(signed.headers, signed.body)).status).toBe(200);
  });
});

describe("recorded once (CONN-20b, CNT-08)", () => {
  it("answers a replay of a no-timestamp signed delivery 200 and adds no row or trigger", async () => {
    const w = inboundWorld({ mode: "no_timestamp" });
    const contact_id = await routedTenant(w);
    const signed = await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "no heating" });
    expect((await w.post(signed)).status).toBe(200);
    w.world.clock.now = new Date(w.world.clock.now.getTime() + 7 * 86_400_000);
    expect((await w.post(signed)).status).toBe(200);
    expect(inboundRows(w)).toHaveLength(1);
    expect(inboundRows(w)[0]).toMatchObject({ kind: "message", contact_id, body: "no heating", channel: "sms" });
    expect(w.triggers).toEqual([{ provider: w.provider.name, contact_id, message_ref: inboundRows(w)[0]!.provider_message_id, agent_sub: "agt_repairs" }]);
  });

  it("never takes a delivery id from the unsigned header", async () => {
    const w = inboundWorld();
    await routedTenant(w);
    const first = await w.provider.inbound([{ type: "message", from: ADDRESSES.sms, channel: "sms", text: "one", provider_message_id: "sci_a" }], { delivery_id_header: "hdr_same" });
    const second = await w.provider.inbound([{ type: "message", from: ADDRESSES.sms, channel: "sms", text: "two", provider_message_id: "sci_b" }], { delivery_id_header: "hdr_same" });
    expect((await w.post(first)).status).toBe(200);
    expect((await w.post(second)).status).toBe(200);
    // The same signed delivery under another header value is still the one delivery.
    expect((await w.post({ ...first, headers: { ...first.headers, [SCRIPTED_CHANNEL_HEADERS.delivery_id]: "hdr_other" } })).status).toBe(200);
    expect(inboundRows(w).map((row) => row.delivery_id)).toEqual(["sci_a", "sci_b"]);
    expect(w.triggers.map((row) => row.message_ref)).toEqual(["sci_a", "sci_b"]);
  });

  it("records two receipts of one message with different statuses, and the same status twice once", async () => {
    const w = inboundWorld();
    const contact_id = await w.world.tenant();
    const staged = await w.world.stage(contact_id);
    const sent = w.world.memory.state.messages.get(staged.contact_message_id)!;
    expect(sent.status).toBe("sent");
    const id = sent.provider_message_id!;
    expect((await w.post(await w.provider.receipt(id, "undelivered"))).status).toBe(200);
    expect(w.world.memory.state.messages.get(sent.id)?.delivery_outcome).toBe("undelivered");
    expect((await w.post(await w.provider.receipt(id, "delivered"))).status).toBe(200);
    expect((await w.post(await w.provider.receipt(id, "delivered"))).status).toBe(200);
    expect(inboundRows(w).map((row) => [row.kind, row.delivery_id, row.body])).toEqual([
      ["receipt", `${id}:undelivered`, null],
      ["receipt", `${id}:delivered`, null],
    ]);
    expect(w.world.memory.state.messages.get(sent.id)?.delivery_outcome).toBe("delivered");
  });

  it("records a receipt for a message no row holds, changing nothing", async () => {
    const w = inboundWorld();
    expect((await w.post(await w.provider.receipt("scm_unknown", "delivered"))).status).toBe(200);
    expect(inboundRows(w).map((row) => row.delivery_id)).toEqual(["scm_unknown:delivered"]);
    expect(w.world.logger.lines.some((line) => line.event === "contact_receipt_unmatched")).toBe(true);
  });

  it("answers 500 and records nothing when the request's unit fails, so the vendor's retry lands once", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w);
    const signed = await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "no heating" });
    w.failTriggers.on = true;
    expect((await w.post(signed)).status).toBe(500);
    expect(w.world.logger.lines.filter((line) => line.event === "webhook_failed")).toEqual([
      expect.objectContaining({ level: "error", fields: expect.objectContaining({ provider: w.provider.name, status: 500, error_name: "Error" }) }),
    ]);
    expect(JSON.stringify(w.world.logger.lines)).not.toContain("canary-s3cret");
    expect(inboundRows(w)).toEqual([]);
    expect(w.world.memory.state.last_inbound.size).toBe(0);
    w.failTriggers.on = false;
    expect((await w.post(signed)).status).toBe(200);
    expect(inboundRows(w)).toHaveLength(1);
    expect(w.triggers.map((row) => row.contact_id)).toEqual([contact_id]);
  });
});

describe("a recording refused for a while (CNT-08)", () => {
  it("answers a delivery refused while recording is frozen as a server failure, and records the vendor's retry once", async () => {
    const w = inboundWorld();
    const signed = await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "no heating" });
    w.frozen.on = true;
    expect((await w.post(signed)).status).toBe(500);
    expect(inboundRows(w)).toEqual([]);
    w.frozen.on = false;
    // Past the freeze cache's time to live (`AUTHZ-08`).
    w.world.clock.now = new Date(w.world.clock.now.getTime() + 6_000);
    expect((await w.post(signed)).status).toBe(200);
    expect((await w.post(signed)).status).toBe(200);
    expect(inboundRows(w)).toHaveLength(1);
  });

  it.each([
    ["a frozen capability", new Locked(), 500],
    ["its key held by a running request", new Conflict("idempotency_in_flight", "held"), 500],
    ["its key reused for another payload", new Conflict("idempotency_key_reused", "used"), 400],
    ["input the capability refuses", new InvalidInput([]), 400],
    ["a principal with no grant", new Forbidden("missing_scope"), 400],
  ])("answers a delivery refused for %s with what a retry can change", async (_name, refusal, status) => {
    const w = inboundWorld();
    const route = createWebhookRoute({
      providers: [w.provider],
      public_origin: ORIGIN,
      record: async () => {
        throw refusal;
      },
      limiter: createMemoryRateLimiter({ now: () => w.world.clock.now }),
      logger: w.world.logger,
      now: () => w.world.clock.now,
    });
    const signed = await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "STOP" });
    expect((await route({ provider: w.provider.name, headers: signed.headers, body: signed.body, source: SOURCE, correlation_id: "cor_refused" })).status).toBe(status);
  });
});

describe("opt-out keywords (CNT-05)", () => {
  it("records opted_out before the inbound row or trigger exists, for every purpose on that channel", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w);
    await w.world.consent(contact_id, "sms", "opted_in", "marketing");
    expect((await w.post(await w.provider.optOut({ from: ADDRESSES.sms, channel: "sms", keyword: "stop" }))).status).toBe(200);
    expect(w.calls.indexOf("recordOptOut")).toBeGreaterThan(-1);
    expect(w.calls.indexOf("recordOptOut")).toBeLessThan(w.calls.indexOf("recordInbound"));
    expect(w.calls).not.toContain("trigger");
    expect(w.triggers).toEqual([]);
    const latest = (purpose: string) => w.world.memory.state.consent.filter((row) => row.contact_id === contact_id && row.channel === "sms" && row.purpose === purpose).at(-1);
    expect(latest("repair_updates")).toMatchObject({ state: "opted_out", evidence: { source: "inbound_opt_out:scripted-channel", recorded_by: SERVICE } });
    expect(latest("marketing")?.state).toBe("opted_out");
    // Another channel, and do-not-contact, are untouched.
    expect(w.world.memory.state.consent.filter((row) => row.contact_id === contact_id && row.channel === "email").at(-1)?.state).toBe("opted_in");
    expect(w.world.memory.state.contacts.get(contact_id)?.do_not_contact).toBe(false);
    expect(inboundRows(w)).toEqual([expect.objectContaining({ kind: "opt_out", contact_id, body: null })]);
  });

  it("blocks a send already staged: the dispatch re-check ends it suppressed", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w);
    w.world.provider.respond("unavailable");
    const staged = await w.world.stage(contact_id);
    expect(w.world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("pending");
    expect((await w.post(await w.provider.optOut({ from: ADDRESSES.sms, channel: "sms" }))).status).toBe(200);
    w.world.clock.now = new Date(w.world.clock.now.getTime() + 120_000);
    const row = w.world.memory.state.messages.get(staged.contact_message_id)!;
    await dispatchEffect({
      effect: contactMessageEffect(w.world.provider.name, row),
      ports: { effects: w.world.ports.effects!, logger: w.world.ports.logger },
      context: { correlation_id: "cor_drain", reportSpend: () => undefined },
      keep: { kind: "none" },
      capability: "deliver_contact_messages",
      correlation_id: "cor_drain",
    });
    expect(w.world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("suppressed");
    expect(w.world.provider.accepted).toEqual([]);
  });

  it("opts out every contact sharing the sender's address, and an unknown sender's keyword changes no consent", async () => {
    const w = inboundWorld();
    const first = await w.world.tenant({ addresses: { sms: ADDRESSES.sms } });
    const second = await w.world.tenant({ addresses: { sms: ADDRESSES.sms } });
    const before = w.world.memory.state.consent.length;
    await w.post(await w.provider.optOut({ from: ADDRESSES.sms, channel: "sms" }));
    for (const contact_id of [first, second]) {
      expect(w.world.memory.state.consent.filter((row) => row.contact_id === contact_id && row.channel === "sms").at(-1)?.state).toBe("opted_out");
    }
    const opted = w.world.memory.state.consent.length;
    expect(opted).toBeGreaterThan(before);
    await w.post(await w.provider.optOut({ from: STRANGER, channel: "sms" }));
    expect(w.world.memory.state.consent.length).toBe(opted);
    expect([...w.world.memory.state.unmatched.values()].map((row) => row.channel)).toEqual(["sms"]);
  });
});

describe("an email sender in another letter case (CNT-05, CNT-08)", () => {
  it("is the contact the address was recorded for, and an opt-out reaches every such contact", async () => {
    const w = inboundWorld();
    const first = await w.world.tenant({ addresses: { email: "Tenant@Example.test" } });
    const second = await w.world.tenant({ addresses: { email: "tenant@example.test" } });
    await w.post(await w.provider.optOut({ from: "TENANT@example.test", channel: "email" }));
    for (const contact_id of [first, second]) {
      expect(w.world.memory.state.consent.filter((row) => row.contact_id === contact_id && row.channel === "email").at(-1)?.state).toBe("opted_out");
    }
    expect(w.world.memory.state.unmatched.size).toBe(0);
  });
});

describe("inbound messages (CNT-08)", () => {
  it("turns an unknown sender into an unmatched_inbound row and an inbox item for contacts.coordinator_sub, and sends no reply", async () => {
    const w = inboundWorld();
    await routedTenant(w);
    expect((await w.post(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "who is this? call me" }))).status).toBe(200);
    const unmatched = [...w.world.memory.state.unmatched.entries()];
    expect(unmatched.map(([, row]) => [row.sender, row.body])).toEqual([[STRANGER, "who is this? call me"]]);
    expect(inboundRows(w)).toEqual([expect.objectContaining({ kind: "message", contact_id: null, body: null })]);
    expect(w.world.inbox.items).toEqual([
      expect.objectContaining({ kind: "unmatched_inbound", app: APP, ref_id: unmatched[0]![0], recipient_sub: COORDINATOR }),
    ]);
    const item = JSON.stringify(w.world.inbox.items);
    expect(item).not.toContain(STRANGER);
    expect(item).not.toContain("call me");
    expect(w.triggers).toEqual([]);
    expect(w.world.provider.sends).toEqual([]);
    expect(w.world.memory.state.messages.size).toBe(0);
  });

  it("keeps an inbound's text as PostgreSQL does, with U+0000 replaced", async () => {
    const w = inboundWorld();
    await routedTenant(w);
    expect((await w.post(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "who\u0000 is this?" }))).status).toBe(200);
    expect([...w.world.memory.state.unmatched.values()].map((row) => row.body)).toEqual(["who\ufffd is this?"]);
  });

  it("starts or resumes a recorded sender's subscribed task once, as a contact_message trigger, with the body only on its row", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w, { addresses: { whatsapp: ADDRESSES.whatsapp } });
    const signed = await w.provider.inboundMessage({ from: ADDRESSES.whatsapp, channel: "whatsapp", text: "Nie mam ogrzewania" });
    expect((await w.post(signed)).status).toBe(200);
    expect((await w.post(signed)).status).toBe(200);
    expect(w.triggers).toEqual([{ provider: w.provider.name, contact_id, message_ref: inboundRows(w)[0]!.provider_message_id, agent_sub: "agt_repairs" }]);
    expect(JSON.stringify(w.triggers)).not.toContain("ogrzewania");
    expect(inboundRows(w)).toEqual([expect.objectContaining({ contact_id, body: "Nie mam ogrzewania", channel: "whatsapp" })]);
    // `CNT-02`: the inbound opens the vendor's 24-hour window.
    expect(w.world.memory.state.last_inbound.get(`${contact_id}:whatsapp`)).toEqual(w.world.clock.now);
    expect(w.world.inbox.items).toEqual([]);
    expect(w.world.provider.sends).toEqual([]);
  });

  it("triggers for a contact opted out of the channel: consent governs outbound only", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w, { consent: [] });
    await w.world.consent(contact_id, "sms", "opted_out");
    await w.post(await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "still cold" }));
    expect(w.triggers.map((row) => row.contact_id)).toEqual([contact_id]);
  });

  it("handles a contact the route names no task for, and a do-not-contact contact, as the coordinator's: recorded, an inbox item, no trigger", async () => {
    const w = inboundWorld();
    const unrouted = await w.world.tenant({ addresses: { sms: ADDRESSES.sms } });
    const refused = await routedTenant(w, { addresses: { email: ADDRESSES.email }, do_not_contact: true });
    await w.post(await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "hello?" }));
    await w.post(await w.provider.inboundMessage({ from: ADDRESSES.email, channel: "email", text: "please call" }));
    expect(w.triggers).toEqual([]);
    expect(inboundRows(w).map((row) => [row.contact_id, row.body])).toEqual([
      [unrouted, "hello?"],
      [refused, "please call"],
    ]);
    // Linked to the contact, so erased with it; never an unmatched row (point 20).
    expect(w.world.memory.state.unmatched.size).toBe(0);
    expect(w.world.inbox.items.map((item) => [item.kind, item.recipient_sub])).toEqual([
      ["unmatched_inbound", COORDINATOR],
      ["unmatched_inbound", COORDINATOR],
    ]);
    expect(w.world.provider.sends).toEqual([]);
  });

  it("sends a message from several contacts sharing an address to the coordinator, linked to none", async () => {
    const w = inboundWorld();
    await routedTenant(w, { addresses: { sms: ADDRESSES.sms } });
    await routedTenant(w, { addresses: { sms: ADDRESSES.sms } });
    await w.post(await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "which flat?" }));
    expect(w.triggers).toEqual([]);
    expect(w.world.memory.state.unmatched.size).toBe(1);
    expect(w.world.inbox.items.map((item) => item.kind)).toEqual(["unmatched_inbound"]);
  });

  it("leaks no address, sender or body into a log line, audit row or inbox item", async () => {
    const w = inboundWorld();
    await routedTenant(w);
    await w.post(await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "secret plan alpha" }));
    await w.post(await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "secret plan beta" }));
    await w.post(await w.provider.optOut({ from: ADDRESSES.sms, channel: "sms" }));
    const surface = leakSurface(w.world);
    for (const text of [ADDRESSES.sms, STRANGER, "secret plan", SOURCE]) expect(surface).not.toContain(text);
  });
});

describe("erasure reaches inbound bodies (CNT-01a, point 20)", () => {
  it("erase_contact nulls the contact's inbound bodies and keeps the id-only rows for dedupe", async () => {
    const w = inboundWorld();
    const contact_id = await routedTenant(w);
    const signed = await w.provider.inboundMessage({ from: ADDRESSES.sms, channel: "sms", text: "no heating" });
    await w.post(signed);
    await w.world.invoke(w.world.caps.eraseContact, { contact_id, expected_version: 1 });
    expect(inboundRows(w)).toEqual([expect.objectContaining({ contact_id, body: null, kind: "message" })]);
    expect(JSON.stringify([...w.world.memory.state.inbound.values()])).not.toContain("heating");
    // The replay after erasure is still a duplicate, and starts nothing.
    expect((await w.post(signed)).status).toBe(200);
    expect(inboundRows(w)).toHaveLength(1);
    expect(w.triggers).toHaveLength(1);
  });
});

describe("the app's wiring", () => {
  it("refuses to start without contacts.coordinator_sub", () => {
    expect(() => contactsCoordinatorSub(() => undefined)).toThrow(/contacts\.coordinator_sub/);
    expect(() => contactsCoordinatorSub(() => " ")).toThrow(/contacts\.coordinator_sub/);
  });

  it("refuses an empty provider list at composition", () => {
    const w = inboundWorld();
    const route = (providers: readonly ChannelProvider[]) =>
      createWebhookRoute({ providers, public_origin: ORIGIN, record: async () => undefined, limiter: createMemoryRateLimiter(), logger: w.world.logger });
    expect(() => route([])).toThrow(/CONN-20/);
  });

  it("registers record_inbound_delivery for the service principal alone: job surface, never an agent's", () => {
    const w = inboundWorld();
    const cap = w.world.registry.get(RECORD_INBOUND_DELIVERY)!;
    expect(cap.surfaces).toEqual(["job"]);
    expect(cap.agent_reachable).toBe(false);
    expect(cap.required_scope).toBe(`${APP}:${INBOUND_SCOPE}`);
  });

  it("serves the route over a Fetch Request, refusing another method and an oversized body unread", async () => {
    const w = inboundWorld();
    const route = createWebhookRoute({
      providers: [w.provider],
      public_origin: ORIGIN,
      record: async () => undefined,
      limiter: createMemoryRateLimiter(),
      logger: w.world.logger,
      now: () => w.world.clock.now,
    });
    const args = { provider: w.provider.name, source: SOURCE, correlation_id: "cor_fetch" };
    const signed = await w.provider.inboundMessage({ from: STRANGER, channel: "sms", text: "hi" });
    const ok = await serveWebhook(route, new Request(`${ORIGIN}/webhooks/${w.provider.name}`, { method: "POST", headers: signed.headers, body: signed.body }), args);
    expect(ok.status).toBe(200);
    expect((await serveWebhook(route, new Request(`${ORIGIN}/webhooks/x`, { method: "GET" }), args)).status).toBe(405);
    const huge = await serveWebhook(route, new Request(`${ORIGIN}/webhooks/x`, { method: "POST", body: "x".repeat(300 * 1024) }), args);
    expect(huge.status).toBe(413);
    expect((await route({ provider: "unknown", headers: {}, body: "", source: SOURCE, correlation_id: "cor_unknown" })).status).toBe(404);
  });
});

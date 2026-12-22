/**
 * The agent ledger against a migrated database, as the runtime role
 * (as-fsy.5, `CAP-18`, `DATA-12`): two apps' pipelines run a cloud agent's
 * model rounds through the model-spend client, over the kernel's REST routes,
 * into the kernel's own pipeline and units of work. Pinned: N concurrent
 * rounds in two apps never pass the agent's daily budget, with exact totals;
 * a reservation is the declared ceiling and settles to reported usage; a
 * failed invocation releases its reservation; a repeated operation id books
 * once under concurrency; recovery releases a reservation an hour past its
 * deadline and never before; a settle after recovery still counts; another
 * app's reservation is not found.
 *
 * Admission is the real one over an in-memory envelope port; the kernel's
 * reserve checks the agent's envelope in the seeded envelope tables (`IDN-14`).
 */

import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { MICRO_PER_MINOR, Registry, createInvoker, createKernelModelSpendLedger } from "@yourfriendaaron/capability";
// From source, as the alias resolves the package: one copy of the error classes the answer maps.
import { mountRest } from "../../../capability/src/surfaces/rest.js";
import type {
  AgentAuthorityPorts,
  AuthzContext,
  EnvelopeIntrospection,
  InvocationContext,
  InvocationMeta,
  ModelRoundDeclaration,
  MoneyReserve,
} from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "../../../capability/src/testing.js";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { AGENT_LEDGER_NAMES, declareAgentLedgerCapabilities } from "../../src/capabilities/agent-ledger/agent-ledger.js";
import { sqlWorkerAllowanceLedger } from "../../src/capabilities/agents/agents.js";
import type { KernelDatabase } from "../../src/db-client.js";
import { inTransaction } from "../../src/db-client.js";
import { createKernelHandles } from "../../src/db/runtime/units.js";
import {
  AGENT_LEDGER_RECOVERY,
  openAgentTaskBucket,
  readAgentLedgerBucket,
  readAgentLedgerBuckets,
  recoverAgentModelSpend,
  releaseAgentModelSpend,
  reserveAgentModelSpend,
  setAgentBudget,
  setAgentModelBudget,
  settleAgentModelSpend,
} from "../../src/domain/agent-ledger.js";
import type { ReserveInput } from "../../src/domain/agent-ledger.js";
import { ALL_KERNEL_SCOPES } from "../../src/identity/scopes.js";
import { KERNEL_LOG_EVENTS } from "../../src/log-events.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runtimeDatabase } from "./runtime-database.js";


const RUN = randomBytes(4).toString("hex");
/** Cluster-global, so named for this run too: two runs on one server share none, and `close` drops them. */
const ROLES: KernelDatabaseRoles = {
  owner: `kernel_ledger_live_owner_${RUN}`,
  runtime: `kernel_ledger_live_runtime_${RUN}`,
  operator: `kernel_ledger_live_operator_${RUN}`,
  readOnly: `kernel_ledger_live_readonly_${RUN}`,
};

const NOW = new Date("2026-05-08T18:54:00.123Z");
const DAY = "2026-05-08";
const AGENT = "agt_01LEDGERLIVE";
const ENVELOPE = "env_01LEDGERLIVE";
/** A mandated envelope on `MANDATE`: what a mandated task's model round reserves under. */
const MANDATED_ENVELOPE = "env_01LEDGERMANDATED";
const SERVICES = { crm: "svc_01LEDGERCRM", desk: "svc_01LEDGERDESK" } as const;

const ROUND: ModelRoundDeclaration = {
  currency: "USD",
  round_timeout_seconds: 120,
  max_output_tokens: 1000,
  input_price_micro_per_token: 2,
  output_price_micro_per_token: 10,
  chars_per_token: 4,
};
const INPUT = { name: "Northwind" };

const GRANTOR = "usr_01LEDGERGRANTOR";
const MANDATE = "mdt_01JD0000000000000000000001";
const REPLACEMENT = "mdt_01JD0000000000000000000002";
/** One mandated act's amount. */
const ACT = 1_000;
const MANDATE_CAPS = [
  { window: "day", currency: "USD", amount_micro: 12 * ACT },
  { window: "mandate_life", count: 1_000 },
  { window: "utc_month", currency: "USD", exposure_micro: 1_000_000 },
];
/** Another chain's mandate for the same agent: an act naming it under `MANDATED_ENVELOPE` is refused. */
const OTHER_CHAIN = "mdt_01JD0000000000000000000003";
const entry = (capability: string, over: Record<string, unknown> = {}) => ({ capability, caps: [], mitigation: [], ...over });
/** The entries the seeded grants sign: the acts' own, and three that carry entry limits (`IDN-15`). */
const MANDATE_ENTRIES = [
  entry("crm.summarise_firm", { mitigation: ["crm.undo_summary"] }),
  entry("desk.summarise_firm"),
  // At most 3 * ACT in a month on this entry, though the mandate's day allows 12.
  entry("crm.book_slot", { caps: [{ window: "utc_month", currency: "USD", amount_micro: 3 * ACT }] }),
  // Twice a day, at most 2 * ACT an act.
  entry("crm.ping", {
    per_act: { currency: "USD", amount_micro: 2 * ACT },
    frequency: { count: 2, window: "day" },
    caps: [{ window: "mandate_life", currency: "USD", amount_micro: 100 * ACT }],
  }),
];
/** A task of this mandate runs at most this many model rounds (`task_limits.max_rounds_per_task`). */
const MAX_ROUNDS = 3;
const SEEDED_GRANT = {
  caps: MANDATE_CAPS,
  entries: MANDATE_ENTRIES,
  task_limits: { max_concurrent_tasks: 10, max_tasks_per_day: 10, max_rounds_per_task: MAX_ROUNDS, wall_clock_seconds: 3600 },
};
/** `{"name":"Northwind"}`: 20 characters, 5 tokens; 1000 × 10 + 5 × 2. */
const CEILING = 10_010;
const BUDGET = 7 * CEILING;

let db: IsolatedDatabase;
let kernelDb: KernelDatabase;
let kernelRest: Hono;

function serviceContext(sub: string): AuthzContext {
  return buildAuthzContext({
    principal: { sub, type: "service" },
    acting_for: { sub, type: "service" },
    roles: [],
    scopes: [AGENT_LEDGER_NAMES.scope],
    claims: "fresh",
    token: { jti: `tok_${sub}`, iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;
}

/** A kernel admin holds every kernel scope (`kernel.admin`). */
function personContext(sub: string, scopes: string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: `tok_${sub}`, iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;
}

function envelopePort(): AgentAuthorityPorts["envelope"] {
  return {
    async introspect(args): Promise<EnvelopeIntrospection> {
      return {
        active: args.envelope_id === ENVELOPE,
        envelope_id: args.envelope_id,
        agent_sub: AGENT,
        mode: "on_request",
        request_id: "req_01LEDGERLIVE",
        requester_sub: "usr_alice",
        tenant: "acme",
        capabilities: ["crm.summarise_firm", "desk.summarise_firm"],
        read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
        exp: 4102444800,
        paused: false,
        requester_roles: [],
        required_roles: [],
      };
    },
    async revoke() {},
  };
}

/** One app's invoker: its agent's rounds book through the client, over the kernel's REST routes. */
function appInvoker(app: keyof typeof SERVICES) {
  const { ports } = memoryRuntimePorts({ app, now: () => NOW });
  ports.limiter = { take: async () => ({ allowed: true }) };
  ports.budget = { hasRoom: async () => true, record: async () => undefined };
  const unused = async (): Promise<never> => {
    throw new Error("not in this test");
  };
  ports.agent_authority = {
    envelope: envelopePort(),
    ledger: createKernelModelSpendLedger({
      endpoint: "https://kernel.test/v1/agent-ledger",
      serviceToken: async () => SERVICES[app],
      logger: { internal: () => undefined },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => kernelRest.request(String(input), init)) as typeof fetch,
    }),
    inbox: { post: unused },
    token: { exchange: unused },
  };
  // The real admission reads `on_confirm` from a registry; nothing here names one.
  return createInvoker(ports, { registry: { all: () => [] } });
}

function summarise(handler: (ctx: InvocationContext) => Promise<void>) {
  return new Registry().define({
    name: "summarise_firm",
    title: "Summarise a firm",
    summary: "Summarise a firm with a model.",
    required_scope: "crm:read",
    side_effects: ["read", "external"],
    audit_action: "crm.summarise_firm",
    data_class: "internal",
    resource_type: "crm.firm",
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/firms/summaries", success: 200 },
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    model_round: ROUND,
    failure_states: [],
    input: z.strictObject({ name: z.string().max(200) }),
    output: z.strictObject({ summary: z.string().max(200) }),
    handler: async (_input: unknown, ctx: InvocationContext) => {
      await handler(ctx);
      return { summary: "ok" };
    },
  } as never);
}

const agentContext = () =>
  buildAuthzContext({
    principal: { sub: AGENT, type: "agent" },
    acting_for: { sub: "usr_alice", type: "user" },
    roles: [],
    scopes: ["crm:read"],
    claims: "fresh",
    envelope_id: ENVELOPE,
    token: { jti: "tok_agent", iss: "https://kernel.test", aud: "https://crm.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

const meta = (correlation_id: string): InvocationMeta => ({ correlation_id, request_id: `req_${correlation_id}`, surface: "rest" });

async function bucket() {
  return inTransaction(kernelDb, (tx) => readAgentLedgerBucket(tx, { agent_sub: AGENT, currency: "USD", window_start: DAY }));
}

async function setBudget(per_day_micro: number) {
  await inTransaction(kernelDb, (tx) => setAgentModelBudget(tx, { agent_sub: AGENT, currency: "USD", per_day_micro, now: NOW }));
}

/**
 * Clears the agent's rows between tests, as the owner: the runtime role holds no DELETE on them. A
 * reservation is deleted, not truncated: a mitigation envelope's foreign key names the table.
 */
async function resetLedger() {
  await db.raw(
    `TRUNCATE kernel.agent_ledger_settlement, kernel.agent_ledger_reservation_bucket, kernel.agent_ledger_bucket, kernel.agent_model_budget, kernel.agent_budget`,
  );
  await db.raw(`DELETE FROM kernel.agent_ledger_reservation`);
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_ledger", maxConnections: 8 });
  for (const role of Object.values(ROLES)) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toContain("0008_agent_ledger.sql");
  expect(migrated.applied).toContain("0011_agent_envelopes.sql");
  expect(migrated.applied).toContain("0013_agent_ledger_full.sql");
  for (const [app, service] of Object.entries(SERVICES)) {
    await db.raw(
      `INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by) VALUES ($1, $2, now(), 'usr_01LEDGERADMIN')`,
      [service, app],
    );
  }
  // The agent and its envelope, as the agent registry writes them: the reserve
  // books only under an envelope that stands for the agent and reaches the app.
  await db.raw(
    `INSERT INTO kernel.agent_definition (hash, app, name, version, definition, grant_scopes, registered_by)
     VALUES ($1, 'crm', 'summariser', '1', '{}'::jsonb, ARRAY['crm:read'], 'svc_01LEDGERCRM')`,
    ["a".repeat(64)],
  );
  await db.raw(
    `INSERT INTO kernel.cloud_agent (id, definition_hash, app, name, sponsor_sub, lifecycle, created_by)
     VALUES ($1, $2, 'crm', 'summariser', 'usr_alice', 'active', 'usr_01LEDGERADMIN')`,
    [AGENT, "a".repeat(64)],
  );
  await db.raw(`INSERT INTO kernel.service_principal (id, name, scopes) VALUES ($1, 'summariser', ARRAY['crm:read'])`, [AGENT]);
  await db.raw(
    `INSERT INTO kernel.agent_request (id, agent_id, requester_sub, app, capabilities, read_set, required_roles, ends_at, created_at)
     VALUES ('arq_01LEDGERLIVE', $1, 'usr_alice', 'crm', ARRAY['crm.summarise_firm', 'desk.summarise_firm'],
             '{"resource_types":["crm.firm"],"data_classes":["internal"]}'::jsonb, ARRAY[]::text[], '2100-01-01T00:00:00Z', $2)`,
    [AGENT, NOW],
  );
  await db.raw(
    `INSERT INTO kernel.agent_envelope (id, agent_id, mode, request_id, tenant, capabilities, read_set, expires_at, created_at)
     VALUES ($1, $2, 'on_request', 'arq_01LEDGERLIVE', 'default', ARRAY['crm.summarise_firm', 'desk.summarise_firm'],
             '{"resource_types":["crm.firm"],"data_classes":["internal"]}'::jsonb, '2100-01-01T00:00:00Z', $3)`,
    [ENVELOPE, AGENT, NOW],
  );
  // A mandate and its replacement, one chain keyed on the first's id (`0012_mandates.sql`).
  for (const [id, predecessor, chain] of [
    [MANDATE, null, MANDATE],
    [REPLACEMENT, MANDATE, MANDATE],
    [OTHER_CHAIN, null, OTHER_CHAIN],
  ] as const) {
    await db.raw(
      `INSERT INTO kernel.mandate (id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256,
                                   required_roles, state, not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at,
                                   created_by, created_at)
       VALUES ($1, $2, $3, $4, 'summariser', $5, ARRAY[$6], $7::jsonb, $8, ARRAY[]::text[], 'active', $9, '2026-08-01T00:00:00Z',
               $10, '2026-04-20T00:00:00Z', '2026-04-19T12:00:00Z', '2026-04-19T12:00:00Z', $4, '2026-04-19T00:00:00Z')`,
      [id, chain, predecessor, GRANTOR, "a".repeat(64), AGENT, JSON.stringify(SEEDED_GRANT), "b".repeat(64),
       predecessor === null ? "2026-04-20T08:00:00Z" : "2026-05-01T00:00:00Z", `chl_${id}`],
    );
  }
  await db.raw(
    `INSERT INTO kernel.agent_envelope (id, agent_id, mode, mandate_id, tenant, capabilities, read_set, expires_at, created_at)
     VALUES ($1, $2, 'mandated', $3, 'default', ARRAY['crm.summarise_firm', 'desk.summarise_firm'],
             '{"resource_types":["crm.firm"],"data_classes":["internal"]}'::jsonb, '2100-01-01T00:00:00Z', $4)`,
    [MANDATED_ENVELOPE, AGENT, MANDATE, NOW],
  );
  kernelDb = runtimeDatabase(db, ROLES.runtime);

  const registry = new Registry();
  declareAgentLedgerCapabilities({ now: () => NOW }, registry);
  const { ports } = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  ports.limiter = { take: async () => ({ allowed: true }) };
  const invoke = createInvoker({ ...ports, handles: createKernelHandles(kernelDb) }, { registry });
  kernelRest = new Hono();
  let ids = 0;
  mountRest(kernelRest, {
    registry,
    invoke,
    authenticate: async (c) => {
      const bearer = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
      return bearer.startsWith("usr_") ? personContext(bearer, [...ALL_KERNEL_SCOPES]) : serviceContext(bearer);
    },
    typeBaseUri: "https://kernel.test/problems/",
    newCorrelationId: () => `cor_${String(++ids)}`,
    newRequestId: () => `req_${String(++ids)}`,
    logger: { internal: () => undefined },
    build: { stamp: ports.build_stamp },
  });
});

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the agent ledger across two apps (as-fsy.5)", () => {
  it("never passes one agent's daily budget under N concurrent rounds in two apps, with exact totals", async () => {
    await resetLedger();
    // Eleven rounds fit and each app sends ten, so both apps must book.
    const FIT = 11;
    await setBudget(FIT * CEILING);
    const N = 20;
    let entered = 0;
    let refused = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const check = () => {
      if (entered + refused === N) open();
    };
    const cap = summarise(async (ctx) => {
      entered += 1;
      check();
      await gate;
      ctx.reportSpend({ currency: "USD", amount: "0.004" });
    });
    const invokers = { crm: appInvoker("crm"), desk: appInvoker("desk") };

    const outcomes = await Promise.allSettled(
      Array.from({ length: N }, (_, i) => {
        const run = (i % 2 === 0 ? invokers.crm : invokers.desk)(cap, INPUT, agentContext(), meta(`cor_round_${String(i)}`));
        run.catch(() => {
          refused += 1;
          check();
        });
        return run;
      }),
    );

    const failed = outcomes.flatMap((o) => (o.status === "rejected" ? [(o.reason as { code?: string }).code] : []));
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(FIT);
    expect(failed).toEqual(Array.from({ length: N - FIT }, () => "spend_cap_reached"));
    expect(await bucket()).toEqual({ limit_micro: BigInt(FIT * CEILING), reserved_micro: 0n, settled_micro: BigInt(FIT) * 4_000n });
    const { rows } = await db.raw(
      `SELECT app, state, amount_micro::int AS amount, (SELECT amount_micro::int FROM kernel.agent_ledger_settlement s WHERE s.reservation_id = r.id) AS settled
         FROM kernel.agent_ledger_reservation r`,
    );
    expect(rows).toHaveLength(FIT);
    expect(new Set(rows.map((row) => row["app"]))).toEqual(new Set(["crm", "desk"]));
    expect(rows.every((row) => row["state"] === "settled" && row["amount"] === CEILING && row["settled"] === 4_000)).toBe(true);
  });

  it("releases a failed invocation's reservation, as the failure reason", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const cap = summarise(async () => {
      throw new Error("the model call failed");
    });

    await expect(appInvoker("crm")(cap, INPUT, agentContext(), meta("cor_failed"))).rejects.toThrow();

    const { rows } = await db.raw(`SELECT state, release_reason FROM kernel.agent_ledger_reservation`);
    expect(rows).toEqual([{ state: "released", release_reason: "failed" }]);
    expect(await bucket()).toMatchObject({ reserved_micro: 0n, settled_micro: 0n });
  });

  it("books a repeated operation id once under concurrency", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const reserve = () =>
      inTransaction(kernelDb, (tx) =>
        reserveAgentModelSpend(tx, {
          operation_id: "op_repeat",
          agent_sub: AGENT,
          envelope_id: ENVELOPE,
          app: "crm",
          amount_micro: CEILING,
          currency: "USD",
          round_deadline: new Date(NOW.getTime() + 120_000),
          correlation_id: "cor_repeat",
          now: NOW,
        }),
      );

    const verdicts = await Promise.all(Array.from({ length: 6 }, reserve));

    expect(new Set(verdicts.map((v) => (v.ok ? v.reservation_id : "refused"))).size).toBe(1);
    expect(verdicts[0]).toMatchObject({ ok: true });
    expect(await bucket()).toMatchObject({ reserved_micro: BigInt(CEILING) });
  });

  it("holds a retried round until an hour past the retry's own deadline", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const reserveAt = (at: Date) =>
      inTransaction(kernelDb, (tx) =>
        reserveAgentModelSpend(tx, {
          operation_id: "op_retried",
          agent_sub: AGENT,
          envelope_id: ENVELOPE,
          app: "crm",
          amount_micro: CEILING,
          currency: "USD",
          round_deadline: new Date(at.getTime() + 120_000),
          correlation_id: "cor_retried",
          now: at,
        }),
      );
    const horizonOf = (at: Date) => at.getTime() + 120_000 + AGENT_LEDGER_RECOVERY.window_seconds * 1000;
    const first = await reserveAt(NOW);
    const retriedAt = new Date(horizonOf(NOW) - 1_000);
    expect(await reserveAt(retriedAt)).toEqual(first);
    // The retried call is running: its hold still counts against the budget.
    expect(await recoverAgentModelSpend(kernelDb, { now: new Date(horizonOf(NOW)) })).toBe(0);
    expect(await bucket()).toMatchObject({ reserved_micro: BigInt(CEILING) });
    expect(await recoverAgentModelSpend(kernelDb, { now: new Date(horizonOf(retriedAt)) })).toBe(1);
  });

  it("releases by recovery an hour past the round's deadline, never before, and a late settle still counts", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const deadline = new Date(NOW.getTime() + 120_000);
    const verdict = await inTransaction(kernelDb, (tx) =>
      reserveAgentModelSpend(tx, {
        operation_id: "op_orphan",
        agent_sub: AGENT,
        envelope_id: ENVELOPE,
        app: "desk",
        amount_micro: CEILING,
        currency: "USD",
        round_deadline: deadline,
        correlation_id: "cor_orphan",
        now: NOW,
      }),
    );
    if (!verdict.ok) throw new Error("the reserve was refused");

    const horizon = deadline.getTime() + AGENT_LEDGER_RECOVERY.window_seconds * 1000;
    expect(await recoverAgentModelSpend(kernelDb, { now: new Date(horizon - 1) })).toBe(0);
    expect(await bucket()).toMatchObject({ reserved_micro: BigInt(CEILING) });
    expect(await recoverAgentModelSpend(kernelDb, { now: new Date(horizon) })).toBe(1);
    expect(await recoverAgentModelSpend(kernelDb, { now: new Date(horizon) })).toBe(0);
    expect(await bucket()).toMatchObject({ reserved_micro: 0n, settled_micro: 0n });

    // Another app's settle is told nothing exists.
    await expect(
      inTransaction(kernelDb, (tx) =>
        settleAgentModelSpend(tx, { reservation_id: verdict.reservation_id, app: "crm", amount_micro: 1, correlation_id: "c", now: NOW }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    // The owning app's settle after recovery counts what the model reported.
    await expect(
      inTransaction(kernelDb, (tx) =>
        settleAgentModelSpend(tx, { reservation_id: verdict.reservation_id, app: "desk", amount_micro: 3_000, correlation_id: "c", now: NOW }),
      ),
    ).resolves.toBe("settled");
    expect(await bucket()).toMatchObject({ reserved_micro: 0n, settled_micro: 3_000n });
    const { rows } = await db.raw(`SELECT state, release_reason FROM kernel.agent_ledger_reservation`);
    expect(rows).toEqual([{ state: "settled", release_reason: "recovery" }]);
  });

  it("refuses an agent with no budget, and a repeated operation id with another amount", async () => {
    await resetLedger();
    const args = {
      operation_id: "op_none",
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      amount_micro: CEILING,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 120_000),
      correlation_id: "cor_none",
      now: NOW,
    };
    await expect(inTransaction(kernelDb, (tx) => reserveAgentModelSpend(tx, args))).resolves.toMatchObject({
      ok: false,
      reason: "budget_exhausted",
    });
    await setBudget(BUDGET);
    await inTransaction(kernelDb, (tx) => reserveAgentModelSpend(tx, args));
    await expect(
      inTransaction(kernelDb, (tx) => reserveAgentModelSpend(tx, { ...args, amount_micro: CEILING + 1 })),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses a reserve whose envelope is another agent's, unknown, or does not reach the app (IDN-14)", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const reserve = (body: Record<string, unknown>, service: string = SERVICES.crm) =>
      kernelRest.request("https://kernel.test/v1/agent-ledger/reservations", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${service}` },
        body: JSON.stringify({
          operation_id: "op_envelope",
          agent_sub: AGENT,
          envelope_id: ENVELOPE,
          app: "crm",
          amount_micro: CEILING,
          currency: "USD",
          round_deadline: new Date(NOW.getTime() + 120_000).toISOString(),
          ...body,
        }),
      });
    expect((await reserve({ agent_sub: "agt_01LEDGEROTHER" })).status).toBe(403);
    expect((await reserve({ envelope_id: "env_01LEDGERUNKNOWN" })).status).toBe(403);
    await db.raw(`UPDATE kernel.agent_envelope SET revoked_at = now(), revoked_reason = 'revoked' WHERE id = $1`, [ENVELOPE]);
    try {
      expect((await reserve({ operation_id: "op_revoked" })).status).toBe(403);
    } finally {
      await db.raw(`UPDATE kernel.agent_envelope SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1`, [ENVELOPE]);
    }
    const booked = await reserve({ operation_id: "op_standing" });
    expect(booked.status).toBe(200);
    expect(await booked.json()).toMatchObject({ ok: true });
  });
});

// --- The full ledger (as-8wp.4, `CAP-18b`, `CAP-31a`) ---------------------------

const act = (over: Partial<Extract<ReserveInput, { kind: "act" }>> = {}): ReserveInput => ({
  kind: "act",
  operation_id: "bop:tsk_live:1:1",
  agent_sub: AGENT,
  envelope_id: MANDATED_ENVELOPE,
  app: "crm",
  capability: `${over.app ?? "crm"}.summarise_firm`,
  correlation_id: "cor_act",
  mandate_id: MANDATE,
  payload_hash: "c".repeat(64),
  amounts: [{ currency: "USD", amount_micro: ACT }],
  count: 1,
  exposure_micro: 50_000,
  effect_deadline: new Date(NOW.getTime() + 120_000),
  now: NOW,
  ...over,
});

const inTx = <T>(work: (tx: Parameters<Parameters<typeof inTransaction>[1]>[0]) => Promise<T>) => inTransaction(kernelDb, work);

/** Grantor and organisation budgets, as a kernel admin sets them: money per UTC day, and a count per UTC month. */
async function setBudgets(grantorDay: number, organisationDay = 100 * ACT) {
  await inTx(async (tx) => {
    for (const [kind, subject, day] of [
      ["grantor", GRANTOR, grantorDay],
      ["organisation", "default", organisationDay],
    ] as const) {
      await setAgentBudget(tx, { kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: day, updated_by: "usr_01LEDGERADMIN", now: NOW });
      await setAgentBudget(tx, { kind, subject, window_kind: "utc_month", currency: "XXX", limit_count: 1_000, updated_by: "usr_01LEDGERADMIN", now: NOW });
    }
  });
}

const buckets = (kind: "mandate" | "grantor" | "organisation" | "task" | "cloud_agent", subject: string) =>
  inTx((tx) => readAgentLedgerBuckets(tx, { kind, subject }));

const counters = (b: { window_kind: string; window_start: string; currency: string; reserved_micro: bigint; settled_micro: bigint; reserved_count: bigint; settled_count: bigint }) =>
  `${b.window_kind} ${b.window_start} ${b.currency} r${String(b.reserved_micro)}/${String(b.reserved_count)} s${String(b.settled_micro)}/${String(b.settled_count)}`;

describe("the full agent ledger (as-8wp.4, CAP-18b)", () => {
  it("refuses a settle in a currency the act never booked, and keeps its hold", async () => {
    await resetLedger();
    await setBudgets(10 * ACT);
    const booked = await inTx((tx) => reserveAgentModelSpend(tx, act()));
    if (!booked.ok) throw new Error("refused");
    const settle = (amounts: { currency: string; amount_micro: number }[]) =>
      inTx((tx) => settleAgentModelSpend(tx, { reservation_id: booked.reservation_id, app: "crm", amounts, correlation_id: "cor_eur", now: NOW }));
    await expect(settle([{ currency: "EUR", amount_micro: ACT }])).rejects.toMatchObject({ status: 409 });
    expect((await buckets("grantor", GRANTOR)).map(counters)).toEqual([`utc_day ${DAY} USD r${String(ACT)}/0 s0/0`, `utc_month 2026-05-01 XXX r0/1 s0/0`]);
    // A currency that moved nothing hides no spend.
    await expect(settle([{ currency: "USD", amount_micro: ACT - 1 }, { currency: "EUR", amount_micro: 0 }])).resolves.toBe("settled");
    expect((await buckets("grantor", GRANTOR)).map(counters)).toEqual([`utc_day ${DAY} USD r0/0 s${String(ACT - 1)}/0`, `utc_month 2026-05-01 XXX r0/0 s0/1`]);
  });

  it("never passes a grantor's budget under N concurrent mandated acts from two apps, with exact totals in every bucket", async () => {
    await resetLedger();
    // Eleven acts fit the grantor's day; the mandate's own day cap (twelve) and the organisation's are wider.
    const FIT = 11;
    await setBudgets(FIT * ACT);
    const N = 20;
    const verdicts = await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        const app = i % 2 === 0 ? "crm" : "desk";
        const verdict = await inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: `bop:tsk_live_${String(i)}:1:1`, app })));
        if (verdict.ok) {
          await inTx((tx) => settleAgentModelSpend(tx, { reservation_id: verdict.reservation_id, app, correlation_id: `cor_${String(i)}`, now: NOW }));
        }
        return verdict;
      }),
    );

    expect(verdicts.filter((v) => v.ok)).toHaveLength(FIT);
    expect(verdicts.filter((v) => !v.ok).every((v) => !v.ok && v.reason === "budget_exhausted")).toBe(true);
    expect((await buckets("grantor", GRANTOR)).map(counters)).toEqual([`utc_day ${DAY} USD r0/0 s${String(FIT * ACT)}/0`, `utc_month 2026-05-01 XXX r0/0 s0/${String(FIT)}`]);
    expect((await buckets("organisation", "default")).map(counters)).toEqual([`utc_day ${DAY} USD r0/0 s${String(FIT * ACT)}/0`, `utc_month 2026-05-01 XXX r0/0 s0/${String(FIT)}`]);
    // The mandate's buckets key on the chain; its life window starts at the chain's first not_before.
    expect((await buckets("mandate", MANDATE)).map(counters)).toEqual([`mandate_life 2026-04-20 XXX r0/0 s0/${String(FIT)}`, `utc_day ${DAY} USD r0/0 s${String(FIT * ACT)}/0`]);
    const { rows } = await db.raw(`SELECT app, kind, state, mandate_chain_id, count::int AS count FROM kernel.agent_ledger_reservation`);
    expect(rows).toHaveLength(FIT);
    expect(new Set(rows.map((row) => row["app"]))).toEqual(new Set(["crm", "desk"]));
    expect(rows.every((row) => row["kind"] === "act" && row["state"] === "settled" && row["mandate_chain_id"] === MANDATE && row["count"] === 1)).toBe(true);
  });

  it("books all or nothing: an act past the mandate's cap moves no bucket and leaves no reservation", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ amounts: [{ currency: "USD", amount_micro: 12 * ACT + 1 }] })))).resolves.toMatchObject({
      ok: false,
      reason: "budget_exhausted",
    });
    const all = [...(await buckets("mandate", MANDATE)), ...(await buckets("grantor", GRANTOR)), ...(await buckets("organisation", "default"))];
    expect(all.every((b) => b.reserved_micro === 0n && b.reserved_count === 0n && b.settled_micro === 0n)).toBe(true);
    expect((await db.raw(`SELECT id FROM kernel.agent_ledger_reservation`)).rows).toEqual([]);
  });

  it("refuses an act whose grantor or organisation budget is unset", async () => {
    await resetLedger();
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act()))).resolves.toMatchObject({ ok: false });
    await inTx((tx) => setAgentBudget(tx, { kind: "grantor", subject: GRANTOR, window_kind: "utc_day", currency: "USD", limit_micro: 100 * ACT, updated_by: "usr_01LEDGERADMIN", now: NOW }));
    await inTx((tx) => setAgentBudget(tx, { kind: "grantor", subject: GRANTOR, window_kind: "utc_day", currency: "XXX", limit_count: 10, updated_by: "usr_01LEDGERADMIN", now: NOW }));
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act()))).resolves.toMatchObject({ ok: false });
    expect((await db.raw(`SELECT id FROM kernel.agent_ledger_reservation`)).rows).toEqual([]);
    await setBudgets(100 * ACT);
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act()))).resolves.toMatchObject({ ok: true });
  });

  it("answers a repeated business operation with the first reservation, and with another payload hash 409 conflict, under concurrency", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const verdicts = await Promise.all(Array.from({ length: 6 }, () => inTx((tx) => reserveAgentModelSpend(tx, act()))));
    expect(new Set(verdicts.map((v) => (v.ok ? v.reservation_id : "refused"))).size).toBe(1);
    expect(verdicts[0]).toMatchObject({ ok: true });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ payload_hash: "d".repeat(64) })))).rejects.toMatchObject({ code: "conflict" });
    const { rows } = await db.raw(`SELECT payload_hash FROM kernel.agent_ledger_reservation`);
    expect(rows).toEqual([{ payload_hash: "c".repeat(64) }]);
    expect((await buckets("grantor", GRANTOR)).find((b) => b.currency === "USD")).toMatchObject({ reserved_micro: BigInt(ACT) });
  });

  it("keeps a reservation marked indeterminate through recovery, until a reconcile outcome settles or releases it", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const sent = await inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_live:1:1" })));
    const failed = await inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_live:2:1" })));
    if (!sent.ok || !failed.ok) throw new Error("refused");
    for (const verdict of [sent, failed]) {
      await expect(
        inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: verdict.reservation_id, app: "crm", reason: "failed", indeterminate: true, now: NOW })),
      ).resolves.toBe("held");
    }
    const past = new Date(NOW.getTime() + 30 * 24 * 3600 * 1000);
    expect(await recoverAgentModelSpend(kernelDb, { now: past })).toBe(0);
    expect((await db.raw(`SELECT state, indeterminate FROM kernel.agent_ledger_reservation ORDER BY operation_id`)).rows).toEqual([
      { state: "reserved", indeterminate: true },
      { state: "reserved", indeterminate: true },
    ]);
    // The reconcile drain: one sent (settled at what was reserved), one failed (released).
    await inTx((tx) => settleAgentModelSpend(tx, { reservation_id: sent.reservation_id, app: "crm", correlation_id: "cor_reconcile", now: past }));
    await inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: failed.reservation_id, app: "crm", reason: "failed", now: past }));
    expect((await db.raw(`SELECT state, indeterminate, release_reason FROM kernel.agent_ledger_reservation ORDER BY operation_id`)).rows).toEqual([
      { state: "settled", indeterminate: false, release_reason: null },
      { state: "released", indeterminate: false, release_reason: "failed" },
    ]);
    expect((await buckets("grantor", GRANTOR)).map(counters)).toEqual([`utc_day ${DAY} USD r0/0 s${String(ACT)}/0`, "utc_month 2026-05-01 XXX r0/0 s0/1"]);
  });

  it("books a replacement mandate's act on its predecessor's chain buckets, and refuses an act under the replaced one", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_live:1:1" })));
    await db.raw(`UPDATE kernel.mandate SET state = 'replaced' WHERE id = $1`, [MANDATE]);
    try {
      await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_live:2:1" })))).rejects.toMatchObject({ code: "forbidden" });
      await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_live:2:1", mandate_id: REPLACEMENT })))).resolves.toMatchObject({ ok: true });
    } finally {
      await db.raw(`UPDATE kernel.mandate SET state = 'active' WHERE id = $1`, [MANDATE]);
    }
    expect((await buckets("mandate", MANDATE)).map(counters)).toEqual([`mandate_life 2026-04-20 XXX r0/2 s0/0`, `utc_day ${DAY} USD r${String(2 * ACT)}/0 s0/0`]);
    expect(await buckets("mandate", REPLACEMENT)).toEqual([]);
  });

  it("books a model round under a mandated envelope on the mandate its mandate_id names, its grantor and its organisation (as-8wp.5)", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await setBudget(100 * ACT);
    await db.raw(
      `INSERT INTO kernel.agent_envelope (id, agent_id, mode, mandate_id, tenant, capabilities, read_set, expires_at, created_at)
       VALUES ($1, $2, 'mandated', $3, 'default', ARRAY['crm.summarise_firm'],
               '{"resource_types":["crm.firm"],"data_classes":["internal"]}'::jsonb, '2100-01-01T00:00:00Z', $4)
       ON CONFLICT (id) DO NOTHING`,
      [MANDATED_ENVELOPE, AGENT, MANDATE, NOW],
    );
    const roundOf = (operation_id: string): ReserveInput => ({
      operation_id,
      agent_sub: AGENT,
      envelope_id: MANDATED_ENVELOPE,
      app: "crm",
      correlation_id: "cor_round",
      amount_micro: ACT,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 60_000),
      now: NOW,
    });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, roundOf("cor_round:summarise")))).resolves.toMatchObject({ ok: true });
    expect((await buckets("mandate", MANDATE)).map(counters)).toEqual([`utc_day ${DAY} USD r${String(ACT)}/0 s0/0`]);
    expect((await buckets("grantor", GRANTOR)).map(counters)).toEqual([`utc_day ${DAY} USD r${String(ACT)}/0 s0/0`]);
    expect((await buckets("organisation", "default")).map(counters)).toEqual([`utc_day ${DAY} USD r${String(ACT)}/0 s0/0`]);
    // A round carries no chain of its own: the act check holds the column to acts.
    const { rows } = await db.raw(`SELECT kind, mandate_chain_id FROM kernel.agent_ledger_reservation WHERE operation_id = 'cor_round:summarise'`);
    expect(rows).toEqual([{ kind: "model_round", mandate_chain_id: null }]);
    // Once the chain has no active mandate, a round under its envelope is refused.
    await db.raw(`UPDATE kernel.mandate SET state = 'expired' WHERE chain_id = $1`, [MANDATE]);
    try {
      await expect(inTx((tx) => reserveAgentModelSpend(tx, roundOf("cor_round:again")))).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await db.raw(`UPDATE kernel.mandate SET state = 'active' WHERE chain_id = $1`, [MANDATE]);
    }
  });

  it("refuses an act and a model round one second past the mandate's not_after, its state still active before the tick runs (IDN-15)", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await setBudget(100 * ACT);
    const { rows } = await db.raw(`SELECT state, not_after FROM kernel.mandate WHERE id = $1`, [MANDATE]);
    expect(rows[0]?.["state"]).toBe("active");
    const lapsed = new Date((rows[0]?.["not_after"] as Date).getTime() + 1000);
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_lapsed:1:1", now: lapsed })))).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      inTx((tx) =>
        reserveAgentModelSpend(tx, {
          operation_id: "cor_lapsed:summarise",
          agent_sub: AGENT,
          envelope_id: MANDATED_ENVELOPE,
          app: "crm",
          correlation_id: "cor_lapsed",
          amount_micro: ACT,
          currency: "USD",
          round_deadline: new Date(lapsed.getTime() + 60_000),
          now: lapsed,
        }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await buckets("mandate", MANDATE)).toEqual([]);
    const { rows: reserved } = await db.raw(`SELECT id FROM kernel.agent_ledger_reservation WHERE operation_id IN ('bop:tsk_lapsed:1:1', 'cor_lapsed:summarise')`);
    expect(reserved).toEqual([]);
  });

  it("books a sandbox run on its organisation's buckets, and a worker's on its orchestrator's task bucket up to its allowance", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await setBudget(BUDGET);
    await inTx((tx) => openAgentTaskBucket(tx, { app: "crm", task_id: "tsk_orchestrator", window_kind: "utc_day", window_start: DAY, currency: "USD", limit_micro: CEILING, limit_count: null, now: NOW }));
    await inTx((tx) => openAgentTaskBucket(tx, { app: "crm", task_id: "tsk_orchestrator", window_kind: "utc_day", window_start: DAY, currency: "XXX", limit_micro: 0, limit_count: 1, now: NOW }));
    const sandbox = (operation_id: string): ReserveInput => ({
      kind: "sandbox",
      operation_id,
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      correlation_id: "cor_sbx",
      parent_task_id: "tsk_orchestrator",
      ceiling_count: 1,
      wall_clock_deadline: new Date(NOW.getTime() + 120_000),
      now: NOW,
    });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, sandbox("sbx_1")))).resolves.toMatchObject({ ok: true });
    // The task's one run is spent, though the organisation's month has room.
    await expect(inTx((tx) => reserveAgentModelSpend(tx, sandbox("sbx_2")))).resolves.toMatchObject({ ok: false });
    expect((await buckets("organisation", "default")).map(counters)).toEqual(["utc_month 2026-05-01 XXX r0/1 s0/0"]);
    const round = (operation_id: string, amount_micro: number): ReserveInput => ({
      operation_id,
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      correlation_id: "cor_worker",
      parent_task_id: "tsk_orchestrator",
      amount_micro,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 120_000),
      now: NOW,
    });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_worker_1", CEILING)))).resolves.toMatchObject({ ok: true });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_worker_2", 1)))).resolves.toMatchObject({ ok: false });
    expect((await buckets("task", "crm/tsk_orchestrator")).map(counters)).toEqual([`utc_day ${DAY} USD r${String(CEILING)}/0 s0/0`, `utc_day ${DAY} XXX r0/1 s0/0`]);
    expect(await bucket()).toMatchObject({ reserved_micro: BigInt(CEILING) });
  });

  it("keeps each app's task bucket its own: one task id in two apps is two allowances, and no app books another's (CAP-18b)", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    await inTx((tx) => openAgentTaskBucket(tx, { app: "crm", task_id: "tsk_shared", window_kind: "utc_day", window_start: DAY, currency: "USD", limit_micro: CEILING, limit_count: null, now: NOW }));
    const round = (app: string, operation_id: string): ReserveInput => ({
      operation_id,
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app,
      correlation_id: "cor_shared",
      parent_task_id: "tsk_shared",
      amount_micro: CEILING,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 120_000),
      now: NOW,
    });
    // Desk names crm's task id: it has no bucket under desk, so it is refused as an unknown task, and crm's stays untouched.
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round("desk", "op_desk_1")))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect((await buckets("task", "crm/tsk_shared")).map(counters)).toEqual([`utc_day ${DAY} USD r0/0 s0/0`]);
    // Desk's own task of the same id is a second allowance; booking it leaves crm's whole.
    await inTx((tx) => openAgentTaskBucket(tx, { app: "desk", task_id: "tsk_shared", window_kind: "utc_day", window_start: DAY, currency: "USD", limit_micro: CEILING, limit_count: null, now: NOW }));
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round("desk", "op_desk_2")))).resolves.toMatchObject({ ok: true });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round("crm", "op_crm_1")))).resolves.toMatchObject({ ok: true });
    expect((await buckets("task", "desk/tsk_shared")).map(counters)).toEqual([`utc_day ${DAY} USD r${String(CEILING)}/0 s0/0`]);
    expect((await buckets("task", "crm/tsk_shared")).map(counters)).toEqual([`utc_day ${DAY} USD r${String(CEILING)}/0 s0/0`]);
    expect(await buckets("task", "tsk_shared")).toEqual([]);
  });

  const settled = async (verdict: Awaited<ReturnType<typeof reserveAgentModelSpend>>) => {
    if (!verdict.ok) throw new Error("refused");
    await inTx((tx) => settleAgentModelSpend(tx, { reservation_id: verdict.reservation_id, app: "crm", correlation_id: "cor_settle", now: NOW }));
  };

  it("refuses the act past its entry's frequency, counting each settled act once, on the entry's own bucket (IDN-15)", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const ping = (i: number) => act({ operation_id: `bop:tsk_ping:${String(i)}:1`, capability: "crm.ping" });
    await settled(await inTx((tx) => reserveAgentModelSpend(tx, ping(1))));
    await settled(await inTx((tx) => reserveAgentModelSpend(tx, ping(2))));
    await expect(inTx((tx) => reserveAgentModelSpend(tx, ping(3)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect((await buckets("mandate", `${MANDATE}/crm.ping`)).map(counters)).toEqual([
      `mandate_life 2026-04-20 USD r0/0 s${String(2 * ACT)}/0`,
      `utc_day ${DAY} XXX r0/0 s0/2`,
    ]);
  });

  it("refuses the act past its entry's cap, though the mandate's own caps have room", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const book = (i: number) => act({ operation_id: `bop:tsk_book:${String(i)}:1`, capability: "crm.book_slot" });
    for (const i of [1, 2, 3]) await settled(await inTx((tx) => reserveAgentModelSpend(tx, book(i))));
    await expect(inTx((tx) => reserveAgentModelSpend(tx, book(4)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    // The other entries book apart: the mandate's day still takes an act on summarise_firm.
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: "bop:tsk_other:1:1" })))).resolves.toMatchObject({ ok: true });
  });

  it("refuses an act over its entry's per-act cap, in another currency, or on a capability the mandate has no entry for", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const over = act({ capability: "crm.ping", amounts: [{ currency: "USD", amount_micro: 2 * ACT + 1 }] });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, over))).rejects.toMatchObject({ code: "forbidden" });
    const euro = act({ capability: "crm.ping", amounts: [{ currency: "EUR", amount_micro: 1 }] });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, euro))).rejects.toMatchObject({ code: "forbidden" });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ capability: "crm.delete_firm" })))).rejects.toMatchObject({ code: "forbidden" });
    expect((await db.raw(`SELECT id FROM kernel.agent_ledger_reservation`)).rows).toEqual([]);
  });

  it("refuses an act recording mitigation its entry does not grant, or naming another chain's mandate (CAP-31c)", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const target = { resource_type: "crm.firm", id: "frm_1" };
    const wider = act({ mitigation: { capabilities: ["crm.undo_summary", "crm.delete_firm"], target } });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, wider))).rejects.toMatchObject({ code: "forbidden" });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, act({ mandate_id: OTHER_CHAIN })))).rejects.toMatchObject({ code: "forbidden" });
    const granted = act({ mitigation: { capabilities: ["crm.undo_summary"], target } });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, granted))).resolves.toMatchObject({ ok: true });
  });

  it("books a released operation afresh under its bucket locks, refusing it once the bucket filled, and answers a settled one 409 (CAP-31a)", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    const first = act({ operation_id: "bop:tsk_retry:1:1", capability: "crm.book_slot" });
    const reserved = await inTx((tx) => reserveAgentModelSpend(tx, first));
    if (!reserved.ok) throw new Error("refused");
    await inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: reserved.reservation_id, app: "crm", reason: "failed", now: NOW }));
    // Others fill the entry's month while the released act waits to retry.
    for (const i of [2, 3, 4]) await settled(await inTx((tx) => reserveAgentModelSpend(tx, act({ operation_id: `bop:tsk_retry:${String(i)}:1`, capability: "crm.book_slot" }))));
    await expect(inTx((tx) => reserveAgentModelSpend(tx, first))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect((await buckets("mandate", `${MANDATE}/crm.book_slot`)).map(counters)).toEqual([`utc_month 2026-05-01 USD r0/0 s${String(3 * ACT)}/0`]);
    // With room, the released one books afresh as a new reservation; settled, a repeat is a conflict.
    const again = act({ operation_id: "bop:tsk_retry:5:1" });
    const released = await inTx((tx) => reserveAgentModelSpend(tx, again));
    if (!released.ok) throw new Error("refused");
    await inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: released.reservation_id, app: "crm", reason: "failed", now: NOW }));
    const booked = await inTx((tx) => reserveAgentModelSpend(tx, again));
    expect(booked).toMatchObject({ ok: true });
    expect(booked.ok && booked.reservation_id).not.toBe(released.reservation_id);
    expect((await db.raw(`SELECT state FROM kernel.agent_ledger_reservation WHERE operation_id LIKE 'bop:tsk_retry:5:1%' ORDER BY state`)).rows).toEqual([
      { state: "released" },
      { state: "reserved" },
    ]);
    await settled(booked);
    await expect(inTx((tx) => reserveAgentModelSpend(tx, again))).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses a mandated task's model round past its mandate's max_rounds_per_task", async () => {
    await resetLedger();
    await setBudgets(100 * ACT);
    await setBudget(100 * ACT);
    const round = (i: number): ReserveInput => ({
      operation_id: `cor_rounds:${String(i)}`,
      agent_sub: AGENT,
      envelope_id: MANDATED_ENVELOPE,
      app: "crm",
      correlation_id: "cor_rounds",
      amount_micro: 1,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 60_000),
      now: NOW,
    });
    for (let i = 0; i < MAX_ROUNDS; i += 1) await expect(inTx((tx) => reserveAgentModelSpend(tx, round(i)))).resolves.toMatchObject({ ok: true });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, round(MAX_ROUNDS)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
  });

  it("answers a worker's allowance from the agent's model budget before the day's first round, and none without a budget (IDN-14e)", async () => {
    await resetLedger();
    const allowance = (tx: Parameters<typeof sqlWorkerAllowanceLedger>[0]) => sqlWorkerAllowanceLedger(tx);
    await expect(inTx((tx) => allowance(tx).agentDayRemaining({ agentSub: AGENT, currency: "USD", now: NOW }))).resolves.toBeUndefined();
    await setBudget(BUDGET);
    // No UTC-day bucket yet: the whole day's budget is left.
    expect(await bucket()).toBeUndefined();
    await expect(inTx((tx) => allowance(tx).agentDayRemaining({ agentSub: AGENT, currency: "USD", now: NOW }))).resolves.toBe(BUDGET);
    await inTx((tx) => reserveAgentModelSpend(tx, { operation_id: "op_allowance", agent_sub: AGENT, envelope_id: ENVELOPE, app: "crm", correlation_id: "cor_a", amount_micro: CEILING, currency: "USD", round_deadline: new Date(NOW.getTime() + 60_000), now: NOW }));
    await expect(inTx((tx) => allowance(tx).agentDayRemaining({ agentSub: AGENT, currency: "USD", now: NOW }))).resolves.toBe(BUDGET - CEILING);
    // An open task bucket keeps its limit: a second open never widens it.
    await inTx((tx) => allowance(tx).openTaskBucket({ app: "crm", taskId: "tsk_allowance", currency: "USD", limitMicro: CEILING, now: NOW }));
    await inTx((tx) => allowance(tx).openTaskBucket({ app: "crm", taskId: "tsk_allowance", currency: "USD", limitMicro: BUDGET, now: NOW }));
    await expect(inTx((tx) => allowance(tx).taskBucketLimit({ app: "crm", taskId: "tsk_allowance", currency: "USD", now: NOW }))).resolves.toBe(CEILING);
    // Another app's task of the same id is not open: its workers' allowance is its own (CAP-18b).
    await expect(inTx((tx) => allowance(tx).taskBucketLimit({ app: "desk", taskId: "tsk_allowance", currency: "USD", now: NOW }))).resolves.toBeUndefined();
    await inTx((tx) => allowance(tx).openTaskBucket({ app: "desk", taskId: "tsk_allowance", currency: "USD", limitMicro: BUDGET, now: NOW }));
    await expect(inTx((tx) => allowance(tx).taskBucketLimit({ app: "desk", taskId: "tsk_allowance", currency: "USD", now: NOW }))).resolves.toBe(BUDGET);
    await expect(inTx((tx) => allowance(tx).taskBucketLimit({ app: "crm", taskId: "tsk_allowance", currency: "USD", now: NOW }))).resolves.toBe(CEILING);
  });

  describe("an orchestrator task's one bucket across UTC midnight (IDN-14e, CAP-18b)", () => {
    const allowance = (tx: Parameters<typeof sqlWorkerAllowanceLedger>[0]) => sqlWorkerAllowanceLedger(tx);
    const next = new Date(NOW.getTime() + 86_400_000);
    const task = { app: "crm", taskId: "tsk_overnight", currency: "USD" };
    const round = (operation_id: string, now: Date): ReserveInput => ({
      operation_id,
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      correlation_id: "cor_worker",
      parent_task_id: "tsk_overnight",
      amount_micro: CEILING,
      currency: "USD",
      round_deadline: new Date(now.getTime() + 60_000),
      now,
    });
    const taskBuckets = async () =>
      (await inTx((tx) => readAgentLedgerBuckets(tx, { kind: "task", subject: "crm/tsk_overnight" }))).map((row) => [row.window_start, Number(row.limit_micro)]);

    it("shares the allowance the first worker opened with one opened the next day, and never widens it", async () => {
      await resetLedger();
      await setBudget(BUDGET);
      await inTx((tx) => allowance(tx).openTaskBucket({ ...task, limitMicro: 2 * CEILING, now: NOW }));
      await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_day_1", NOW)))).resolves.toMatchObject({ ok: true });
      await expect(inTx((tx) => allowance(tx).taskBucketLimit({ ...task, now: next }))).resolves.toBe(2 * CEILING);
      await inTx((tx) => allowance(tx).openTaskBucket({ ...task, limitMicro: BUDGET, now: next }));
      expect(await taskBuckets()).toEqual([["2026-05-08", 2 * CEILING]]);
      await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_day_2", next)))).resolves.toMatchObject({ ok: true });
      await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_day_2_more", next)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    });

    it("answers a task that holds two days' buckets the one that refuses first, and opens no third", async () => {
      await resetLedger();
      await setBudget(BUDGET);
      for (const [id, day, limit] of [["agb_day_1", "2026-05-08", 3 * CEILING], ["agb_day_2", "2026-05-09", 2 * CEILING]] as const) {
        await db.raw(
          `INSERT INTO kernel.agent_ledger_bucket (id, kind, subject, window_kind, window_start, currency, limit_micro, direction)
           VALUES ($1, 'task', 'crm/tsk_overnight', 'utc_day', $2::date, 'USD', $3, 'out')`,
          [id, day, limit],
        );
      }
      // Two rounds of the first day's allowance were spent before the second day's bucket opened: one round is left of it, two of the other.
      await db.raw(`UPDATE kernel.agent_ledger_bucket SET settled_micro = $1 WHERE id = 'agb_day_1'`, [2 * CEILING]);
      const third = new Date(next.getTime() + 86_400_000);
      await expect(inTx((tx) => allowance(tx).taskBucketLimit({ ...task, now: third }))).resolves.toBe(3 * CEILING);
      await inTx((tx) => allowance(tx).openTaskBucket({ ...task, limitMicro: CEILING, now: third }));
      expect(await taskBuckets()).toHaveLength(2);
      await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_day_3", third)))).resolves.toMatchObject({ ok: true });
      await expect(inTx((tx) => reserveAgentModelSpend(tx, round("op_day_3_more", third)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    });

    it("opens one bucket when two first workers open it either side of midnight at once", async () => {
      await resetLedger();
      let second: Promise<void> | undefined;
      let settled = false;
      await inTx(async (tx) => {
        await allowance(tx).openTaskBucket({ ...task, limitMicro: CEILING, now: NOW });
        second = inTx((other) => allowance(other).openTaskBucket({ ...task, limitMicro: BUDGET, now: next })).finally(() => {
          settled = true;
        });
        // Held until the second open waits on this one, or finished without waiting.
        await expect
          .poll(
            async () =>
              settled ||
              (await db.raw(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`))
                .rows.length > 0,
          )
          .toBe(true);
      });
      await second;
      expect(await taskBuckets()).toEqual([["2026-05-08", CEILING]]);
    });
  });

  it("sets a budget through set_agent_budget as a kernel admin, and forbids an app's service", async () => {
    await resetLedger();
    const set = (bearer: string) =>
      kernelRest.request("https://kernel.test/v1/agent-budgets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ kind: "grantor", subject: GRANTOR, window_kind: "iso_week", currency: "EUR", limit_micro: 7_000_000 }),
      });
    expect((await set("usr_01LEDGERADMIN")).status).toBe(200);
    expect((await set(SERVICES.crm)).status).toBe(403);
    const { rows } = await db.raw(`SELECT kind, subject, window_kind, currency, limit_micro::int AS limit_micro, limit_count, updated_by FROM kernel.agent_budget`);
    expect(rows).toEqual([
      { kind: "grantor", subject: GRANTOR, window_kind: "iso_week", currency: "EUR", limit_micro: 7_000_000, limit_count: null, updated_by: "usr_01LEDGERADMIN" },
    ]);
  });
});

// --- Money per direction (as-cvg.4, `CAP-18c`, `CAP-34`) ------------------------

const MONEY_MANDATE = "mdt_01JD0000000000000000000009";
const MONEY_ENVELOPE = "env_01LEDGERMONEY";
const MITIGATION_ENVELOPE = "env_01LEDGERMITIGATION";
const PAY = "funding.pay_supplier";
const COLLECT = "funding.collect_match_contribution";
const REFUND = "funding.refund_match_contribution";
/** A payout of 100.00 EUR at a 0.30 + 2.9 % ceiling: 10,000 + 30 + ceil(290) minor units. */
const PAYOUT = { direction: "out", currency: "EUR", amount_minor: 10_000, fee_ceiling: { fixed_minor: 30, basis_points: 290 } } as const;
const PAYOUT_MICRO = (10_000 + 30 + 290) * MICRO_PER_MINOR;
/** No real account or card: an opaque canary no log line may carry (`OBS-10`). */
const CANARY = "acct_canary_4111";

/** The money mandate's grant: its caps, and an entry per money capability, the collection's granting the refund as mitigation. */
async function setMoneyCaps(caps: readonly Record<string, unknown>[]) {
  const grant = {
    caps,
    entries: [entry(PAY), entry(COLLECT, { mitigation: [REFUND] }), entry(REFUND)],
  };
  await db.raw(
    `INSERT INTO kernel.mandate (id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256,
                                 required_roles, state, not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at,
                                 created_by, created_at)
     VALUES ($1, $1, NULL, $2, 'payer', $3, ARRAY[$4], $5::jsonb, $6, ARRAY[]::text[], 'active', '2026-04-20T08:00:00Z', '2026-08-01T00:00:00Z',
             'chl_money', '2026-04-20T00:00:00Z', '2026-04-19T12:00:00Z', '2026-04-19T12:00:00Z', $2, '2026-04-19T00:00:00Z')
     ON CONFLICT (id) DO UPDATE SET "grant" = EXCLUDED."grant", state = 'active'`,
    [MONEY_MANDATE, GRANTOR, "a".repeat(64), AGENT, JSON.stringify(grant), "b".repeat(64)],
  );
  await db.raw(
    `INSERT INTO kernel.agent_envelope (id, agent_id, mode, mandate_id, tenant, capabilities, read_set, expires_at, created_at)
     VALUES ($1, $2, 'mandated', $3, 'default', ARRAY[$4, $5, $6], '{"resource_types":["funding.payment"],"data_classes":["confidential"]}'::jsonb,
             '2100-01-01T00:00:00Z', $7)
     ON CONFLICT (id) DO NOTHING`,
    [MONEY_ENVELOPE, AGENT, MONEY_MANDATE, PAY, COLLECT, REFUND, NOW],
  );
}

/** Wide EUR and count budgets for the grantor and organisation, so the mandate's caps are the ones that bind. */
async function setMoneyBudgets() {
  await inTx(async (tx) => {
    for (const [kind, subject] of [
      ["grantor", GRANTOR],
      ["organisation", "default"],
    ] as const) {
      await setAgentBudget(tx, { kind, subject, window_kind: "utc_day", currency: "EUR", limit_micro: 1e15, updated_by: "usr_01LEDGERADMIN", now: NOW });
      await setAgentBudget(tx, { kind, subject, window_kind: "utc_month", currency: "XXX", limit_count: 1_000, updated_by: "usr_01LEDGERADMIN", now: NOW });
    }
  });
}

let moneyOps = 0;
const moneyAct = (capability: string, money: MoneyReserve, over: Partial<Extract<ReserveInput, { kind: "act" }>> = {}): ReserveInput => ({
  kind: "act",
  operation_id: `bop:funding:${capability}:${String(++moneyOps)}`,
  agent_sub: AGENT,
  envelope_id: MONEY_ENVELOPE,
  app: "funding",
  capability,
  correlation_id: "cor_money",
  mandate_id: MONEY_MANDATE,
  payload_hash: "c".repeat(64),
  amounts: [],
  count: 1,
  exposure_micro: 0,
  effect_deadline: new Date(NOW.getTime() + 3_600_000),
  money,
  now: NOW,
  ...over,
});

const directed = (b: { direction: string; window_kind: string; currency: string; reserved_micro: bigint; settled_micro: bigint; reserved_count: bigint; settled_count: bigint }) =>
  `${b.direction} ${counters({ ...b, window_start: "" }).replace("  ", " ")}`;

const LIFE_COUNT = { window: "mandate_life", count: 1_000 };

describe("the agent ledger per money direction (as-cvg.4, CAP-18c)", () => {
  it("books out, in and refund under one mandate in separate buckets: an out at amount plus its fee ceiling, an in at its amount and a count", async () => {
    await resetLedger();
    await setMoneyBudgets();
    await setMoneyCaps([{ window: "day", currency: "EUR", amount_micro: 1e14 }, LIFE_COUNT]);
    await expect(inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, PAYOUT)))).resolves.toMatchObject({ ok: true });
    await expect(inTx((tx) => reserveAgentModelSpend(tx, moneyAct(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }, { count: 0 })))).resolves.toMatchObject({ ok: true });
    await expect(
      inTx((tx) => reserveAgentModelSpend(tx, moneyAct(REFUND, { direction: "refund", currency: "EUR", amount_minor: 2_000, refundable_minor: 5_000 }))),
    ).resolves.toMatchObject({ ok: true });
    expect((await buckets("mandate", MONEY_MANDATE)).map(directed).sort()).toEqual(
      [
        "in mandate_life XXX r0/1 s0/0",
        `in utc_day EUR r${String(5_000 * MICRO_PER_MINOR)}/0 s0/0`,
        "out mandate_life XXX r0/1 s0/0",
        `out utc_day EUR r${String(PAYOUT_MICRO)}/0 s0/0`,
        "refund mandate_life XXX r0/1 s0/0",
        `refund utc_day EUR r${String(2_000 * MICRO_PER_MINOR)}/0 s0/0`,
      ].sort(),
    );
    const { rows } = await db.raw(`SELECT currency, amount_micro::text AS amount_micro, count::int AS count FROM kernel.agent_ledger_reservation ORDER BY operation_id`);
    expect(rows).toEqual(
      expect.arrayContaining([
        { currency: "EUR", amount_micro: String(PAYOUT_MICRO), count: 1 },
        { currency: "EUR", amount_micro: String(5_000 * MICRO_PER_MINOR), count: 1 },
      ]),
    );
  });

  it("never lets 20 concurrent outs pass one cumulative cap, fees included, accepts the last that fits, settles to the vendor's total and releases a failed or expired one", async () => {
    await resetLedger();
    await setMoneyBudgets();
    // Exactly seven payouts with their fee ceilings fit the day.
    await setMoneyCaps([{ window: "day", currency: "EUR", amount_micro: 7 * PAYOUT_MICRO }, LIFE_COUNT]);
    const verdicts = await Promise.all(Array.from({ length: 20 }, () => inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, PAYOUT)))));
    const booked = verdicts.flatMap((v) => (v.ok ? [v.reservation_id] : []));
    expect(booked).toHaveLength(7);
    expect(verdicts.filter((v) => !v.ok).every((v) => !v.ok && v.reason === "budget_exhausted")).toBe(true);
    const day = async () => (await buckets("mandate", MONEY_MANDATE)).find((b) => b.currency === "EUR")!;
    expect((await day()).reserved_micro + (await day()).settled_micro).toBe(BigInt(7 * PAYOUT_MICRO));
    // Succeeded under the ceiling: settled as the vendor reported it. Failed and expired: released.
    await inTx((tx) =>
      settleAgentModelSpend(tx, { reservation_id: booked[0]!, app: "funding", vendor_total: { currency: "EUR", amount_minor: 10_315 }, correlation_id: "cor_paid", now: NOW }),
    );
    await inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: booked[1]!, app: "funding", reason: "failed", now: NOW }));
    await inTx((tx) => releaseAgentModelSpend(tx, { reservation_id: booked[2]!, app: "funding", reason: "failed", now: NOW }));
    expect(await day()).toMatchObject({ reserved_micro: BigInt(4 * PAYOUT_MICRO), settled_micro: BigInt(10_315 * MICRO_PER_MINOR) });
    const { rows } = await db.raw(`SELECT amount_micro::text AS amount_micro FROM kernel.agent_ledger_settlement`);
    expect(rows).toEqual([{ amount_micro: String(10_315 * MICRO_PER_MINOR) }]);
  });

  it("records a settle above the reservation, logs money_fee_over_ceiling, and refuses the bucket's next reserve until under its cap (OBS-10)", async () => {
    await resetLedger();
    await setMoneyBudgets();
    await setMoneyCaps([{ window: "day", currency: "EUR", amount_micro: PAYOUT_MICRO }, LIFE_COUNT]);
    const logger = captureLogger({ events: KERNEL_LOG_EVENTS });
    const first = await inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, PAYOUT, { correlation_id: CANARY })));
    if (!first.ok) throw new Error("refused");
    await inTx((tx) =>
      settleAgentModelSpend(tx, {
        reservation_id: first.reservation_id,
        app: "funding",
        vendor_total: { currency: "EUR", amount_minor: 10_400 },
        logger,
        correlation_id: "cor_over",
        now: NOW,
      }),
    );
    expect((await buckets("mandate", MONEY_MANDATE)).find((b) => b.currency === "EUR")).toMatchObject({ settled_micro: BigInt(10_400 * MICRO_PER_MINOR), reserved_micro: 0n });
    expect(logger.events("money_fee_over_ceiling")).toEqual([
      expect.objectContaining({ level: "error", fields: { reservation_id: first.reservation_id, currency: "EUR", correlation_id: "cor_over" } }),
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
    const smallest = { direction: "out", currency: "EUR", amount_minor: 1, fee_ceiling: { fixed_minor: 0, basis_points: 0 } } as const;
    await expect(inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, smallest)))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    // The next day's bucket is under its cap again.
    const tomorrow = new Date(NOW.getTime() + 24 * 3_600_000);
    await expect(
      inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, PAYOUT, { now: tomorrow, effect_deadline: new Date(tomorrow.getTime() + 3_600_000) }))),
    ).resolves.toMatchObject({ ok: true });
  });

  it("refuses a vendor total in another currency and moves nothing", async () => {
    await resetLedger();
    await setMoneyBudgets();
    await setMoneyCaps([{ window: "day", currency: "EUR", amount_micro: 1e14 }, LIFE_COUNT]);
    const paid = await inTx((tx) => reserveAgentModelSpend(tx, moneyAct(PAY, PAYOUT)));
    if (!paid.ok) throw new Error("refused");
    await expect(
      inTx((tx) =>
        settleAgentModelSpend(tx, { reservation_id: paid.reservation_id, app: "funding", vendor_total: { currency: "USD", amount_minor: 10_000 }, correlation_id: "cor_usd", now: NOW }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await db.raw(`SELECT state FROM kernel.agent_ledger_reservation WHERE id = $1`, [paid.reservation_id])).rows).toEqual([{ state: "reserved" }]);
    expect((await buckets("mandate", MONEY_MANDATE)).find((b) => b.currency === "EUR")).toMatchObject({ reserved_micro: BigInt(PAYOUT_MICRO), settled_micro: 0n });
  });

  it("never reserves a refund above its remainder, and reserves a mitigation refund past not_after under its cumulative cap (CAP-31c)", async () => {
    await resetLedger();
    await setMoneyBudgets();
    const caps = [{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, LIFE_COUNT];
    await setMoneyCaps(caps);
    const refund = (amount_minor: number, over: Partial<Extract<ReserveInput, { kind: "act" }>> = {}, mitigation = false) =>
      inTx((tx) =>
        reserveAgentModelSpend(
          tx,
          moneyAct(REFUND, { direction: "refund", currency: "EUR", amount_minor, refundable_minor: 5_000, ...(mitigation ? { mitigation: true } : {}) }, over),
        ),
      );
    await expect(refund(5_001)).rejects.toMatchObject({ code: "forbidden" });
    const collection = await inTx((tx) =>
      reserveAgentModelSpend(
        tx,
        moneyAct(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }, { mitigation: { capabilities: [REFUND], target: { resource_type: "funding.payment", id: "pay_1" } } }),
      ),
    );
    if (!collection.ok) throw new Error("refused");
    await db.raw(
      `INSERT INTO kernel.agent_envelope (id, agent_id, mode, mandate_id, mitigation_reservation_id, tenant, capabilities, read_set, expires_at, created_at)
       VALUES ($1, $2, 'mandated', $3, $4, 'default', ARRAY[$5], '{"resource_types":["funding.payment"],"data_classes":["confidential"]}'::jsonb,
               '2100-01-01T00:00:00Z', $6)`,
      [MITIGATION_ENVELOPE, AGENT, MONEY_MANDATE, collection.reservation_id, REFUND, NOW],
    );
    // Past not_after, and the tick has written the mandate expired.
    await db.raw(`UPDATE kernel.mandate SET state = 'expired' WHERE id = $1`, [MONEY_MANDATE]);
    const later = new Date("2026-08-02T10:00:00Z");
    const after = { now: later, effect_deadline: new Date(later.getTime() + 3_600_000), envelope_id: MITIGATION_ENVELOPE };
    try {
      await expect(refund(4_000, after)).rejects.toMatchObject({ code: "forbidden" });
      await expect(refund(4_000, { ...after, envelope_id: MONEY_ENVELOPE }, true)).rejects.toMatchObject({ code: "forbidden" });
      await expect(refund(4_000, { ...after, capability: PAY }, true)).rejects.toMatchObject({ code: "forbidden" });
      await expect(refund(4_000, after, true)).resolves.toMatchObject({ ok: true });
      // The life's 6,000 refund cap still holds: a second 4,000 does not fit.
      await expect(refund(4_000, after, true)).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
      expect((await buckets("mandate", MONEY_MANDATE)).filter((b) => b.direction === "refund" && b.currency === "EUR").map((b) => b.reserved_micro)).toEqual([
        BigInt(4_000 * MICRO_PER_MINOR),
      ]);
    } finally {
      await db.raw(`DELETE FROM kernel.agent_envelope WHERE id = $1`, [MITIGATION_ENVELOPE]);
      await db.raw(`UPDATE kernel.mandate SET state = 'active' WHERE id = $1`, [MONEY_MANDATE]);
    }
  });

  it("admits only out, in and refund as a bucket's direction, keyed per direction, and leaves slice 2's buckets out", async () => {
    await resetLedger();
    const insert = (id: string, direction: string) =>
      db.raw(
        `INSERT INTO kernel.agent_ledger_bucket (id, kind, subject, window_kind, window_start, currency, limit_micro, direction)
         VALUES ($1, 'mandate', $2, 'utc_day', '2026-05-08', 'EUR', 0, $3)`,
        [id, MONEY_MANDATE, direction],
      );
    for (const direction of ["out", "in", "refund"]) await insert(`lbk_${direction}`, direction);
    await expect(insert("lbk_exposure", "exposure")).rejects.toMatchObject({ constraint: "ck_agent_ledger_bucket_direction" });
    await expect(insert("lbk_out_again", "out")).rejects.toMatchObject({ constraint: "uq_agent_ledger_bucket_window" });
    // A bucket written without a direction is spend: `out`.
    await db.raw(
      `INSERT INTO kernel.agent_ledger_bucket (id, kind, subject, window_kind, window_start, currency, limit_micro) VALUES ('lbk_plain', 'grantor', $1, 'utc_day', '2026-05-08', 'EUR', 0)`,
      [GRANTOR],
    );
    expect((await db.raw(`SELECT direction FROM kernel.agent_ledger_bucket WHERE id = 'lbk_plain'`)).rows).toEqual([{ direction: "out" }]);
    // Slice 2's exposure stays on the reservation, held against the mandate's exposure caps.
    const { rows } = await db.raw(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'kernel' AND table_name = 'agent_ledger_reservation' AND column_name = 'exposure_micro'`,
    );
    expect(rows).toEqual([{ column_name: "exposure_micro" }]);
  });
});

describe("spend per cloud agent and per agent task (as-cxl.7, CAP-18b)", () => {
  /** Task `i`'s rounds each report this many micro-units. */
  const perRound = (i: number) => 1_000 * ((i % 7) + 1);
  /** Task `i` runs this many rounds. */
  const rounds = (i: number) => (i % 3) + 1;
  const TASKS = 20;

  it("answers each agent's and each task's settled spend under 20 concurrent tasks in two apps, equal to the ledger's settled totals", async () => {
    await resetLedger();
    await setBudget(100 * CEILING);
    const invokers = { crm: appInvoker("crm"), desk: appInvoker("desk") };
    const runs: Promise<unknown>[] = [];
    for (let i = 0; i < TASKS; i += 1) {
      const task_id = `tsk_spend_${String(i).padStart(2, "0")}`;
      const cap = summarise(async (ctx) => {
        ctx.reportSpend({ currency: "USD", amount: String(perRound(i) / 1_000_000) });
      });
      for (let round = 0; round < rounds(i); round += 1) {
        runs.push(
          (i % 2 === 0 ? invokers.crm : invokers.desk)(cap, INPUT, agentContext(), {
            ...meta(`cor_spend_${String(i)}_${String(round)}`),
            agent_task: { task_id, expires_at: new Date(NOW.getTime() + 3_600_000) },
          }),
        );
      }
    }
    // A round outside any task counts for the agent alone.
    runs.push(invokers.crm(summarise(async (ctx) => ctx.reportSpend({ currency: "USD", amount: "0.0005" })), INPUT, agentContext(), meta("cor_spend_untasked")));
    // A held round and a released one settle nothing.
    const held = await inTransaction(kernelDb, (tx) =>
      reserveAgentModelSpend(tx, {
        operation_id: "op_spend_held",
        agent_sub: AGENT,
        envelope_id: ENVELOPE,
        app: "crm",
        amount_micro: CEILING,
        currency: "USD",
        round_deadline: new Date(NOW.getTime() + 60_000),
        correlation_id: "cor_spend_held",
        task_id: "tsk_spend_00",
        now: NOW,
      } as ReserveInput),
    );
    expect(held.ok).toBe(true);
    const outcomes = await Promise.allSettled(runs);
    expect(outcomes.filter((o) => o.status === "rejected")).toEqual([]);

    const expected = new Map<string, number>();
    for (let i = 0; i < TASKS; i += 1) expected.set(`tsk_spend_${String(i).padStart(2, "0")}`, perRound(i) * rounds(i));
    const tasked = [...expected.values()].reduce((sum, amount) => sum + amount, 0);

    const response = await kernelRest.request(
      `https://kernel.test/v1/agent-spend?from=${encodeURIComponent(`${DAY}T00:00:00Z`)}&to=${encodeURIComponent("2026-05-09T00:00:00Z")}`,
      { headers: { authorization: "Bearer usr_01LEDGERADMIN" } },
    );
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { agents: { agent_id: string; totals: unknown[]; tasks: { task_id: string; totals: { currency: string; settled_micro: number }[] }[] }[] };
    expect(answer.agents.map((agent) => agent.agent_id)).toEqual([AGENT]);
    const [agent] = answer.agents;
    // The agent's total is its day bucket's settled counter, and the sum of its settlements.
    const day = await bucket();
    expect(agent?.totals).toEqual([{ currency: "USD", settled_micro: Number(day?.settled_micro) }]);
    expect(agent?.totals).toEqual([{ currency: "USD", settled_micro: tasked + 500 }]);
    const { rows: settled } = await db.raw(`SELECT sum(amount_micro)::bigint::text AS total FROM kernel.agent_ledger_settlement`);
    expect(Number(settled[0]?.["total"])).toBe(tasked + 500);
    // Each task's total is what its rounds reported, and what the ledger settled under its id.
    expect(Object.fromEntries(agent?.tasks.map((task) => [task.task_id, task.totals]) ?? [])).toEqual(
      Object.fromEntries([...expected].map(([task_id, amount]) => [task_id, [{ currency: "USD", settled_micro: amount }]])),
    );
    const { rows: perTask } = await db.raw(
      `SELECT r.task_id, sum(s.amount_micro)::bigint::text AS total FROM kernel.agent_ledger_settlement s
         JOIN kernel.agent_ledger_reservation r ON r.id = s.reservation_id WHERE r.task_id IS NOT NULL GROUP BY r.task_id`,
    );
    expect(Object.fromEntries(perTask.map((row) => [row["task_id"], Number(row["total"])]))).toEqual(Object.fromEntries(expected));

    // Narrowed to one task, and a window that ends before the day holds nothing.
    const one = await kernelRest.request(
      `https://kernel.test/v1/agent-spend?from=${encodeURIComponent(`${DAY}T00:00:00Z`)}&to=${encodeURIComponent("2026-05-09T00:00:00Z")}&agent_id=${AGENT}&task_id=tsk_spend_04`,
      { headers: { authorization: "Bearer usr_01LEDGERADMIN" } },
    );
    expect(await one.json()).toEqual({
      agents: [{ agent_id: AGENT, totals: [{ currency: "USD", settled_micro: perRound(4) * rounds(4) }], tasks: [{ task_id: "tsk_spend_04", totals: [{ currency: "USD", settled_micro: perRound(4) * rounds(4) }] }] }],
    });
    const before = await kernelRest.request(
      `https://kernel.test/v1/agent-spend?from=${encodeURIComponent("2026-05-07T00:00:00Z")}&to=${encodeURIComponent(`${DAY}T00:00:00Z`)}`,
      { headers: { authorization: "Bearer usr_01LEDGERADMIN" } },
    );
    expect(await before.json()).toEqual({ agents: [] });
  });

  it("records the task id the reserve names, refuses a repeat under another task, and none for a reservation outside a task", async () => {
    await resetLedger();
    await setBudget(BUDGET);
    const reserve = (operation_id: string, task_id?: string) =>
      inTransaction(kernelDb, (tx) =>
        reserveAgentModelSpend(tx, {
          operation_id,
          agent_sub: AGENT,
          envelope_id: ENVELOPE,
          app: "crm",
          amount_micro: 10,
          currency: "USD",
          round_deadline: new Date(NOW.getTime() + 60_000),
          correlation_id: "cor_task_id",
          ...(task_id === undefined ? {} : { task_id }),
          now: NOW,
        } as ReserveInput),
      );
    const booked = await reserve("op_tasked", "tsk_recorded");
    await reserve("op_untasked");
    // A repeat under the same task answers the reservation it booked; under another task the operation is reused, so the first task keeps its attribution.
    await expect(reserve("op_tasked", "tsk_recorded")).resolves.toEqual(booked);
    await expect(reserve("op_tasked", "tsk_other")).rejects.toMatchObject({ code: "conflict", detail: expect.stringMatching(/^operation_reused:/) as unknown });
    await expect(reserve("op_untasked", "tsk_recorded")).rejects.toMatchObject({ code: "conflict", detail: expect.stringMatching(/^operation_reused:/) as unknown });
    const { rows } = await db.raw(`SELECT operation_id, task_id FROM kernel.agent_ledger_reservation ORDER BY operation_id`);
    expect(rows).toEqual([
      { operation_id: "op_tasked", task_id: "tsk_recorded" },
      { operation_id: "op_untasked", task_id: null },
    ]);
  });
});

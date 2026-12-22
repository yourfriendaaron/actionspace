/**
 * The pipeline end to end on a real server with runtime-pg's ports (`AUD-10`,
 * `DATA-05`, `DATA-14`, `API-13`): the write and its audit row commit together
 * or not at all. The last block needs a superuser live role and otherwise
 * skips. Only the freeze store and kernel emitter are stand-ins. Lives here
 * because the schemas need this package's `zod`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  KEY_KINDS,
  Registry,
  canonicalize,
  createInvoker,
  createOutboxDrain,
  defineBriefing,
  defineDrafts,
  definePlaybooks,
  defineSearch,
  keyFilter,
  listInput,
  listOutput,
  packCards,
  pageResult,
  scriptedLargeModel,
  scriptedSmallModel,
  searchResourceType,
  sha256Hex,
} from "../../src/index.js";
import type {
  AuditEnvelope,
  BriefingOutput,
  Capability,
  CapabilityRuntimePorts,
  InvocationMeta,
  LargeModelPort,
  SmallModelPort,
} from "../../src/index.js";
import { buildAuthzContext, createMemoryFreezeStore } from "../../src/testing.js";
import {
  applyMigrations,
  connectionsOf,
  controlTableGrants,
  createLogger,
  createPgAuditOutbox,
  createPgAuditOutboxReader,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgRateLimiter,
  createPgVisibilitySession,
  enclosedIn,
  pgHandleOf,
  pruneBudgetSpend,
  pruneIdempotencyKeys,
  pruneRateLimitAdmits,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
} from "../../../runtime-pg/src/index.js";
import { assertIdentifier } from "../../../runtime-pg/src/index.js";
import type { Queryable } from "../../../runtime-pg/src/index.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import {
  canManageRoles,
  connectAs,
  NEEDS_SUPERUSER,
  queryAs,
  testClock,
} from "../../../runtime-pg/test/live/support.js";

const BUSINESS_DDL = [
  "CREATE SCHEMA crm",
  "CREATE TABLE crm.firm (id text PRIMARY KEY, name text NOT NULL)",
  "CREATE TABLE crm.draft (id text PRIMARY KEY, owner_sub text NOT NULL, body text NOT NULL, cites jsonb NOT NULL, confirmed boolean NOT NULL DEFAULT false)",
];

let db: IsolatedDatabase;

/** This file's cluster-global roles, unique to the run. */
const suffix = randomBytes(4).toString("hex");
const ROLES = {
  invocation: `crm_invocation_${suffix}`,
  domain: `crm_runtime_${suffix}`,
  drain: `crm_outbox_drain_${suffix}`,
  prune: `crm_runtime_prune_${suffix}`,
};
let rolesMade = false;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { ddl: BUSINESS_DDL, maxConnections: 4 });
  // The runner's BEGIN/COMMIT need one session, so it gets a held connection.
  const connection = await db.connect();
  try {
    const report = await applyMigrations(connection, {
      app: "crm-runtime",
      dir: RUNTIME_PG_MIGRATIONS,
      roleSplit: false,
    });
    // A fresh database takes every shipped migration, in order.
    expect(report.applied).toEqual(readdirSync(RUNTIME_PG_MIGRATIONS).filter((file) => file.endsWith(".sql")).sort());
  } finally {
    await connection.release();
  }
  if (!(await canManageRoles(db.raw))) return;
  rolesMade = true;
  for (const name of Object.values(ROLES)) {
    const role = assertIdentifier(name, "role");
    await db.raw(`CREATE ROLE ${role} NOLOGIN`);
  }
  const grants = [
    ...controlTableGrants({ invocation: ROLES.invocation, domains: [ROLES.domain], drain: ROLES.drain, prune: ROLES.prune }),
    `GRANT USAGE ON SCHEMA crm TO ${ROLES.domain}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE crm.firm TO ${ROLES.domain}`,
  ];
  for (const grant of grants) await db.raw(grant);
});

afterAll(() => db.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {}));

beforeEach(async () => {
  await db.raw("TRUNCATE crm.firm, crm.draft, runtime.audit_outbox, runtime.idempotency_key, runtime.rate_limit_admit, runtime.budget_spend, runtime.budget_spend_micro");
});

const tables = RUNTIME_PG_TABLES;
const client = async (): Promise<Queryable> => db.client;
const idemClock = testClock("2026-05-08T18:54:00.000Z");

/** The ports bag an app's composition root builds, over this file's database. */
function ports(overrides: Partial<CapabilityRuntimePorts> = {}): {
  ports: CapabilityRuntimePorts;
  emitted: AuditEnvelope[];
  ids: string[];
} {
  const emitted: AuditEnvelope[] = [];
  const ids: string[] = [];
  const bag: CapabilityRuntimePorts = {
    app: "crm",
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    freeze: createMemoryFreezeStore(),
    limiter: createPgRateLimiter({ client, connect: () => db.connect(), handleOf: pgHandleOf, tables }),
    budget: createPgBudgetLedger({ client, handleOf: pgHandleOf, tables }),
    audit: {
      emit: async (row) => {
        emitted.push(row);
      },
    },
    logger: createLogger({ app: "crm", build: "abc123def456.lock.reg", write: () => undefined }),
    handles: createPgDomainHandles({ connect: () => db.connect() }),
    outbox: createPgAuditOutbox({ client, handleOf: pgHandleOf, table: tables.audit_outbox }),
    idempotency: createPgIdempotencyStore({ client, handleOf: pgHandleOf, tables, now: idemClock.now }),
    now: () => new Date(),
    newId: () => {
      const id = ids.shift() ?? `aud_${randomUUID()}`;
      return id;
    },
    ...overrides,
  };
  return { ports: bag, emitted, ids };
}

const context = () =>
  buildAuthzContext({
    principal: { sub: "usr_alice", type: "user", email: "alice@acme.com" },
    acting_for: { sub: "usr_alice", type: "user" },
    roles: ["crm.user"],
    scopes: ["crm:firm.create", "crm:read"],
    claims: "fresh",
    token: { jti: "tok_01", iss: "https://os.acme.com", aud: "https://crm.acme.com", exp: 4102444800 },
  });

const meta = (idempotency_key?: string): InvocationMeta => ({
  correlation_id: "cor_01",
  request_id: "req_01",
  surface: "rest",
  ...(idempotency_key === undefined ? {} : { idempotency_key }),
});

type Handler = (input: { name: string }, db: Queryable) => Promise<void>;

/** `create_firm`: insert the row on the unit's handle, then run `after`; `extra` adds descriptor fields. */
function createFirm(after: Handler = async () => undefined, extra: Partial<Capability<z.ZodType, z.ZodType>> = {}) {
  return new Registry().define({
    name: "create_firm",
    title: "Create a firm",
    summary: "Create a new firm record.",
    required_scope: "crm:firm.create",
    side_effects: ["write"],
    data_class: "internal",
    resource_type: "crm.firm",
    rest: { method: "POST", path: "/v1/firms" },
    idempotency: "key",
    input: z.strictObject({ name: z.string().min(1).max(200) }),
    output: z.object({ firm: z.object({ id: z.string(), name: z.string() }) }),
    handler: async (input: unknown, ctx: unknown) => {
      const { name } = input as { name: string };
      const handle = (ctx as { db: Queryable }).db;
      const id = `frm_${name}`;
      await handle.query("INSERT INTO crm.firm (id, name) VALUES ($1, $2)", [id, name]);
      await after({ name }, handle);
      return { firm: { id, name } };
    },
    ...extra,
  } as Capability<z.ZodType, z.ZodType>);
}

async function firms(): Promise<string[]> {
  const rows = await db.raw("SELECT name FROM crm.firm ORDER BY name");
  return rows.rows.map((row) => String(row["name"]));
}

async function outboxRows(): Promise<{ id: string; result: string; action: string }[]> {
  const rows = await db.raw("SELECT id, envelope FROM runtime.audit_outbox ORDER BY staged_at, id");
  return rows.rows.map((row) => {
    const envelope = row["envelope"] as AuditEnvelope;
    return { id: String(row["id"]), result: envelope.result, action: envelope.action };
  });
}

describe("AUD-10, the write and its audit row commit together", () => {
  it("commits the firm, its success row and the idempotency record", async () => {
    const { ports: bag, emitted } = ports();
    const cap = createFirm();
    // Checked against the ports at boot, as a composition root does.
    const invoke = createInvoker(bag, { registry: { all: () => [cap] } });
    await expect(invoke(cap, { name: "acme" }, context(), meta("k-1"))).resolves.toEqual({
      firm: { id: "frm_acme", name: "acme" },
    });

    expect(await firms()).toEqual(["acme"]);
    expect(await outboxRows()).toEqual([expect.objectContaining({ result: "success", action: "crm.create_firm" })]);
    // The row went to the outbox, not straight to the kernel.
    expect(emitted).toEqual([]);
    const key = await db.raw("SELECT status, output FROM runtime.idempotency_key WHERE key = 'k-1'");
    expect(key.rows).toEqual([{ status: "completed", output: { firm: { id: "frm_acme", name: "acme" } } }]);
  });

  it("rolls back both when the handler fails after its write", async () => {
    const { ports: bag } = ports();
    const failing = createFirm(async () => {
      throw new Error("the handler failed after the insert");
    });
    await expect(createInvoker(bag)(failing, { name: "acme" }, context(), meta("k-2"))).rejects.toThrow();

    expect(await firms()).toEqual([]);
    // No success row survived; the failure is audited on its own, outside the rolled-back unit.
    expect(await outboxRows()).toEqual([expect.objectContaining({ result: "error", action: "crm.create_firm" })]);
    // The key was released, so a retry runs rather than being told it is in flight.
    const key = await db.raw("SELECT count(*)::int AS n FROM runtime.idempotency_key WHERE key = 'k-2'");
    expect(key.rows[0]?.["n"]).toBe(0);
  });

  /** `createFirm` declaring `audit_state`, one side of which runs `read` on the unit. */
  const withState = (side: "before" | "after", read: (handle: Queryable) => Promise<unknown>) =>
    createFirm(undefined, {
      audit_state: {
        fields: ["name"],
        before: async () => undefined,
        after: async () => undefined,
        [side]: ({ ctx }: { ctx: unknown }) => read((ctx as { db: Queryable }).db),
      },
    } as never);

  it.each(["before", "after"] as const)("commits the write when the %s digest's own read fails in the database (AUD-16)", async (side) => {
    const { ports: bag } = ports();
    const cap = withState(side, async (handle) => {
      await handle.query("SELECT 1 / 0");
      return undefined;
    });
    await expect(createInvoker(bag)(cap, { name: "acme" }, context(), meta())).resolves.toEqual({ firm: { id: "frm_acme", name: "acme" } });
    expect(await firms()).toEqual(["acme"]);
    expect(await outboxRows()).toEqual([expect.objectContaining({ result: "success", action: "crm.create_firm" })]);
  });

  it("commits the write when a digest's read caught its own failed statement (AUD-16)", async () => {
    const { ports: bag } = ports();
    const cap = withState("after", async (handle) => {
      await handle.query("SELECT 1 / 0").catch(() => undefined);
      return undefined;
    });
    await expect(createInvoker(bag)(cap, { name: "acme" }, context(), meta())).resolves.toEqual({ firm: { id: "frm_acme", name: "acme" } });
    expect(await firms()).toEqual(["acme"]);
  });

  it("commits the write on an enclosing transaction when a digest's read fails (AUD-16)", async () => {
    const outer = await db.connect();
    try {
      await outer.query("BEGIN");
      const enclosing = enclosedIn(outer);
      const { ports: bag } = ports({
        handles: createPgDomainHandles({ connect: connectionsOf(enclosing), openAt: "begin", readOnly: "ignored" }),
      });
      const cap = withState("after", (handle) => handle.query("SELECT 1 / 0"));
      await createInvoker(bag)(cap, { name: "acme" }, context(), meta());
      await outer.query("COMMIT");
    } finally {
      await outer.release();
    }
    expect(await firms()).toEqual(["acme"]);
  });

  it("takes a savepoint around each declared digest read, and none for a capability that declares no audit_state", async () => {
    const statements: string[] = [];
    const { ports: bag } = ports({
      handles: createPgDomainHandles({
        connect: async () => {
          const connection = await db.connect();
          return {
            query: (text, values) => {
              statements.push(text.split(" ").slice(0, 2).join(" "));
              return connection.query(text, values);
            },
            release: () => connection.release(),
          };
        },
      }),
    });
    await createInvoker(bag)(createFirm(), { name: "acme" }, context(), meta());
    expect(statements).toEqual(["BEGIN", "INSERT INTO", "INSERT INTO", "COMMIT"]);
    statements.length = 0;
    await createInvoker(bag)(withState("after", (handle) => handle.query("SELECT 1")), { name: "brio" }, context(), meta());
    expect(statements).toEqual([
      "BEGIN",
      ...["SAVEPOINT unit_part", "RELEASE SAVEPOINT"],
      "INSERT INTO",
      ...["SAVEPOINT unit_part", "SELECT 1", "RELEASE SAVEPOINT"],
      "INSERT INTO",
      "COMMIT",
    ]);
  });

  it("rolls back the write when its audit row cannot be staged", async () => {
    const { ports: bag, ids } = ports();
    // A colliding id fails the success row's INSERT and aborts the firm's transaction.
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ('aud_taken', '{}', now())");
    ids.push("aud_taken");
    await expect(createInvoker(bag)(createFirm(), { name: "acme" }, context(), meta())).rejects.toThrow();

    expect(await firms()).toEqual([]);
    const rows = await outboxRows();
    expect(rows.filter((row) => row.result === "success")).toEqual([]);
    expect(rows.filter((row) => row.result === "error")).toHaveLength(1);
  });

  it("rolls back the write of a holder whose idempotency lease was taken over", async () => {
    const { ports: bag } = ports();
    const idem = bag.idempotency!;
    // While this invocation runs, its lease passes and a duplicate takes the key over.
    const slow = createFirm(async () => {
      idemClock.advance(61);
      const takeover = await idem.claim({
        capability: "create_firm",
        principalSub: "usr_alice",
        key: "k-3",
        intent_hash: "duplicate",
      });
      expect(takeover.status).toBe("claimed");
    });
    await expect(createInvoker(bag)(slow, { name: "acme" }, context(), meta("k-3"))).rejects.toThrow();

    expect(await firms()).toEqual([]);
    expect((await outboxRows()).map((row) => row.result)).toEqual(["error"]);
    // The duplicate's claim is intact.
    const key = await db.raw("SELECT status, intent_hash FROM runtime.idempotency_key WHERE key = 'k-3'");
    expect(key.rows).toEqual([{ status: "in_flight", intent_hash: "duplicate" }]);
  });
});

describe("the reference unit of work and its neighbours", () => {
  it("runs a read on a READ ONLY transaction, so a write in it is refused by the database", async () => {
    const { ports: bag } = ports();
    const reading = new Registry().define({
      name: "peek_firm",
      title: "Peek at a firm",
      summary: "Read a firm record.",
      data_class: "internal",
      resource_type: "crm.firm",
      input: z.strictObject({ name: z.string().min(1).max(200) }),
      output: z.object({ firm: z.object({ id: z.string(), name: z.string() }) }),
      required_scope: "crm:read",
      side_effects: ["read"],
      rest: { method: "GET", path: "/v1/firms/peek" },
      handler: async (_input: unknown, ctx: unknown) => {
        await (ctx as { db: Queryable }).db.query("INSERT INTO crm.firm (id, name) VALUES ('x', 'x')");
        return { firm: { id: "x", name: "x" } };
      },
    } as Capability<z.ZodType, z.ZodType>);
    await expect(createInvoker(bag)(reading, { name: "x" }, context(), meta())).rejects.toThrow();
    expect(await firms()).toEqual([]);
  });

  it("writes the effective principal as a transaction-local setting (DATA-21)", async () => {
    const { ports: bag } = ports({ visibilitySession: createPgVisibilitySession({ handleOf: pgHandleOf }) });
    let seen: unknown;
    const cap = createFirm(async (_input, handle) => {
      const setting = await handle.query("SELECT current_setting('app.effective_sub', true) AS sub");
      seen = setting.rows[0]?.["sub"];
    });
    await createInvoker(bag)(cap, { name: "acme" }, context(), meta());
    expect(seen).toBe("usr_alice");
    // `SET LOCAL` died with the transaction: no pooled session still carries it.
    const after = await Promise.all(
      Array.from({ length: 4 }, () => db.raw("SELECT current_setting('app.effective_sub', true) AS sub")),
    );
    for (const row of after) expect(row.rows[0]?.["sub"] ?? "").toBe("");
  });

  it("reads the AUD-16 before side under the transaction-local identity (DATA-21)", async () => {
    const { ports: bag } = ports({ visibilitySession: createPgVisibilitySession({ handleOf: pgHandleOf }) });
    const cap = createFirm(async () => undefined, {
      audit_state: {
        fields: ["name"],
        // What a row-level-security policy reads; empty means the read saw no identity.
        before: async ({ ctx }) => {
          const setting = await (ctx.db as Queryable).query(
            "SELECT current_setting('app.effective_sub', true) AS sub",
          );
          return { record: { name: String(setting.rows[0]?.["sub"] ?? "") } };
        },
      },
    });
    await createInvoker(bag)(cap, { name: "acme" }, context(), meta());
    const rows = await db.raw("SELECT envelope FROM runtime.audit_outbox");
    const envelope = rows.rows[0]?.["envelope"] as AuditEnvelope;
    expect(envelope.before?.fields["name"]).toBe(await sha256Hex(canonicalize("usr_alice")));
  });

  it("drains the outbox to the kernel emitter oldest first and marks each delivered", async () => {
    const { ports: bag, emitted } = ports();
    const invoke = createInvoker(bag);
    await invoke(createFirm(), { name: "one" }, context(), meta());
    await invoke(createFirm(), { name: "two" }, context(), meta());

    const reader = createPgAuditOutboxReader({ client, table: tables.audit_outbox });
    const drain = createOutboxDrain({ outbox: reader, emitter: bag.audit, logger: bag.logger, now: () => new Date() });
    expect((await drain()).delivered).toBe(2);
    expect(emitted.map((row) => row.result)).toEqual(["success", "success"]);
    expect(await reader.pending(10)).toEqual([]);
    expect(await reader.pruneDelivered(0)).toBe(2);
  });
});

describe("the pipeline under the least-privilege control-table roles (DATA-05)", () => {
  const needRoles = (ctx: TestContext): void => {
    if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
  };
  const connect = () => db.connect();
  const invocation = async (): Promise<Queryable> => queryAs(connect, ROLES.invocation);

  /** The ports bag with every statement under the role production would run it as. */
  function restricted() {
    return ports({
      limiter: createPgRateLimiter({
        client: invocation,
        connect: () => connectAs(connect, ROLES.invocation),
        handleOf: pgHandleOf,
        tables,
      }),
      budget: createPgBudgetLedger({ client: invocation, handleOf: pgHandleOf, tables }),
      handles: createPgDomainHandles({ connect, roleFor: () => ROLES.domain }),
      outbox: createPgAuditOutbox({ client: invocation, handleOf: pgHandleOf, table: tables.audit_outbox }),
      idempotency: createPgIdempotencyStore({ client: invocation, handleOf: pgHandleOf, tables, now: idemClock.now }),
    });
  }

  it("commits the firm, its success row and the idempotency record", async (ctx) => {
    needRoles(ctx);
    const { ports: bag } = restricted();
    await expect(createInvoker(bag)(createFirm(), { name: "acme" }, context(), meta("k-r1"))).resolves.toEqual({
      firm: { id: "frm_acme", name: "acme" },
    });
    expect(await firms()).toEqual(["acme"]);
    expect(await outboxRows()).toEqual([expect.objectContaining({ result: "success" })]);
    const key = await db.raw("SELECT status FROM runtime.idempotency_key WHERE key = 'k-r1'");
    expect(key.rows).toEqual([{ status: "completed" }]);
  });

  it("rolls back a failed handler, stages its error row and releases the key", async (ctx) => {
    needRoles(ctx);
    const { ports: bag } = restricted();
    const failing = createFirm(async () => {
      throw new Error("the handler failed after the insert");
    });
    await expect(createInvoker(bag)(failing, { name: "acme" }, context(), meta("k-r2"))).rejects.toThrow();
    expect(await firms()).toEqual([]);
    expect(await outboxRows()).toEqual([expect.objectContaining({ result: "error" })]);
    const key = await db.raw("SELECT count(*)::int AS n FROM runtime.idempotency_key WHERE key = 'k-r2'");
    expect(key.rows[0]?.["n"]).toBe(0);
  });

  it("drains and prunes under the drain role and prunes the rest under the prune role", async (ctx) => {
    needRoles(ctx);
    const { ports: bag, emitted } = restricted();
    await createInvoker(bag)(createFirm(), { name: "one" }, context(), meta());

    const reader = createPgAuditOutboxReader({ client: async () => queryAs(connect, ROLES.drain), table: tables.audit_outbox });
    const drain = createOutboxDrain({ outbox: reader, emitter: bag.audit, logger: bag.logger, now: () => new Date() });
    expect((await drain()).delivered).toBe(1);
    expect(emitted.map((row) => row.result)).toEqual(["success"]);
    expect(await reader.pruneDelivered(0)).toBe(1);

    const prune = { client: async () => queryAs(connect, ROLES.prune), handleOf: pgHandleOf, tables };
    await expect(pruneIdempotencyKeys(prune)).resolves.toBeGreaterThanOrEqual(0);
    await expect(pruneRateLimitAdmits(prune)).resolves.toBeGreaterThanOrEqual(0);
    await expect(pruneBudgetSpend(prune, { retain_days: 1 })).resolves.toBeGreaterThanOrEqual(0);
  });

  it("refuses the invocation role a read or rewrite of the outbox", async (ctx) => {
    needRoles(ctx);
    const as = await invocation();
    await expect(as.query("SELECT id FROM runtime.audit_outbox")).rejects.toThrow(/permission denied/);
    await expect(as.query("UPDATE runtime.audit_outbox SET delivered_at = now()")).rejects.toThrow(/permission denied/);
    await expect(as.query("DELETE FROM runtime.audit_outbox")).rejects.toThrow(/permission denied/);
  });
});

describe("DATA-14, no transaction is held across a model call", () => {
  /** The sessions of this file's database that sit inside a transaction with nothing running. */
  const heldOpen = async (): Promise<string[]> => {
    const found = await db.raw(
      "SELECT query FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'",
    );
    return found.rows.map((row) => String(row["query"]));
  };

  /** An app of one firm list, its search, a playbook and the briefing capability, over runtime-pg's unit of work and visibility session. */
  function briefingApp() {
    const registry = new Registry();
    interface Firm {
      id: string;
      name: string;
    }
    const firm = searchResourceType<Firm>({
      resource_type: "crm.firm",
      read_scope: "crm:read",
      data_class: "confidential",
      row_id: (record) => record.id,
      updated_at: () => new Date("2026-01-01T00:00:00Z"),
      card: (record) => ({ title: record.name, card_text: `${record.name}, a firm on record.` }),
      deep_link: (record) => `/firms/${record.id}`,
      shared_keys: [{ kind: KEY_KINDS.email_domain, value: (record) => record.name }],
    });
    const FirmItem = z.object({ id: z.string(), name: z.string() });
    registry.define({
      name: "list_firms",
      title: "List firms",
      summary: "List the firms on record, by email domain.",
      required_scope: "crm:read",
      side_effects: ["read"],
      data_class: "confidential",
      resource_type: "crm.firm",
      rest: { method: "GET", path: "/v1/firms" },
      input: listInput({ filters: { email_domain: keyFilter(KEY_KINDS.email_domain) } }),
      output: listOutput(FirmItem),
      handler: async (input, ctx) => {
        const found = await (ctx.db as Queryable).query("SELECT id, name FROM crm.firm WHERE $1::text IS NULL OR name = $1 ORDER BY id", [input.email_domain ?? null]);
        const items = found.rows.map((row) => ({ id: String(row["id"]), name: String(row["name"]) }));
        return pageResult(input, items, items.length);
      },
    });
    defineSearch({
      resource_types: [firm],
      search: { legs: [{ name: "keyword", reasons: ["keyword"], rank: () => undefined }], search: async (_tx, input) => ({ items: [], page: 1, page_size: input.page_size ?? 10, more: false }) },
      registry,
    });
    const playbooks = definePlaybooks({
      registry,
      briefing_types: ["investor_enquiry"],
      cards: [packCards(firm, (item: z.infer<typeof FirmItem>) => item)],
      playbooks: [{ briefing_type: "investor_enquiry", starts_from: [KEY_KINDS.email_domain], sections: { crm: 2000 } }],
    });
    const { stage } = defineDrafts({
      playbooks,
      resource_type: "crm.draft",
      stage_scope: "crm:firm.create",
      send_scope: "crm:firm.create",
      send_provider: "outbound_mail",
      store: {
        stage: async (tx, draft) => {
          const draft_id = `drf_${randomBytes(6).toString("hex")}`;
          await pgHandleOf(tx as never).query("INSERT INTO crm.draft (id, owner_sub, body, cites) VALUES ($1, $2, $3, $4::jsonb)", [
            draft_id,
            draft.owner_sub,
            draft.text,
            JSON.stringify(draft.cites),
          ]);
          return { draft_id };
        },
        confirmSend: async () => "not_found",
      },
    });
    const { ports: bag } = ports({ visibilitySession: createPgVisibilitySession({ handleOf: pgHandleOf }) });
    // Each port looks at the server's sessions before it answers, as a model call that takes its time would find them.
    const during: { task: string; held: string[] }[] = [];
    const small = scriptedSmallModel([{ output: { briefing_type: "investor_enquiry", names: [] }, spend: { currency: "USD", amount: 1 } }]);
    const large = scriptedLargeModel([{ output: { text: "Acme is on record.", cites: ["crm.firm:frm_acme"] }, spend: { currency: "USD", amount: 2 } }]);
    const watched =
      <Request extends { task: string }>(port: (request: Request) => ReturnType<SmallModelPort>) =>
      async (request: Request) => {
        during.push({ task: request.task, held: await heldOpen() });
        return port(request);
      };
    const briefing = defineBriefing({
      playbooks,
      small: watched(small.port) as SmallModelPort,
      large: watched(large.port) as LargeModelPort,
      stage,
      required_scope: "crm:read",
      resource_type: "crm.briefing",
      spend_cap: { currency: "USD", per_principal_per_day: 100 },
      budget: bag.budget,
    });
    return { registry, briefing, bag, during };
  }

  it("sees a session that is idle in a transaction, the control", async () => {
    const connection = await db.connect();
    try {
      await connection.query("BEGIN READ ONLY");
      expect(await heldOpen()).toEqual(["BEGIN READ ONLY"]);
      await connection.query("ROLLBACK");
      expect(await heldOpen()).toEqual([]);
    } finally {
      await connection.release();
    }
  });

  it("runs write_briefing with no session of the run idle in a transaction during either model call, and the draft, the spend and the audit rows land", async () => {
    await db.raw("INSERT INTO crm.firm (id, name) VALUES ('frm_acme', 'acme.example'), ('frm_birch', 'birch.example')");
    const { registry, briefing, bag, during } = briefingApp();
    const out = (await createInvoker(bag, { registry })(
      briefing,
      { message: { sender: "Zed Wren <zed@acme.example>", subject: "An enquiry", body: "Hello." } },
      context(),
      meta(),
    )) as BriefingOutput;

    expect(during).toEqual([
      { task: "extract", held: [] },
      { task: "write", held: [] },
    ]);
    expect(out.pack.cards.map((card) => [card.cite, card.match_reason])).toEqual([["crm.firm:frm_acme", "record"]]);
    expect(out.draft).toMatchObject({ cites: ["crm.firm:frm_acme"] });
    const drafts = await db.raw("SELECT id, owner_sub, body, cites FROM crm.draft");
    expect(drafts.rows).toEqual([{ id: out.draft?.draft_id, owner_sub: "usr_alice", body: "Acme is on record.", cites: ["crm.firm:frm_acme"] }]);
    const rows = await outboxRows();
    expect(rows.map((row) => [row.action, row.result]).sort()).toEqual([
      ["crm.list_firms", "success"],
      ["crm.stage_draft", "success"],
      ["crm.write_briefing", "success"],
      ["search.search_records", "success"],
    ]);
    const spent = await db.raw("SELECT capability, (amount / 1000000)::int AS amount FROM runtime.budget_spend_micro ORDER BY capability");
    expect(spent.rows).toEqual([{ capability: "write_briefing", amount: 3 }]);
    expect(await heldOpen()).toEqual([]);
  });
});

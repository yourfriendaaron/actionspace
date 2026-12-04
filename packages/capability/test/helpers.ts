/**
 * Test doubles for the pipeline's ports. Never disable auth to make a test
 * easier; construct a valid principal (`contracts/guides/security.md` "Forbidden patterns").
 */
import { z } from "zod";
import type {
  AuditEnvelope,
  AuthzContext,
  AuthzFields,
  Capability,
  CapabilityRuntimePorts,
  InvocationMeta,
  Logger,
  ReportedSpend,
  SpendOwner,
} from "../src/index.js";
// Via `./testing`, not the package root: the root does not export the mint, so no surface can assemble a context.
import { buildAuthzContext, memoryKeyOf, memoryRuntimePorts } from "../src/testing.js";
import type { MemoryHeldKey, MemoryKeyCall, MemoryStagedRow, MemoryUnitRecord } from "../src/testing.js";

/** A logger for tests that assert nothing about log lines; the must-log tests use `captureLogger`. */
export const silentLogger: Logger = { internal: () => undefined };

/** One unit of work the in-memory handle provider handed out. */
export type UnitRecord = MemoryUnitRecord;

/** One envelope the in-memory outbox took, and whether it rode a transaction. */
export type StagedRow = MemoryStagedRow;

/** One call the in-memory idempotency store saw. */
export type KeyCall = MemoryKeyCall;

/** What the in-memory idempotency store is holding, so a test can seed a replay. */
export type HeldKey = MemoryHeldKey;

export interface Recorder {
  rows: AuditEnvelope[];
  logs: Array<{ event: string; fields: Record<string, string | number | boolean> }>;
  spend: Array<{ capability: string; principalSub: string; owner?: SpendOwner; spend: ReportedSpend }>;
  /** Every envelope the outbox took, with whether it was staged atomically. */
  staged: StagedRow[];
  /** Every unit the handle provider opened, in order, with how it ended. */
  units: UnitRecord[];
  /** Every idempotency-store call, in order. */
  keys: KeyCall[];
  /** The store's contents. Seed one to make the next claim a replay. */
  held: Map<string, HeldKey>;
}

export const keyOf = memoryKeyOf;

/**
 * What a test may override. Not `Partial<CapabilityRuntimePorts>`: under
 * `exactOptionalPropertyTypes` that refuses an explicit `undefined`, which is
 * how the fail-closed cases say a port is missing.
 */
export type PortOverrides = {
  [K in keyof CapabilityRuntimePorts]?: CapabilityRuntimePorts[K] | undefined;
};

/**
 * The shipped in-memory ports (`memoryRuntimePorts`), with `handles`,
 * `outbox` and `idempotency` on because the default descriptor writes and the
 * pipeline refuses a write without them (`DATA-05`, `AUD-10`, `CAP-23`).
 * Audit rows land in `rec.rows` either way; `rec.staged` shows the outbox
 * path. Two ports stay permissive so a test meets admission only where it
 * wires it: the limiter admits every take, and the ledger always has room and
 * records any amount the pipeline accepts, which the PostgreSQL ledger's
 * six decimal places would refuse.
 */
export function testPorts(
  overrides: PortOverrides = {},
): { ports: CapabilityRuntimePorts; rec: Recorder } {
  const { ports, memory } = memoryRuntimePorts({
    app: "crm",
    // A build stamp, not a release name (`AUD-06` 6c).
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    now: () => new Date("2026-05-08T18:54:00.123Z"),
  });
  const spend: Recorder["spend"] = [];
  ports.limiter = { take: async () => ({ allowed: true }) };
  ports.budget = {
    hasRoom: async () => true,
    record: async (args) => {
      spend.push(args);
    },
  };
  const rec: Recorder = {
    rows: memory.rows,
    logs: memory.logs,
    spend,
    staged: memory.staged,
    units: memory.units,
    keys: memory.keys,
    held: memory.held,
  };
  // `Object.assign`, not a spread: a spread refuses an explicit `undefined` under `exactOptionalPropertyTypes`.
  const bag: CapabilityRuntimePorts = Object.assign({}, ports, overrides);
  return { ports: bag, rec };
}

export function testContext(overrides: Partial<AuthzFields> = {}): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_alice", type: "user", email: "alice@acme.com" },
    acting_for: { sub: "usr_alice", type: "user" },
    roles: ["crm.user"],
    scopes: ["crm:firm.create", "crm:read"],
    // `AUTHZ-08` second trigger. Stated, not defaulted: `"fresh"` must never be given by omission.
    claims: "fresh",
    token: {
      jti: "tok_real_01",
      iss: "https://os.acme.com",
      aud: "https://crm.acme.com",
      exp: 4102444800,
    },
    ...overrides,
  });
}

/**
 * A minimal valid descriptor, including the write fields `CAP-21` to `CAP-23`
 * require. Spread over it to make one field wrong.
 */
export function descriptor(
  overrides: Partial<Capability<z.ZodType, z.ZodType>> = {},
): Capability<z.ZodType, z.ZodType> {
  return {
    name: "create_firm",
    title: "Create a firm",
    summary: "Create a new firm record.",
    required_scope: "crm:firm.create",
    side_effects: ["write"],
    audit_action: "crm.create_firm",
    data_class: "internal",
    resource_type: "crm.firm",
    // Every surface (`CAP-15` default); `runJob` refuses a capability without `job`.
    surfaces: ["rest", "mcp", "ui", "cli", "job"],
    rest: { method: "POST", path: "/v1/firms", success: 201 },
    idempotency: "key",
    concurrency: { none: true, reason: "a create has no prior version to check" },
    reversal: { none: true, reason: "no capability in this fixture undoes it" },
    failure_states: [],
    input: z.strictObject({ name: z.string().min(1).max(200) }),
    output: z.object({ firm: z.object({ id: z.string(), name: z.string() }) }),
    handler: async (input: unknown) => ({
      firm: { id: "frm_01", name: (input as { name: string }).name },
    }),
    ...overrides,
  } as Capability<z.ZodType, z.ZodType>;
}

// Annotated so `surface` is held to `CAP-15`'s five values.
export const meta: InvocationMeta = {
  correlation_id: "cor_01",
  request_id: "req_01",
  surface: "rest",
};

/** `MCP-22`: the envelope an `isError` tool result carries, in its text content. */
export function envelopeOf(result: unknown): unknown {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  const text = content.find((part) => part.type === "text")?.text;
  return text === undefined ? undefined : (JSON.parse(text) as unknown);
}

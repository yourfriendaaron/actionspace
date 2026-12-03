/**
 * The one refusal exit (`ERR-03a`, `AUD-17`): a refusal that comes after the
 * handler ran releases what the invocation holds, rolls its unit back and
 * answers its own code with a denied row, or `Indeterminate` with the
 * handler's mark when the handler marked an unobserved call first. Each
 * refusal a handler can reach, with and without that mark.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, defineNotificationKind, recordContactMessageStaged, recordNotificationStaged } from "../src/index.js";
import type { AgentAuthorityPorts, AgentLeaseStore, InvocationContext, InvocationMeta } from "../src/index.js";
import { createMemoryAgentLeaseStore } from "../src/testing.js";
import { AGENT_SUB, ENVELOPE_ID, memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";
import { reminder } from "./contacts-world.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const unused = (): never => {
  throw new Error("not used by this suite");
};

const STRIPE = { provider: "stripe", idempotency_key: "note:nte_01:1" };
const KEY = "tsk_mine:r1:c0";
const NOW = testPorts().ports.now();
const taskMeta: InvocationMeta = {
  ...meta,
  surface: "job",
  idempotency_key: KEY,
  agent_task: { task_id: "tsk_mine", expires_at: new Date(NOW.getTime() + 3600_000) },
};

const noteAwaits = defineNotificationKind({
  name: "crm.note_awaits_review",
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: 3600,
  parameters: z.strictObject({ title: z.string().max(200) }),
  link_path: (id) => `/notes/${id}`,
  render: (p) => ({ subject: `${p.title} waits`, text: `${p.title} waits for your review.` }),
});

const refusedLease: AgentLeaseStore = {
  acquire: async () => ({ ok: false, holder_task_id: "tsk_other" }),
  release: async () => 0,
  checkFence: async () => false,
};

interface Kind {
  name: string;
  /** What the handler does after any mark; it catches what it is refused. */
  act?: (ctx: InvocationContext) => Promise<void>;
  owner?: string;
  leases?: AgentLeaseStore | null;
  answer: { status: number; code: string };
  row: Record<string, string>;
}

const kinds: Kind[] = [
  {
    name: "an own-account dispatch (SEC-21f)",
    act: (ctx) => ctx.dispatch({ provider: "mailer", target: "nte_01", idempotency_key: "note:nte_01" }).catch(() => undefined),
    answer: { status: 403, code: "forbidden" },
    row: { result: "denied", denied_reason: "out_of_scope" },
  },
  {
    name: "an own-account notification (SEC-21f)",
    act: async (ctx) => {
      recordNotificationStaged({ handle: ctx.db }, noteAwaits);
    },
    answer: { status: 403, code: "forbidden" },
    row: { result: "denied", denied_reason: "out_of_scope" },
  },
  {
    name: "an own-account contact message (SEC-21f)",
    act: async (ctx) => {
      recordContactMessageStaged({ handle: ctx.db }, reminder);
    },
    answer: { status: 403, code: "forbidden" },
    row: { result: "denied", denied_reason: "out_of_scope" },
  },
  {
    name: "a record the caller does not own (AUTHZ-10)",
    owner: "usr_someone_else",
    answer: { status: 404, code: "not_found" },
    row: { result: "denied", denied_reason: "out_of_scope" },
  },
  {
    name: "a lease another task holds (CAP-32)",
    leases: refusedLease,
    answer: { status: 409, code: "conflict" },
    row: { result: "denied", denied_reason: "business_rule" },
  },
  {
    name: "an app that wires no leases (CAP-32)",
    leases: null,
    answer: { status: 500, code: "internal_error" },
    row: { result: "error", error_code: "internal_error" },
  },
];

function setup(kind: Kind, marked: boolean) {
  const leases = kind.leases === null ? undefined : (kind.leases ?? createMemoryAgentLeaseStore());
  const authority: AgentAuthorityPorts = {
    envelope: memoryEnvelope({
      mode: "own_account",
      request_id: AGENT_SUB,
      requester_sub: "usr_sponsor",
      authority_id: AGENT_SUB,
      accountable_sub: "usr_sponsor",
      accountable_roles: [],
      requester_roles: [],
      required_roles: [],
      capabilities: ["crm.post_note"],
      read_set: { resource_types: ["crm.note"], data_classes: ["internal"] },
    }),
    ledger: { reserve: unused, settle: unused, release: unused },
    inbox: memoryInbox(),
    token: { exchange: unused },
    ...(leases === undefined ? {} : { leases }),
  };
  const { ports, rec } = testPorts({ agent_authority: authority });
  // The records are in memory: the owner check on the returned record is the gate (`AUTHZ-10`).
  ports.visibilitySession = { begin: async () => undefined };
  const runs: string[] = [];
  const registry = new Registry();
  const cap = registry.define(
    descriptor({
      name: "post_note",
      title: "Post a note",
      summary: "Post a note the caller owns.",
      audit_action: "crm.post_note",
      resource_type: "crm.note",
      resource_id_path: "note_id",
      visibility: { owner: "owner_sub" },
      side_effects: ["write", "external"],
      notifies: [noteAwaits],
      contact_kinds: [reminder],
      rest: { method: "POST", path: "/v1/notes/post", success: 200 },
      input: z.strictObject({ note_id: z.string().max(40) }),
      output: z.object({ id: z.string(), owner_sub: z.string() }),
      handler: async (_input: unknown, ctx: InvocationContext) => {
        runs.push("ran");
        if (marked) ctx.markIndeterminate(STRIPE);
        await kind.act?.(ctx);
        return { id: "nte_01", owner_sub: kind.owner ?? AGENT_SUB };
      },
    } as never),
  );
  const context = testContext({ principal: { sub: AGENT_SUB, type: "agent" }, acting_for: { sub: AGENT_SUB, type: "agent" }, envelope_id: ENVELOPE_ID });
  const invoke = () => createInvoker(ports, { registry })(cap, { note_id: "nte_01" }, context, taskMeta);
  return { invoke, rec, runs };
}

describe("a refusal after the handler ran (ERR-03a, AUD-17)", () => {
  describe.each(kinds)("$name", (kind) => {
    it("answers its own code, writes its denied row, rolls back and frees the key", async () => {
      const { invoke, rec, runs } = setup(kind, false);
      await expect(invoke()).rejects.toMatchObject(kind.answer);
      expect(runs).toEqual(["ran"]);
      expect(rec.rows).toHaveLength(1);
      expect(rec.rows[0]).toMatchObject(kind.row);
      expect(rec.units.at(-1)?.ended).toBe("rollback");
      expect(rec.keys.filter((call) => call.key === KEY).map((call) => call.op)).toEqual(["claim", "release"]);
      // The key is free: a retry runs again rather than meeting a request in flight.
      await expect(invoke()).rejects.toMatchObject(kind.answer);
      expect(runs).toEqual(["ran", "ran"]);
    });

    it("answers Indeterminate with the handler's mark when it marked an unobserved call first", async () => {
      const { invoke, rec, runs } = setup(kind, true);
      await expect(invoke()).rejects.toMatchObject({ status: 504, code: "indeterminate", provider: "stripe" });
      expect(rec.rows).toHaveLength(1);
      expect(rec.rows[0]).toMatchObject({ result: "indeterminate", error_code: "indeterminate", external: STRIPE });
      expect(rec.units.at(-1)?.ended).toBe("rollback");
      expect(rec.keys.filter((call) => call.key === KEY).map((call) => call.op)).toEqual(["claim", "release"]);
      await expect(invoke()).rejects.toMatchObject({ code: "indeterminate" });
      expect(runs).toEqual(["ran", "ran"]);
    });
  });
});

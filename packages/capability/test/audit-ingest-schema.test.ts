/**
 * The audit seam (`AUD-01a`, `AUD-06`, `AUD-10`): the pipeline builds rows
 * for every outcome, the packaged drain sends them through the packaged
 * emitter, and a kernel route stub that parses with the shared
 * `auditIngestRequestSchema` accepts every one. An over-cap resource id is
 * recorded as the provenance-marked digest of the whole id, never cut; an
 * envelope the schema refuses is quarantined as content, never sent.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUDIT_RESOURCE_ID_DIGEST_PREFIX,
  AUDIT_RESOURCE_ID_MAX,
  Indeterminate,
  Registry,
  auditIngestRequestSchema,
  createInvoker,
  createKernelAuditEmitter,
  createOutboxDrain,
  fitAuditResourceId,
} from "../src/index.js";
import type { AuditEnvelope, StagedAuditRow } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const LONG_ID = `frm_${"x".repeat(AUDIT_RESOURCE_ID_MAX + 40)}`;

/** A cap whose resource id is read from input, so a denial row carries the caller's id (`CAP-26`). */
const cap = (handler: (input: { name: string }) => Promise<unknown>) =>
  new Registry().define(
    descriptor({
      resource_id_path: "name",
      handler: handler as never,
    }),
  );

/** One row per outcome the pipeline writes, built by the pipeline itself. */
async function pipelineRows(): Promise<AuditEnvelope[]> {
  const { ports, rec } = testPorts();
  const invoke = createInvoker(ports);
  const ok = cap(async (input) => ({ firm: { id: "frm_01", name: input.name } }));
  await invoke(ok, { name: "frm_01" }, testContext(), meta);
  // Denied: the principal lacks the scope.
  await invoke(ok, { name: LONG_ID.slice(0, 200) }, testContext({ scopes: ["crm:read"] }), meta).catch(() => undefined);
  await invoke(cap(async () => {
    throw new Error("boom");
  }), { name: "frm_02" }, testContext(), meta).catch(() => undefined);
  await invoke(cap(async () => {
    throw new Indeterminate({ provider: "stripe", idempotency_key: "idem_01" });
  }), { name: "frm_03" }, testContext(), meta).catch(() => undefined);
  return rec.rows;
}

/** The kernel's ingest route as an adopter builds it: parse with the shared schema, 422 on refusal. */
function routeStub() {
  const accepted: unknown[] = [];
  const refused: unknown[] = [];
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body: unknown = JSON.parse(String(init?.body));
    const parsed = auditIngestRequestSchema.safeParse(body);
    if (!parsed.success) {
      refused.push(z.treeifyError(parsed.error));
      return new Response(null, { status: 422 });
    }
    accepted.push(parsed.data);
    return new Response(null, { status: 201 });
  };
  return { fetch: fetch as typeof globalThis.fetch, accepted, refused };
}

describe("the audit ingest seam", () => {
  it("the packaged drain posts to a route stub built from the shared ingest schema and the stub accepts every envelope the emitter builds", async () => {
    const rows = await pipelineRows();
    expect(new Set(rows.map((row) => row.result))).toEqual(new Set(["success", "denied", "error", "indeterminate"]));
    const staged: StagedAuditRow[] = rows.map((envelope, index) => ({
      id: envelope.id,
      envelope,
      staged_at: `2026-05-08T18:54:0${String(index)}.000Z`,
    }));
    const stub = routeStub();
    const delivered: string[] = [];
    const quarantined: string[] = [];
    const drain = createOutboxDrain({
      outbox: {
        pending: async () => staged,
        markDelivered: async (id) => {
          delivered.push(id);
        },
        markQuarantined: async (id) => {
          quarantined.push(id);
        },
        quarantineBacklog: async () => ({ count: 0, oldest_staged_at: null }),
      },
      emitter: createKernelAuditEmitter({
        endpoint: "https://kernel.example.test/v1/audit",
        serviceToken: async () => "svc_tok",
        logger: captureLogger(),
        fetch: stub.fetch,
      }),
      logger: captureLogger(),
      now: () => new Date("2026-05-08T18:55:00.000Z"),
    });

    const report = await drain();
    expect(stub.refused).toEqual([]);
    expect(quarantined).toEqual([]);
    expect(report.delivered).toBe(rows.length);
    expect(delivered).toEqual(rows.map((row) => row.id));
    expect(stub.accepted).toEqual(rows);
  });

  it("quarantines an envelope the shared schema refuses without sending it", async () => {
    const [row] = await pipelineRows();
    if (row === undefined) throw new Error("no row");
    const stub = routeStub();
    let sent = 0;
    const quarantined: Array<{ id: string; status: number }> = [];
    const malformed = { ...row, resource: { type: row.resource.type, id: "x".repeat(AUDIT_RESOURCE_ID_MAX + 1) } };
    const drain = createOutboxDrain({
      outbox: {
        pending: async () => [{ id: row.id, envelope: malformed, staged_at: "2026-05-08T18:54:00.000Z" }],
        markDelivered: async () => undefined,
        markQuarantined: async (id, status) => {
          quarantined.push({ id, status });
        },
        quarantineBacklog: async () => ({ count: quarantined.length, oldest_staged_at: null }),
      },
      emitter: createKernelAuditEmitter({
        endpoint: "https://kernel.example.test/v1/audit",
        serviceToken: async () => "svc_tok",
        logger: captureLogger(),
        fetch: async (...args) => {
          sent += 1;
          return stub.fetch(...args);
        },
      }),
      logger: captureLogger(),
      now: () => new Date("2026-05-08T18:55:00.000Z"),
    });
    await drain();
    expect(sent).toBe(0);
    expect(quarantined).toEqual([{ id: row.id, status: 422 }]);
  });

  it("refuses a kernel-assigned field and an unknown one", () => {
    const base = {
      id: "aud_01",
      ts: "2026-05-08T18:54:00.123Z",
      app: "crm",
      build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
      action: "crm.create_firm",
      result: "success",
      surface: "rest",
      principal: { sub: "usr_alice", type: "user", jti: "tok_01" },
      acting_for: { sub: "usr_alice", type: "user" },
      resource: { type: "crm.firm", id: "frm_01" },
      request: { id: "req_01", correlation_id: "cor_01" },
    };
    expect(auditIngestRequestSchema.safeParse(base).success).toBe(true);
    expect(auditIngestRequestSchema.safeParse({ ...base, seq: 4 }).success).toBe(false);
    expect(auditIngestRequestSchema.safeParse({ ...base, input: { name: "x" } }).success).toBe(false);
    expect(auditIngestRequestSchema.safeParse({ ...base, result: "denied" }).success).toBe(false);
  });

  it("an over-cap resource id is hashed and records its provenance", async () => {
    const digest = createHash("sha256").update(LONG_ID, "utf8").digest("hex");
    const fitted = fitAuditResourceId(LONG_ID);
    expect(fitted).toBe(`${AUDIT_RESOURCE_ID_DIGEST_PREFIX}${digest}`);
    expect(fitted.length).toBeLessThanOrEqual(AUDIT_RESOURCE_ID_MAX);
    // Two long ids that share the first 256 units stay apart.
    expect(fitAuditResourceId(`${LONG_ID}a`)).not.toBe(fitAuditResourceId(`${LONG_ID}b`));
    // Multi-byte text hashes its UTF-8 bytes.
    const wide = "🙂".repeat(AUDIT_RESOURCE_ID_MAX);
    expect(fitAuditResourceId(wide)).toBe(
      `${AUDIT_RESOURCE_ID_DIGEST_PREFIX}${createHash("sha256").update(wide, "utf8").digest("hex")}`,
    );
    // At the cap the id stands as sent; a secret shape is still recorded as its shape.
    const atCap = "y".repeat(AUDIT_RESOURCE_ID_MAX);
    expect(fitAuditResourceId(atCap)).toBe(atCap);
    expect(fitAuditResourceId(`Bearer abcdefghij0123456789${"z".repeat(300)}`)).toBe("redacted:authorization_credential");

    // The pipeline's denial row carries the digest, and the shared schema takes it.
    const { ports, rec } = testPorts();
    const longInput = new Registry().define(
      descriptor({
        resource_id_path: "name",
        input: z.strictObject({ name: z.string().min(1).max(1_000) }),
      }),
    );
    await createInvoker(ports)(longInput, { name: LONG_ID }, testContext({ scopes: ["crm:read"] }), meta).catch(() => undefined);
    const [row] = rec.rows;
    expect(row?.result).toBe("denied");
    expect(row?.resource.id).toBe(`${AUDIT_RESOURCE_ID_DIGEST_PREFIX}${digest}`);
    expect(auditIngestRequestSchema.safeParse(row).success).toBe(true);
  });
});

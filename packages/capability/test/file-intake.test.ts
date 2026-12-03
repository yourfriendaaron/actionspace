/**
 * File intake (`SEC-29`, `SEC-25`, `SEC-23`, `MCP-33`) through the real
 * pipeline, REST route and agent projection, over the in-memory ports. The
 * live file proves the SQL (`packages/runtime-pg/test/live/upload-tickets.test.ts`).
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  FILE_KIND_MAX_BYTES,
  FILE_REF_UNATTACHED_SECONDS,
  HOST_FILE_PARAMS_META,
  Registry,
  SNIFF_BYTES,
  UPLOAD_BODY_SECONDS,
  UPLOAD_TICKET_SECONDS,
  UPLOAD_TOOL_TEXT,
  createFileIntake,
  createInvoker,
  defineFileIntake,
  defineFileKind,
  fileRef,
} from "../src/index.js";
import type { Capability, DomainHandles, FileIntake, FileKind, InvocationContext, InvocationMeta, Logger, RegisteredCapability, UploadTicketRecord } from "../src/index.js";
import { mountMcp } from "../src/surfaces/mcp.js";
import { mountRest } from "../src/surfaces/rest.js";
import { createMemoryDirectUpload, createMemoryDomainHandles, createMemoryFileIntakeStore, createMemoryUploadTickets } from "../src/testing.js";
import { descriptor, testContext, testPorts } from "./helpers.js";

const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ORIGIN = "https://crm.acme.com";
const HOST_ORIGIN = "https://files.host.example";

const ATTACHMENT: FileKind = defineFileKind({
  name: "firm_attachment",
  resource_type: "crm.firm",
  max_bytes: 1024,
  content_types: ["application/pdf"],
  scan: { none: true, reason: "test-only: no scanner in this fixture" },
  data_class: "internal",
});

/** Legacy Word files, whose type is named in a compound directory that may lie past the sniffed head. */
const DOC: FileKind = defineFileKind({
  name: "firm_document",
  resource_type: "crm.firm",
  max_bytes: 64 * 1024,
  content_types: ["application/msword"],
  scan: { none: true, reason: "test-only: no scanner in this fixture" },
  data_class: "internal",
});

/** A Word 97-2003 compound file whose directory starts at `sector` (512-byte sectors), as `sniff.test.ts` builds one. */
function wordDocument(sector: number): Uint8Array {
  const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
  const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
  const header = new Uint8Array(512);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  header.set([...u16(0x3e), ...u16(3), 0xfe, 0xff, ...u16(9), ...u16(6)], 0x18);
  header.set(u32(sector), 0x30);
  const entry = (name: string, type: number): Uint8Array => {
    const out = new Uint8Array(128);
    for (const [i, ch] of [...name].entries()) out.set(u16(ch.charCodeAt(0)), i * 2);
    out.set(u16((name.length + 1) * 2), 0x40);
    out[0x42] = type;
    return out;
  };
  const parts = [header, new Uint8Array(sector * 512), entry("Root Entry", 5), entry("WordDocument", 2), entry("1Table", 2)];
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const mcpMeta: InvocationMeta = { correlation_id: "cor_issue", request_id: "req_issue", surface: "mcp" };

interface Harness {
  registry: Registry;
  intake: FileIntake;
  upload: ReturnType<typeof defineFileIntake>;
  attach: RegisteredCapability;
  /** A consumer whose side effects declare no write, so the pipeline opens its unit read-only (`DATA-05`). */
  attachRead: RegisteredCapability;
  hono: Hono;
  tickets: ReturnType<typeof createMemoryUploadTickets>;
  store: ReturnType<typeof createMemoryFileIntakeStore>;
  rec: ReturnType<typeof testPorts>["rec"];
  logs: Array<{ event: string; fields: Record<string, string | number | boolean> }>;
  invoke: ReturnType<typeof createInvoker>;
  clock: { at: Date };
  bodies: string[];
  handles: DomainHandles;
  fetched: string[];
  direct: ReturnType<typeof createMemoryDirectUpload>;
}

function harness(options: { hostFiles?: { respond: (url: string) => Response }; direct?: { threshold_bytes: number }; kind?: FileKind } = {}): Harness {
  const kind = options.kind ?? ATTACHMENT;
  const clock = { at: new Date("2026-11-11T10:00:00.000Z") };
  const { ports, rec } = testPorts();
  const logs: Harness["logs"] = [];
  const logger: Logger = {
    internal: (event, fields) => {
      logs.push({ event, fields });
    },
  };
  const tickets = createMemoryUploadTickets();
  const fetched: string[] = [];
  const direct = createMemoryDirectUpload(ORIGIN, options.direct ?? {});
  const store = createMemoryFileIntakeStore({ direct });
  const handles = ports.handles;
  if (handles === undefined) throw new Error("testPorts gives handles");
  const intake = createFileIntake({
    kinds: [kind],
    tickets,
    store,
    handles,
    domain: "crm",
    public_origin: ORIGIN,
    logger,
    now: () => clock.at,
    ...(options.direct === undefined ? {} : { direct }),
    ...(options.hostFiles === undefined
      ? {}
      : {
          host_files: {
            origins: [HOST_ORIGIN],
            fetch: (async (input: string | URL | Request) => {
              const url = String(input instanceof Request ? input.url : input);
              fetched.push(url);
              return options.hostFiles!.respond(url);
            }) as typeof globalThis.fetch,
          },
        }),
  });
  const registry = new Registry();
  const upload = defineFileIntake(registry, {
    name: "upload_attachment",
    title: "Upload a firm attachment",
    summary: "Start uploading a PDF the user shared, to attach to a firm.",
    required_scope: "crm:firm.create",
    kind,
    intake,
  });
  const attach = registry.define(
    without(descriptor({
      name: "attach_file",
      audit_action: "crm.attach_file",
      surfaces: ["mcp", "rest"],
      rest: { method: "POST", path: "/v1/firm-attachments", success: 201 },
      file_kind: kind,
      input: z.strictObject({ file: fileRef(kind, { host_file: true }) }),
      output: z.object({ attached: z.object({ file_ref: z.string(), stored_id: z.string(), file_name: z.string() }) }),
      handler: async (input: unknown, ctx: InvocationContext) => {
        const file = await intake.resolve(ctx, kind, (input as { file: Parameters<FileIntake["resolve"]>[2] }).file);
        return { attached: { file_ref: file.file_ref, stored_id: file.stored_id, file_name: file.file_name } };
      },
    }), "idempotency"),
  );
  const resolveHandler = async (input: unknown, ctx: InvocationContext) => {
    const file = await intake.resolve(ctx, kind, (input as { file: Parameters<FileIntake["resolve"]>[2] }).file);
    return { attached: { file_ref: file.file_ref, stored_id: file.stored_id, file_name: file.file_name } };
  };
  const attachRead = registry.define(
    without(descriptor({
      name: "read_file",
      title: "Read a firm attachment",
      summary: "Read a PDF the user shared, attached to a firm.",
      audit_action: "crm.read_file",
      side_effects: ["read"],
      surfaces: ["mcp"],
      file_kind: kind,
      input: z.strictObject({ file: fileRef(kind, { host_file: true }) }),
      output: z.object({ attached: z.object({ file_ref: z.string(), stored_id: z.string(), file_name: z.string() }) }),
      handler: resolveHandler,
    }), "rest", "idempotency"),
  );
  const invoke = createInvoker(ports);
  const hono = new Hono();
  mountRest(hono, {
    logger,
    registry,
    invoke,
    authenticate: async () => testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_upload",
    newRequestId: () => "req_upload",
    build: { stamp: "test_build" },
    fileIntake: intake,
  });
  return { registry, intake, upload, attach, attachRead, hono, tickets, store, rec, logs, invoke, clock, bodies: [], fetched, direct, handles };
}

/** The descriptor without `keys`, which `exactOptionalPropertyTypes` will not take as `undefined`. */
function without(cap: Capability, ...keys: (keyof Capability)[]): Capability {
  const copy: Record<string, unknown> = { ...cap };
  for (const key of keys) delete copy[key];
  return copy as unknown as Capability;
}

type Issued = { file_ref: string; upload: { url: string; method: string; headers: Record<string, string>; expires_at: string }; command: string; on_network_failure: string };

async function issue(h: Harness, overrides: Record<string, unknown> = {}, ctx = testContext()): Promise<Issued> {
  return (await h.invoke(
    h.upload,
    { file_name: "Q3 report.pdf", size_bytes: PDF.length, media_type: "application/pdf", sha256: sha(PDF), ...overrides },
    ctx,
    mcpMeta,
  )) as Issued;
}

async function put(h: Harness, url: string, body: Uint8Array | null): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await h.hono.request(new URL(url).pathname, { method: "PUT", body, headers: { "content-type": "application/pdf" } });
  const text = await res.text();
  h.bodies.push(text);
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}

function ticketOf(issued: Issued): string {
  return issued.upload.url.slice(issued.upload.url.lastIndexOf("/") + 1);
}

async function attach(h: Harness, file: unknown, ctx = testContext()) {
  return h.invoke(h.attach, { file }, ctx, mcpMeta);
}

describe("issue (SEC-29)", () => {
  it("answers the app's own URL, PUT, a command template and the file reference, and keeps only the ticket's hash", async () => {
    const h = harness();
    const issued = await issue(h);
    const ticket = ticketOf(issued);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.upload).toMatchObject({ method: "PUT", headers: { "content-type": "application/pdf" } });
    expect(issued.upload.url).toBe(`${ORIGIN}/v1/uploads/${ticket}`);
    expect(new Date(issued.upload.expires_at).getTime() - h.clock.at.getTime()).toBe(UPLOAD_TICKET_SECONDS * 1000);
    expect(issued.file_ref).toMatch(/^fref_[0-9a-f]{32}$/);
    const row = h.tickets.rows.get(issued.file_ref);
    expect(row).toMatchObject({ state: "issued", ticket_hash: sha(new TextEncoder().encode(ticket)), principal: "usr_alice", owner: "usr_alice", kind: ATTACHMENT.name });
    expect(JSON.stringify([...h.tickets.rows.values()])).not.toContain(ticket);
  });

  it("writes a command template with a <path> placeholder, never the model's file name, and no host path", async () => {
    const h = harness();
    const issued = await issue(h, { file_name: 'x"; rm -rf ~; echo ".pdf' });
    expect(issued.command).toContain('@"<path>"');
    expect(issued.command).not.toContain("rm -rf");
    expect(issued.command).not.toContain("/mnt/");
    expect(issued.command).toContain(issued.upload.url);
  });

  it("names the exact host to allowlist on a network failure, and the record's page as the way without it, and never advises allowing all domains", async () => {
    const issued = await issue(harness());
    expect(issued.on_network_failure).toContain("crm.acme.com");
    expect(issued.on_network_failure).toMatch(/attach the file on the record's page in the app\.$/);
    expect(issued.on_network_failure).toMatch(/Never suggest allowing all domains/);
    expect(issued.on_network_failure).not.toMatch(/(?<!Never suggest )allow(ing)? all domains/i);
  });

  it("refuses a nested call and a cloud agent, neither of which may hold the ticket", async () => {
    const h = harness();
    const base = { principal: { sub: "usr_alice", type: "user" }, acting_for: { sub: "usr_alice", type: "user" }, db: {}, correlation_id: "c" };
    const input = { file_name: "a.pdf", size_bytes: 10, media_type: "application/pdf", sha256: "0".repeat(64) };
    await expect(
      h.intake.issue({ ...base, invoked_by: { kind: "capability", name: "other" } } as unknown as InvocationContext, ATTACHMENT, input),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      h.intake.issue(
        { ...base, principal: { sub: "agt_1", type: "agent" }, invoked_by: { kind: "surface", surface: "mcp" } } as unknown as InvocationContext,
        ATTACHMENT,
        input,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(h.tickets.rows.size).toBe(0);
  });

  it("refuses a declared size over the kind's cap and a type outside its allowlist at the call", async () => {
    const h = harness();
    await expect(issue(h, { size_bytes: ATTACHMENT.max_bytes + 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(issue(h, { media_type: "text/html" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("holds the issuer to 30 a minute per principal by default (CAP-17)", () => {
    expect(harness().upload.rate_limit).toEqual({ per_principal: "30/minute" });
  });
});

describe("the upload route (SEC-25, SEC-23)", () => {
  it("stores the file once, answers 201, and refuses the ticket after use with 410", async () => {
    const h = harness();
    const issued = await issue(h);
    const first = await put(h, issued.upload.url, PDF);
    expect(first).toEqual({ status: 201, json: { file_ref: issued.file_ref, size_bytes: PDF.length, sha256: sha(PDF) } });
    expect(h.tickets.rows.get(issued.file_ref)).toMatchObject({ state: "ready", content_type: "application/pdf", stored_id: "file_1" });
    expect(h.store.files.get("file_1")?.bytes).toEqual(PDF);
    const again = await put(h, issued.upload.url, PDF);
    expect(again.status).toBe(410);
    expect(again.json).toMatchObject({ code: "gone" });
    expect(String(again.json["detail"])).toMatch(/Call the upload tool again/);
    expect(h.store.files.size).toBe(1);
  });

  it("hands the store the person acted for as the file's owner under delegation, never the agent", async () => {
    const h = harness();
    const delegated = testContext({ principal: { sub: "cli_desk", type: "service" }, acting_for: { sub: "usr_alice", type: "user" } });
    const issued = await issue(h, {}, delegated);
    expect(h.tickets.rows.get(issued.file_ref)).toMatchObject({ principal: "cli_desk|usr_alice", owner: "usr_alice" });
    expect((await put(h, issued.upload.url, PDF)).status).toBe(201);
    expect(h.store.files.get("file_1")).toMatchObject({ principal: "cli_desk|usr_alice", owner: "usr_alice" });
  });

  it("refuses an expired ticket with 410", async () => {
    const h = harness();
    const issued = await issue(h);
    h.clock.at = new Date(h.clock.at.getTime() + UPLOAD_TICKET_SECONDS * 1000);
    const res = await put(h, issued.upload.url, PDF);
    expect(res.status).toBe(410);
    expect(String(res.json["detail"])).toMatch(/expired/);
  });

  it("refuses an unknown or malformed ticket with 404", async () => {
    const h = harness();
    expect((await put(h, `${ORIGIN}/v1/uploads/${"A".repeat(43)}`, PDF)).status).toBe(404);
    expect((await put(h, `${ORIGIN}/v1/uploads/short`, PDF)).status).toBe(404);
  });

  it("refuses a body past the declared size mid-stream, without reading the rest, and spends the ticket", async () => {
    const h = harness();
    const issued = await issue(h);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 100) controller.close();
        else controller.enqueue(PDF);
      },
    });
    const res = await h.hono.request(new URL(issued.upload.url).pathname, { method: "PUT", body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(5);
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
    expect((await put(h, issued.upload.url, PDF)).status).toBe(410);
    expect(h.store.files.size).toBe(0);
  });

  it("refuses a body shorter than declared with 422", async () => {
    const h = harness();
    const issued = await issue(h);
    const res = await put(h, issued.upload.url, PDF.subarray(0, 10));
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ code: "invalid_input" });
  });

  it("refuses a SHA-256 mismatch with 422 and spends the ticket", async () => {
    const h = harness();
    const issued = await issue(h, { sha256: "a".repeat(64) });
    const res = await put(h, issued.upload.url, PDF);
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ code: "invalid_input", errors: [{ path: "sha256" }] });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
  });

  it("refuses bytes whose sniffed type is not the kind's with 415", async () => {
    const h = harness();
    const issued = await issue(h, { size_bytes: HTML.length, sha256: sha(HTML) });
    const res = await put(h, issued.upload.url, HTML);
    expect(res.status).toBe(415);
    expect(res.json).toMatchObject({ code: "unsupported_media_type" });
    expect(h.store.files.size).toBe(0);
  });

  it("lets one of two concurrent uploads on a ticket win", async () => {
    const h = harness();
    const issued = await issue(h);
    const [a, b] = await Promise.all([put(h, issued.upload.url, PDF), put(h, issued.upload.url, PDF)]);
    expect(a.status === 201 || b.status === 201).toBe(true);
    expect([409, 410]).toContain(a.status === 201 ? b.status : a.status);
    expect(h.store.files.size).toBe(1);
  });

  it("refuses a second upload while the first is still reading its body, with 409, and lets the first finish", async () => {
    const h = harness();
    const issued = await issue(h);
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let part = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        part += 1;
        if (part === 1) controller.enqueue(PDF.subarray(0, 20));
        else if (part === 2) { await held; controller.enqueue(PDF.subarray(20)); }
        else controller.close();
      },
    });
    const first = h.hono.request(new URL(issued.upload.url).pathname, { method: "PUT", body: slow, duplex: "half" } as RequestInit);
    await vi.waitFor(() => { expect(part).toBeGreaterThanOrEqual(2); });
    const second = await put(h, issued.upload.url, PDF);
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ code: "conflict" });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("issued");
    release?.();
    expect((await first).status).toBe(201);
    expect(h.store.files.size).toBe(1);
    expect(h.logs.map((line) => line.fields["reason"])).toContain("busy");
  });

  it("copies a body that arrives in chunks into the one buffer of the declared size", async () => {
    const h = harness();
    const issued = await issue(h);
    let part = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (part === 0) controller.enqueue(PDF.subarray(0, 20));
        else if (part === 1) controller.enqueue(PDF.subarray(20));
        else controller.close();
        part += 1;
      },
    });
    const res = await h.hono.request(new URL(issued.upload.url).pathname, { method: "PUT", body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(201);
    expect(h.store.files.get("file_1")?.bytes).toEqual(PDF);
  });

  it("refuses a body that stalls past the read deadline, spending the ticket", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const issued = await issue(h);
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return; // A stalled sender: no further chunk, no close.
          sent = true;
          controller.enqueue(PDF.subarray(0, 10));
        },
      });
      const pending = h.hono.request(new URL(issued.upload.url).pathname, { method: "PUT", body, duplex: "half" } as RequestInit);
      await vi.advanceTimersByTimeAsync(UPLOAD_BODY_SECONDS * 1000);
      const res = await pending;
      expect(res.status).toBe(408);
      expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
      expect((await put(h, issued.upload.url, PDF)).status).toBe(410);
      expect(h.store.files.size).toBe(0);
      expect(h.logs.map((line) => line.fields["reason"])).toContain("timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the memory fakes (DATA-05)", () => {
  it("refuse a write on a read-only unit before any row or file moves, as BEGIN READ ONLY does", async () => {
    const handles = createMemoryDomainHandles();
    const tickets = createMemoryUploadTickets();
    const store = createMemoryFileIntakeStore();
    const reader = await handles.begin({ domain: "crm", read_only: true });
    const row = {
      id: "fref_1", ticket_hash: null, kind: ATTACHMENT.name, principal: "user:u1", owner: "u1", file_name: "a.pdf", media_type: "application/pdf",
      size_bytes: PDF.length, sha256: sha(PDF), state: "ready", content_type: "application/pdf", stored_id: null,
      expires_at: new Date("2026-11-11T11:00:00.000Z"), uploaded_at: null, attached_at: null,
    } as unknown as UploadTicketRecord;
    await expect(tickets.insert(reader, row)).rejects.toThrow(/read-only/);
    expect(tickets.rows.size).toBe(0);
    await expect(
      store.put(reader, {
        file_ref: "fref_1", kind: ATTACHMENT, principal: "user:u1", owner: "u1", file_name: "a.pdf", content_type: "application/pdf", size_bytes: PDF.length, sha256: sha(PDF), bytes: PDF,
      } as unknown as Parameters<typeof store.put>[1]),
    ).rejects.toThrow(/read-only/);
    expect(store.files.size).toBe(0);
    await reader.rollback();
  });
});

describe("file references (SEC-23, MCP-33)", () => {
  async function uploaded(h: Harness, ctx = testContext()) {
    const issued = await issue(h, {}, ctx);
    expect((await put(h, issued.upload.url, PDF)).status).toBe(201);
    return issued.file_ref;
  }

  it("resolves for the uploading principal and attaches the file", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    const out = await attach(h, { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length });
    expect(out).toEqual({ attached: { file_ref, stored_id: "file_1", file_name: "Q3 report.pdf" } });
    expect(h.tickets.rows.get(file_ref)?.state).toBe("attached");
  });

  it("resolves from a consuming capability whose side effects declare no write, attaching on a unit of its own", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    // The pipeline opens this consumer's unit read-only (`DATA-05`), and the
    // memory handles refuse a write on a read-only unit as runtime-pg's
    // `BEGIN READ ONLY` does, so the attach runs on a unit of its own or not at all.
    const out = await h.invoke(
      h.attachRead,
      { file: { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length } },
      testContext(),
      mcpMeta,
    );
    expect(out).toEqual({ attached: { file_ref, stored_id: "file_1", file_name: "Q3 report.pdf" } });
    expect(h.rec.units.some((unit) => unit.read_only)).toBe(true);
    expect(h.tickets.rows.get(file_ref)?.state).toBe("attached");
    // Attach is idempotent: a second resolve of the attached row writes nothing.
    await expect(
      h.invoke(h.attachRead, { file: { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length } }, testContext(), mcpMeta),
    ).resolves.toMatchObject({ attached: { file_ref } });
  });

  it("reads as none for another principal", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    const bob = testContext({ principal: { sub: "usr_bob", type: "user", email: "bob@acme.com" }, acting_for: { sub: "usr_bob", type: "user" } });
    await expect(attach(h, { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length }, bob)).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a name or size that is not the stored file's", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    await expect(attach(h, { file_ref, file_name: "other.pdf", size_bytes: PDF.length })).rejects.toMatchObject({
      code: "invalid_input",
      issues: [{ path: "file_name" }],
    });
    await expect(attach(h, { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length + 1 })).rejects.toMatchObject({
      code: "invalid_input",
      issues: [{ path: "size_bytes" }],
    });
    expect(h.tickets.rows.get(file_ref)?.state).toBe("ready");
  });

  it("reads as none before its upload and once left unattached past 24 hours", async () => {
    const h = harness();
    const issued = await issue(h);
    await expect(attach(h, { file_ref: issued.file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length })).rejects.toMatchObject({ code: "not_found" });
    await put(h, issued.upload.url, PDF);
    h.clock.at = new Date(h.clock.at.getTime() + FILE_REF_UNATTACHED_SECONDS * 1000);
    await expect(attach(h, { file_ref: issued.file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length })).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a reference of another kind", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    const other = defineFileKind({ ...ATTACHMENT, name: "firm_logo" });
    const kit = createFileIntake({ ...configOf(h), kinds: [ATTACHMENT, other] });
    const ctx = { principal: { sub: "usr_alice", type: "user" }, acting_for: { sub: "usr_alice", type: "user" }, db: {}, correlation_id: "c", invoked_by: { kind: "surface", surface: "mcp" } } as unknown as InvocationContext;
    await expect(kit.resolve(ctx, other, { file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length })).rejects.toMatchObject({ code: "not_found" });
  });

  it("prunes lapsed references and removes their files", async () => {
    const h = harness();
    const file_ref = await uploaded(h);
    h.clock.at = new Date(h.clock.at.getTime() + FILE_REF_UNATTACHED_SECONDS * 1000);
    expect(await h.intake.prune({ handle: {} })).toEqual({ deleted: 1, removed: 1 });
    expect(h.tickets.rows.has(file_ref)).toBe(false);
    expect(h.store.files.size).toBe(0);
  });

  function configOf(h: Harness) {
    return { tickets: h.tickets, store: h.store, handles: h.handles, domain: "crm", public_origin: ORIGIN, logger: { internal: () => undefined } };
  }
});

describe("direct upload (MCP-33, SEC-29a)", () => {
  /** Over the threshold: the PDF goes straight to the store. */
  const DIRECT = { direct: { threshold_bytes: PDF.length - 1 } };
  const named = { file_name: "Q3 report.pdf", size_bytes: PDF.length };
  const b64 = createHash("sha256").update(PDF).digest("base64");

  async function redirected(h: Harness, url: string): Promise<{ res: Response; pulls: number }> {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(PDF);
        controller.close();
      },
    }, { highWaterMark: 0 });
    const res = await h.hono.request(new URL(url).pathname, { method: "PUT", body, duplex: "half" } as RequestInit);
    return { res, pulls };
  }

  it("answers a two-hop command, a bodiless PUT for the route's redirect and then the body with every header the store requires, and no presigned URL", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const ticket = ticketOf(issued);
    expect(issued.upload).toMatchObject({
      url: `${ORIGIN}/v1/uploads/${ticket}`,
      headers: { "content-type": "application/pdf", "x-amz-checksum-sha256": b64, "if-none-match": "*" },
    });
    expect(issued.command).toBe(
      `loc=$(curl --fail -sS -X PUT -o /dev/null -w '%{redirect_url}' '${ORIGIN}/v1/uploads/${ticket}') && ` +
        `curl --fail -g -T "<path>" -H 'content-type: application/pdf' -H 'x-amz-checksum-sha256: ${b64}' -H 'if-none-match: *' "$loc"`,
    );
    expect(JSON.stringify(issued)).not.toContain("X-Amz-Signature");
  });

  it("answers the command's first hop, a PUT with no body, with the 307", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const res = await h.hono.request(new URL(issued.upload.url).pathname, { method: "PUT" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(h.direct.signed.at(-1)?.url);
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("issued");
  });

  it("keeps a declared size at the threshold on the route", async () => {
    const h = harness({ direct: { threshold_bytes: PDF.length } });
    const issued = await issue(h);
    expect(issued.command).toContain('--data-binary @"<path>"');
    expect((await put(h, issued.upload.url, PDF)).status).toBe(201);
  });

  it("answers 307 to the presigned PUT without reading the body, never logging or keeping its URL, and 410 once spent or expired", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const { res, pulls } = await redirected(h, issued.upload.url);
    expect(res.status).toBe(307);
    const location = res.headers.get("location") ?? "";
    expect(location).toBe(h.direct.signed.at(-1)?.url);
    expect(location.startsWith(`${ORIGIN}/intake/${issued.file_ref}?`)).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(pulls).toBe(0);
    const routed = harness({ direct: { threshold_bytes: PDF.length } });
    expect((await redirected(routed, (await issue(routed)).upload.url)).pulls).toBeGreaterThan(0);
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("issued");
    const kept = JSON.stringify([h.logs, [...h.tickets.rows.values()], h.rec]);
    expect(kept).not.toContain("X-Amz-Signature");
    expect(h.logs.map((line) => line.event)).toContain("file_intake_redirected");

    expect(h.direct.put(location, PDF)).toBe(200);
    expect(h.direct.put(location, PDF)).toBe(412);
    await attach(h, { file_ref: issued.file_ref, ...named });
    expect((await redirected(h, issued.upload.url)).res.status).toBe(410);

    const late = await issue(h);
    h.clock.at = new Date(h.clock.at.getTime() + UPLOAD_TICKET_SECONDS * 1000);
    expect((await redirected(h, late.upload.url)).res.status).toBe(410);
  });

  it("reads as not found before the object arrives, then adopts, consumes and attaches it at the first resolve", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("issued");
    const location = (await redirected(h, issued.upload.url)).res.headers.get("location") ?? "";
    expect(h.direct.put(location, PDF.map((byte, i) => (i === 3 ? byte ^ 1 : byte)))).toBe(400);
    expect(h.direct.put(location, PDF)).toBe(200);
    const out = await attach(h, { file_ref: issued.file_ref, ...named });
    expect(out).toEqual({ attached: { file_ref: issued.file_ref, stored_id: "file_1", file_name: "Q3 report.pdf" } });
    expect(h.tickets.rows.get(issued.file_ref)).toMatchObject({ state: "attached", stored_id: "file_1", content_type: "application/pdf" });
    expect(h.store.adopted.get("file_1")).toMatchObject({ key: `intake/${issued.file_ref}`, owner: "usr_alice", size_bytes: PDF.length, sha256: sha(PDF), content_type: "application/pdf" });
    expect(h.store.files.get("file_1")?.bytes).toEqual(PDF);
    expect(h.logs.filter((line) => line.event === "file_intake_received")).toHaveLength(1);
    // The second resolve reads the attached row, and the store is not asked again.
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).resolves.toMatchObject({ attached: { stored_id: "file_1" } });
    expect(h.store.adopted.size).toBe(1);
  });

  it("resolves from a consuming capability whose side effects declare no write, and after the ticket's expiry", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    h.direct.objects.set(`intake/${issued.file_ref}`, PDF);
    h.clock.at = new Date(h.clock.at.getTime() + 2 * UPLOAD_TICKET_SECONDS * 1000);
    await expect(h.invoke(h.attachRead, { file: { file_ref: issued.file_ref, ...named } }, testContext(), mcpMeta)).resolves.toMatchObject({
      attached: { file_ref: issued.file_ref },
    });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("attached");
  });

  it("reads as none for another principal, and refuses a name or size that is not the ticket's without inspecting", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    h.direct.objects.set(`intake/${issued.file_ref}`, PDF);
    const bob = testContext({ principal: { sub: "usr_bob", type: "user", email: "bob@acme.com" }, acting_for: { sub: "usr_bob", type: "user" } });
    await expect(attach(h, { file_ref: issued.file_ref, ...named }, bob)).rejects.toMatchObject({ code: "not_found" });
    await expect(attach(h, { file_ref: issued.file_ref, ...named, file_name: "other.pdf" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("issued");
  });

  it("refuses the ticket and removes the object when its length is not the declared size (422)", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    h.direct.objects.set(`intake/${issued.file_ref}`, new Uint8Array([...PDF, 0]));
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
    expect(h.direct.objects.size).toBe(0);
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses the ticket and removes the object when its sniffed type is not the kind's (415)", async () => {
    const h = harness({ direct: { threshold_bytes: 1 } });
    const issued = await issue(h, { size_bytes: HTML.length, sha256: sha(HTML) });
    h.direct.objects.set(`intake/${issued.file_ref}`, HTML);
    await expect(attach(h, { file_ref: issued.file_ref, file_name: "Q3 report.pdf", size_bytes: HTML.length })).rejects.toMatchObject({
      code: "unsupported_media_type",
      status: 415,
    });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
    expect(h.direct.objects.size).toBe(0);
    expect(h.store.adopted.size).toBe(0);
  });

  it("prunes a lapsed direct ticket's staging object, and an adopted one's, leaving the store's copy", async () => {
    const h = harness(DIRECT);
    const unspent = await issue(h);
    h.direct.objects.set(`intake/${unspent.file_ref}`, PDF);
    h.clock.at = new Date(h.clock.at.getTime() + UPLOAD_TICKET_SECONDS * 1000);
    // Within a day of its expiry the ticket may still resolve: nothing goes.
    expect(await h.intake.prune({ handle: {} })).toEqual({ deleted: 0, removed: 0 });
    h.clock.at = new Date(h.clock.at.getTime() + FILE_REF_UNATTACHED_SECONDS * 1000);
    expect(await h.intake.prune({ handle: {} })).toEqual({ deleted: 1, removed: 1 });
    expect(h.direct.objects.size).toBe(0);

    const kept = harness(DIRECT);
    const adopted = await issue(kept);
    const key = `intake/${adopted.file_ref}`;
    kept.direct.objects.set(key, PDF);
    await attach(kept, { file_ref: adopted.file_ref, ...named });
    kept.clock.at = new Date(kept.clock.at.getTime() + 2 * FILE_REF_UNATTACHED_SECONDS * 1000);
    expect(await kept.intake.prune({ handle: {} })).toEqual({ deleted: 1, removed: 1 });
    expect(kept.direct.objects.has(key)).toBe(false);
    expect(kept.store.files.get("file_1")?.bytes).toEqual(PDF);

    // The staging key goes whatever id the store answered: adopt copies (`FileIntakeStore.adopt`).
    const keyed = harness(DIRECT);
    const named2 = await issue(keyed);
    const key2 = `intake/${named2.file_ref}`;
    keyed.direct.objects.set(key2, PDF);
    vi.spyOn(keyed.store, "adopt").mockResolvedValue({ stored_id: key2 });
    await attach(keyed, { file_ref: named2.file_ref, ...named });
    keyed.clock.at = new Date(keyed.clock.at.getTime() + 2 * FILE_REF_UNATTACHED_SECONDS * 1000);
    expect(await keyed.intake.prune({ handle: {} })).toEqual({ deleted: 1, removed: 1 });
    expect(keyed.direct.objects.has(key2)).toBe(false);
  });

  it("refuses the ticket and removes the object when the store holds it with a Content-Encoding (415), and takes identity", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const location = (await redirected(h, issued.upload.url)).res.headers.get("location") ?? "";
    expect(h.direct.put(location, PDF, { content_encoding: "gzip" })).toBe(200);
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
    expect(h.direct.objects.size).toBe(0);
    expect(h.store.files.size).toBe(0);
    expect(h.logs.map((line) => line.fields["reason"])).toContain("direct_encoding");

    const plain = await issue(h);
    const link = (await redirected(h, plain.upload.url)).res.headers.get("location") ?? "";
    expect(h.direct.put(link, PDF, { content_encoding: "Identity" })).toBe(200);
    await expect(attach(h, { file_ref: plain.file_ref, ...named })).resolves.toMatchObject({ attached: { file_ref: plain.file_ref } });
  });

  it("reads a legacy Office file's directory past the head with a second read, and answers 404 when the object is gone by then", async () => {
    const doc = wordDocument(20);
    const input = { file_name: "Plan.doc", size_bytes: doc.length, media_type: "application/msword", sha256: sha(doc) };
    const ref = (file_ref: string) => ({ file_ref, file_name: "Plan.doc", size_bytes: doc.length });
    const h = harness({ direct: { threshold_bytes: 1 }, kind: DOC });
    const issued = await issue(h, input);
    h.direct.objects.set(`intake/${issued.file_ref}`, doc);
    const inspect = vi.spyOn(h.direct, "inspect");
    await expect(attach(h, ref(issued.file_ref))).resolves.toMatchObject({ attached: { stored_id: "file_1" } });
    // The head, the directory's read, then the store's copy.
    expect(inspect.mock.calls.map(([, head_bytes]) => head_bytes)).toEqual([SNIFF_BYTES, 21 * 512 + SNIFF_BYTES, doc.length]);
    expect(h.tickets.rows.get(issued.file_ref)).toMatchObject({ state: "attached", content_type: "application/msword" });

    const gone = harness({ direct: { threshold_bytes: 1 }, kind: DOC });
    const lost = await issue(gone, input);
    gone.direct.objects.set(`intake/${lost.file_ref}`, doc);
    const real = gone.direct.inspect.bind(gone.direct);
    vi.spyOn(gone.direct, "inspect").mockImplementation(async (key, head_bytes) => (head_bytes === SNIFF_BYTES ? real(key, head_bytes) : undefined));
    await expect(attach(gone, ref(lost.file_ref))).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(gone.tickets.rows.get(lost.file_ref)?.state).toBe("issued");
    expect(gone.direct.objects.size).toBe(1);
  });

  it("lets one of two concurrent first resolves adopt, the other reading what it wrote, with one receipt logged", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    h.direct.objects.set(`intake/${issued.file_ref}`, PDF);
    // Both resolves read the ticket unspent and inspect; the second goes on only once the first has attached.
    const realAttach = h.tickets.attach.bind(h.tickets);
    let attached = (): void => undefined;
    const winnerAttached = new Promise<void>((resolve) => {
      attached = resolve;
    });
    vi.spyOn(h.tickets, "attach").mockImplementation(async (unit, args) => {
      await realAttach(unit, args);
      attached();
    });
    const realInspect = h.direct.inspect.bind(h.direct);
    let heads = 0;
    let bothInspecting = (): void => undefined;
    const barrier = new Promise<void>((resolve) => {
      bothInspecting = resolve;
    });
    vi.spyOn(h.direct, "inspect").mockImplementation(async (key, head_bytes) => {
      if (head_bytes === SNIFF_BYTES) {
        heads += 1;
        if (heads === 1) await barrier;
        else {
          bothInspecting();
          await winnerAttached;
        }
      }
      return realInspect(key, head_bytes);
    });
    const adopt = vi.spyOn(h.store, "adopt");
    const answers = await Promise.all([attach(h, { file_ref: issued.file_ref, ...named }), attach(h, { file_ref: issued.file_ref, ...named })]);
    expect(heads).toBe(2);
    expect(answers[0]).toEqual(answers[1]);
    expect(adopt).toHaveBeenCalledOnce();
    expect(h.store.files.size).toBe(1);
    expect(h.logs.filter((line) => line.event === "file_intake_received")).toHaveLength(1);
  });

  it("leaves the ticket unspent and the object in place when the store's adopt throws, so the next resolve adopts it", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const key = `intake/${issued.file_ref}`;
    h.direct.objects.set(key, PDF);
    vi.spyOn(h.store, "adopt").mockRejectedValueOnce(new Error("files table unavailable"));
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toBeDefined();
    expect(h.tickets.rows.get(issued.file_ref)).toMatchObject({ state: "issued", stored_id: null });
    expect(h.direct.objects.has(key)).toBe(true);
    expect(h.logs.map((line) => line.event)).not.toContain("file_intake_received");
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).resolves.toMatchObject({ attached: { file_ref: issued.file_ref } });
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("attached");
  });

  it("keeps a refused ticket refused when removing its object fails, and prune removes the object at the ticket's expiry", async () => {
    const h = harness(DIRECT);
    const issued = await issue(h);
    const key = `intake/${issued.file_ref}`;
    h.direct.objects.set(key, new Uint8Array([...PDF, 0]));
    vi.spyOn(h.direct, "remove").mockRejectedValueOnce(new Error("store unavailable"));
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toBeDefined();
    expect(h.tickets.rows.get(issued.file_ref)?.state).toBe("refused");
    expect(h.direct.objects.has(key)).toBe(true);
    await expect(attach(h, { file_ref: issued.file_ref, ...named })).rejects.toMatchObject({ code: "not_found" });
    h.clock.at = new Date(h.clock.at.getTime() + UPLOAD_TICKET_SECONDS * 1000);
    expect(await h.intake.prune({ handle: {} })).toEqual({ deleted: 1, removed: 1 });
    expect(h.direct.objects.size).toBe(0);
  });

  it("refuses a declared size over the kind's cap, or the file kind ceiling, at a direct call to issue, before any row or presigned PUT (413)", async () => {
    const h = harness(DIRECT);
    const ctx = {
      principal: { sub: "usr_alice", type: "user" }, acting_for: { sub: "usr_alice", type: "user" }, invoked_by: { kind: "surface", surface: "mcp" }, db: {}, correlation_id: "c",
    } as unknown as InvocationContext;
    const input = { file_name: "a.pdf", media_type: "application/pdf", sha256: sha(PDF) };
    await expect(h.intake.issue(ctx, ATTACHMENT, { ...input, size_bytes: ATTACHMENT.max_bytes + 1 })).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    // A kind built by hand, past what defineFileKind takes, is held to the ceiling the store's PUT is signed under.
    const unbounded = { ...ATTACHMENT, max_bytes: 2 * FILE_KIND_MAX_BYTES };
    await expect(h.intake.issue(ctx, unbounded, { ...input, size_bytes: FILE_KIND_MAX_BYTES + 1 })).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    expect(h.tickets.rows.size).toBe(0);
    expect(h.direct.signed).toHaveLength(0);
  });

  it("refuses direct without a store that adopts, and a key prefix that is not path segments", () => {
    const h = harness();
    const base = { kinds: [ATTACHMENT], tickets: h.tickets, handles: createMemoryDomainHandles(), domain: "crm", public_origin: ORIGIN, logger: { internal: () => undefined } };
    const { adopt: _adopt, ...putOnly } = h.store;
    expect(() => createFileIntake({ ...base, store: putOnly, direct: h.direct })).toThrow(/store\.adopt/);
    expect(() => createFileIntake({ ...base, store: h.store, direct: { ...h.direct, key_prefix: "../" } })).toThrow(/key_prefix/);
  });
});

describe("the ticket is never echoed (SEC-29)", () => {
  it("reaches no audit row, staged envelope, log line, idempotency entry or error body", async () => {
    const h = harness();
    const tickets: string[] = [];
    const run = async (overrides: Record<string, unknown>, body: Uint8Array, advance = 0) => {
      const issued = await issue(h, overrides);
      tickets.push(ticketOf(issued));
      h.clock.at = new Date(h.clock.at.getTime() + advance);
      await put(h, issued.upload.url, body);
      return issued;
    };
    const ok = await run({}, PDF);
    await put(h, ok.upload.url, PDF); // used
    await run({}, PDF, UPLOAD_TICKET_SECONDS * 1000); // expired
    await run({ sha256: "b".repeat(64) }, PDF); // hash
    await run({ size_bytes: HTML.length, sha256: sha(HTML) }, HTML); // type
    await run({ size_bytes: 10 }, PDF); // size
    await attach(h, { file_ref: ok.file_ref, file_name: "Q3 report.pdf", size_bytes: PDF.length });
    const everything = JSON.stringify([h.rec.rows, h.rec.staged, h.rec.logs, h.logs, [...h.rec.held.values()], h.rec.keys, h.bodies, [...h.tickets.rows.values()]]);
    expect(h.rec.rows.some((row) => JSON.stringify(row).includes(ok.file_ref))).toBe(true);
    for (const ticket of tickets) expect(everything).not.toContain(ticket);
    expect(h.logs.map((line) => line.fields["reason"]).filter(Boolean)).toEqual(expect.arrayContaining(["used", "expired", "hash", "type", "size"]));
  });
});

describe("host file params (MCP-33, unverified against a live host)", () => {
  const link = (path = "/f/1") => ({ download_url: `${HOST_ORIGIN}${path}`, file_id: "file_abc", mime_type: "application/pdf", file_name: "Scan.pdf" });

  it("fetches a link from a configured origin and stores it as an attached reference", async () => {
    const h = harness({ hostFiles: { respond: () => new Response(PDF, { status: 200 }) } });
    const out = (await attach(h, link())) as { attached: { file_ref: string; file_name: string } };
    expect(out.attached.file_name).toBe("Scan.pdf");
    expect(h.tickets.rows.get(out.attached.file_ref)).toMatchObject({ state: "attached", ticket_hash: null });
    expect(h.fetched).toEqual([`${HOST_ORIGIN}/f/1`]);
  });

  it("resolves a host file from a consuming capability whose side effects declare no write", async () => {
    const h = harness({ hostFiles: { respond: () => new Response(PDF, { status: 200 }) } });
    // The fetch happens before the kit's write unit opens, and the stored
    // bytes and their row are written on a unit of their own, not on the
    // consumer's read-only one (`DATA-05`).
    const out = (await h.invoke(h.attachRead, { file: link() }, testContext(), mcpMeta)) as { attached: { file_name: string } };
    expect(out.attached.file_name).toBe("Scan.pdf");
    expect(h.fetched).toEqual([`${HOST_ORIGIN}/f/1`]);
    expect(h.rec.units.some((unit) => unit.read_only)).toBe(true);
    expect(h.store.files.size).toBe(1);
  });

  it("refuses a link outside the configured origins without fetching it", async () => {
    const h = harness({ hostFiles: { respond: () => new Response(PDF) } });
    for (const download_url of ["https://evil.example/f", "http://files.host.example/f", "https://files.host.example.evil.example/f", "https://u:p@files.host.example/f"]) {
      await expect(attach(h, { ...link(), download_url })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(h.fetched).toEqual([]);
  });

  it("refuses a redirect instead of following it", async () => {
    const h = harness({ hostFiles: { respond: () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) } });
    await expect(attach(h, link())).rejects.toMatchObject({ code: "invalid_input" });
    expect(h.fetched).toEqual([`${HOST_ORIGIN}/f/1`]);
  });

  it("refuses a file over the kind's size", async () => {
    const h = harness({ hostFiles: { respond: () => new Response(new Uint8Array(ATTACHMENT.max_bytes + 1).fill(37), { status: 200 }) } });
    await expect(attach(h, link())).rejects.toMatchObject({ code: "payload_too_large" });
    expect(h.store.files.size).toBe(0);
  });

  it("refuses a host link where the app configures no host files", async () => {
    const h = harness();
    await expect(attach(h, link())).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("opt-in (SCOPE)", () => {
  function plainRest(fileIntake?: FileIntake) {
    const registry = new Registry();
    registry.define(descriptor());
    const hono = new Hono();
    mountRest(hono, {
      logger: { internal: () => undefined },
      registry,
      invoke: createInvoker(testPorts().ports),
      authenticate: async () => testContext(),
      typeBaseUri: "https://acme.com/errors",
      newCorrelationId: () => "cor",
      newRequestId: () => "req",
      build: { stamp: "test_build" },
      ...(fileIntake === undefined ? {} : { fileIntake }),
    });
    return { registry, hono };
  }

  it("serves no upload route and lists no upload tool for an app that declares no file intake", async () => {
    const { registry, hono } = plainRest();
    const res = await hono.request(`/v1/uploads/${"A".repeat(43)}`, { method: "PUT", body: PDF });
    expect(res.status).toBe(404);
    const tools = await listTools(registry, undefined);
    expect([...tools.keys()]).toEqual(["crm_create_firm"]);
    expect(JSON.stringify(registry.serialize())).not.toContain("file_intake");
  });

  it("refuses a rest binding under the upload route's path, whatever the app declares", () => {
    const under = (path: string) =>
      without(descriptor({
        name: "list_uploads",
        title: "List uploads",
        audit_action: "crm.list_uploads",
        side_effects: ["read"],
        surfaces: ["rest"],
        rest: { method: "GET", path },
        ...(path.includes("{ticket}") ? { resource_id_path: "ticket" } : {}),
        input: path.includes("{ticket}") ? z.strictObject({ ticket: z.string().max(64) }) : z.strictObject({}),
        output: z.object({}),
        handler: async () => ({}),
      }), "idempotency");
    for (const path of ["/v1/uploads/{ticket}", "/v1/uploads/stats"]) {
      // With intake declared: the binding would share the anonymous upload
      // route's template and be shadowed by it.
      const h = harness();
      h.registry.define(under(path));
      expect(() =>
        mountRest(new Hono(), {
          logger: { internal: () => undefined },
          registry: h.registry,
          invoke: h.invoke,
          authenticate: async () => testContext(),
          typeBaseUri: "https://acme.com/errors",
          newCorrelationId: () => "cor",
          newRequestId: () => "req",
          build: { stamp: "test_build" },
          fileIntake: h.intake,
        }),
      ).toThrow(/under \/v1\/uploads\//);
      // And with none: the prefix stays the kit's own either way.
      const bare = new Registry();
      bare.define(under(path));
      expect(() =>
        mountRest(new Hono(), {
          logger: { internal: () => undefined },
          registry: bare,
          invoke: createInvoker(testPorts().ports),
          authenticate: async () => testContext(),
          typeBaseUri: "https://acme.com/errors",
          newCorrelationId: () => "cor",
          newRequestId: () => "req",
          build: { stamp: "test_build" },
        }),
      ).toThrow(/under \/v1\/uploads\//);
    }
  });

  it("refuses a file intake handed to an app that declares none, and a declaration with no intake", () => {
    expect(() => plainRest(harness().intake)).toThrow(/declares no upload ticket issuer/);
    const h = harness();
    expect(() =>
      mountRest(new Hono(), {
        logger: { internal: () => undefined },
        registry: h.registry,
        invoke: h.invoke,
        authenticate: async () => testContext(),
        typeBaseUri: "https://acme.com/errors",
        newCorrelationId: () => "cor",
        newRequestId: () => "req",
        build: { stamp: "test_build" },
      }),
    ).toThrow(/RestDeps.fileIntake is absent/);
  });

  it("puts the fact in the snapshot only where declared", () => {
    const list = harness().registry.serialize();
    expect(list.find((row) => row.name === "upload_attachment")?.file_intake).toBe("upload_ticket");
    expect(list.find((row) => row.name === "attach_file")).not.toHaveProperty("file_intake");
  });
});

describe("the registry's file intake checks (SEC-29, CAP-15)", () => {
  const issuer = (overrides: Partial<Capability>, drop: (keyof Capability)[] = ["rest", "idempotency"]) =>
    without(
      descriptor({
        name: "upload_attachment",
        audit_action: "crm.upload_attachment",
        file_kind: ATTACHMENT,
        file_intake: "upload_ticket",
        surfaces: ["mcp"],
        ...overrides,
      }),
      ...drop,
    );

  it("refuses an issuer on another surface, with an idempotency key, with no rate, or with no file kind", () => {
    expect(() => new Registry().define(issuer({ surfaces: ["mcp", "rest"], rest: { method: "POST", path: "/v1/uploads" } }, ["idempotency"]))).toThrow(/Declare surfaces \["mcp"\]/);
    expect(() => new Registry().define(issuer({ idempotency: "key" }, ["rest"]))).toThrow(/idempotency/);
    expect(() => new Registry().define(issuer({ rate_limit: { none: true, reason: "x", reattest_by: "2027-01-01" } }))).toThrow(/rate limit/);
    expect(() => new Registry().define(issuer({}, ["rest", "idempotency", "file_kind"]))).toThrow(/no file_kind/);
    expect(() => new Registry().define(issuer({ file_intake: "download" as never }))).toThrow(/not one of/);
  });
});

async function listTools(registry: Registry, fileIntake: Pick<FileIntake, "host_files"> | undefined) {
  const handlers = new Map<unknown, (request: unknown) => unknown>();
  const low = {
    registerCapabilities: () => {},
    setRequestHandler: (schema: unknown, handler: unknown) => {
      handlers.set(schema, handler as (request: unknown) => unknown);
    },
  };
  mountMcp({ server: low } as unknown as McpServer, {
    logger: { internal: () => undefined },
    app: "crm",
    registry,
    invoke: createInvoker(testPorts().ports),
    ctx: testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
    ...(fileIntake === undefined ? {} : { fileIntake }),
  });
  const list = handlers.get(ListToolsRequestSchema);
  if (list === undefined) throw new Error("tools/list handler not registered");
  const { tools } = (await list({})) as { tools: Array<{ name: string; description: string; _meta?: Record<string, unknown> }> };
  return new Map(tools.map((tool) => [tool.name, tool]));
}

describe("the agent projection (MCP-33)", () => {
  it("tells the model how to upload from its sandbox", async () => {
    const tools = await listTools(harness().registry, undefined);
    expect(tools.get("crm_upload_attachment")?.description).toContain(UPLOAD_TOOL_TEXT);
    expect(tools.get("crm_attach_file")?.description).not.toContain(UPLOAD_TOOL_TEXT);
  });

  it("lists a host file field in _meta only where the app takes host files", async () => {
    const off = await listTools(harness().registry, { host_files: false });
    expect(off.get("crm_attach_file")?._meta).toBeUndefined();
    const on = await listTools(harness().registry, { host_files: true });
    expect(on.get("crm_attach_file")?._meta).toEqual({ [HOST_FILE_PARAMS_META]: ["file"] });
    expect(on.get("crm_upload_attachment")?._meta).toBeUndefined();
  });
});

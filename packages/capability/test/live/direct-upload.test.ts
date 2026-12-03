/**
 * Direct upload end to end (`MCP-33`, `SEC-29a`, `SEC-25`): the command the
 * upload tool answers, run as written by the real `curl`, against the app on
 * a real listener and the S3-compatible store compose.yaml starts. An edge
 * in front of both serves `/intake/*` from the bucket on the app's own
 * origin, as a deployment's CDN does: the route answers 307, curl follows it
 * with the same body and headers, the store holds the object to the signed
 * length, checksum and one write, and the first resolve adopts it.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createFileIntake, createInvoker, createS3DirectUpload, defineFileIntake, defineFileKind, fileRef } from "../../src/index.js";
import type { Capability, FileIntake, Logger } from "../../src/index.js";
import { mountRest } from "../../src/surfaces/rest.js";
import { listen } from "../../src/surfaces/node-server.js";
import type { ListeningServer } from "../../src/surfaces/node-server.js";
import { createMemoryFileIntakeStore, createMemoryUploadTickets } from "../../src/testing.js";
import { descriptor, testContext, testPorts } from "../helpers.js";
import { liveS3Config } from "./env.js";

const run = promisify(execFile);
const live = liveS3Config();
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const KIND = defineFileKind({
  name: "firm_attachment",
  resource_type: "crm.firm",
  max_bytes: 1024,
  content_types: ["application/pdf"],
  scan: { none: true, reason: "test-only: no scanner in this fixture" },
  data_class: "internal",
});

/** The headers a signed store request carries through the edge; the edge sets Host to the store's. */
const FORWARDED = ["content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"];

const logs: string[] = [];
const logger: Logger = { internal: (event, fields) => void logs.push(JSON.stringify({ event, ...fields })) };
let store: ReturnType<typeof createMemoryFileIntakeStore>;
const dir = mkdtempSync(join(tmpdir(), "direct-upload-"));
let server: ListeningServer;
let intake: FileIntake;
let issue: (bytes: Uint8Array) => Promise<{ file_ref: string; command: string; upload: { url: string; headers: Record<string, string> } }>;
let resolve: (file_ref: string, bytes: Uint8Array) => Promise<unknown>;
let direct: ReturnType<typeof createS3DirectUpload>;

beforeAll(async () => {
  let app: Hono | undefined;
  const edge = new Hono();
  edge.all("/intake/*", async (c) => {
    const url = new URL(c.req.url);
    const headers = new Headers();
    for (const name of FORWARDED) {
      const value = c.req.header(name);
      if (value !== undefined) headers.set(name, value);
    }
    const body = c.req.method === "PUT" ? new Uint8Array(await c.req.arrayBuffer()) : undefined;
    const answer = await fetch(`${live.endpoint}/${live.bucket}${url.pathname}${url.search}`, { method: c.req.method, headers, ...(body === undefined ? {} : { body }) });
    return new Response(await answer.arrayBuffer(), { status: answer.status });
  });
  edge.all("*", (c) => (app === undefined ? c.text("not ready", 503) : app.fetch(c.req.raw)));
  server = await listen(edge, { host: "127.0.0.1", port: 0, maxBodyBytes: 1024 * 1024, typeBaseUri: "https://app.example.com/errors" });
  const origin = `http://127.0.0.1:${String(server.port)}`;

  direct = createS3DirectUpload({
    endpoint: live.endpoint,
    region: live.region,
    bucket: live.bucket,
    access_key_id: live.access_key_id,
    secret_access_key: live.secret_access_key,
    addressing: "path",
    logger,
    public_origin: origin,
    threshold_bytes: 1,
  });
  store = createMemoryFileIntakeStore({ direct });
  const { ports } = testPorts();
  if (ports.handles === undefined) throw new Error("testPorts gives handles");
  intake = createFileIntake({ kinds: [KIND], tickets: createMemoryUploadTickets(), store, handles: ports.handles, domain: "crm", public_origin: origin, logger, direct });
  const registry = new Registry();
  const upload = defineFileIntake(registry, {
    name: "upload_attachment",
    title: "Upload a firm attachment",
    summary: "Start uploading a PDF the user shared, to attach to a firm.",
    required_scope: "crm:firm.create",
    kind: KIND,
    intake,
  });
  const attachDescriptor: Record<string, unknown> = {
    ...descriptor({
      name: "attach_file",
      audit_action: "crm.attach_file",
      surfaces: ["mcp", "rest"],
      rest: { method: "POST", path: "/v1/firm-attachments", success: 201 },
      file_kind: KIND,
      input: z.strictObject({ file: fileRef(KIND) }),
      output: z.object({ stored_id: z.string() }),
      handler: async (input: unknown, ctx) => ({
        stored_id: (await intake.resolve(ctx, KIND, (input as { file: Parameters<FileIntake["resolve"]>[2] }).file)).stored_id,
      }),
    }),
  };
  delete attachDescriptor.idempotency;
  const attach = registry.define(attachDescriptor as unknown as Capability);
  const invoke = createInvoker(ports);
  const meta = { correlation_id: "cor_live", request_id: "req_live", surface: "mcp" } as const;
  issue = async (bytes) =>
    (await invoke(upload, { file_name: "report.pdf", size_bytes: PDF.length, media_type: "application/pdf", sha256: sha(bytes) }, testContext(), meta)) as {
      file_ref: string;
      command: string;
      upload: { url: string; headers: Record<string, string> };
    };
  resolve = (file_ref, bytes) => invoke(attach, { file: { file_ref, file_name: "report.pdf", size_bytes: bytes.length } }, testContext(), meta);
  app = new Hono();
  mountRest(app, {
    logger,
    registry,
    invoke,
    authenticate: async () => testContext(),
    typeBaseUri: "https://app.example.com/errors",
    newCorrelationId: () => "cor_upload",
    newRequestId: () => "req_upload",
    build: { stamp: "test_build" },
    fileIntake: intake,
  });
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The issued command as an agent runs it in a shell, with `<path>` a file whose name holds a space, brackets and braces, which curl's globbing would read as a pattern. */
async function curl(command: string, bytes: Uint8Array): Promise<{ ok: boolean; stderr: string }> {
  const path = join(dir, `Plan [v2] {draft} ${String(Math.random()).slice(2)}.pdf`);
  writeFileSync(path, bytes);
  try {
    const { stderr } = await run("sh", ["-c", command.replace("<path>", path)]);
    return { ok: true, stderr };
  } catch (error) {
    return { ok: false, stderr: String((error as { stderr?: unknown }).stderr ?? error) };
  }
}

describe("a direct upload through the real curl and store", () => {
  it("issues, redirects, stores once, and adopts at the first resolve", async () => {
    const issued = await issue(PDF);
    expect(issued.command).toMatch(/^loc=\$\(curl --fail -sS -X PUT -o \/dev\/null -w '%\{redirect_url\}' '[^']+'\) && curl --fail -g -T "<path>" .* "\$loc"$/);
    expect(issued.command).not.toContain("X-Amz-Signature");

    await expect(resolve(issued.file_ref, PDF)).rejects.toMatchObject({ status: 404 });
    expect(await curl(issued.command, PDF)).toMatchObject({ ok: true });

    // The same command again: the route still redirects, and the store refuses a second write.
    const again = await curl(issued.command, PDF);
    expect(again.ok).toBe(false);
    expect(again.stderr).toContain("412");

    await expect(resolve(issued.file_ref, PDF)).resolves.toEqual({ stored_id: "file_1" });
    const key = `intake/${issued.file_ref}`;
    expect(store.adopted.get("file_1")).toMatchObject({ key, size_bytes: PDF.length, sha256: sha(PDF), content_type: "application/pdf" });
    expect(store.files.get("file_1")?.bytes).toEqual(PDF);
    expect(await direct.inspect(key, 8)).toEqual({ size_bytes: PDF.length, head: PDF.slice(0, 8), content_encoding: null });

    // Spent: the route answers 410 and curl never reaches the store.
    const spent = await curl(issued.command, PDF);
    expect(spent.stderr).toContain("410");
    await direct.remove([key]);
  });

  it("is refused by the store for another body of the same length, another length, or no signature", async () => {
    const issued = await issue(PDF);
    const forged = PDF.map((byte, i) => (i === PDF.length - 2 ? byte ^ 1 : byte));
    const wrongHash = await curl(issued.command, forged);
    expect(wrongHash.ok).toBe(false);
    expect(wrongHash.stderr).toContain("400");
    const wrongSize = await curl(issued.command, new Uint8Array([...PDF, 10]));
    expect(wrongSize.ok).toBe(false);
    expect(wrongSize.stderr).toContain("403");

    const unsigned = await fetch(`http://127.0.0.1:${String(server.port)}/intake/${issued.file_ref}`, {
      method: "PUT",
      body: PDF,
      headers: { "content-type": "application/pdf" },
    });
    expect(unsigned.status).toBe(403);
    expect(await direct.inspect(`intake/${issued.file_ref}`, 8)).toBeUndefined();
    await expect(resolve(issued.file_ref, PDF)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses and removes an object the store holds with a Content-Encoding, which the signature does not cover", async () => {
    const issued = await issue(PDF);
    const key = `intake/${issued.file_ref}`;
    const first = await fetch(issued.upload.url, { method: "PUT", redirect: "manual" });
    expect(first.status).toBe(307);
    // The presigned PUT sent straight to the store, past the edge that forwards only the signed headers.
    const link = new URL(first.headers.get("location") ?? "");
    const stored = await fetch(`${live.endpoint}/${live.bucket}${link.pathname}${link.search}`, {
      method: "PUT",
      headers: { ...issued.upload.headers, "content-encoding": "gzip" },
      body: PDF,
    });
    expect(stored.status).toBe(200);
    expect(await direct.inspect(key, 8)).toEqual({ size_bytes: PDF.length, head: new Uint8Array(0), content_encoding: "gzip" });
    await expect(resolve(issued.file_ref, PDF)).rejects.toMatchObject({ status: 415, code: "unsupported_media_type" });
    expect(await direct.inspect(key, 8)).toBeUndefined();
  });

  it("never writes the presigned URL to a log", () => {
    expect(logs.some((line) => line.includes("file_intake_redirected"))).toBe(true);
    expect(logs.join("\n")).not.toContain("X-Amz-Signature");
  });
});

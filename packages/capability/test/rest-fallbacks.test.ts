/**
 * The framework fallbacks `API-08` requires as envelopes: a known path with
 * the wrong method (`405`), a body over the limit (`413`), and a body not
 * declared JSON (`415`).
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import type { RestDeps } from "../src/surfaces/rest.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

function app(extra: Partial<RestDeps> = {}) {
  const registry = new Registry();
  registry.define(descriptor());
  registry.define(
    descriptor({
      name: "list_firms",
      audit_action: "crm.list_firms",
      required_scope: "crm:read",
      side_effects: ["read"],
      rest: { method: "GET", path: "/v1/firms" },
    }),
  );
  const { ports, rec } = testPorts();
  const hono = new Hono();
  mountRest(hono, {
    logger: silentLogger,
    registry,
    invoke: createInvoker(ports),
    authenticate: async () => testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_minted",
    newRequestId: () => "req_01",
    build: { stamp: "test_build" },
    ...extra,
  });
  return { hono, rec };
}

async function expectEnvelope(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(res.headers.get("x-correlation-id")).toBe("cor_minted");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await res.json()).toMatchObject({ status, code, correlation_id: "cor_minted" });
}

describe("rest: 405 for a known path with the wrong method (API-08)", () => {
  it("answers an envelope with Allow naming the registered methods", async () => {
    const { hono, rec } = app();
    const res = await hono.request("/v1/firms", { method: "DELETE" });
    expect(res.headers.get("allow")).toBe("POST, GET, HEAD");
    await expectEnvelope(res, 405, "method_not_allowed");
    expect(rec.rows).toEqual([]);
  });

  it("leaves an unknown path a 404", async () => {
    const { hono } = app();
    await expectEnvelope(await hono.request("/v1/nothing", { method: "DELETE" }), 404, "not_found");
  });

  it("does not shadow the routes it falls back for", async () => {
    const { hono } = app();
    const res = await hono.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Northwind" }),
    });
    expect(res.status).toBe(201);
  });
});

describe("rest: 413 for a body over maxBodyBytes (API-08)", () => {
  const big = JSON.stringify({ name: "x".repeat(200) });

  it("refuses a declared length over the limit", async () => {
    const { hono, rec } = app({ maxBodyBytes: 64 });
    const res = await hono.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(big.length) },
      body: big,
    });
    await expectEnvelope(res, 413, "payload_too_large");
    expect(rec.rows).toEqual([]);
  });

  it("refuses an undeclared length once the stream passes the limit", async () => {
    const { hono } = app({ maxBodyBytes: 64 });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const res = await hono.request(
      new Request("http://localhost/v1/firms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
    );
    await expectEnvelope(res, 413, "payload_too_large");
  });

  it("refuses a limit that is not a positive integer at mount", () => {
    expect(() => app({ maxBodyBytes: 0 })).toThrow(/maxBodyBytes/);
  });
});

describe("rest: 415 for a body not declared JSON (API-08)", () => {
  it("refuses a non-JSON content type", async () => {
    const { hono, rec } = app();
    const res = await hono.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=Northwind",
    });
    await expectEnvelope(res, 415, "unsupported_media_type");
    expect(rec.rows).toEqual([]);
  });

  it("refuses a body with no content type", async () => {
    const { hono } = app();
    const res = await hono.request(
      new Request("http://localhost/v1/firms", {
        method: "POST",
        body: new TextEncoder().encode(JSON.stringify({ name: "Northwind" })),
      }),
    );
    await expectEnvelope(res, 415, "unsupported_media_type");
  });

  it("accepts a +json type with parameters", async () => {
    const { hono } = app();
    const res = await hono.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/merge-patch+json; charset=utf-8" },
      body: JSON.stringify({ name: "Northwind" }),
    });
    expect(res.status).toBe(201);
  });

  it("ignores the content type of an empty body", async () => {
    const { hono, rec } = app();
    const res = await hono.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "text/plain" },
    });
    // No fields reach step 4, which refuses the missing name itself.
    expect(res.status).toBe(422);
    expect(rec.rows.at(-1)).toMatchObject({ error_code: "invalid_input" });
  });
});

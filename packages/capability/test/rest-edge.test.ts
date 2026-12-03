/**
 * What the REST surface takes from the request edge: the client address, the
 * inbound correlation id, and the `Location` it hands back (`API-07`, `API-09`).
 *
 * Secret-shaped fixtures are assembled at run time so the secret scan never
 * sees a literal one in this file.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUDIT_REQUEST_IP_MAX,
  AUDIT_REQUEST_USER_AGENT_MAX,
  AUDIT_SECRET_SHAPES,
  Registry,
  boundAuditRequestMeta,
  createInvoker,
  fitAuditText,
  runJob,
  secretShapeIn,
} from "../src/index.js";
import type { RestDeps } from "../src/surfaces/rest.js";
import { clientIp, mountRest } from "../src/surfaces/rest.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

function app(caps: Array<Parameters<typeof descriptor>[0]>, extra: Partial<RestDeps> = {}) {
  const registry = new Registry();
  for (const c of caps) registry.define(descriptor(c));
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
  return { hono, rec, registry };
}

const b64url = (value: string): string => Buffer.from(value).toString("base64url");
const fakeJwt = (): string =>
  [b64url('{"alg":"EdDSA","typ":"JWT"}'), b64url('{"sub":"usr_01"}'), "c2lnbmF0dXJl"].join(".");
const SECRET_SHAPED: Record<keyof typeof AUDIT_SECRET_SHAPES, () => string> = {
  jwt: fakeJwt,
  authorization_credential: () => ["Bea", "rer ", "abcdefghij0123456789", "-not-real"].join(""),
  pem_private_key: () => ["-----BEGIN ", "RSA PRIVATE", " KEY-----"].join(""),
  url_password: () => ["postgres", "://app_user", ":not-real", "@db.internal/crm"].join(""),
};

const post = (hono: Hono, path: string, headers: Record<string, string> = {}, body = { name: "N" }) =>
  hono.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("rest: the audit row's ip", () => {
  it("ignores X-Forwarded-For unless a proxy hop count is configured", async () => {
    const { hono, rec } = app([{}], { clientAddress: () => "10.0.0.9" });
    await post(hono, "/v1/firms", { "x-forwarded-for": "6.6.6.6" });
    expect(rec.rows.at(-1)?.request.ip).toBe("10.0.0.9");
  });

  it("takes the entry the trusted proxies appended, never the caller's own", async () => {
    const { hono, rec } = app([{}], { clientAddress: () => "10.0.0.9", trustedProxyHops: 1 });
    await post(hono, "/v1/firms", { "x-forwarded-for": "6.6.6.6, 203.0.113.7" });
    expect(rec.rows.at(-1)?.request.ip).toBe("203.0.113.7");
  });

  it("falls back to the peer when fewer entries arrived than proxies are trusted", () => {
    expect(clientIp("203.0.113.7", "10.0.0.9", 2)).toBe("10.0.0.9");
    expect(clientIp(undefined, "10.0.0.9", 1)).toBe("10.0.0.9");
    expect(clientIp("a, b, c", undefined, 2)).toBe("b");
  });

  it("records no ip when the runtime gives no peer address", async () => {
    const { hono, rec } = app([{}]);
    await post(hono, "/v1/firms", { "x-forwarded-for": "6.6.6.6" });
    expect(rec.rows.at(-1)?.request).not.toHaveProperty("ip");
  });
});

describe("rest: request metadata fits AUD-06's bounds (AUD-10)", () => {
  it("cuts a long user agent at its bound and keeps a short one whole", async () => {
    const { hono, rec } = app([{}]);
    await post(hono, "/v1/firms", { "user-agent": "a".repeat(AUDIT_REQUEST_USER_AGENT_MAX + 50) });
    expect(rec.rows.at(-1)?.request.user_agent).toBe("a".repeat(AUDIT_REQUEST_USER_AGENT_MAX));
    await post(hono, "/v1/firms", { "user-agent": "acme-crm-web/2.1" });
    expect(rec.rows.at(-1)?.request.user_agent).toBe("acme-crm-web/2.1");
  });

  it("leaves out an address longer than any IP literal rather than record a fragment", async () => {
    const { hono, rec } = app([{}], { clientAddress: () => "10.0.0.9", trustedProxyHops: 1 });
    await post(hono, "/v1/firms", { "x-forwarded-for": "x".repeat(AUDIT_REQUEST_IP_MAX + 1) });
    expect(rec.rows.at(-1)?.request).not.toHaveProperty("ip");
    const longest = "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255";
    expect(longest).toHaveLength(AUDIT_REQUEST_IP_MAX);
    await post(hono, "/v1/firms", { "x-forwarded-for": longest });
    expect(rec.rows.at(-1)?.request.ip).toBe(longest);
  });
});

describe("rest: a secret-shaped user agent is recorded as its shape (AUD-09)", () => {
  it.each(Object.keys(SECRET_SHAPED) as Array<keyof typeof SECRET_SHAPED>)(
    "stages redacted:%s, with no secret-shaped string on the row",
    async (shape) => {
      const { hono, rec } = app([{}]);
      await post(hono, "/v1/firms", { "user-agent": `acme-crm-web/2.1 ${SECRET_SHAPED[shape]()}` });
      const row = rec.rows.at(-1);
      expect(row?.request.user_agent).toBe(`redacted:${shape}`);
      expect(secretShapeIn(JSON.stringify(row))).toBeUndefined();
    },
  );

  it("judges the whole header, so a secret past the length bound is not cut into view", async () => {
    const { hono, rec } = app([{}]);
    const agent = `${"a".repeat(AUDIT_REQUEST_USER_AGENT_MAX - 10)} ${fakeJwt()}`;
    await post(hono, "/v1/firms", { "user-agent": agent });
    expect(rec.rows.at(-1)?.request.user_agent).toBe("redacted:jwt");
  });
});

describe("fitAuditText", () => {
  it("returns an ordinary value as it came", () => {
    for (const value of ["acme-crm-web/2.1", "frm_7", "Mozilla/5.0 (X11; Linux x86_64) Basic auth docs", ""]) {
      expect(fitAuditText(value)).toBe(value);
    }
  });

  it("leaves its own output alone", () => {
    for (const shape of Object.keys(AUDIT_SECRET_SHAPES)) {
      expect(fitAuditText(`redacted:${shape}`)).toBe(`redacted:${shape}`);
    }
  });

  it("replaces the code points the log's jsonb refuses, and keeps a whole astral one", () => {
    expect(fitAuditText("frm_\ud800x\u0000y\udfff")).toBe("frm_\uFFFDx\uFFFDy\uFFFD");
    expect(fitAuditText("frm_\u{1F600}")).toBe("frm_\u{1F600}");
  });

  it("judges a secret shape on the text as it came", () => {
    expect(fitAuditText(`\u0000${fakeJwt()}`)).toBe("redacted:jwt");
  });
});

describe("boundAuditRequestMeta", () => {
  it("never leaves half a surrogate pair at the cut", () => {
    const agent = `${"a".repeat(AUDIT_REQUEST_USER_AGENT_MAX - 1)}\u{1F600}`;
    const bounded = boundAuditRequestMeta({ user_agent: agent });
    expect(bounded.user_agent).toBe("a".repeat(AUDIT_REQUEST_USER_AGENT_MAX - 1));
  });

  it("leaves out an address that is not an IP literal's characters", () => {
    expect(boundAuditRequestMeta({ ip: "http://u:p@h" })).toEqual({});
    expect(boundAuditRequestMeta({ ip: "10.0.0.9\u0000" })).toEqual({});
    expect(boundAuditRequestMeta({ ip: "2001:db8::ffff:10.0.0.9" })).toEqual({ ip: "2001:db8::ffff:10.0.0.9" });
  });

  it("returns the other fields untouched", () => {
    expect(boundAuditRequestMeta({ correlation_id: "cor_1", ip: "10.0.0.9" })).toEqual({
      correlation_id: "cor_1",
      ip: "10.0.0.9",
    });
  });
});

describe("rest: the inbound correlation id (API-09)", () => {
  it("replaces one carrying characters outside the platform's alphabet", async () => {
    const { hono } = app([{}]);
    for (const inbound of ["cor_a b", "cor_<script>", "cor_", "cor_aé"]) {
      const res = await post(hono, "/v1/firms", { "x-correlation-id": inbound });
      expect(res.headers.get("x-correlation-id"), inbound).toBe("cor_minted");
    }
    const kept = await post(hono, "/v1/firms", { "x-correlation-id": "cor_01J-x_y" });
    expect(kept.headers.get("x-correlation-id")).toBe("cor_01J-x_y");
  });

  it("is held to the same rule on the job surface", async () => {
    const { registry } = app([{}]);
    const { ports, rec } = testPorts();
    const deps = { registry, invoke: createInvoker(ports), newCorrelationId: () => "cor_job", newRequestId: () => "req_1", logger: silentLogger };
    const run = (correlation_id: string) =>
      runJob({ capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id }, deps);
    await run("cor_from_request");
    await run("not ours");
    expect(rec.rows.map((r) => r.request.correlation_id)).toEqual(["cor_from_request", "cor_job"]);
  });
});

describe("rest: Location on a 201 (API-07)", () => {
  const createContact = {
    name: "create_contact",
    audit_action: "crm.create_contact",
    resource_type: "crm.contact" as const,
    resource_id: ({ output }: { output: unknown }) => (output as { contact: { id: string } }).contact.id,
    rest: { method: "POST" as const, path: "/v1/firms/{firm_id}/contacts" },
    input: z.strictObject({ firm_id: z.string().max(200), name: z.string().max(200) }),
    output: z.object({ contact: z.object({ id: z.string() }) }),
    handler: async () => ({ contact: { id: "con 1/2" } }),
  };

  it("appends the encoded id to a parameterless collection path", async () => {
    const { hono } = app([
      { ...createContact, rest: { method: "POST", path: "/v1/contacts" }, input: z.strictObject({ name: z.string().max(200) }) },
    ]);
    const res = await post(hono, "/v1/contacts");
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe("/v1/contacts/con%201%2F2");
  });

  it("omits Location under a parameterized path with no item read route", async () => {
    // `/v1/invoices/{id}/approval` plus an id would name nothing.
    const { hono } = app([createContact]);
    const res = await post(hono, "/v1/firms/frm_7/contacts");
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBeNull();
  });

  it("points at the item read route where the registry has one", async () => {
    const { hono } = app([
      createContact,
      {
        name: "get_contact",
        audit_action: "crm.get_contact",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.contact",
        resource_id_path: "contact_id",
        rest: { method: "GET", path: "/v1/contacts/{contact_id}" },
        input: z.strictObject({ contact_id: z.string().max(200) }),
      },
    ]);
    const res = await post(hono, "/v1/firms/frm_7/contacts");
    expect(res.headers.get("location")).toBe("/v1/contacts/con%201%2F2");
  });
});

describe("rest: routes keyed on the erased path template (CAP-13, API-08)", () => {
  const readFirm = {
    name: "read_firm",
    audit_action: "crm.read_firm",
    required_scope: "crm:read",
    side_effects: ["read"] as const,
    resource_id_path: "id",
    rest: { method: "GET" as const, path: "/v1/firms/{id}" },
    input: z.strictObject({ id: z.string().max(200) }),
  };

  it("answers 405 with one Allow for methods bound under different parameter names", async () => {
    const { hono } = app([
      readFirm,
      {
        name: "archive_firm",
        audit_action: "crm.archive_firm",
        side_effects: ["destructive"],
        resource_id_path: "firmId",
        rest: { method: "DELETE", path: "/v1/firms/{firmId}" },
        input: z.strictObject({ firmId: z.string().max(200) }),
      },
    ]);
    const res = await hono.request("/v1/firms/frm_7", { method: "PUT" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")?.split(", ").sort()).toEqual(["DELETE", "GET", "HEAD"]);
  });

  it("refuses one route bound twice under different parameter names, at define, whatever surfaces offer it", () => {
    const registry = new Registry();
    registry.define(descriptor(readFirm));
    expect(() =>
      registry.define(
        descriptor({ ...readFirm, name: "show_firm", audit_action: "crm.show_firm", surfaces: ["ui"], rest: { method: "GET", path: "/v1/firms/{firmId}" }, resource_id_path: "firmId", input: z.strictObject({ firmId: z.string().max(200) }) }),
      ),
    ).toThrow(/show_firm: .*read_firm.*CAP-13/);
  });
});

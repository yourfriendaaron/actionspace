/**
 * `AUD-09` at the kernel's write boundary: `validateEnvelope` caps the
 * free-form fields and refuses secret-shaped strings anywhere in the envelope.
 * The fake credentials are concatenated so the secret scan reads none.
 */

import { describe, expect, it } from "vitest";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import {
  AUDIT_EXTERNAL_MAX,
  AUDIT_EXTRA_MAX,
  AUDIT_SECRET_SHAPES,
  AUDIT_STATE_MAX,
  validateEnvelope,
} from "../src/db/audit/write.js";

function envelope(overrides: Partial<AuditEnvelope> = {}): AuditEnvelope {
  return {
    id: "aud_01HXMPLETESTTESTTESTTEST",
    ts: "2026-09-15T10:00:00Z",
    app: "desk",
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    action: "mail.read_mailbox",
    result: "success",
    surface: "rest",
    principal: { sub: "usr_01HXMPLETESTTESTTESTTEST1", type: "user", jti: "tok_01HXMPLETESTTESTTESTTEST2" },
    acting_for: { sub: "usr_01HXMPLETESTTESTTESTTEST1", type: "user" },
    resource: { type: "desk.mailbox" },
    request: { id: "req_01HXMPLETESTTESTTESTTEST3", correlation_id: "cor_01HXMPLETESTTESTTESTTEST4" },
    ...overrides,
  };
}

/** An envelope carrying free-form content the package's types do not describe. */
function loose(overrides: Record<string, unknown>): AuditEnvelope {
  return envelope(overrides as Partial<AuditEnvelope>);
}

/** `make(pad)` padded so its JSON form is exactly `size` code units. */
function sized(make: (pad: string) => unknown, size: number): unknown {
  const value = make("x".repeat(size - JSON.stringify(make("")).length));
  expect(JSON.stringify(value)).toHaveLength(size);
  return value;
}

const FIELDS = [
  { field: "external", cap: AUDIT_EXTERNAL_MAX, make: (pad: string) => ({ provider: "graph", idempotency_key: pad }) },
  { field: "before", cap: AUDIT_STATE_MAX, make: (pad: string) => ({ fields: { subject: pad } }) },
  { field: "after", cap: AUDIT_STATE_MAX, make: (pad: string) => ({ fields: { subject: pad } }) },
  { field: "extra", cap: AUDIT_EXTRA_MAX, make: (pad: string) => ({ "desk.note": pad }) },
] as const;

const JWT = "ey" + "JhbGciOiJIUzI1NiJ9" + "." + "ey" + "JzdWIiOiJ1c3JfMSJ9" + "." + "c2lnbmF0dXJlLWJ5dGVz";
const BEARER = "Bea" + "rer " + "mF_9.B5f-4.1JqM" + "abcdefghij";
const BASIC = "Ba" + "sic " + "dXNlcjpwYXNzdzByZC1sb25nZXI=";
const PEM = "-----BEGIN RSA " + "PRIVATE KEY-----";
const URL_PASSWORD = "postgres://kernel:" + "hunter2hunter2" + "@db.internal:5432/kernel";

const SECRETS = [
  { shape: "jwt", value: JWT, field: "reason", at: { reason: `pasted ${JWT} here` } },
  {
    shape: "authorization_credential",
    value: BEARER,
    field: "request.user_agent",
    at: { request: { id: "req_1", correlation_id: "cor_1", user_agent: `curl/8.5 ${BEARER}` } },
  },
  {
    shape: "url_password",
    value: URL_PASSWORD,
    field: "resource.id",
    at: { resource: { type: "desk.mailbox", id: URL_PASSWORD } },
  },
  {
    shape: "pem_private_key",
    value: PEM,
    field: "extra",
    at: { extra: { "desk.detail": { attempts: [1, { note: `${PEM}\nMIIE` }] } } },
  },
  { shape: "jwt", value: JWT, field: "extra", at: { extra: { [JWT]: 1 } } },
  {
    shape: "authorization_credential",
    value: BASIC,
    field: "before",
    at: { before: { fields: { authorization: BASIC } } },
  },
  {
    shape: "url_password",
    value: URL_PASSWORD,
    field: "external",
    at: { external: { provider: "graph", idempotency_key: URL_PASSWORD } },
  },
] as const;

function refusal(e: AuditEnvelope): string {
  try {
    validateEnvelope(e);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("validateEnvelope accepted the envelope");
}

describe("validateEnvelope caps the free-form fields (AUD-09)", () => {
  for (const { field, cap, make } of FIELDS) {
    it(`refuses ${field} one code unit over its cap, naming the field and not the value`, () => {
      const value = sized(make, cap + 1);
      const message = refusal(loose({ [field]: value }));
      expect(message).toMatch(/AUD-09/);
      expect(message).toContain(field);
      expect(message).toContain(String(cap));
      expect(message).not.toContain("xxxx");
    });

    it(`accepts ${field} exactly at its cap`, () => {
      expect(() => validateEnvelope(loose({ [field]: sized(make, cap) }))).not.toThrow();
    });
  }

  it("refuses a state JSON cannot serialise, as AUD-09 and not a TypeError", () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    for (const before of [{ fields: { count: 1n } }, cycle, () => "state"]) {
      const message = refusal(loose({ before }));
      expect(message).toMatch(/AUD-09/);
      expect(message).toContain("before");
    }
  });
});

describe("validateEnvelope refuses secret-shaped strings (AUD-09)", () => {
  it("covers every named shape", () => {
    expect(new Set(SECRETS.map((s) => s.shape))).toEqual(new Set(Object.keys(AUDIT_SECRET_SHAPES)));
  });

  for (const { shape, value, field, at } of SECRETS) {
    const where = Object.keys(at).includes(value) ? `a key of ${field}` : field;
    it(`refuses a ${shape} in ${where}, naming the field and shape and not the value`, () => {
      const message = refusal(loose(at));
      expect(message).toMatch(/AUD-09/);
      expect(message).toContain(field);
      expect(message).toContain(shape);
      expect(message).not.toContain(value);
    });
  }

  it("refuses a secret a toJSON would serialise into the row", () => {
    const message = refusal(loose({ extra: { "desk.note": { toJSON: () => JWT } } }));
    expect(message).toMatch(/AUD-09/);
    expect(message).not.toContain(JWT);
  });

  it("carries no global flag, so a shape answers the same on every call", () => {
    for (const pattern of Object.values(AUDIT_SECRET_SHAPES)) expect(pattern.global).toBe(false);
    expect(() => validateEnvelope(envelope({ reason: JWT }))).toThrow(/AUD-09/);
    expect(() => validateEnvelope(envelope({ reason: JWT }))).toThrow(/AUD-09/);
  });
});

describe("validateEnvelope accepts what a true row carries (AUD-09, AUD-10)", () => {
  const hexA = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const hexB = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752";

  it("a state digest on both sides", () => {
    const digest = { fields: { to_recipients: hexA, cc_recipients: hexB }, version: "2026-09-15T10:00:00.123Z" };
    expect(() => validateEnvelope(loose({ before: digest, after: digest }))).not.toThrow();
  });

  it("an external reference with a ULID-style key", () => {
    const ulid = "01J9Z3K8Q2" + "W4E6R8T0Y2U4I6O8";
    const external = { provider: "graph", idempotency_key: `idem_${ulid}` };
    expect(() =>
      validateEnvelope(loose({ result: "indeterminate", error_code: "upstream_timeout", external })),
    ).not.toThrow();
  });

  it("the retention job's prune row", () => {
    expect(() =>
      validateEnvelope(
        envelope({
          app: "kernel",
          action: "kernel.prune_audit_period",
          surface: "job",
          principal: { sub: "operator:audit-ops", type: "service", jti: null },
          acting_for: { sub: "operator:audit-ops", type: "service" },
          resource: { type: "kernel.audit_period", id: "2025-09" },
          reason: "retention: dropped expired audit period 2025-09 after export",
          extra: {
            "kernel.period": "2025-09",
            "kernel.anchor_head_seq": 48213,
            "kernel.anchor_head_hash": hexA,
            "kernel.rows": 48213,
          },
        }),
      ),
    ).not.toThrow();
  });

  it("a browser user agent", () => {
    const user_agent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
    expect(() =>
      validateEnvelope(envelope({ request: { id: "req_1", correlation_id: "cor_1", user_agent } })),
    ).not.toThrow();
  });

  it("prose that names credentials without carrying one", () => {
    for (const reason of [
      "rotated the client secret; bearer of the old token was notified",
      "password reset requested; basic authentication is disabled for this tenant",
      "bearer misconfiguration: token endpoint at https://login.example.com/oauth2/v2.0/token",
      "see https://example.com:8443/tickets/4821 and mail ops@example.com",
      "basic docs/adr/0012-secret-storage.md",
    ]) {
      expect(() => validateEnvelope(envelope({ reason }))).not.toThrow();
    }
  });
});

describe("validateEnvelope takes a cloud agent's rows (AUD-06f)", () => {
  it("accepts the agent as principal, acting for the requester, with the mode and envelope in extra", () => {
    const row = envelope({
      principal: { sub: "agt_01HXMPLETESTTESTTESTTEST5", type: "agent", jti: "tok_01HXMPLETESTTESTTESTTEST2" },
      extra: { authority_mode: "on_request", envelope_id: "env_01HXMPLETESTTESTTESTTEST6" },
    });
    expect(() => validateEnvelope(row)).not.toThrow();
    expect(refusal(loose({ principal: { ...row.principal, type: "robot" } }))).toMatch(/principal\.type/);
  });
});

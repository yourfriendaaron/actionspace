/**
 * Makes the wire shapes normative: reads the worked JSON examples out of the
 * contracts and holds them to the schemas, so document and code cannot drift
 * apart quietly in either direction.
 */
import { baselineEnvelope } from "../src/audit-caps.js";
import { AUDIT_CAPS } from "../src/schemas/index.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AuditRowSchema,
  AuditEnvelopeSchema,
  AuthzContextSchema,
  AutomaticGrantSchema,
  ERROR_STATUS,
  KERNEL_ALGORITHMS,
  KernelJwtClaimsSchema,
  LIFETIME_CEILING_SECONDS,
  ProblemDetailsSchema,
  lifetimeWithinCeiling,
} from "../src/index.js";
// By relative path, so the schemas are held to capability's source and not to a
// built `dist/`; test code is never published (`files: ["dist"]`).
import { STATUS_BY_CODE } from "../../capability/src/index.js";
import type { AuthzFields } from "../../capability/src/index.js";
import { JWT_LIFETIME_CEILINGS, KERNEL_ALGORITHMS as RUNTIME_KERNEL_ALGORITHMS } from "../../capability/src/jwt.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Every ```json fence in a contract or guide (path under `contracts/`), parsed, in document order. */
function jsonExamples(contract: string): unknown[] {
  const text = readFileSync(join(REPO, "contracts", contract), "utf8");
  const fences = [...text.matchAll(/```json\n([\s\S]*?)```/g)];
  return fences.map((m) => JSON.parse(m[1] ?? "") as unknown);
}

describe("contracts/errors.md", () => {
  it("its worked envelope satisfies the schema", () => {
    const [example] = jsonExamples("errors.md");
    expect(() => ProblemDetailsSchema.parse(example)).not.toThrow();
  });

  it("the example carries every validation issue, not the first (ERR-04)", () => {
    const [example] = jsonExamples("errors.md");
    const parsed = ProblemDetailsSchema.parse(example);
    expect(parsed.errors?.length ?? 0).toBeGreaterThan(1);
  });

  it("accepts a retry hint in whole seconds on a failure a retry can cure (ERR-01, API-17)", () => {
    const envelope = {
      type: "https://acme.com/errors/rate_limited",
      title: "Too many requests",
      status: 429,
      detail: "Over the limit.",
      code: "rate_limited",
      correlation_id: "cor_1",
      retry_after_seconds: 42,
    };
    expect(ProblemDetailsSchema.safeParse(envelope).success).toBe(true);
    for (const retry_after_seconds of [-1, 1.5, "42"]) {
      expect(ProblemDetailsSchema.safeParse({ ...envelope, retry_after_seconds }).success).toBe(false);
    }
  });

  it("accepts the extensions member, snake_case names to strings (ERR-13)", () => {
    const envelope = {
      type: "https://acme.com/errors/desk.send_pending",
      title: "Request failed",
      status: 409,
      detail: "x",
      code: "desk.send_pending",
      correlation_id: "cor_1",
      extensions: { pending_send_id: "pss_1" },
    };
    expect(ProblemDetailsSchema.safeParse(envelope).success).toBe(true);
    for (const extensions of [{ pendingSendId: "pss_1" }, { pending_send_id: 1 }, { nested: { a: "b" } }]) {
      expect(ProblemDetailsSchema.safeParse({ ...envelope, extensions }).success).toBe(false);
    }
  });

  it("still refuses an unknown top-level member", () => {
    expect(
      ProblemDetailsSchema.safeParse({
        type: "https://acme.com/errors/desk.send_pending",
        title: "Request failed",
        status: 409,
        detail: "x",
        code: "desk.send_pending",
        correlation_id: "cor_1",
        pending_send_id: "pss_1",
      }).success,
    ).toBe(false);
  });

  it("refuses an app-specific code that is not <app>.<code>", () => {
    expect(
      ProblemDetailsSchema.safeParse({
        type: "https://acme.com/errors/PeriodClosed",
        title: "x",
        status: 409,
        detail: "x",
        code: "PeriodClosed",
        correlation_id: "cor_1",
      }).success,
    ).toBe(false);
  });
});

describe("contracts/authz.md", () => {
  it("its worked context satisfies the schema", () => {
    const [example] = jsonExamples("authz.md");
    expect(() => AuthzContextSchema.parse(example)).not.toThrow();
  });

  it("refuses a context that cannot say whether its claims are fresh", () => {
    const [example] = jsonExamples("authz.md");
    const { claims: _dropped, ...silent } = example as Record<string, unknown>;
    expect(AuthzContextSchema.safeParse(silent).success).toBe(false);
  });

  it("refuses a claims state outside the two the contract declares", () => {
    const [example] = jsonExamples("authz.md");
    expect(AuthzContextSchema.safeParse({ ...(example as object), claims: "unknown" }).success)
      .toBe(false);
  });

  /** Every field of the runtime's context, optional ones included: a field added to the type fails the typecheck here until it is set. */
  type Whole<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]-?: Whole<NonNullable<T[K]>> } : T;
  const WHOLE: Whole<AuthzFields> = {
    principal: { sub: "usr_1", type: "user", email: "alice@acme.example" },
    acting_for: { sub: "usr_1", type: "user", email: "alice@acme.example" },
    roles: ["crm.user"],
    scopes: ["crm:read"],
    claims: "fresh",
    envelope_id: "env_01HZZZZZZZZZZZZZZZZZZZZZZZ",
    token: { jti: "tok_1", iss: "https://os.acme.example", aud: "https://crm.acme.example", exp: 1_746_632_400, iat: 1_746_632_100 },
  };

  it("accepts a context carrying every field the runtime's AuthzContext has, and returns it whole", () => {
    expect(AuthzContextSchema.parse(WHOLE)).toEqual(WHOLE);
  });

  it("refuses a field the runtime's context does not have, at every level", () => {
    for (const more of [{ tenant: "x" }, { token: { ...WHOLE.token, raw: "x" } }, { principal: { ...WHOLE.principal, name: "x" } }, { acting_for: { ...WHOLE.acting_for, name: "x" } }]) {
      expect(AuthzContextSchema.safeParse({ ...WHOLE, ...more }).success, JSON.stringify(more)).toBe(false);
    }
  });
});

describe("contracts/authz.md automatic grants (AUTHZ-14)", () => {
  const declaration = () => jsonExamples("authz.md")[1] as Record<string, unknown>;
  const refused = (change: Record<string, unknown>) =>
    AutomaticGrantSchema.safeParse({ ...declaration(), ...change }).success;

  it("its worked declaration satisfies the schema", () => {
    expect(() => AutomaticGrantSchema.parse(declaration())).not.toThrow();
  });

  it("refuses a declaration with no reason", () => {
    const { reason: _dropped, ...silent } = declaration();
    expect(AutomaticGrantSchema.safeParse(silent).success).toBe(false);
    expect(refused({ reason: "  " })).toBe(false);
  });

  it("refuses a declaration that names no deciding record", () => {
    const { decided_in: _dropped, ...undecided } = declaration();
    expect(AutomaticGrantSchema.safeParse(undecided).success).toBe(false);
    expect(refused({ decided_in: "" })).toBe(false);
    expect(refused({ decided_in: "  " })).toBe(false);
  });

  it("refuses an administering role, a kernel role, or another app's role", () => {
    expect(refused({ role: "crm.admin" })).toBe(false);
    expect(refused({ app: "kernel", role: "kernel.user" })).toBe(false);
    expect(refused({ role: "billing.user" })).toBe(false);
  });

  it("refuses a wildcard, an address, an uppercase or an empty domain list", () => {
    expect(refused({ email_domains: ["*.acme.com"] })).toBe(false);
    expect(refused({ email_domains: ["@acme.com"] })).toBe(false);
    expect(refused({ email_domains: ["Acme.com"] })).toBe(false);
    expect(refused({ email_domains: [] })).toBe(false);
    expect(refused({ email_domains: ["acme.com", "acme.com"] })).toBe(false);
  });

  it("refuses a trigger other than the first sign-in, and an unknown field", () => {
    expect(refused({ on: "every_sign_in" })).toBe(false);
    expect(refused({ scopes: ["crm:read"] })).toBe(false);
  });
});

describe("contracts/audit.md (worked rows in contracts/guides/audit.md)", () => {
  it("its worked row satisfies the stored-row schema", () => {
    const [example] = jsonExamples("guides/audit.md");
    expect(() => AuditRowSchema.parse(example)).not.toThrow();
  });

  it("the caller's schema REFUSES that same row, because it carries seq and hash", () => {
    // Rule 13: kernel-assigned at insert; an app able to set either can fork the tamper-evidence chain.
    const [example] = jsonExamples("guides/audit.md");
    expect(AuditEnvelopeSchema.safeParse(example).success).toBe(false);
  });

  it("caps the free-form envelope fields (AUD-09)", () => {
    const base = baselineEnvelope();
    expect(AuditEnvelopeSchema.safeParse(base).success).toBe(true);
    const long = "x".repeat(AUDIT_CAPS.extra + 1);
    expect(AuditEnvelopeSchema.safeParse({ ...base, reason: long }).success).toBe(false);
    expect(AuditEnvelopeSchema.safeParse({ ...base, extra: { "billing.k": long } }).success).toBe(false);
  });

  it("refuses a denied row with no denied_reason (AUD-08)", () => {
    const [example] = jsonExamples("guides/audit.md");
    const denied = { ...(example as Record<string, unknown>), result: "denied", denied_reason: null };
    expect(AuditRowSchema.safeParse(denied).success).toBe(false);
  });

  it("refuses an error row with no error_code (AUD-08)", () => {
    const [example] = jsonExamples("guides/audit.md");
    const errored = { ...(example as Record<string, unknown>), result: "error", error_code: null };
    expect(AuditRowSchema.safeParse(errored).success).toBe(false);
  });

  it("refuses a row whose principal carries no token id (AUD-06a)", () => {
    const [example] = jsonExamples("guides/audit.md");
    const row = example as { principal: Record<string, unknown> };
    const noJti = { ...(example as object), principal: { ...row.principal, jti: "" } };
    expect(AuditRowSchema.safeParse(noJti).success).toBe(false);
  });

  it("admits a null principal.jti, the absence AUD-06d represents", () => {
    // 6a: the token id is real, never synthesized; 6d: a pre-authentication row
    // carries `null`. The kernel's write validator, not the shape, decides which rows.
    const [example] = jsonExamples("guides/audit.md");
    const row = example as { principal: Record<string, unknown> };
    const noToken = { ...(example as object), principal: { ...row.principal, jti: null } };
    expect(AuditRowSchema.safeParse(noToken).success).toBe(true);
  });

  it("refuses a row with no surface (AUD-06b)", () => {
    const [example] = jsonExamples("guides/audit.md");
    const { surface: _dropped, ...rest } = example as Record<string, unknown>;
    expect(AuditRowSchema.safeParse(rest).success).toBe(false);
  });

  it("refuses a surface no adapter projects (AUD-06b)", () => {
    const [example] = jsonExamples("guides/audit.md");
    const wrong = { ...(example as object), surface: "web" };
    expect(AuditRowSchema.safeParse(wrong).success).toBe(false);
  });

  it("refuses a release name where the build stamp goes (AUD-06c)", () => {
    // A bare `z.string().min(1)` would pass "3.4.1".
    const [example] = jsonExamples("guides/audit.md");
    const semver = { ...(example as object), build_stamp: "3.4.1" };
    expect(AuditRowSchema.safeParse(semver).success).toBe(false);
  });

  it("refuses record content where AUD-16 wants a digest", () => {
    const [example] = jsonExamples("guides/audit.md");
    const content = {
      ...(example as object),
      after: { fields: { name: "Northwind Capital" } },
    };
    expect(AuditRowSchema.safeParse(content).success).toBe(false);
  });

  it("its worked indeterminate row satisfies the schema (AUD-17)", () => {
    const [, indeterminate] = jsonExamples("guides/audit.md");
    expect(() => AuditRowSchema.parse(indeterminate)).not.toThrow();
  });

  it("refuses an indeterminate row that does not say whom to ask (AUD-08)", () => {
    const [, indeterminate] = jsonExamples("guides/audit.md");
    const { external: _dropped, ...rest } = indeterminate as Record<string, unknown>;
    expect(AuditRowSchema.safeParse(rest).success).toBe(false);
  });

  it("refuses an indeterminate row with no error_code (AUD-08)", () => {
    const [, indeterminate] = jsonExamples("guides/audit.md");
    const noCode = { ...(indeterminate as object), error_code: null };
    expect(AuditRowSchema.safeParse(noCode).success).toBe(false);
  });
});

describe("contracts/jwt-claims.md", () => {
  it("every worked token satisfies the claim schema", () => {
    for (const example of jsonExamples("jwt-claims.md")) {
      expect(() => KernelJwtClaimsSchema.parse(example)).not.toThrow();
    }
  });

  it("every worked token is inside JWT-05's lifetime ceiling, the runtime's and the pack's", () => {
    for (const example of jsonExamples("jwt-claims.md")) {
      const claims = KernelJwtClaimsSchema.parse(example);
      expect(lifetimeWithinCeiling(claims, JWT_LIFETIME_CEILINGS)).toBe(true);
      expect(lifetimeWithinCeiling(claims)).toBe(true);
    }
  });

  it("holds the pack's JWT-05 ceilings equal to capability/jwt's JWT_LIFETIME_CEILINGS", () => {
    expect(LIFETIME_CEILING_SECONDS).toEqual(JWT_LIFETIME_CEILINGS);
  });

  it("refuses a token a second past the ceiling it is handed", () => {
    const iat = 1_700_000_000;
    const user = { iat, exp: iat + JWT_LIFETIME_CEILINGS.user_access, principal_type: "user" as const };
    expect(lifetimeWithinCeiling(user, JWT_LIFETIME_CEILINGS)).toBe(true);
    expect(lifetimeWithinCeiling({ ...user, exp: user.exp + 1 }, JWT_LIFETIME_CEILINGS)).toBe(false);
    const service = { iat, exp: iat + JWT_LIFETIME_CEILINGS.service_access + 1, principal_type: "service" as const };
    expect(lifetimeWithinCeiling(service, JWT_LIFETIME_CEILINGS)).toBe(false);
  });

  it("refuses a token that expires before it was issued (JWT-05)", () => {
    const iat = 1_700_000_000;
    for (const principal_type of ["user", "service", "agent"] as const) {
      expect(lifetimeWithinCeiling({ iat, exp: iat - 1, principal_type }), principal_type).toBe(false);
      expect(lifetimeWithinCeiling({ iat, exp: iat - 1, principal_type }, JWT_LIFETIME_CEILINGS), principal_type).toBe(false);
    }
  });

  it("the delegated example names the effective principal in act (JWT-04)", () => {
    const [, delegated] = jsonExamples("jwt-claims.md");
    const claims = KernelJwtClaimsSchema.parse(delegated);
    expect(claims.principal_type).toBe("service");
    expect(claims.act?.sub).toMatch(/^usr_/);
  });

  describe("no claim JWT-09 keeps out of the token", () => {
    const kept = /^(avatar|picture|locale|timezone|zoneinfo|permissions|organi[sz]ation|org|tenant)(_|$)/;
    const forbidden = {
      avatar: "https://x/a.png",
      picture: "https://x/a.png",
      locale: "en-GB",
      timezone: "Europe/London",
      zoneinfo: "Europe/London",
      permissions: { "crm.firm:frm_01": ["read"] },
      organization: { name: "Acme" },
      org_id: "org_01",
      tenant_id: "tnt_01",
    };

    it("is declared by the schema or shown in a worked token, at the top level or in act", () => {
      const act = KernelJwtClaimsSchema.shape.act.unwrap();
      expect(Object.keys(act.shape).sort()).toEqual(["principal_type", "sub"]);
      const worked = jsonExamples("jwt-claims.md").flatMap((token) => {
        const claims = token as { act?: object };
        return [...Object.keys(claims), ...Object.keys(claims.act ?? {})];
      });
      expect([...Object.keys(KernelJwtClaimsSchema.shape), ...Object.keys(act.shape), ...worked].filter((claim) => kept.test(claim))).toEqual([]);
      for (const claim of Object.keys(forbidden)) expect(kept.test(claim), claim).toBe(true);
    });

    it("is returned by parsing a token that carries it", () => {
      const [user, delegated] = jsonExamples("jwt-claims.md") as [Record<string, unknown>, Record<string, unknown>];
      const parsed = KernelJwtClaimsSchema.parse({ ...user, ...forbidden });
      expect(Object.keys(parsed).filter((claim) => claim in forbidden)).toEqual([]);

      const within = KernelJwtClaimsSchema.parse({ ...delegated, act: { ...(delegated["act"] as object), ...forbidden } });
      expect(Object.keys(within.act ?? {}).sort()).toEqual(["principal_type", "sub"]);
    });
  });

  it("refuses an email on a service principal (JWT-04)", () => {
    const [user] = jsonExamples("jwt-claims.md");
    const wrong = { ...(user as object), principal_type: "service" };
    expect(KernelJwtClaimsSchema.safeParse(wrong).success).toBe(false);
  });

  it("refuses an envelope_id on a user token, and leaves an agent token without one to the verifier (JWT-04a)", () => {
    const [user] = jsonExamples("jwt-claims.md") as [Record<string, unknown>];
    const envelope_id = "env_01HQX9K3M2N4P5R6S7T8V9W0X4";
    const agent = { ...user, email: undefined, principal_type: "agent" };
    expect(KernelJwtClaimsSchema.safeParse({ ...user, envelope_id }).error?.issues.map((issue) => issue.path)).toEqual([["envelope_id"]]);
    expect(KernelJwtClaimsSchema.safeParse({ ...agent, envelope_id }).success).toBe(true);
    // The kernel's client-credentials grant mints this one.
    expect(KernelJwtClaimsSchema.safeParse(agent).success).toBe(true);
  });
});

/**
 * The pack and the runtime each declare three contract constants, because the
 * pack must not depend on the runtime. These joins fail if either side moves alone.
 */
describe("the pack and the runtime agree on the contract's constants", () => {
  it("holds the same error code set, key for key (ERR-03)", () => {
    expect(Object.keys(ERROR_STATUS).sort()).toEqual(Object.keys(STATUS_BY_CODE).sort());
  });

  it("holds the same status for every one of them (ERR-03, ERR-03a)", () => {
    // Matching keys with different statuses would pass the assertion above.
    expect({ ...ERROR_STATUS }).toEqual({ ...STATUS_BY_CODE });
  });

  it("carries indeterminate at 504 (ERR-03a)", () => {
    // Named explicitly: removing it from both sides would leave the comparisons agreeing.
    expect(ERROR_STATUS.indeterminate).toBe(504);
    expect(STATUS_BY_CODE.indeterminate).toBe(504);
  });

  it("holds the same pinned algorithm set (JWT-02, SEC-03)", () => {
    // A widened copy on either side is exploitable drift (`SEC-03`: one SET; `JWT-02`: RS256 or EdDSA).
    expect([...KERNEL_ALGORITHMS]).toEqual(["RS256", "EdDSA"]);
    expect([...KERNEL_ALGORITHMS]).toEqual([...RUNTIME_KERNEL_ALGORITHMS]);
  });
});

/**
 * The envelope schema checks `ERROR_STATUS`'s values, not just its keys: a
 * wrong status for a standard code is one the runtime can never emit.
 */
describe("ProblemDetailsSchema binds code to status (ERR-03)", () => {
  const envelope = (over: Record<string, unknown> = {}) => ({
    type: "https://acme.com/errors/not-found",
    title: "Not found",
    status: 404,
    detail: "No firm carries that id.",
    code: "not_found",
    correlation_id: "cor_1",
    ...over,
  });

  it("accepts every standard code paired with its own status", () => {
    // A check one degree too tight would refuse every correct envelope.
    for (const [code, status] of Object.entries(ERROR_STATUS)) {
      const result = ProblemDetailsSchema.safeParse(envelope({ code, status }));
      expect(result.success, `${code} ${String(status)}`).toBe(true);
    }
  });

  it("refuses a standard code paired with another code's status", () => {
    const result = ProblemDetailsSchema.safeParse(envelope({ code: "not_found", status: 500 }));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["status"]);
    expect(result.error?.issues[0]?.message).toContain("404");
  });

  it("refuses the mismatch for every standard code, not just one", () => {
    // A check that read one hard-coded code would pass the case above.
    for (const [code, status] of Object.entries(ERROR_STATUS)) {
      const wrong = status === 404 ? 409 : 404;
      const result = ProblemDetailsSchema.safeParse(envelope({ code, status: wrong }));
      expect(result.success, `${code} ${String(wrong)}`).toBe(false);
    }
  });

  it("says nothing about an app-specific code, which passes its own status", () => {
    // `ERR-03` lets `<app>.<code>` choose its status, so the check stays quiet.
    expect(
      ProblemDetailsSchema.safeParse(
        envelope({
          type: "https://acme.com/errors/PeriodClosed",
          code: "billing.period_closed",
          status: 422,
        }),
      ).success,
    ).toBe(true);
  });

  it("still refuses a status outside the 4xx and 5xx range", () => {
    // The range bound must survive alongside the per-code refinement.
    expect(ProblemDetailsSchema.safeParse(envelope({ status: 200 })).success).toBe(false);
  });
});

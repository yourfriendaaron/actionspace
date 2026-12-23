/**
 * The contract wire shapes; tests parse the contracts' worked examples against them.
 * `.strict()` throughout so kernel-only fields (`AUD-13`) are refused from callers.
 */

import { z } from "zod";
import { cite } from "../cite.js";

// contracts/errors.md

/** `ERR-03`'s code set. `indeterminate` shares 504 with `gateway_timeout_upstream` (`ERR-03a`). */
export const ERROR_STATUS = {
  bad_request: 400,
  invalid_token: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  gone: 410,
  superseded: 410,
  expired: 410,
  payload_too_large: 413,
  unsupported_media_type: 415,
  invalid_input: 422,
  locked: 423,
  client_outdated: 426,
  rate_limited: 429,
  spend_cap_reached: 429,
  internal_error: 500,
  bad_gateway_upstream: 502,
  service_unavailable: 503,
  gateway_timeout_upstream: 504,
  indeterminate: 504,
} as const;

export const StandardErrorCode = z.enum(
  Object.keys(ERROR_STATUS) as [keyof typeof ERROR_STATUS],
);

/** `ERR-03`: app codes are `<app>.<code>` and pass `status` explicitly. */
export const ErrorCodeSchema = z.union([
  StandardErrorCode,
  z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "app codes are <app>.<code>"),
]);

/** `ERR-04`. */
export const ProblemIssueSchema = z
  .object({
    path: z.string(),
    code: z.string().regex(/^[a-z][a-z0-9_]*$/),
    message: z.string(),
  })
  .strict();

/**
 * RFC 7807 plus `code`, `correlation_id`, `errors[]`, `extensions`
 * (`ERR-13`) and `retry_after_seconds` (`ERR-01`, `API-17`); a standard code
 * is bound to its status.
 */
export const ProblemDetailsSchema = z
  .object({
    type: z.string().url(),
    title: z.string().min(1),
    status: z.number().int().min(400).max(599),
    detail: z.string(),
    code: ErrorCodeSchema,
    correlation_id: z.string().min(1),
    errors: z.array(ProblemIssueSchema).optional(),
    extensions: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.string()).optional(),
    retry_after_seconds: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((envelope, ctx) => {
    const expected = ERROR_STATUS[envelope.code as keyof typeof ERROR_STATUS];
    if (expected === undefined || envelope.status === expected) return;
    ctx.addIssue({
      code: "custom",
      path: ["status"],
      message:
        `code "${envelope.code}" carries status ${String(expected)}, not ` +
        `${String(envelope.status)}; ${cite("ERR-03")}`,
    });
  });

// contracts/authz.md

/** `JWT-04`; `agent` is a cloud agent, a kernel principal of its own kind. */
export const PrincipalTypeSchema = z.enum(["user", "service", "agent"]);

/** `AUD-08`/`AUTHZ-07`; `freeze_unreadable` and `claims_degraded` are `AUTHZ-08`'s fail-closed refusals. */
export const DeniedReasonSchema = z.enum([
  "missing_scope",
  "out_of_scope",
  "business_rule",
  "rate_limited",
  "frozen",
  "freeze_unreadable",
  "claims_degraded",
  "other",
]);

/** `AUTHZ-01`: every field of the runtime's `AuthzContext`, and no other. */
export const AuthzContextSchema = z
  .object({
    principal: z
      .object({
        sub: z.string().min(1),
        type: PrincipalTypeSchema,
        email: z.string().email().optional(),
      })
      .strict(),
    acting_for: z
      .object({
        sub: z.string().min(1),
        type: PrincipalTypeSchema,
        email: z.string().email().optional(),
      })
      .strict(),
    roles: z.array(z.string()),
    scopes: z.array(z.string()),
    claims: z.enum(["fresh", "degraded"]),
    // `IDN-14`: a cloud agent's authority envelope.
    envelope_id: z.string().min(1).optional(),
    token: z
      .object({
        jti: z.string().min(1),
        iss: z.string().min(1),
        aud: z.string().min(1),
        exp: z.number().int(),
        iat: z.number().int().optional(),
      })
      .strict(),
  })
  .strict();

/** `AUTHZ-14`'s automatic grant declaration lives in the runtime package, so a deployed kernel parses it without the checks' tooling. */
export { AutomaticGrantSchema } from "@yourfriendaaron/capability/automatic-grant";

// contracts/audit.md

/** `AUD-16`'s state digest: hex SHA-256 per field. */
const AuditStateDigestSchema = z
  .object({
    fields: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/, "a value hash is hex SHA-256")),
    version: z.string().min(1).optional(),
  })
  .strict();

/**
 * `AUD-09`: length caps on the free-form audit fields. The numbers are
 * parameters, not doctrine; `extra` is a cap on its serialized size.
 */
export const AUDIT_CAPS = {
  reason: 1024,
  error_code: 128,
  resource_type: 128,
  resource_id: 256,
  external_provider: 128,
  external_idempotency_key: 256,
  extra: 8192,
} as const;

const auditBase = z.object({
  id: z.string().min(1),
  ts: z.iso.datetime(),
  app: z.string().min(1),
  // `AUD-06c`: `<revision>.<lock>.<registry>`.
  build_stamp: z
    .string()
    .regex(
      /^[0-9a-f]{7,64}\.[0-9a-f]{12}\.[0-9a-f]{12}$/,
      `build_stamp is <revision>.<lock>.<registry>; ${cite("AUD-06c")}`,
    ),
  action: z
    .string()
    // `CAP-09`: the prefix is the domain.
    .regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "action is <domain>.<verb_noun>"),
  // `AUD-17`: an external call that never answered is `indeterminate`, not a failure.
  result: z.enum(["success", "denied", "error", "indeterminate"]),
  // `AUD-06b`: the projection the call arrived through.
  surface: z.enum(["rest", "mcp", "ui", "job", "cli"]),
  principal: z
    .object({
      sub: z.string().min(1),
      type: PrincipalTypeSchema,
      // `AUD-06a`/`AUD-06d`: `null` only where no token exists, bounded by the kernel's write validator.
      jti: z.string().min(1).nullable(),
    })
    .strict(),
  acting_for: z
    .object({ sub: z.string().min(1), type: PrincipalTypeSchema })
    .strict(),
  resource: z
    .object({
      type: z.string().min(1).max(AUDIT_CAPS.resource_type),
      id: z.string().max(AUDIT_CAPS.resource_id).optional(),
    })
    .strict(),
  request: z
    .object({
      id: z.string().min(1),
      correlation_id: z.string().min(1),
      // `AUD-06`'s bounds: the longest IP literal; a user agent's useful length.
      ip: z.string().max(45).optional(),
      user_agent: z.string().max(256).optional(),
    })
    .strict(),
  denied_reason: DeniedReasonSchema.nullish(),
  error_code: z.string().max(AUDIT_CAPS.error_code).nullish(),
  external: z
    .object({
      provider: z.string().min(1).max(AUDIT_CAPS.external_provider),
      idempotency_key: z.string().min(1).max(AUDIT_CAPS.external_idempotency_key),
    })
    .strict()
    .nullish(),
  // `AUD-16`: digests, never record content; the log has no delete path.
  before: AuditStateDigestSchema.nullish(),
  after: AuditStateDigestSchema.nullish(),
  reason: z.string().max(AUDIT_CAPS.reason).nullish(),
  extra: z
    .record(z.string(), z.unknown())
    .refine((extra) => JSON.stringify(extra).length <= AUDIT_CAPS.extra, {
      message: `extra is at most ${String(AUDIT_CAPS.extra)} serialized characters; ${cite("AUD-09")}`,
    })
    .optional(),
});

/** `AUD-08`'s result-conditional fields. */
const withResultConditionals = <
  T extends z.ZodType<{
    result: string;
    denied_reason?: unknown;
    error_code?: unknown;
    external?: unknown;
  }>,
>(
  schema: T,
) =>
  schema
    .refine(
      (row) => row.result !== "denied" || (row.denied_reason ?? null) !== null,
      { message: `a denied row requires denied_reason; ${cite("AUD-08")}`, path: ["denied_reason"] },
    )
    .refine(
      (row) => row.result !== "error" || (row.error_code ?? null) !== null,
      { message: `an error row requires error_code; ${cite("AUD-08")}`, path: ["error_code"] },
    )
    .refine(
      (row) => row.result !== "indeterminate" || (row.error_code ?? null) !== null,
      {
        message: `an indeterminate row requires error_code; ${cite("AUD-08")}`,
        path: ["error_code"],
      },
    )
    .refine(
      (row) => row.result !== "indeterminate" || (row.external ?? null) !== null,
      {
        message:
          `an indeterminate row requires external, naming whom to ask; ${cite("AUD-08")}`,
        path: ["external"],
      },
    );

/** `AUD-06`, caller's view: refuses the kernel-assigned `seq`, `prev_hash`, `hash` (`AUD-13`). */
export const AuditEnvelopeSchema = withResultConditionals(auditBase.strict());

/** `AUD-13`. `prev_hash` is absent on genesis; verification walks links, since `seq` gaps are normal. */
export const AuditRowSchema = withResultConditionals(
  auditBase
    .extend({
      seq: z.number().int().nonnegative(),
      prev_hash: z.string().min(1).optional(),
      hash: z.string().min(1),
    })
    .strict(),
);

/** `AUD-14`'s anchor record: the chain head, copied outside the kernel per period. */
export const AuditAnchorSchema = z
  .object({
    period: z.string().min(1),
    head_seq: z.number().int().nonnegative(),
    head_hash: z.string().min(1),
    rows: z.number().int().nonnegative(),
  })
  .strict();

// contracts/jwt-claims.md

/** `JWT-02`, kernel to app. Asymmetric only, and never `none`. */
export const KERNEL_ALGORITHMS = ["RS256", "EdDSA"] as const;

/**
 * `JWT-03`, `JWT-04`. Not `.strict()`: a token may carry claims this platform
 * does not read. A parse returns the declared claims only, at the top level
 * and inside `act`, so none `JWT-09` keeps out of the token is read from one.
 */
export const KernelJwtClaimsSchema = z
  .object({
    iss: z.string().min(1),
    aud: z.union([z.string().min(1), z.array(z.string().min(1)).nonempty()]),
    sub: z.string().min(1),
    iat: z.number().int(),
    exp: z.number().int(),
    jti: z.string().min(1),
    principal_type: PrincipalTypeSchema,
    email: z.string().email().optional(),
    name: z.string().optional(),
    roles: z.array(z.string()),
    scopes: z.array(z.string()),
    act: z
      .object({ sub: z.string().min(1), principal_type: PrincipalTypeSchema })
      .optional(),
    // A cloud agent's authority envelope, copied into every token derived from the agent's.
    envelope_id: z.string().regex(/^env_[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
  })
  // `JWT-04`: `email` is optional on a "user" token and absent from any other.
  .refine(
    (c) => (c.principal_type === "user" ? true : c.email === undefined),
    { message: `email is present only for a user principal; ${cite("JWT-04")}`, path: ["email"] },
  )
  // `JWT-04a`. An "agent" token without one parses: the kernel's client-credentials grant mints it, and every app's verifier refuses it.
  .refine(
    (c) => c.principal_type !== "user" || c.envelope_id === undefined,
    { message: `envelope_id is never on a user token; ${cite("JWT-04a")}`, path: ["envelope_id"] },
  );

// contracts/capability.md

/**
 * `CAP-28`: `ctx.invoked_by`, the immediate invoker. Strict on both arms, so a
 * surface shape cannot also carry a capability name.
 */
export const InvokedBySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("surface"),
    // `CAP-15`.
    surface: z.enum(["rest", "mcp", "ui", "job", "cli"]),
  }),
  z.strictObject({
    kind: z.literal("capability"),
    // `CAP-12`: `<verb>_<noun>`, snake_case, no app prefix.
    name: z.string().regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/, `name is <verb>_<noun>; ${cite("CAP-12")}`),
  }),
]);

/**
 * `JWT-05`'s lifetime ceilings, in seconds, checked against a token's own
 * `iat`/`exp`. A copy of `JWT_LIFETIME_CEILINGS` from
 * `@yourfriendaaron/capability/jwt`; the pack's test holds the two equal.
 */
export const LIFETIME_CEILING_SECONDS = {
  user_access: 15 * 60,
  service_access: 5 * 60,
  authorization_code: 5 * 60,
  refresh: 90 * 24 * 60 * 60,
  agent_refresh_idle: 30 * 24 * 60 * 60,
} as const;

/**
 * False too for an `exp` before the `iat`, whose negative lifetime is under
 * every ceiling. `ceilings` takes `JWT_LIFETIME_CEILINGS` of
 * `@yourfriendaaron/capability/jwt`; absent, the pack's copy.
 */
export function lifetimeWithinCeiling(
  claims: { iat: number; exp: number; principal_type: "user" | "service" | "agent" },
  ceilings: { readonly user_access: number; readonly service_access: number } = LIFETIME_CEILING_SECONDS,
): boolean {
  const ceiling =
    claims.principal_type === "user"
      ? ceilings.user_access
      : ceilings.service_access;
  return claims.exp >= claims.iat && claims.exp - claims.iat <= ceiling;
}

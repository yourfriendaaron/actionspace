/**
 * The audit write path for `create_audit_entry`: envelope validation
 * (`AUD-06`), refusal of caller-supplied chain fields (`AUD-13`), the caps on
 * the free-form fields and the refusal of secret-shaped strings (`AUD-09`), and
 * the chained-insert seam.
 *
 * Validation runs before any sequence draw or lock, and messages name the field
 * and rule, never a value. A duplicate `id` reports success and changes nothing
 * (`AUD-01`, `AUD-02`).
 *
 * SECURITY: the runtime role holds INSERT and SELECT only on `kernel.audit_log`.
 */

import { z } from "zod";
import {
  AUDIT_ACTION_PATTERN,
  AUDIT_INGEST_CAPS,
  AUDIT_REQUEST_IP_MAX,
  AUDIT_REQUEST_USER_AGENT_MAX,
  AUDIT_RESOURCE_ID_MAX,
  AUDIT_SECRET_SHAPES,
  secretShapeIn,
} from "@yourfriendaaron/capability";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import type { AuditRow } from "./chain.js";

/** The surfaces `CAP-15` permits, restated for the envelope validation. */
const SURFACES = ["rest", "mcp", "ui", "job", "cli"] as const;

/** The longest `resource.id` a row may carry (`AUD-06`), the package's bound. */
export const RESOURCE_ID_MAX = AUDIT_RESOURCE_ID_MAX;

/**
 * `AUD-09`'s caps on the free-form fields, each the length of the field's JSON
 * form in UTF-16 code units: `external`, `before` and `after` (each), `extra`.
 * An app's row also passes the ingest schema's tighter `extra` cap at the
 * network door; this one admits the kernel's own reconcile row, whose two
 * scope lists may each hold 4096 characters (`AUD-06e`).
 */
export const AUDIT_EXTERNAL_MAX = 512;
export const AUDIT_STATE_MAX = 4096;
export const AUDIT_EXTRA_MAX = 2 * 4096 + 256;

const FREE_FORM_MAX = {
  external: AUDIT_EXTERNAL_MAX,
  before: AUDIT_STATE_MAX,
  after: AUDIT_STATE_MAX,
  extra: AUDIT_EXTRA_MAX,
} as const;

/**
 * `AUD-09`'s "obviously leaky content": the closed set of shapes no string in
 * an envelope may match, as an object key or a value at any depth. The set is
 * the package's, the one the surface fits caller-copied values against, so the
 * validator and the surface cannot disagree. Each shape's form is in
 * `SECURITY.md`, "What the audit log refuses".
 */
export { AUDIT_SECRET_SHAPES };

/**
 * The `AUD-06` envelope, closed at every level: an unknown field is refused,
 * never stripped or stored (`CAP-06`). Its bounds are the package's, so a row
 * the shared emitter posts is never refused here for a bound alone.
 * `external`, `before`, `after` and `extra` are free-form here, for the
 * kernel's own rows; `validateEnvelope` caps them and refuses a secret-shaped
 * string in any field (`AUD-09`). An app's row arrives through
 * `create_audit_entry`, whose input is the package's `auditIngestRequestSchema`
 * and so holds those fields to their `AUD-06e` and `AUD-08` shapes.
 */
export const envelopeSchema = z.strictObject({
  id: z.string().min(1).max(128),
  // RFC 3339 UTC is at most 30 characters with nanoseconds; 40 matches the log reads' instant bounds.
  ts: z.string().max(40).datetime({ offset: true }).refine(isUtcRfc3339, {
    message: "ts must be RFC 3339 UTC",
  }),
  app: z.string().min(1).max(64),
  // 90: the longest stamp the pattern admits, a 64-character revision and two 12-character digests.
  build_stamp: z.string().max(90).regex(
    /^[0-9a-f]{7,64}\.[0-9a-f]{12}\.[0-9a-f]{12}$/,
    "build_stamp must be <revision>.<lock>.<registry> (AUD-06c)",
  ),
  action: z.string().max(128).regex(AUDIT_ACTION_PATTERN, "action must be <domain>.<verb_noun> (AUD-06)"),
  result: z.enum(["success", "denied", "error", "indeterminate"]),
  surface: z.enum(SURFACES),
  principal: z.strictObject({
    sub: z.string().min(1).max(128),
    // A cloud agent's rows name it as `principal` (`AUD-06f`, `JWT-04`), as the pipeline writes them.
    type: z.enum(["user", "service", "agent"]),
    jti: z.string().min(1).max(128).nullable(),
  }),
  acting_for: z.strictObject({
    sub: z.string().min(1).max(128),
    type: z.enum(["user", "service", "agent"]),
  }),
  resource: z.strictObject({
    // `<domain>.<resource>` has the action's shape: a domain, a dot, a snake-case name.
    type: z.string().max(AUDIT_INGEST_CAPS.resource_type).regex(AUDIT_ACTION_PATTERN, {
      message: "resource.type must be <domain>.<resource> (CAP-27)",
    }),
    id: z.string().max(RESOURCE_ID_MAX).optional(),
  }),
  request: z.strictObject({
    id: z.string().min(1).max(128),
    correlation_id: z.string().min(1).max(64),
    // `AUD-06`'s bounds, the ones the surfaces fit caller-copied values to.
    ip: z.string().max(AUDIT_REQUEST_IP_MAX).optional(),
    user_agent: z.string().max(AUDIT_REQUEST_USER_AGENT_MAX).optional(),
  }),
  denied_reason: z.string().max(64).optional(),
  error_code: z.string().max(AUDIT_INGEST_CAPS.error_code).optional(),
  external: z.unknown().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  reason: z.string().max(AUDIT_INGEST_CAPS.reason).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

/** `AUD-06` requires UTC: the `Z` form only, never an offset. */
function isUtcRfc3339(value: string): boolean {
  return /(?:Z|z)$/.test(value);
}

/**
 * `AUD-08`'s conditional fields: `denied` requires `denied_reason`;
 * `error`/`indeterminate` require `error_code`; `indeterminate` requires
 * `external`.
 */
function validateConditionalFields(envelope: AuditEnvelope): void {
  if (envelope.result === "denied" && !envelope.denied_reason) {
    throw new AuditEnvelopeInvalid("audit envelope: result=denied requires denied_reason (AUD-08)", ["denied_reason"]);
  }
  if (
    (envelope.result === "error" || envelope.result === "indeterminate") &&
    !envelope.error_code
  ) {
    throw new AuditEnvelopeInvalid(
      `audit envelope: result=${envelope.result} requires error_code (AUD-08)`,
      ["error_code"],
    );
  }
  if (envelope.result === "indeterminate" && !envelope.external) {
    throw new AuditEnvelopeInvalid("audit envelope: result=indeterminate requires external (AUD-08)", ["external"]);
  }
}

/**
 * `AUD-06` 6d, first clause: pre-authentication actions that may write a null
 * `principal.jti`, listed rather than prefix-matched so every opt-out is a
 * deliberate edit here.
 *
 * - `kernel.refuse_sign_in`: a refused sign-in has no subject and no token.
 * - `kernel.redeem_invite`: an invite redeemed at sign-in has a fresh subject
 *   but runs before the token is minted, so the token can carry its scopes.
 * - `kernel.automatic_grant`: an automatic grant (`AUTHZ-14`) is applied at
 *   sign-in at the same point, for the same reason.
 * - `kernel.end_session`: a sign-out is authenticated by the kernel's session
 *   cookie it ends, which is not a kernel token, so no token id exists.
 * - `kernel.renew_session`: a family a scope renewal ended is named by the
 *   refresh token its app presented at `/revoke`, which carries no token id.
 * - `kernel.renew_consent`: a code issued from `GET /authorize` under a
 *   covering stored approval is authenticated by the session cookie, before
 *   any kernel token for it exists.
 * - `kernel.submit_consent`: an approval submitted on the consent page is
 *   authenticated by the same session cookie, before any kernel token exists.
 * - `kernel.fetch_client_metadata`: a client's metadata document is fetched
 *   while its authorization or token request is being decided, before any
 *   kernel token exists (`protocol/client-metadata.ts`).
 * - `kernel.confirm_staged_act`, `kernel.refuse_staged_act`: a staged act is
 *   decided on the inbox page under the session cookie (and, to confirm, a
 *   step-up), never a kernel token (`domain/confirmations.ts`).
 * - `kernel.sign_mandate`: a mandate is signed only on the kernel's page,
 *   under the session cookie and a step-up, never a kernel token
 *   (`domain/mandates.ts`, `IDN-15a`).
 */
const PRE_AUTH_ACTIONS: ReadonlySet<string> = new Set([
  "kernel.refuse_sign_in",
  "kernel.redeem_invite",
  "kernel.automatic_grant",
  "kernel.end_session",
  "kernel.renew_session",
  "kernel.renew_consent",
  "kernel.submit_consent",
  "kernel.fetch_client_metadata",
  "kernel.confirm_staged_act",
  "kernel.refuse_staged_act",
  "kernel.sign_mandate",
]);

/**
 * The pre-authentication actions above as data, sorted: the actions the
 * validator admits with a null token id for any principal, so an adopter's
 * record of the tokenless map reads them here instead of from this module's
 * text. With `TOKENLESS_OPERATOR_ACTIONS` it is the whole of `AUD-06` 6d. A
 * frozen copy: changing it changes nothing the validator admits.
 */
export const TOKENLESS_PRE_AUTH_ACTIONS: readonly string[] = Object.freeze([...PRE_AUTH_ACTIONS].sort());

/**
 * `AUD-06` 6d, second clause: tokenless service identities, as exact
 * (subject → actions) pairs, never a prefix rule.
 *
 * - `operator:cold-start`: the composition roots that invoke
 *   capabilities before any kernel token exists (`ADR-0022`). `cold-start`'s
 *   `kernel.grant_role` is the one-time first kernel administrator
 *   (`src/grant-first-kernel-admin.ts`), which refuses once any exists, and
 *   its `kernel.revoke_service_principal` ends a named service principal
 *   (`src/revoke-service-principal.ts`), the operator's way to retire a
 *   credential no app uses, and its `kernel.retire_agent_client` frees the
 *   connector's name for its replacement (the app's connector-replacement
 *   command), and its `kernel.rotate_signing_key` rotates the signing key
 *   when no administrator is reachable (`src/commands/rotate-signing-key.ts`).
 * - `operator:audit-ops`: the retention job, which runs under a database
 *   credential and never passes through the mint path (`AUD-15a`).
 * - `operator:reconcile`: the deploy's reconcile, which applies each machine
 *   principal's committed scope list in place as the migration owner, one row
 *   per change with the old and new lists (`IDN-11`).
 * - `operator:inbox`: the inbox drain on the kernel's `tick`, which lapses a
 *   staged act past its challenge into a handoff (`domain/inbox.ts`).
 * - `operator:mandates`: the mandate step on the kernel's `tick`, which
 *   expires a mandate past its `not_after` (`domain/mandates.ts`, `IDN-15c`).
 * - `operator:notifications`: the kernel's own notification drain on its
 *   `tick`, one row of counts per run that claimed or settled a row
 *   (`domain/kernel-notifications.ts`, `NTF-10`).
 *
 * `app === "kernel"` checks the declared shape, not origin. Remote callers are
 * kept out by `src/capabilities/audit.ts`, which refuses the reserved
 * `operator:` subjects and `kernel.` actions at its input door. A non-null id
 * stays valid for these actions under 6a.
 */
const TOKENLESS_BOOTSTRAP_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "operator:cold-start",
    new Set([
      "kernel.register_web_client",
      "kernel.create_service_principal",
      "kernel.bind_service_app",
      "kernel.grant_role",
      "kernel.revoke_service_principal",
      "kernel.retire_agent_client",
      "kernel.rotate_signing_key",
    ]),
  ],
  // `AUD-15a`: the retention job's own audited prune.
  ["operator:audit-ops", new Set(["kernel.prune_audit_period"])],
  // `IDN-11`: the deploy's committed grant, applied in place.
  ["operator:reconcile", new Set(["kernel.reconcile_machine_grant"])],
  // as-fsy.6: the inbox drain's lapse.
  ["operator:inbox", new Set(["kernel.lapse_staged_act"])],
  // as-8wp.3: the mandate step's expiry.
  ["operator:mandates", new Set(["kernel.expire_mandate"])],
  // as-snp.3: the kernel notification drain's run.
  ["operator:notifications", new Set(["kernel.drain_kernel_notifications"])],
]);

/**
 * The admitted (operator subject, action) pairs, sorted: the allowlist above
 * as data, so an adopter's test derives the set it reads back through
 * `validateEnvelope` instead of restating it. A frozen copy: changing it
 * changes nothing the validator admits.
 */
export const TOKENLESS_OPERATOR_ACTIONS: ReadonlyArray<readonly [subject: string, action: string]> = Object.freeze(
  [...TOKENLESS_BOOTSTRAP_ACTIONS]
    .flatMap(([subject, actions]) => [...actions].map((action) => Object.freeze([subject, action] as const)))
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y)),
);

/**
 * True only when the subject owns the action and both `principal` and
 * `acting_for` name that operator as `service`.
 */
function isTokenlessBootstrap(envelope: AuditEnvelope): boolean {
  const actions = TOKENLESS_BOOTSTRAP_ACTIONS.get(envelope.principal.sub);
  return (
    actions !== undefined &&
    actions.has(envelope.action) &&
    envelope.app === "kernel" &&
    envelope.principal.type === "service" &&
    envelope.acting_for.type === "service" &&
    envelope.acting_for.sub === envelope.principal.sub
  );
}

function refuseSecretShape(text: string, field: string, part: "key" | "value"): void {
  const shape = secretShapeIn(text);
  if (shape !== undefined) {
    throw new AuditEnvelopeInvalid(
      `audit envelope: ${field} carries a ${part} shaped like a secret (${shape}), which the log never holds (AUD-09)`,
      field.split("."),
    );
  }
}

/** Every key and string of a parsed JSON value, at any depth. */
function refuseSecretShapesWithin(value: unknown, field: string): void {
  if (typeof value === "string") {
    refuseSecretShape(value, field, "value");
  } else if (Array.isArray(value)) {
    for (const item of value) refuseSecretShapesWithin(item, field);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      refuseSecretShape(key, field, "key");
      refuseSecretShapesWithin(item, field);
    }
  }
}

/**
 * `AUD-09`: cap each free-form field, then refuse a secret-shaped string
 * anywhere in the envelope. A free-form field is measured and scanned in its
 * JSON form, the form the row stores, so the caps bound the scan and nothing a
 * `toJSON` produces goes unread. A refusal names the field and the cap or the
 * shape, never the content.
 */
function validateRedaction(envelope: AuditEnvelope): void {
  const stored: Record<string, unknown> = { ...envelope };
  for (const [field, max] of Object.entries(FREE_FORM_MAX)) {
    const value = stored[field];
    if (value === undefined) continue;
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      json = undefined;
    }
    if (json === undefined) {
      throw new AuditEnvelopeInvalid(`audit envelope: ${field} is not a JSON value (AUD-09)`, [field]);
    }
    if (json.length > max) {
      throw new AuditEnvelopeInvalid(`audit envelope: ${field} is over ${max} characters as JSON (AUD-09)`, [field]);
    }
    stored[field] = JSON.parse(json);
  }
  for (const [field, value] of Object.entries(stored)) {
    if (field in FREE_FORM_MAX) {
      refuseSecretShapesWithin(value, field);
    } else if (typeof value === "string") {
      refuseSecretShape(value, field, "value");
    } else if (typeof value === "object" && value !== null) {
      // The closed objects: fixed keys, string or null values.
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string") refuseSecretShape(item, `${field}.${key}`, "value");
      }
    }
  }
}

/**
 * A refused envelope: the message names the rule, `path` the refused field,
 * never its value, so the ingest's 422 and its log can point at the field.
 */
export class AuditEnvelopeInvalid extends Error {
  constructor(
    message: string,
    readonly path: readonly string[],
  ) {
    super(message);
    this.name = "AuditEnvelopeInvalid";
  }
}

/** Validate an envelope at the write boundary. Throws `AuditEnvelopeInvalid` with the rule and the field named. */
export function validateEnvelope(envelope: AuditEnvelope): void {
  // `AUD-13`: chain fields are the kernel's alone; refused here for a caller
  // that bypassed the emitter's own check.
  for (const field of ["seq", "prev_hash", "hash"] as const) {
    if (field in envelope) {
      throw new AuditEnvelopeInvalid(`audit envelope carries "${field}", which only the kernel assigns (AUD-13)`, [field]);
    }
  }
  const parsed = envelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue ? issue.path.join(".") : "(root)";
    throw new AuditEnvelopeInvalid(
      `audit envelope: ${path} failed validation (AUD-06): ${issue?.message ?? "unspecified"}`,
      issue ? issue.path.map((segment) => String(segment)) : [],
    );
  }
  const data = parsed.data as AuditEnvelope;
  validateRedaction(data);
  // `AUD-06` 6d: a null token id only for a pre-authentication action or a
  // listed tokenless operator under an action it owns.
  if (
    data.principal.jti === null &&
    !PRE_AUTH_ACTIONS.has(data.action) &&
    !isTokenlessBootstrap(data)
  ) {
    throw new AuditEnvelopeInvalid(
      `audit envelope: principal.jti is null on "${data.action}", which is neither a ` +
        `pre-authentication action nor a listed tokenless service invocation (AUD-06a; the exception is 6d)`,
      ["principal", "jti"],
    );
  }
  validateConditionalFields(data);
}

export type InsertOutcome =
  | { kind: "inserted"; row: AuditRow }
  | { kind: "duplicate"; id: string };

/** The transactional storage seam; the implementation owns the head lock and sequence draw. */
export interface AuditStore {
  insertChained(envelope: AuditEnvelope): Promise<InsertOutcome>;
  /** Rows in `seq` order, for the read API and the verifier. */
  list(opts?: {
    correlation_id?: string | undefined;
    principal_sub?: string | undefined;
    app?: string | undefined;
    action?: string | undefined;
    from_ts?: string | undefined;
    to_ts?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  }): Promise<AuditRow[]>;
}

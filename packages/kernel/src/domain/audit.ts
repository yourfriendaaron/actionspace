/**
 * The audit domain: append-with-chain, idempotent redelivery, console-shaped
 * query (`ARCH-01`).
 *
 * The recursion rule: the kernel's own audit emitter sinks to
 * `appendAuditEntry` directly, never through an HTTP loopback to
 * `create_audit_entry`, which would recurse without bound.
 */

import {
  AUDIT_INGEST_CAPS,
  AUDIT_RESOURCE_ID_DIGEST_PREFIX,
  boundAuditRequestMeta,
  resourceTypes,
  sha256Hex,
  wellFormedAuditText,
} from "@yourfriendaaron/capability";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import type { AuditRow } from "../db/audit/chain.js";
import type { AuditStore, InsertOutcome } from "../db/audit/write.js";

export type { AuditStore, InsertOutcome } from "../db/audit/write.js";
export { AuditEnvelopeInvalid, envelopeSchema, validateEnvelope } from "../db/audit/write.js";
export { createAuditStore } from "../db/audit/store.js";
import { RESOURCE_ID_MAX, validateEnvelope } from "../db/audit/write.js";
import { MACHINE_GRANT_LIST_MAX_CHARS, MACHINE_GRANT_LIST_MAX_NAMES } from "../identity/policy.js";

/** Query filters, in the console's shape (`AUD-12`'s one query path). */
export interface AuditQuery {
  correlation_id?: string | undefined;
  principal_sub?: string | undefined;
  app?: string | undefined;
  action?: string | undefined;
  from_ts?: string | undefined;
  to_ts?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface AuditPage {
  rows: AuditRow[];
  next_cursor?: string;
}

/**
 * Validate, then insert with the chain assignment; idempotent on envelope id
 * (`AUD-01`). Validation is here so the direct-wire path cannot bypass it.
 * Validation reads the envelope as it came, so its secret-shape refusal sees
 * every value whole; the row then stores and hashes every string with the
 * code points `jsonb` refuses replaced, so no caller-copied text costs the
 * row (`AUD-03`, `AUD-10`).
 */
export async function appendAuditEntry(
  store: AuditStore,
  envelope: AuditEnvelope,
): Promise<InsertOutcome> {
  validateEnvelope(envelope);
  return store.insertChained(storable(envelope));
}

/** Every string in `value`, keys included, through `wellFormedAuditText`. */
function storable<T>(value: T): T {
  if (typeof value === "string") return wellFormedAuditText(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => storable(item)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [wellFormedAuditText(key), storable(item)]),
    ) as T;
  }
  return value;
}

/**
 * The kernel's own pipeline row, with a `resource.id` the log can hold. On a
 * denial or an input error the pipeline takes the id from the raw, unvalidated
 * input (`CAP-26`), so a caller can send one longer than `RESOURCE_ID_MAX`;
 * that id is recorded as `hashed:sha256:<hex>` of itself (`AUD-06`), so the row
 * is still written and still names its subject (`AUD-03`). Every other row
 * passes unchanged.
 */
export async function withBoundedResourceId(envelope: AuditEnvelope): Promise<AuditEnvelope> {
  const id = envelope.resource.id;
  if (id === undefined || id.length <= RESOURCE_ID_MAX) return envelope;
  const digest = `${AUDIT_RESOURCE_ID_DIGEST_PREFIX}${await sha256Hex(id)}`;
  return { ...envelope, resource: { ...envelope.resource, id: digest } };
}

/** The prefix a provider id too long for `AUD-06`'s subject cap is recorded under. */
const IDP_DIGEST_PREFIX = "idp:sha256:";

/**
 * A provider id prefixed `idp:`, or its SHA-256 when the prefix plus the value
 * would not fit `AUD-06`'s subject cap. A tenant admin controls the provider's ids, so
 * an unbounded one would otherwise lose the denial row (`AUD-03`).
 */
async function boundedIdpValue(value: string): Promise<string> {
  const prefixed = `idp:${value}`;
  if (prefixed.length <= AUDIT_INGEST_CAPS.subject) return prefixed;
  return `${IDP_DIGEST_PREFIX}${await sha256Hex(value)}`;
}

/**
 * The kernel's own pipeline row, fitted so the log can hold it. The pipeline
 * records a secret-shaped raw `resource.id` as `redacted:<shape>`; the
 * package's `boundAuditRequestMeta` does the same for `request.user_agent` and
 * holds the request metadata to `AUD-06`'s bounds, so a caller-chosen value
 * never costs the row (`AUD-03`, `AUD-09`). Then `withBoundedResourceId`.
 */
export async function fitOwnRow(envelope: AuditEnvelope): Promise<AuditEnvelope> {
  return withBoundedResourceId({ ...envelope, request: boundAuditRequestMeta(envelope.request) });
}

/**
 * Audit row for a sign-in refused at the tenant-domain gate (`ADR-0019`),
 * before a subject exists. Two `AUD-06` deviations:
 *
 * 1. No kernel subject or token id exists, so `principal.sub`/`jti` carry the
 *    provider's real ids prefixed `idp:`, or a value's SHA-256 under that
 *    prefix when the prefixed value would not fit `AUD-06`'s subject cap,
 *    which no query over kernel ids can match by accident.
 * 2. `action` matches no capability: a pre-authentication refusal is not a
 *    capability invocation (the `ERR-01` protocol carve-out).
 *
 * `surface` is `ui`: the refusal arrives on the `/authorize/callback` redirect.
 */
export interface SignInRefusalRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  refusal: {
    reason: string;
    idpSub: string;
    emailDomain: string | undefined;
    providerTokenId: string | undefined;
  };
}

export const SIGN_IN_REFUSED_ACTION = "kernel.refuse_sign_in";

/** Inside the envelope schema's `reason` cap (`AUDIT_INGEST_CAPS.reason`). */
const MAX_AUDIT_REASON_LENGTH = 256;

const REFUSAL_REASON_PREFIX = "sign-in refused at the tenant-domain gate: ";

const DOMAIN_TRUNCATION_MARKER = "…";

/**
 * Replaces the two code points PostgreSQL `jsonb` refuses however escaped — a
 * lone UTF-16 surrogate (`22P02`) and `U+0000` (`22P05`) — either of which
 * would lose the whole `AUD-03` denial row.
 */
const wellFormed = wellFormedAuditText;

/** Iterates whole code points so an astral character is never halved into a lone surrogate. */
function boundedDomain(value: string, room: number): string {
  if (room <= 0) return "";
  const budget = Math.max(0, room - DOMAIN_TRUNCATION_MARKER.length);
  if (value.length <= room) {
    let whole = "";
    for (const codePoint of value) whole += wellFormed(codePoint);
    return whole;
  }
  let shown = "";
  for (const codePoint of value) {
    const safe = wellFormed(codePoint);
    if (shown.length + safe.length > budget) break;
    shown += safe;
  }
  return `${shown}${DOMAIN_TRUNCATION_MARKER}`;
}

/**
 * The domain comes from a tenant-admin-controlled claim, so its length is
 * untrusted: unbounded, it could push `reason` past 256, make
 * `validateEnvelope` throw, and lose the denial row. No legal DNS name reaches
 * the ceiling.
 */
function refusalReason(reason: string, emailDomain: string | undefined): string {
  const head = `${REFUSAL_REASON_PREFIX}${reason}; domain `;
  const value = emailDomain ?? "(absent)";
  return `${head}${boundedDomain(value, MAX_AUDIT_REASON_LENGTH - head.length)}`;
}

export async function signInRefusalEnvelope(row: SignInRefusalRow): Promise<AuditEnvelope> {
  const principalSub = await boundedIdpValue(row.refusal.idpSub);
  const jti =
    row.refusal.providerTokenId === undefined
      ? null
      : await boundedIdpValue(row.refusal.providerTokenId);
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: SIGN_IN_REFUSED_ACTION,
    result: "denied",
    denied_reason: "business_rule",
    surface: "ui",
    principal: {
      sub: principalSub,
      type: "user",
      // `AUD-06` 6d: null, never the object id posing as a token id.
      jti,
    },
    acting_for: { sub: principalSub, type: "user" },
    // `AUD-06`: `resource.id` is required on a denial.
    resource: { type: "kernel.sign_in", id: row.refusal.idpSub },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // The domain, never the address (`AUD-09`).
    reason: refusalReason(row.refusal.reason, row.refusal.emailDomain),
  };
}

/**
 * Audit row for an invite redeemed at sign-in. No kernel token exists yet, so
 * `jti` is null (`AUD-06` 6d, listed in `src/db/audit/write.ts`). The
 * principal is the person signing in; the administrator who made the invite is
 * the grant row's `granted_by` and is named here by subject. Not
 * `kernel.grant_role`, which means an administrator granted it directly.
 */
export interface InviteRedemptionRow {
  /** Where the sign-in arrived: `ui`, the default, for the provider sign-in; `rest` for an identity assertion at `/token`. */
  surface?: "ui" | "rest";
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  /** The invitee: a real kernel subject, from the store, never from a claim. */
  subject: string;
  /** `<subject>:<app>:<role>` (`src/domain/grants.ts`). */
  grantId: string;
  roleName: string;
  /** The inviting administrator's subject. */
  invitedBy: string;
  /** `false` when the person already held the role, so the invite was only consumed. */
  granted: boolean;
}

export const INVITE_REDEMPTION_ACTION = "kernel.redeem_invite";

/** The resource type `grant_role` declares (`CAP-27`). */
const grantResources = resourceTypes("kernel", "grant");

export function inviteRedemptionEnvelope(row: InviteRedemptionRow): AuditEnvelope {
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: INVITE_REDEMPTION_ACTION,
    result: "success",
    surface: row.surface ?? "ui",
    principal: {
      sub: row.subject,
      type: "user",
      jti: null,
    },
    acting_for: { sub: row.subject, type: "user" },
    resource: { type: grantResources.grant, id: row.grantId },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // Subjects only, no address or display name (`AUD-09`).
    reason: row.granted
      ? `${row.roleName} granted at sign-in from the invite ${row.invitedBy} made`
      : `the invite ${row.invitedBy} made was redeemed at sign-in; ${row.roleName} was already held`,
  };
}

/**
 * Audit row for an automatic grant applied at sign-in (`AUTHZ-14`), shaped
 * like the invite redemption's: no kernel token exists yet, so `jti` is null
 * (`AUD-06` 6d), and the principal is the person signing in. No administrator
 * acted, so none is named: the row names the declaration's `decided_in` and
 * `reason`, bounded to the reason's length.
 */
export interface AutomaticGrantRow {
  /** Where the first sign-in arrived: `ui`, the default, for the provider sign-in; `rest` for an identity assertion at `/token`. */
  surface?: "ui" | "rest";
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  /** The person: a real kernel subject, from the store, never from a claim. */
  subject: string;
  /** `<subject>:<app>:<role>` (`src/domain/grants.ts`). */
  grantId: string;
  roleName: string;
  decidedIn: string;
  reason: string;
}

export const AUTOMATIC_GRANT_ACTION = "kernel.automatic_grant";

export function automaticGrantEnvelope(row: AutomaticGrantRow): AuditEnvelope {
  const head = `${row.roleName} granted automatically at sign-in, decided in ${row.decidedIn}: `;
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: AUTOMATIC_GRANT_ACTION,
    result: "success",
    surface: row.surface ?? "ui",
    principal: {
      sub: row.subject,
      type: "user",
      jti: null,
    },
    acting_for: { sub: row.subject, type: "user" },
    resource: { type: grantResources.grant, id: row.grantId },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // Configuration text and a subject, no address (`AUD-09`).
    reason: boundedDomain(`${head}${row.reason}`, MAX_AUDIT_REASON_LENGTH),
  };
}

/** Cursor-paginated: fetch `limit + 1`, return `limit`, cursor only when more wait. */
export async function queryAuditLog(
  store: AuditStore,
  query: AuditQuery,
): Promise<AuditPage> {
  const limit = query.limit ?? 100;
  const rows = await store.list({ ...query, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page,
    ...(rows.length > limit && last !== undefined ? { next_cursor: String(last.seq) } : {}),
  };
}

/** Audit row for a sign-out: the kernel session ended by the person it named. */
export interface SessionEndRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  /** The ended session's subject, from the verified session cookie. */
  subject: string;
  /** Why the session's family ended; absent, a sign-out. */
  kind?: "signed_out" | "renewed";
}

export const SESSION_END_ACTION = "kernel.end_session";
/** A scope renewal ended one of the person's app families while they stay signed in. */
export const SESSION_RENEWAL_ACTION = "kernel.renew_session";

/** The resource a session end names: the kernel session, by its subject. */
const sessionResources = resourceTypes("kernel", "session");

/**
 * The session cookie is not a kernel token, so `jti` is null (`AUD-06` 6d,
 * listed in `src/db/audit/write.ts`).
 */
export function sessionEndEnvelope(row: SessionEndRow): AuditEnvelope {
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: row.kind === "renewed" ? SESSION_RENEWAL_ACTION : SESSION_END_ACTION,
    result: "success",
    surface: "ui",
    principal: { sub: row.subject, type: "user", jti: null },
    acting_for: { sub: row.subject, type: "user" },
    resource: { type: sessionResources.session, id: row.subject },
    request: { id: row.requestId, correlation_id: row.correlationId },
  };
}

export interface ConsentRenewalRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  /** The session's subject, never a request value (`IDN-04`). */
  subject: string;
  clientId: string;
}

export const CONSENT_RENEWAL_ACTION = "kernel.renew_consent";

/** The resource a renewal names: the stored approval, by its `(subject, client)` pair. */
const consentResources = resourceTypes("kernel", "consent");

/**
 * A code issued from `GET /authorize` because the stored approval already
 * covered every resolved scope. The session cookie is not a kernel token, so
 * `jti` is null (`AUD-06` 6d, listed in `src/db/audit/write.ts`).
 */
export function consentRenewalEnvelope(row: ConsentRenewalRow): AuditEnvelope {
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: CONSENT_RENEWAL_ACTION,
    result: "success",
    surface: "ui",
    principal: { sub: row.subject, type: "user", jti: null },
    acting_for: { sub: row.subject, type: "user" },
    resource: { type: consentResources.consent, id: `${row.subject}:${row.clientId}` },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // A metadata client's id is its document URL; cut so the reason stays inside its cap.
    reason: `approval for ${row.clientId.slice(0, 512)} renewed without the consent page: it already covered every requested scope`,
  };
}

export interface ConsentSubmissionRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  /** The session's subject, never a request value (`IDN-04`). */
  subject: string;
  clientId: string;
  /** How many scopes the approval granted; the count alone, never their names. */
  grantedScopeCount: number;
}

export const CONSENT_SUBMISSION_ACTION = "kernel.submit_consent";

/**
 * An approval submitted on the consent page, which stored the approval and
 * issued its code. The session cookie is not a kernel token, so `jti` is null
 * (`AUD-06` 6d, listed in `src/db/audit/write.ts`).
 */
export function consentSubmissionEnvelope(row: ConsentSubmissionRow): AuditEnvelope {
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: CONSENT_SUBMISSION_ACTION,
    result: "success",
    surface: "ui",
    principal: { sub: row.subject, type: "user", jti: null },
    acting_for: { sub: row.subject, type: "user" },
    resource: { type: consentResources.consent, id: `${row.subject}:${row.clientId}` },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // A metadata client's id is its document URL; cut so the reason stays inside its cap.
    reason: `approval for ${row.clientId.slice(0, 512)} submitted on the consent page: ${String(row.grantedScopeCount)} scope${
      row.grantedScopeCount === 1 ? "" : "s"
    } granted`,
  };
}

/** The tokenless identity the deploy's reconcile writes its grant rows under (`AUD-06d`). */
export const RECONCILE_OPERATOR = "operator:reconcile";

export const MACHINE_GRANT_ACTION = "kernel.reconcile_machine_grant";

/** The resource a grant change names: the service principal, by its id. */
const principalResources = resourceTypes("kernel", "service_principal");

export interface MachineGrantRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  principalId: string;
  /** The committed list's target, `connector:<name>` or `app:<name>`. */
  target: string;
  before: readonly string[];
  after: readonly string[];
}

/** `AUD-06e`'s bound on each of the grant row's two lists, the one the composition is held to (`identity/policy.ts`). */
export { MACHINE_GRANT_LIST_MAX_CHARS, MACHINE_GRANT_LIST_MAX_NAMES };

/** A scope name's shape (`jwt-claims.md` "Scope naming"): `<app>:<capability>`, nothing that could carry content. */
const SCOPE_NAME = /^[a-z][a-z0-9-]*:[a-z][a-z0-9_.-]*$/;

/** One list in `AUD-06e`'s form for this row, or a refusal naming the field and the rule, never a value. */
function scopeList(field: string, scopes: readonly string[]): string {
  if (scopes.length > MACHINE_GRANT_LIST_MAX_NAMES) {
    throw new Error(`machine grant row: ${field} lists more than ${MACHINE_GRANT_LIST_MAX_NAMES} scopes (AUD-06e)`);
  }
  if (scopes.some((scope) => !SCOPE_NAME.test(scope))) {
    throw new Error(`machine grant row: ${field} holds a value that is not a scope name (AUD-06e)`);
  }
  const joined = scopes.join(" ");
  if (joined.length > MACHINE_GRANT_LIST_MAX_CHARS) {
    throw new Error(`machine grant row: ${field} is over ${MACHINE_GRANT_LIST_MAX_CHARS} characters (AUD-06e)`);
  }
  return joined;
}

/**
 * A committed scope list applied in place at deploy (`IDN-11`): `extra`
 * carries the principal's old and new lists in the form `AUD-06e` admits for
 * this row alone, scope names joined by single spaces within its bound; any
 * other shape refuses the row and so the reconcile. No kernel token exists, so
 * `jti` is null under the reconcile's own subject (`AUD-06d`, listed in
 * `src/db/audit/write.ts`).
 */
export function machineGrantEnvelope(row: MachineGrantRow): AuditEnvelope {
  const before = scopeList("kernel.scopes_before", row.before);
  const after = scopeList("kernel.scopes_after", row.after);
  const added = row.after.filter((scope) => !row.before.includes(scope));
  const removed = row.before.filter((scope) => !row.after.includes(scope));
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: MACHINE_GRANT_ACTION,
    result: "success",
    surface: "cli",
    principal: { sub: RECONCILE_OPERATOR, type: "service", jti: null },
    acting_for: { sub: RECONCILE_OPERATOR, type: "service" },
    resource: { type: principalResources.service_principal, id: row.principalId },
    request: { id: row.requestId, correlation_id: row.correlationId },
    // The lists themselves: scope names are permissions, not content (`AUD-06e`, `AUD-16`).
    extra: { "kernel.scopes_before": before, "kernel.scopes_after": after },
    // The target is the composition's own name; bounded so the reason stays inside its cap.
    reason: `the committed list for ${row.target.slice(0, 96)} applied at deploy: ${added.length} scope(s) added, ${removed.length} removed`,
  };
}

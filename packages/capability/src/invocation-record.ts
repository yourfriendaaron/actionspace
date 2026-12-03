// SECURITY: builds every audit row an invocation writes; `contracts/security.md` "Security-sensitive paths".
/**
 * One invocation's audit record (`contracts/audit.md`). It owns everything a
 * row is made of: the envelope's fields, the fitting of each caller-copied
 * value, including the request metadata, so every surface's rows are bounded
 * alike (`AUD-06`, `AUD-09`, `AUD-10`), and what the handler adds to its own
 * row while it runs (`AUD-06e`, `AUD-17`). The pipeline decides when a row is
 * written and which result it carries; the step order stays in `runOnce`.
 */

import type { AuthzContext, OperatorContext } from "./context.js";
import type { AuditExtraValue, InvocationContext } from "./invocation-context.js";
import type { Surface } from "./descriptor.js";
import type {
  AuditEnvelope,
  AuditExternalRef,
  AuditResult,
  AuditStateDigest,
} from "./audit.js";
import {
  AUDIT_EXTRA_MAX_KEYS,
  AUDIT_EXTRA_VALUE_MAX,
  auditOutcomeFor,
  boundAuditRequestMeta,
  fitAuditExternal,
  fitAuditExtra,
  fitAuditResourceId,
  fitExternalInRow,
  indeterminateOutcome,
} from "./audit.js";
import type { CapabilityRuntimePorts } from "./ports.js";
import { SEARCH_WRITE_NOT_OWED_KEY } from "./search.js";
import { NOTIFICATION_COUNT_KEY, NOTIFICATION_KINDS_KEY, joinKinds } from "./notification.js";
import { InternalError } from "./errors.js";
import type { DeniedReason } from "./errors.js";

/** The `extra` keys, under the capability's domain, naming a cloud agent's authority (as-fsy, `AUD-06`). */
export const AUTHORITY_MODE_KEY = "authority_mode";
export const ENVELOPE_ID_KEY = "envelope_id";
export const AUTHORITY_ID_KEY = "authority_id";

/** The context members that add to the invocation's own audit row. */
export type AnnotationMember = "auditExtra" | "markIndeterminate" | "searchWriteNotOwed";

/** What a row carries beyond the envelope every row has. */
export interface RowFields {
  denied_reason?: DeniedReason;
  error_code?: string;
  external?: AuditExternalRef;
  /** The output-derived id; without it the row names the input's (`CAP-26`). */
  resource_id?: string;
  before?: AuditStateDigest;
  after?: AuditStateDigest;
}

/** What the handler's own row on return adds: its subject and its digests (`AUD-16`). */
export type OwnRowFields = Pick<RowFields, "resource_id" | "before" | "after">;

export interface InvocationRecordInit {
  ports: Pick<CapabilityRuntimePorts, "app" | "build_stamp" | "logger" | "newId" | "now">;
  cap: {
    name: string;
    audit_action: string;
    resource_type: string;
    resource_id?: (args: { input: never; output: never }) => string | undefined;
  };
  /** The capability's domain (`CAP-27`): the namespace of its `extra` keys. */
  domain: string;
  ctx: Pick<AuthzContext | OperatorContext, "principal" | "acting_for" | "token">;
  meta: {
    correlation_id: string;
    request_id: string;
    surface: Surface;
    ip?: string;
    user_agent?: string;
  };
  /** The id at `resource_id_path` in raw input, read before step 2 (`CAP-26`). */
  input_resource_id?: string;
  /** Whether the invocation has settled; a member called after it is refused. */
  life: { readonly settled: boolean };
}

export interface InvocationRecord {
  /** The `ctx` members a handler adds to its own row with (`AUD-06e`, `AUD-17`). */
  readonly annotate: Pick<InvocationContext, "auditExtra" | "markIndeterminate" | "searchWriteNotOwed">;
  /** Opens the annotation window as the handler starts; `close` ends it as it settles. */
  open(): void;
  close(): void;
  /** The first unobserved call the handler marked, if any (`AUD-17`). */
  readonly unobserved: AuditExternalRef | undefined;
  /** Whether the handler declared its search write not owed (`CAP-20`). */
  readonly searchWriteNotOwed: boolean;
  /** `NTF-10`: the kinds staged and their count, or the refusal when the row is full. */
  noteNotifications(kinds: readonly string[]): InternalError | undefined;
  /** The output-derived `resource.id`; an extractor that throws is logged and omitted (`AUD-10`). */
  resourceId(args: { input: unknown; output: unknown }): string | undefined;
  /**
   * A cloud agent's authority (`AUD-06f`): every row formed after this
   * call carries the bare `authority_mode`, `envelope_id` and `authority_id`
   * in `extra`, three of the sixteen keys a row holds, which `auditExtra` does not take.
   */
  carryAuthority(authority: { readonly mode: string; readonly envelope_id: string; readonly authority_id?: string }): void;
  /** A row about the invocation that is not the handler's own: a denial, a refusal, a replay. */
  row(result: AuditResult, fields?: RowFields): AuditEnvelope;
  /** The handler's own row once it returned: `success`, or `indeterminate` when marked, with its entries. */
  ownRow(fields?: OwnRowFields): AuditEnvelope;
  /** A failure row; `own` is the invocation's one row, which carries the handler's entries and mark. */
  errorRow(err: unknown, own: boolean): AuditEnvelope;
}

/** The refusal of a context member called once its invocation settled. */
export function afterSettled(capability: string, member: string): InternalError {
  return new InternalError(`${capability}: ctx.${member} was called after its invocation settled.`);
}

export function createInvocationRecord(init: InvocationRecordInit): InvocationRecord {
  const { ports, cap, domain, ctx, meta, life } = init;
  // Caller-written on every surface, so fitted here, where rows form (`AUD-06`, `AUD-09`).
  const request = boundAuditRequestMeta({
    ...(meta.ip === undefined ? {} : { ip: meta.ip }),
    ...(meta.user_agent === undefined ? {} : { user_agent: meta.user_agent }),
  });
  const extras = new Map<string, AuditExtraValue>();
  let unobserved: AuditExternalRef | undefined;
  let handlerRunning = false;
  let searchWriteNotOwed = false;
  const notOwedKey = `${domain}.${SEARCH_WRITE_NOT_OWED_KEY}`;
  // `NTF-10`: the pipeline's own entries for what the handler staged.
  const notificationKeys = [NOTIFICATION_KINDS_KEY, NOTIFICATION_COUNT_KEY].map((key) => `${domain}.${key}`);
  // `AUD-06f`: the pipeline's bare entries naming a cloud agent's authority, on every row once
  // admitted; outside the handler's domain prefix, so `auditExtra` cannot write them.
  const carried = new Map<string, AuditExtraValue>();
  const extraKeys = (): number => extras.size + carried.size;

  const envelope = (
    result: AuditResult,
    fields: RowFields & { extra?: Record<string, AuditExtraValue> },
  ): AuditEnvelope => {
    // The output-derived id wins: it is the only one a create has. Either is
    // the caller's text, so a secret-shaped one is recorded as its shape (`AUD-09`)
    // and a long one is cut at `AUD-06`'s bound.
    const rawResourceId = fields.resource_id ?? init.input_resource_id;
    const resourceId = rawResourceId === undefined ? undefined : fitAuditResourceId(rawResourceId);
    const row: AuditEnvelope = {
      id: ports.newId(),
      ts: ports.now().toISOString(),
      app: ports.app,
      build_stamp: ports.build_stamp,
      action: cap.audit_action,
      result,
      surface: meta.surface,
      principal: {
        sub: ctx.principal.sub,
        type: ctx.principal.type,
        // `null` only for the tokenless bootstrap (`AUD-06a`, `AUD-06d`), never a placeholder.
        jti: ctx.token === null ? null : ctx.token.jti,
      },
      acting_for: { sub: ctx.acting_for.sub, type: ctx.acting_for.type },
      resource: resourceId === undefined
        ? { type: cap.resource_type }
        : { type: cap.resource_type, id: resourceId },
      request: {
        id: meta.request_id,
        correlation_id: meta.correlation_id,
        ...request,
      },
    };
    if (fields.denied_reason !== undefined) row.denied_reason = fields.denied_reason;
    if (fields.error_code !== undefined) row.error_code = fields.error_code;
    if (fields.external !== undefined) row.external = fields.external;
    if (fields.before !== undefined) row.before = fields.before;
    if (fields.after !== undefined) row.after = fields.after;
    if (fields.extra !== undefined || carried.size > 0) {
      row.extra = { ...fields.extra, ...Object.fromEntries(carried) };
    }
    return fitExternalInRow(row);
  };

  /** `AUD-06e`: the handler's entries, for its invocation's own row and no other. */
  const ownExtra = (): { extra?: Record<string, AuditExtraValue> } =>
    extras.size === 0 ? {} : { extra: Object.fromEntries(extras) };

  /**
   * A wiring defect in what a handler adds to its row. Logged, since a handler
   * can catch the throw and its row then shows nothing of it; the line and the
   * error carry the reason, never the key or the value (`OBS-09`).
   */
  const refuseAnnotation = (member: AnnotationMember, reason: string, rule?: string): InternalError => {
    ports.logger.internal("audit_annotation_refused", {
      capability: cap.name,
      correlation_id: meta.correlation_id,
      member,
      reason,
    });
    return rule === undefined
      ? afterSettled(cap.name, member)
      : new InternalError(`${cap.name}: ctx.${member} ${rule}`);
  };

  /** The handler's row is built once it returns, so nothing is added from outside its run. */
  const annotationClosed = (member: AnnotationMember): InternalError | undefined => {
    if (life.settled) return refuseAnnotation(member, "after_settlement");
    if (!handlerRunning) {
      return refuseAnnotation(member, "outside_handler", "is callable only while the handler runs.");
    }
    return undefined;
  };

  /** One entry of `extra` (`AUD-06e`), refused under the member the handler called. */
  const addExtra = (member: "auditExtra" | "searchWriteNotOwed", key: string, value: unknown): void => {
    const closed = annotationClosed(member);
    if (closed !== undefined) throw closed;
    const fitted = fitAuditExtra(domain, key, value);
    if ("refused" in fitted) {
      throw refuseAnnotation(
        member,
        fitted.refused,
        member === "searchWriteNotOwed"
          ? "takes a reason that is a code: a string that is an identifier inside the length bound (AUD-06e)."
          : fitted.refused === "key_not_namespaced"
            ? `takes a key of the form ${domain}.<key>, lower snake case (AUD-06e).`
            : "takes a finite number, a boolean, null, or a string that is an identifier inside the length bound (AUD-06e).",
      );
    }
    if (!extras.has(key) && extraKeys() >= AUDIT_EXTRA_MAX_KEYS) {
      throw refuseAnnotation(
        member,
        "too_many_keys",
        member === "searchWriteNotOwed"
          ? `records its reason as one of the ${String(AUDIT_EXTRA_MAX_KEYS)} keys a row holds, and ctx.auditExtra has used them all (AUD-06e).`
          : `holds at most ${String(AUDIT_EXTRA_MAX_KEYS)} keys on one row (AUD-06e).`,
      );
    }
    extras.set(key, fitted.value);
  };

  const annotate: InvocationRecord["annotate"] = {
    auditExtra: (key, value) => {
      // The declaration's own key: a handler that wrote it would stand in for, or be replaced by, the reason.
      if (key === notOwedKey) {
        const closed = annotationClosed("auditExtra");
        if (closed !== undefined) throw closed;
        throw refuseAnnotation(
          "auditExtra",
          "key_reserved",
          `does not take ${notOwedKey}, which ctx.searchWriteNotOwed writes (AUD-06e).`,
        );
      }
      if (notificationKeys.includes(key)) {
        const closed = annotationClosed("auditExtra");
        if (closed !== undefined) throw closed;
        throw refuseAnnotation(
          "auditExtra",
          "key_reserved",
          `does not take ${key}, which the pipeline writes for the notifications a run stages (AUD-06e, NTF-10).`,
        );
      }
      addExtra("auditExtra", key, value);
    },
    searchWriteNotOwed: (reason) => {
      // The reason is a code and nothing else: a number or a boolean is a value of `extra`, and no reason.
      addExtra("searchWriteNotOwed", notOwedKey, typeof reason === "string" ? reason : Number.NaN);
      searchWriteNotOwed = true;
    },
    markIndeterminate: (external) => {
      const closed = annotationClosed("markIndeterminate");
      if (closed !== undefined) throw closed;
      const fitted = fitAuditExternal(external);
      if (fitted === undefined) {
        throw refuseAnnotation(
          "markIndeterminate",
          "external_malformed",
          "takes a provider name and the idempotency key the unobserved call was sent under, in API-13's grammar (AUD-08a).",
        );
      }
      // One-way, and the first unobserved call is the one the row names.
      unobserved ??= fitted;
    },
  };

  return {
    annotate,
    open: () => {
      handlerRunning = true;
    },
    close: () => {
      handlerRunning = false;
    },
    get unobserved() {
      return unobserved;
    },
    get searchWriteNotOwed() {
      return searchWriteNotOwed;
    },
    noteNotifications: (kinds) => {
      if (kinds.length === 0) return undefined;
      const [kindsKey, countKey] = notificationKeys as [string, string];
      // `AUD-06e`, `NTF-10`: the kinds and the count, never a recipient or a body.
      if (extraKeys() + 2 > AUDIT_EXTRA_MAX_KEYS) {
        ports.logger.internal("audit_annotation_refused", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          member: "notifications",
          reason: "too_many_keys",
        });
        return new InternalError(
          `${cap.name}: the notifications this run staged take two of the ${String(AUDIT_EXTRA_MAX_KEYS)} keys a row holds, and ctx.auditExtra has used them (AUD-06e, NTF-10).`,
        );
      }
      // The joined kinds are one `extra` value like any other: fitted to `AUD-06e`'s
      // bound here, not only by `define()`'s check on the declared kinds.
      const fitted = fitAuditExtra(domain, kindsKey, joinKinds(kinds));
      if ("refused" in fitted) {
        ports.logger.internal("audit_annotation_refused", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          member: "notifications",
          reason: fitted.refused,
        });
        return new InternalError(
          `${cap.name}: the notification kinds this run staged, joined, are not one value the row holds: ` +
            `at most ${String(AUDIT_EXTRA_VALUE_MAX)} characters, in the identifier grammar (AUD-06e, NTF-10).`,
        );
      }
      extras.set(kindsKey, fitted.value);
      extras.set(countKey, kinds.length);
      return undefined;
    },
    resourceId: (args) => {
      if (cap.resource_id === undefined) return undefined;
      try {
        return cap.resource_id(args as { input: never; output: never });
      } catch {
        ports.logger.internal("resource_id_extractor_threw", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
        });
        return undefined;
      }
    },
    carryAuthority: (authority) => {
      const keys = [[AUTHORITY_MODE_KEY, authority.mode], [ENVELOPE_ID_KEY, authority.envelope_id], [AUTHORITY_ID_KEY, authority.authority_id]] as const;
      for (const [key, value] of keys) {
        if (value === undefined) continue;
        // Fitted as any value is (`AUD-06e`); the key stays bare (`AUD-06f`).
        const fitted = fitAuditExtra(domain, `${domain}.${key}`, value);
        // The kernel's values are codes and ids; one outside `AUD-06e` is recorded as nothing, never as text.
        carried.set(key, "refused" in fitted ? null : fitted.value);
      }
    },
    row: (result, fields = {}) => envelope(result, fields),
    ownRow: (fields = {}) => {
      // `AUD-08`: the same row a thrown `Indeterminate` writes, for a call that returns.
      const outcome = unobserved === undefined ? undefined : indeterminateOutcome(unobserved);
      return envelope(outcome?.result ?? "success", {
        ...(outcome === undefined ? {} : { error_code: outcome.error_code, external: outcome.external }),
        ...fields,
        ...ownExtra(),
      });
    },
    errorRow: (err, own) => {
      const outcome = own && unobserved !== undefined ? indeterminateOutcome(unobserved) : auditOutcomeFor(err);
      return envelope(outcome.result, {
        error_code: outcome.error_code,
        ...(outcome.external === undefined ? {} : { external: outcome.external }),
        ...(own ? ownExtra() : {}),
      });
    },
  };
}

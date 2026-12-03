/**
 * `create_audit_entry` (service principals only, `kernel:audit.write`),
 * `settle_audit_quarantine` (service principals only, `kernel:audit.settle`),
 * `read_audit_log`, the console's one query path over the log (`AUD-12`), and
 * the admin pages' three reads over it:
 * `read_audit_feed`, `read_audit_filters` and `read_background_counts`.
 *
 * - Caller-supplied chain fields are refused at the emitter and at the
 *   kernel's door (`AUD-13`); a caller who sets `seq` or `hash` picks its chain.
 * - Idempotent on `id` (`AUD-01`), so a redelivery cannot loop the drain.
 * - The appended row and the pipeline's own row for the call share the
 *   invocation's unit, so the head lock (`AUD-13`) is held to its one commit
 *   and neither row outlives the other (`AUD-10`).
 * - The row's `app` must be the writer's `kernel.service_app_binding`
 *   (`bind_service_app`): an unbound writer and another app's row are `403`,
 *   so a stolen app credential cannot write under another app's name.
 *
 * SECURITY: the reserved `operator:` identities (`AUD-06d`) and `kernel.`
 * actions are refused at this network door. The write validator bounds the
 * bootstrap exception by the envelope's declared `app`, which is caller input,
 * so without this a service principal could forge a bootstrap or
 * `kernel.prune_audit_period` row. The kernel's own rows use the in-process
 * `appendAuditEntry`, which this does not touch.
 */

import { z } from "zod";
import { auditIngestRequestSchema, fitAuditExtra, resourceTypes } from "@yourfriendaaron/capability";
import type { AuditEnvelope, Registry } from "@yourfriendaaron/capability";
import {
  appendAuditEntry,
  AuditEnvelopeInvalid,
  createAuditStore,
  queryAuditLog,
  validateEnvelope,
} from "../../domain/audit.js";
import {
  FEED_DEFAULT_LIMIT,
  FEED_MAX_LIMIT,
  FEED_QUIET_ACTIONS,
  FEED_VIEWS,
  FEED_WHO_CLASSES,
  createFeedStore,
  readBackgroundCounts,
  readFeed,
  readFilterChoices,
} from "../../domain/audit-feed.js";
import type { FeedView } from "../../domain/audit-feed.js";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { unitOf } from "../unit.js";

export interface AuditCapabilityDeps {
  /**
   * The admin pages' own reads the people view leaves out; the package's list
   * (`FEED_QUIET_ACTIONS`) when absent. A composition whose pages add a read
   * (an app's access listing) passes the package's list and its own.
   */
  feedQuietActions?: readonly string[];
}

const auditResources = resourceTypes("kernel", "audit_log");

/** A prefix, not the exact markers, so a future operator subject is covered too. */
const RESERVED_OPERATOR_PREFIX = "operator:";

/** Shape-guarded: the candidate has not passed `validateEnvelope` yet. */
function reservedOperatorField(candidate: unknown): "principal" | "acting_for" | undefined {
  if (candidate === null || typeof candidate !== "object") return undefined;
  const record = candidate as { principal?: unknown; acting_for?: unknown };
  for (const field of ["principal", "acting_for"] as const) {
    const identity = record[field];
    if (identity === null || typeof identity !== "object") continue;
    const sub = (identity as { sub?: unknown }).sub;
    if (typeof sub === "string" && sub.startsWith(RESERVED_OPERATOR_PREFIX)) return field;
  }
  return undefined;
}

const RESERVED_ACTION_PREFIX = "kernel.";

/**
 * An app's outbox drain is the only caller: a person's or a delegated token
 * holding `kernel:audit.write` is refused before any row is written.
 */
function claimsReservedAction(candidate: unknown): boolean {
  if (candidate === null || typeof candidate !== "object") return false;
  const action = (candidate as { action?: unknown }).action;
  return typeof action === "string" && action.startsWith(RESERVED_ACTION_PREFIX);
}

/**
 * The body is the bare `AUD-06` envelope, parsed with the package's
 * `auditIngestRequestSchema`, the schema `createKernelAuditEmitter` builds it
 * through (`AUD-01`, `AUD-10`), so the two doors cannot drift apart; then
 * `validateEnvelope`, the in-process append's own check. The reserved-namespace
 * refusals live here rather than in `validateEnvelope`, which the in-process
 * append shares and whose rows legitimately use them.
 */
const envelopeInput = auditIngestRequestSchema.superRefine((candidate, ctx) => {
  const reserved = reservedOperatorField(candidate);
  if (reserved !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: [reserved, "sub"],
      message:
        `audit envelope: ${reserved}.sub is in the reserved "operator:" namespace, ` +
        `which only the in-process bootstrap may claim (AUD-06d)`,
    });
    return;
  }
  if (claimsReservedAction(candidate)) {
    ctx.addIssue({
      code: "custom",
      path: ["action"],
      message:
        `audit envelope: action is in the reserved "kernel." namespace, ` +
        `which only the kernel's own in-process emissions may claim`,
    });
    return;
  }
  try {
    validateEnvelope(candidate as AuditEnvelope);
  } catch (err) {
    // The refused field's path, never its value, reaches the 422 and the `input_refused` line.
    ctx.addIssue({
      code: "custom",
      path: err instanceof AuditEnvelopeInvalid ? [...err.path] : [],
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

export function declareAuditCapabilities(
  deps: AuditCapabilityDeps,
  registry: Registry,
): void {
  const quietActions = deps.feedQuietActions ?? FEED_QUIET_ACTIONS;
  registry.define({
    name: "create_audit_entry",
    title: "Append an audit row",
    summary: "Idempotently append one audit envelope to the platform's one log.",
    required_scope: "kernel:audit.write",
    audit_action: "kernel.create_audit_entry",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: auditResources.audit_log,
    resource_id_path: "id",
    concurrency: { none: true, reason: "append-only: there is no prior version to check" },
    surfaces: ["rest", "job", "cli"],
    // One call per audit row of every app invocation, so 120/minute is passed
    // routinely; a throttled drain delays attribution for every app (AUD-10).
    rate_limit: {
      none: true,
      reason:
        "service-principal-only outbox drain, one call per audit row of every app invocation; " +
        "a per-principal cap backs up the platform's one audit log (AUD-01, AUD-10)",
      reattest_by: "2027-09-01",
    },
    rest: { method: "POST", path: "/v1/audit/entries" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal (kernel.audit_writer).",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an app, or the envelope's app is not the one it is bound to.",
      },
      {
        code: "invalid_input",
        status: 422,
        when:
          "The body is not an AUD-06 envelope: a field fails validation or is unknown, it carries " +
          "kernel-assigned chain fields, or it claims a reserved operator: identity or kernel. action.",
      },
    ],
    input: envelopeInput,
    output: z.strictObject({
      outcome: z.enum(["inserted", "duplicate"]),
      id: z.string(),
      seq: z.number().optional(),
      hash: z.string().optional(),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "create_audit_entry");
      await callerApp(createServiceBindings(unit), ctx, { resource: "kernel.audit_writer", app: input.app });
      const result = await appendAuditEntry(createAuditStore(unit), input as AuditEnvelope);
      if (result.kind === "duplicate") {
        return { outcome: "duplicate" as const, id: result.id };
      }
      return { outcome: "inserted" as const, id: result.row.id, seq: result.row.seq, hash: result.row.hash };
    },
  });

  // An app's identifier-shaped fields, as `AUD-06e` holds them; `null` for one the row cannot hold.
  const settledField = (ctx: { auditExtra: (key: string, value: string | number | null) => void }, key: string, value: string): void => {
    const fitted = fitAuditExtra("kernel", key, value);
    ctx.auditExtra(key, "value" in fitted && fitted.value === value ? value : null);
  };

  registry.define({
    name: "settle_audit_quarantine",
    title: "Settle a quarantined audit row",
    summary:
      "Record in the platform's one log that an app settled a quarantined audit row the kernel can never accept, before the app takes it out of its quarantine backlog.",
    required_scope: "kernel:audit.settle",
    audit_action: "kernel.settle_audit_quarantine",
    // Each call writes its own row; the app keys it on a digest of the settlement, so a repeat replays the first (`API-13`).
    side_effects: ["write"],
    idempotency: "key",
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: auditResources.audit_log,
    resource_id_path: "id",
    concurrency: { none: true, reason: "append-only: the record is this invocation's own row, with no prior version" },
    surfaces: ["rest", "cli"],
    // One call per settled row, and a settle run names a backlog of hundreds:
    // a per-principal cap stops it part way, as it would the drain (AUD-10).
    rate_limit: {
      none: true,
      reason:
        "service-principal-only operator settle, one call per quarantined row of the app's own outbox; " +
        "a per-principal cap stops a settle run part way through the backlog (AUD-10)",
      reattest_by: "2027-09-01",
    },
    rest: { method: "POST", path: "/v1/audit/settlements", success: 200 },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal.",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an app.",
      },
    ],
    input: z.strictObject({
      // The refused envelope's app as it came, which may be missing or malformed: held as `null` where it does not fit.
      // The settlement is the caller's own binding's; its outbox holds only its rows.
      app: z.string().max(256),
      // The app's outbox key, the envelope id the kernel never took.
      id: z.string().min(1).max(256),
      // Read from the refused envelope, which may be the malformed one: held as `null` where it does not fit.
      action: z.string().max(256),
      correlation_id: z.string().max(256),
      staged_at: z.iso.datetime().max(40),
      status: z.number().int().min(100).max(599),
      // A ticket or bead id, never prose: an `AUD-06e` identifier.
      reason: z
        .string()
        .min(1)
        .max(128)
        .regex(/^(?!redacted:)[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "a settle reason is a reference: an identifier of at most 128 characters"),
    }),
    output: z.strictObject({
      outcome: z.literal("settled"),
      id: z.string(),
      // The app keeps it on the settled row: the way to this record.
      correlation_id: z.string(),
    }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "settle_audit_quarantine");
      const bound = await callerApp(createServiceBindings(unit), ctx, { resource: "kernel.audit_log" });
      ctx.auditExtra("kernel.settled_app", bound);
      settledField(ctx, "kernel.row_app", input.app);
      settledField(ctx, "kernel.row_action", input.action);
      settledField(ctx, "kernel.row_correlation_id", input.correlation_id);
      ctx.auditExtra("kernel.row_staged_at", new Date(input.staged_at).toISOString());
      ctx.auditExtra("kernel.refusal_status", input.status);
      ctx.auditExtra("kernel.settle_reason", input.reason);
      return { outcome: "settled" as const, id: input.id, correlation_id: ctx.correlation_id };
    },
  });

  registry.define({
    name: "read_audit_log",
    title: "Query the audit log",
    summary: "Cursor-paginated query over the platform's one audit log.",
    required_scope: "kernel:audit.read",
    audit_action: "kernel.read_audit_log",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: auditResources.audit_log,
    surfaces: ["rest", "cli"],
    rest: { method: "GET", path: "/v1/audit/entries" },
    failure_states: [],
    input: z.strictObject({
      correlation_id: z.string().max(64).optional(),
      principal_sub: z.string().max(128).optional(),
      app: z.string().max(64).optional(),
      action: z.string().max(128).optional(),
      from_ts: z.iso.datetime().max(40).optional(),
      to_ts: z.iso.datetime().max(40).optional(),
      // At most 15 digits: the store reads the cursor as a JavaScript number, exact below 2^53.
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      cursor: z.string().max(15).regex(/^\d{1,15}$/, "a log cursor is a sequence number").optional(),
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: z.strictObject({
      rows: z.array(
        z.strictObject({
          id: z.string(),
          seq: z.number(),
          prev_hash: z.string(),
          hash: z.string(),
          // Validated in full on the way in; out, only the pivot fields are
          // pinned so this is not a second copy of the write shape.
          envelope: z.looseObject({
            id: z.string(),
            ts: z.string(),
            app: z.string(),
            action: z.string(),
            result: z.enum(["success", "denied", "error", "indeterminate"]),
          }),
        }),
      ),
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      next_cursor: z.string().optional(),
    }),
    handler: async (input, ctx) => {
      const page = await queryAuditLog(createAuditStore(unitOf(ctx, "read_audit_log")), input);
      return {
        rows: page.rows.map((r) => ({
          id: r.id,
          seq: r.seq,
          prev_hash: r.prev_hash,
          hash: r.hash,
          envelope: { ...structuredClone(r.envelope) },
        })),
        ...(page.next_cursor !== undefined ? { next_cursor: page.next_cursor } : {}),
      };
    },
  });

  const actor = z.strictObject({
    kind: z.enum(["person", "operator", "service", "outsider", "unknown"]),
    label: z.string().nullable(),
  });
  // At most 15 digits: the store reads the cursor as a JavaScript number, exact below 2^53.
  const SEQ = z.string().max(15).regex(/^\d{1,15}$/, "a feed cursor is a sequence number");
  // 73: the longest id the pattern admits, an 8-letter prefix, the underscore and 64 characters.
  const SUBJECT = z.string().max(73).regex(/^[a-z]{2,8}_[0-9A-Za-z]{1,64}$/, "a kernel subject or service principal id");

  registry.define({
    name: "read_audit_feed",
    title: "Read the activity feed",
    summary:
      "Newest-first audit records in one view (people and changes, everything, or problems), each with who acted named and the record's identifiers and chain link.",
    required_scope: "kernel:audit.read",
    audit_action: "kernel.read_audit_feed",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: auditResources.audit_log,
    // The admin pages' read; the session cookie is its only way in. The
    // binding is the route's record: `rest` is not offered, so none is mounted.
    surfaces: ["ui"],
    rest: { method: "GET", path: "/v1/audit/feed" },
    failure_states: [],
    input: z.strictObject({
      view: z.enum(FEED_VIEWS as [FeedView, ...FeedView[]]).default("people"),
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      cursor: SEQ.optional(),
      since: SEQ.optional(),
      // Who acted, or for whom: one subject, or every operator or outsider.
      who: z.union([z.enum(FEED_WHO_CLASSES), SUBJECT]).optional(),
      app: z.string().max(64).regex(/^[a-z][a-z0-9_-]{0,63}$/, "an app name").optional(),
      // Contained in the action, or exactly a record, request or correlation id.
      find: z.string().trim().min(1).max(200).optional(),
      until_day: z.iso.date().optional(),
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      limit: z.number().int().min(1).max(FEED_MAX_LIMIT).default(FEED_DEFAULT_LIMIT),
    }),
    output: z.strictObject({
      rows: z.array(
        z.strictObject({
          id: z.string(),
          seq: z.number(),
          ts: z.string(),
          app: z.string(),
          action: z.string(),
          surface: z.string(),
          result: z.enum(["success", "denied", "error", "indeterminate"]),
          denied_reason: z.string().nullable(),
          error_code: z.string().nullable(),
          change: z.boolean(),
          principal: actor,
          acting_for: actor.nullable(),
          request_id: z.string(),
          correlation_id: z.string(),
          source_ip: z.string().nullable(),
          client: z.string().nullable(),
          build_stamp: z.string(),
          resource_type: z.string(),
          resource_id: z.string().nullable(),
          grant: z.strictObject({ person: actor, role: z.string().nullable() }).nullable(),
          prev_hash: z.string(),
          hash: z.string(),
        }),
      ),
      // eslint-disable-next-line actionspace/page-pagination -- append-only log: a keyset cursor on seq is stable under concurrent appends; offset pages shift (doctrine-local DP-17)
      next_cursor: z.string().optional(),
    }),
    handler: async (input, ctx) => readFeed(createFeedStore(unitOf(ctx, "read_audit_feed")), input, {
      quiet_actions: quietActions,
    }),
  });

  registry.define({
    name: "read_audit_filters",
    title: "List the audit log's filter choices",
    summary:
      "The people and service principals the kernel can name and the apps the audit log holds, for the audit log page's who and app filters.",
    required_scope: "kernel:audit.read",
    audit_action: "kernel.read_audit_filters",
    side_effects: ["read"],
    confirmed_by: "none",
    // Restricted, as `read_audit_log` is: the two share `kernel:audit.read` (`JWT-15a`).
    data_class: "restricted",
    resource_type: auditResources.audit_log,
    // The admin pages' read; the session cookie is its only way in. The
    // binding is the route's record: `rest` is not offered, so none is mounted.
    surfaces: ["ui"],
    rest: { method: "GET", path: "/v1/audit/filters" },
    failure_states: [],
    input: z.strictObject({}),
    output: z.strictObject({
      people: z.array(z.strictObject({ subject: z.string(), label: z.string() })),
      services: z.array(z.strictObject({ id: z.string(), label: z.string() })),
      apps: z.array(z.string()),
    }),
    handler: async (_input, ctx) => readFilterChoices(createFeedStore(unitOf(ctx, "read_audit_filters"))),
  });

  registry.define({
    name: "read_background_counts",
    title: "Count a day's background work",
    summary:
      "One UTC day's service-principal job and hand-off records, counted per app and action with how many did not succeed.",
    required_scope: "kernel:audit.read",
    audit_action: "kernel.read_background_counts",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: auditResources.audit_log,
    // The admin home's read; the session cookie is its only way in. The
    // binding is the route's record: `rest` is not offered, so none is mounted.
    surfaces: ["ui"],
    rest: { method: "GET", path: "/v1/audit/background-counts" },
    failure_states: [],
    input: z.strictObject({ day: z.iso.date() }),
    output: z.strictObject({
      day: z.string(),
      jobs: z.array(
        z.strictObject({
          app: z.string(),
          action: z.string(),
          total: z.number().int().min(0),
          failed: z.number().int().min(0),
        }),
      ),
    }),
    handler: async (input, ctx) =>
      readBackgroundCounts(createFeedStore(unitOf(ctx, "read_background_counts")), input.day),
  });
}

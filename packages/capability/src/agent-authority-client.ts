// SECURITY: reads a cloud agent's authority from the kernel; a client that answered wrongly would admit an agent outside its envelope, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel's envelope and per-act token endpoints as the app's
 * `EnvelopePort` and `AgentTokenPort` (as-fsy.4). An app wires them into
 * `CapabilityRuntimePorts.agent_authority`; tests wire the in-memory ports
 * (`memory-agent-envelope.ts`, `memory-agent-token.ts`).
 *
 * - The envelope calls present the app's own kernel-issued service token,
 *   never the inbound caller's (`SEC-13`, `IDN-01`); the kernel names the app
 *   from it.
 * - Introspection is never cached: every admission and every live check reads
 *   the kernel's answer at that moment.
 * - No answer, a `429` or a `5xx` throws `KernelUnreachable`; any other
 *   refusal or a malformed answer throws a plain error. Callers fail closed on
 *   both.
 * - The token exchange authenticates as the cloud agent with its own client
 *   credentials and presents the request record (`IDN-04`, `IDN-07`); its
 *   secret is read per call and never logged (`SEC-05`).
 * - The mitigation drain's `list_mandates` and `open_mitigation_envelope`
 *   (`createKernelMitigationPort`, `CAP-31c`) ride the app's service token too.
 */

import { z } from "zod";
import { Conflict, DomainError, NotFound } from "./errors.js";
import type { MitigationKernelPort } from "./mitigation-drain.js";
import type { AgentTokenPort, EnvelopeIntrospection, EnvelopePort, WorkerEnvelope } from "./agent-ports.js";
import { KernelUnreachable } from "./agent-ports.js";
import { DATA_CLASS_ORDER } from "./data-class.js";
import { DEFAULT_KERNEL_FETCH_TIMEOUT_MS, unreachableStatus } from "./audit-client.js";
import { OutboundCallFailed, fetchWithDeadline } from "./fetch-with-deadline.js";
import type { Logger } from "./ports.js";

/** The kernel's REST paths for one envelope, under its origin. */
export const KERNEL_ENVELOPE_PATHS = {
  introspect: (envelope_id: string) => `/v1/agent-envelopes/${encodeURIComponent(envelope_id)}/introspect`,
  revoke: (envelope_id: string) => `/v1/agent-envelopes/${encodeURIComponent(envelope_id)}/revoke`,
  // `CAP-31c`: the mitigation drain's two calls.
  list_mandates: "/v1/mandates",
  open_mitigation: "/v1/agent-envelopes/mitigation",
  /** `open_worker_envelope` (`IDN-14e`). */
  worker: "/v1/agent-envelopes/worker",
} as const;

/** `open_worker_envelope`'s answer. */
const WorkerEnvelopeSchema = z.object({
  envelope_id: z.string(),
  parent_envelope_id: z.string(),
  mode: z.enum(["on_request", "mandated", "own_account"]),
  authority_id: z.string(),
  capabilities: z.array(z.string()),
  read_set: z.object({ resource_types: z.array(z.string()), data_classes: z.array(z.enum(DATA_CLASS_ORDER)) }),
  expires_at: z.string(),
});

/** RFC 8693's grant type, which the request-record branch rides. */
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

const MandateStateSchema = z.enum(["draft", "active", "revoked", "replaced", "expired"]);

const CoveredEntrySchema = z.object({
  capability: z.string(),
  bounds: z.record(z.string(), z.unknown()),
  targets: z.array(z.object({ resource_type: z.string(), id: z.string(), snapshot_sha256: z.string() })),
  slots: z.array(z.object({ resource_type: z.string(), field: z.string() })),
  mitigation: z.array(z.string()),
});

const IntrospectionSchema = z.object({
  active: z.boolean(),
  envelope_id: z.string(),
  agent_sub: z.string(),
  mode: z.enum(["on_request", "mandated", "own_account"]),
  request_id: z.string(),
  requester_sub: z.string(),
  tenant: z.string(),
  capabilities: z.array(z.string()),
  read_set: z.object({
    resource_types: z.array(z.string()),
    data_classes: z.array(z.enum(DATA_CLASS_ORDER)),
  }),
  exp: z.number().int(),
  paused: z.boolean(),
  requester_roles: z.array(z.string()),
  required_roles: z.array(z.string()),
  // `IDN-14`: absent from a kernel that predates the modes; readers fall back to the fields above.
  authority_id: z.string().optional(),
  accountable_sub: z.string().optional(),
  accountable_roles: z.array(z.string()).optional(),
  // `IDN-13`: the agent's people, each when it has one; absent from a kernel that predates them.
  sponsor_sub: z.string().optional(),
  maintainer_sub: z.string().optional(),
  entries: z.array(CoveredEntrySchema).optional(),
  mandate: z
    .object({
      id: z.string(),
      state: MandateStateSchema,
      not_before: z.number().int(),
      not_after: z.number().int(),
      replacement: z.object({ id: z.string(), state: MandateStateSchema, entries: z.array(CoveredEntrySchema) }).optional(),
    })
    .optional(),
  // `CAP-31c`: a mitigation envelope's scope; dropped, the live check would read it as an ended mandate's.
  mitigation: z
    .object({
      reservation_id: z.string(),
      capabilities: z.array(z.string()),
      target: z.object({ resource_type: z.string(), id: z.string() }).optional(),
    })
    .optional(),
});

const TokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/** The kernel refused the exchange itself (`invalid_grant`, `invalid_client`): no retry makes it succeed. */
export class AgentTokenRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`The kernel refused the cloud agent's token exchange: status ${String(status)}, ${code}.`);
    this.name = "AgentTokenRefused";
    this.status = status;
    this.code = code;
  }
}

/** A parsed answer with each absent optional field left out, never present as `undefined`. */
function withoutAbsent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAbsent);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).map(([key, field]) => [key, withoutAbsent(field)]));
}

export interface KernelEnvelopeConfig {
  /** The kernel's origin, e.g. `https://kernel.example.test`. */
  kernel: string;
  /** The app's own service token, holding the introspection scope; called per call (`JWT-05`). */
  serviceToken: () => Promise<string>;
  /** Default 10 s (`DEFAULT_KERNEL_FETCH_TIMEOUT_MS`). */
  timeoutMs?: number;
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

export function createKernelEnvelopePort(config: KernelEnvelopeConfig): EnvelopePort {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;

  const post = async (path: string, body: unknown, correlation_id: string, target: string): Promise<Response> => {
    let token: string;
    try {
      token = await config.serviceToken();
    } catch (cause) {
      throw new KernelUnreachable("envelope", cause);
    }
    try {
      return await fetchWithDeadline(new URL(path, config.kernel), {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-correlation-id": correlation_id,
        },
        body: JSON.stringify(body),
        deadlineMs: timeoutMs,
        // Both are idempotent at the kernel: a read, and a revoke that keeps the first stamp.
        retry: { methods: "all" },
        target,
        correlationId: correlation_id,
        fetch: doFetch,
        logger: config.logger,
      });
    } catch (cause) {
      if (cause instanceof OutboundCallFailed) throw new KernelUnreachable("envelope", cause);
      throw cause;
    }
  };

  return {
    async introspect(args): Promise<EnvelopeIntrospection> {
      const response = await post(
        KERNEL_ENVELOPE_PATHS.introspect(args.envelope_id),
        {},
        args.correlation_id,
        "kernel_envelope_introspect",
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (unreachableStatus(response.status)) throw new KernelUnreachable("envelope");
        throw new Error(`Envelope introspection refused: status ${String(response.status)}.`);
      }
      const parsed = IntrospectionSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new Error("Envelope introspection malformed: the kernel's answer is not an introspection.");
      return withoutAbsent(parsed.data) as EnvelopeIntrospection;
    },
    async revoke(args): Promise<void> {
      const response = await post(
        KERNEL_ENVELOPE_PATHS.revoke(args.envelope_id),
        { reason: args.reason },
        args.correlation_id,
        "kernel_envelope_revoke",
      );
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) {
        if (unreachableStatus(response.status)) throw new KernelUnreachable("envelope");
        throw new Error(`Envelope revoke refused: status ${String(response.status)}.`);
      }
    },
    async openWorker(args): Promise<WorkerEnvelope> {
      const { correlation_id, ...body } = args;
      const response = await post(KERNEL_ENVELOPE_PATHS.worker, body, correlation_id, "kernel_envelope_open_worker");
      if (!response.ok) {
        const problem = (await response.json().catch(() => undefined)) as { code?: unknown; detail?: unknown } | undefined;
        if (unreachableStatus(response.status)) throw new KernelUnreachable("envelope");
        // The kernel's refusal is the caller's answer: a wider field, depth or fan-out (`IDN-14e`).
        throw new DomainError({
          code: typeof problem?.code === "string" ? problem.code : "internal_error",
          status: response.status,
          detail: typeof problem?.detail === "string" ? problem.detail : `The kernel refused the worker envelope: status ${String(response.status)}.`,
        });
      }
      const parsed = WorkerEnvelopeSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new Error("Worker envelope malformed: the kernel's answer is not an opened envelope.");
      const opened = parsed.data;
      return { ...opened, exp: Math.floor(new Date(opened.expires_at).getTime() / 1000) };
    },
  };
}

export interface KernelAgentTokenConfig {
  /** The kernel's `/token` endpoint. */
  tokenEndpoint: string;
  /** The cloud agent's client secret, read per exchange from where the host keeps it (`SEC-05`). */
  clientSecret: (agent_sub: string) => Promise<string>;
  /** Maps an act's target app to the audience the kernel lists for it (`JWT-16`); default the identity. */
  resourceFor?: (audience: string) => string;
  timeoutMs?: number;
  logger: Logger;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}

/**
 * The per-act exchange: the agent's client credentials, `envelope_id`, and
 * the founding record the envelope names (`request_id` on request,
 * `mandate_id` when mandated, neither in own account). The token's `sub` is
 * the agent, `act.sub` the accountable person (none in own account), and it
 * carries `envelope_id`.
 */
export function createKernelAgentTokenPort(config: KernelAgentTokenConfig): AgentTokenPort {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  const now = config.now ?? (() => new Date());
  return {
    async exchange(args) {
      let secret: string;
      try {
        secret = await config.clientSecret(args.agent_sub);
      } catch (cause) {
        throw new KernelUnreachable("token", cause);
      }
      const form = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: args.agent_sub,
        client_secret: secret,
        envelope_id: args.envelope_id,
        resource: config.resourceFor === undefined ? args.audience : config.resourceFor(args.audience),
      });
      // The founding record the envelope names, by mode; own account presents the envelope alone (`IDN-14d`).
      if (args.request_id !== undefined) form.set("request_id", args.request_id);
      if (args.mandate_id !== undefined) form.set("mandate_id", args.mandate_id);
      let response: Response;
      try {
        response = await fetchWithDeadline(config.tokenEndpoint, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
            "x-correlation-id": args.correlation_id,
          },
          body: form.toString(),
          deadlineMs: timeoutMs,
          // A repeat mints a second short-lived token and changes nothing else.
          retry: { methods: "all" },
          target: "kernel_agent_token",
          correlationId: args.correlation_id,
          fetch: doFetch,
          logger: config.logger,
        });
      } catch (cause) {
        if (cause instanceof OutboundCallFailed) throw new KernelUnreachable("token", cause);
        throw cause;
      }
      const issuedAt = Math.floor(now().getTime() / 1000);
      const answer: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        if (unreachableStatus(response.status)) throw new KernelUnreachable("token");
        // RFC 6749 §5.2's code alone, and only in its grammar: never the kernel's description.
        const error = typeof answer === "object" && answer !== null ? (answer as { error?: unknown }).error : undefined;
        const code = typeof error === "string" && /^[a-z_]{1,64}$/.test(error) ? error : "unknown";
        throw new AgentTokenRefused(response.status, code);
      }
      const parsed = TokenAnswerSchema.safeParse(answer);
      if (!parsed.success) throw new Error("Agent token answer malformed: no access_token and expires_in.");
      return { access_token: parsed.data.access_token, exp: issuedAt + parsed.data.expires_in };
    },
  };
}

const ReportedMitigationSchema = z.object({
  reservation_id: z.string(),
  agent_id: z.string(),
  capabilities: z.array(z.string()),
  target: z.object({ resource_type: z.string(), id: z.string() }).nullable(),
});

const MandatePageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      grantor_sub: z.string(),
      state: MandateStateSchema,
      open_mitigations: z.array(ReportedMitigationSchema).optional(),
    }),
  ),
  total_items: z.number().int().nonnegative(),
});

const OpenedSchema = z.object({ envelope_id: z.string().min(1), expires_at: z.string().min(1) });

/**
 * `CAP-31c`: `list_mandates` and `open_mitigation_envelope` as the mitigation
 * drain's `MitigationKernelPort`, under the app's own service token, which
 * holds the mandate-read and envelope-open scopes; the kernel names the app
 * from it. No answer, a `429` or a `5xx` throws `KernelUnreachable`; a `409`
 * on the open throws `Conflict` (the mitigation already closed); any other
 * refusal or a malformed answer throws a plain error.
 */
export function createKernelMitigationPort(config: KernelEnvelopeConfig): MitigationKernelPort {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;

  const call = async (url: URL, init: { method: "GET" | "POST"; body?: unknown }, correlation_id: string, target: string): Promise<Response> => {
    let token: string;
    try {
      token = await config.serviceToken();
    } catch (cause) {
      throw new KernelUnreachable("envelope", cause);
    }
    try {
      return await fetchWithDeadline(url, {
        method: init.method,
        headers: {
          accept: "application/json",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          authorization: `Bearer ${token}`,
          "x-correlation-id": correlation_id,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        deadlineMs: timeoutMs,
        // A read, and an open the kernel answers again while one is open.
        retry: { methods: "all" },
        target,
        correlationId: correlation_id,
        fetch: doFetch,
        logger: config.logger,
      });
    } catch (cause) {
      if (cause instanceof OutboundCallFailed) throw new KernelUnreachable("envelope", cause);
      throw cause;
    }
  };

  return {
    async listMandates(args) {
      const url = new URL(KERNEL_ENVELOPE_PATHS.list_mandates, config.kernel);
      url.searchParams.set("state", args.states.join(","));
      url.searchParams.set("page", String(args.page));
      url.searchParams.set("page_size", String(args.page_size));
      if (args.mitigations !== undefined) url.searchParams.set("mitigations", args.mitigations);
      const response = await call(url, { method: "GET" }, args.correlation_id, "kernel_list_mandates");
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (unreachableStatus(response.status)) throw new KernelUnreachable("envelope");
        throw new Error(`Mandate list refused: status ${String(response.status)}.`);
      }
      const parsed = MandatePageSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new Error("Mandate list malformed: the kernel's answer is not a page of mandates.");
      return withoutAbsent(parsed.data) as Awaited<ReturnType<MitigationKernelPort["listMandates"]>>;
    },
    async openMitigationEnvelope(args) {
      const response = await call(
        new URL(KERNEL_ENVELOPE_PATHS.open_mitigation, config.kernel),
        { method: "POST", body: { reservation_id: args.reservation_id } },
        args.correlation_id,
        "kernel_open_mitigation_envelope",
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (unreachableStatus(response.status)) throw new KernelUnreachable("envelope");
        if (response.status === 409) throw new Conflict("mitigation_closed", "The kernel holds this mitigation closed, or not due.");
        // A permanent refusal: the kernel shows this app no such reservation.
        if (response.status === 404) throw new NotFound("kernel.agent_ledger_reservation", args.reservation_id);
        throw new Error(`Mitigation envelope refused: status ${String(response.status)}.`);
      }
      const parsed = OpenedSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new Error("Mitigation envelope malformed: the kernel's answer names no envelope.");
      return { envelope_id: parsed.data.envelope_id, expires_at: parsed.data.expires_at };
    },
  };
}

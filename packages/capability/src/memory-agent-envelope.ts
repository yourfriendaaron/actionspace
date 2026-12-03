/**
 * An in-memory `EnvelopePort` for tests (as-fsy.4): envelopes a test sets,
 * an unknown id answering `active: false` as the kernel does, every call
 * recorded, and a switch that makes the kernel unreachable so a test proves
 * the caller fails closed.
 */
import type { EnvelopeIntrospection, EnvelopePort, EnvelopeRevokeReason, WorkerEnvelope, WorkerEnvelopeRequest } from "./agent-ports.js";
import { KernelUnreachable } from "./agent-ports.js";
import { Conflict, DomainError, NotFound } from "./errors.js";
import { WORKER_ENVELOPE_LIMITS, narrowWorkerEntries, narrowWorkerEnvelope } from "./worker-envelope.js";

export interface MemoryEnvelopePort extends EnvelopePort {
  /** Adds or replaces one envelope's answer. */
  set(envelope: EnvelopeIntrospection): void;
  /** Changes fields of a set envelope, as a pause, a demotion or an expiry would. */
  update(envelope_id: string, change: Partial<Omit<EnvelopeIntrospection, "envelope_id">>): void;
  /** While true, every call throws `KernelUnreachable`. */
  unreachable: boolean;
  readonly introspections: { envelope_id: string; correlation_id: string }[];
  readonly revocations: { envelope_id: string; reason: EnvelopeRevokeReason; correlation_id: string }[];
  /** Each worker envelope's orchestrator's (`IDN-14e`). */
  readonly parents: ReadonlyMap<string, string>;
  /** Every `openWorker` call, in order. */
  readonly workerOpens: WorkerEnvelopeRequest[];
  openWorker(args: WorkerEnvelopeRequest): Promise<WorkerEnvelope>;
}

/** The answer for an id the kernel does not hold: inactive, naming nothing. */
export function inactiveEnvelope(envelope_id: string): EnvelopeIntrospection {
  return {
    active: false,
    envelope_id,
    agent_sub: "",
    mode: "on_request",
    request_id: "",
    requester_sub: "",
    tenant: "",
    capabilities: [],
    read_set: { resource_types: [], data_classes: [] },
    exp: 0,
    paused: false,
    requester_roles: [],
    required_roles: [],
  };
}

export function createMemoryEnvelopePort(
  envelopes: readonly EnvelopeIntrospection[] = [],
  options: { now?: () => Date } = {},
): MemoryEnvelopePort {
  const now = options.now ?? (() => new Date());
  const held = new Map(envelopes.map((envelope) => [envelope.envelope_id, envelope]));
  const parents = new Map<string, string>();
  let workers = 0;
  const byTask = new Map<string, WorkerEnvelope>();
  /** The kernel's answer now: expiry applied, and a worker's standing bounded by its orchestrator's. */
  const answer = (envelope_id: string): EnvelopeIntrospection => {
    const envelope = held.get(envelope_id);
    if (envelope === undefined) return inactiveEnvelope(envelope_id);
    // Expiry is the kernel's to apply, at the moment it answers.
    const expired = envelope.exp <= Math.floor(now().getTime() / 1000);
    const own = expired ? { ...envelope, active: false } : envelope;
    const parent_id = parents.get(envelope_id);
    if (parent_id === undefined) return own;
    // Revoking, pausing or ending the orchestrator's envelope ends its workers' with it.
    const parent = answer(parent_id);
    return { ...own, active: own.active && parent.active, paused: own.paused || parent.paused };
  };
  const port: MemoryEnvelopePort = {
    unreachable: false,
    introspections: [],
    revocations: [],
    parents,
    workerOpens: [],
    set(envelope) {
      held.set(envelope.envelope_id, envelope);
    },
    update(envelope_id, change) {
      const current = held.get(envelope_id);
      if (current === undefined) throw new Error(`No envelope ${envelope_id} is set.`);
      held.set(envelope_id, { ...current, ...change });
    },
    async introspect(args) {
      port.introspections.push({ ...args });
      if (port.unreachable) throw new KernelUnreachable("envelope");
      return answer(args.envelope_id);
    },
    async revoke(args) {
      port.revocations.push({ ...args });
      if (port.unreachable) throw new KernelUnreachable("envelope");
      const envelope = held.get(args.envelope_id);
      if (envelope !== undefined) held.set(args.envelope_id, { ...envelope, active: false });
      for (const [worker, parent] of parents) {
        const child = held.get(worker);
        if (parent === args.envelope_id && child !== undefined) held.set(worker, { ...child, active: false });
      }
    },
    /** `open_worker_envelope` as the kernel answers it: depth 1, fan-out 10, every field a subset (`IDN-14e`). */
    async openWorker(args) {
      port.workerOpens.push({ ...args });
      if (port.unreachable) throw new KernelUnreachable("envelope");
      const parent = answer(args.parent_envelope_id);
      if (!parent.active) throw new NotFound("kernel.agent_envelope", args.parent_envelope_id);
      // A retried open of the same worker task answers the envelope it opened.
      const key = JSON.stringify([args.parent_envelope_id, args.task_id]);
      const opened = byTask.get(key);
      if (opened !== undefined) return opened;
      if (parents.has(args.parent_envelope_id)) {
        throw new Conflict("worker_cannot_delegate", "A worker task's envelope founds no further worker: depth is 1.");
      }
      const siblings = [...parents.values()].filter((id) => id === args.parent_envelope_id).length;
      if (siblings >= WORKER_ENVELOPE_LIMITS.fanout) {
        throw new Conflict("worker_fanout_reached", "The orchestrator already started its most worker tasks.");
      }
      const narrowed = narrowWorkerEnvelope(parent, { capabilities: args.capabilities, read_set: args.read_set, exp: args.exp });
      if (!narrowed.ok) {
        throw new DomainError({ code: "invalid_input", status: 422, detail: `A worker's ${narrowed.field} reaches past its orchestrator's.` });
      }
      // Mandated: each kept entry narrowed, which the worker's introspection answers (`IDN-14e`).
      let entries = parent.entries;
      if (parent.entries !== undefined || args.entries !== undefined) {
        const kept = narrowWorkerEntries(parent.entries ?? [], narrowed.capabilities, args.entries);
        if (!kept.ok) {
          throw new DomainError({ code: "invalid_input", status: 422, detail: `A worker's ${kept.field} for ${kept.capability} reaches past its orchestrator's.` });
        }
        entries = kept.entries;
      }
      workers += 1;
      const envelope_id = `${args.parent_envelope_id}_w${String(workers)}`;
      held.set(envelope_id, {
        ...parent,
        envelope_id,
        capabilities: narrowed.capabilities,
        read_set: narrowed.read_set,
        exp: narrowed.exp,
        ...(entries === undefined ? {} : { entries }),
      });
      parents.set(envelope_id, args.parent_envelope_id);
      const worker: WorkerEnvelope = {
        envelope_id,
        parent_envelope_id: args.parent_envelope_id,
        mode: parent.mode,
        authority_id: parent.authority_id ?? parent.request_id,
        capabilities: narrowed.capabilities,
        read_set: narrowed.read_set,
        exp: narrowed.exp,
      };
      byTask.set(key, worker);
      return worker;
    },
  };
  return port;
}

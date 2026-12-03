/**
 * The kernel side of a cloud agent's authority, in memory, for the dispatch
 * and held-effect drain suites (as-fsy.11): an envelope port a test demotes,
 * pauses, revokes or cuts off between calls, and an inbox that keeps what was
 * posted. The envelope port's own stub is the kernel-agents lane's; this one
 * exists so these suites code against the port, not against that work.
 */
import { KernelUnreachable } from "../src/index.js";
import type { AgentAdmission, EnvelopeIntrospection, EnvelopePort, InboxItemPost, InboxPort } from "../src/index.js";

export const ENVELOPE_ID = "env_01";
export const AGENT_SUB = "agt_watcher";
export const REQUESTER_SUB = "usr_alice";

/** A live envelope for `crm.create_firm`, its requester holding the one role it relied on. */
export function introspection(overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: ENVELOPE_ID,
    agent_sub: AGENT_SUB,
    mode: "on_request",
    request_id: "req_01",
    requester_sub: REQUESTER_SUB,
    tenant: "acme",
    capabilities: ["crm.create_firm"],
    read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
    exp: 4102444800,
    paused: false,
    requester_roles: ["crm.user"],
    required_roles: ["crm.user"],
    ...overrides,
  };
}

export interface MemoryEnvelope extends EnvelopePort {
  /** The answer `introspect` gives for `ENVELOPE_ID`; a test edits it between calls. */
  state: EnvelopeIntrospection;
  /** While true, `introspect` and `revoke` throw `KernelUnreachable`. */
  unreachable: boolean;
  readonly introspections: string[];
  readonly revocations: { envelope_id: string; reason: string }[];
  demote(): void;
  pause(): void;
  restore(): void;
}

export function memoryEnvelope(overrides: Partial<EnvelopeIntrospection> = {}): MemoryEnvelope {
  const introspections: string[] = [];
  const revocations: { envelope_id: string; reason: string }[] = [];
  const port: MemoryEnvelope = {
    state: introspection(overrides),
    unreachable: false,
    introspections,
    revocations,
    async introspect({ envelope_id }) {
      introspections.push(envelope_id);
      if (port.unreachable) throw new KernelUnreachable("envelope");
      if (envelope_id !== port.state.envelope_id) return { ...port.state, envelope_id, active: false };
      return { ...port.state };
    },
    async revoke({ envelope_id, reason }) {
      if (port.unreachable) throw new KernelUnreachable("envelope");
      revocations.push({ envelope_id, reason });
      if (envelope_id === port.state.envelope_id) port.state = { ...port.state, active: false };
    },
    demote() {
      port.state = { ...port.state, requester_roles: [] };
    },
    pause() {
      port.state = { ...port.state, paused: true };
    },
    restore() {
      port.state = { ...port.state, paused: false, requester_roles: [...port.state.required_roles] };
    },
  };
  return port;
}

export interface MemoryInbox extends InboxPort {
  readonly items: InboxItemPost[];
  /** While true, `post` throws `KernelUnreachable`. */
  unreachable: boolean;
}

/** Idempotent on (app, kind, ref_id), as the kernel's is. */
export function memoryInbox(): MemoryInbox {
  const items: InboxItemPost[] = [];
  const inbox: MemoryInbox = {
    items,
    unreachable: false,
    async post(item) {
      if (inbox.unreachable) throw new KernelUnreachable("inbox");
      const at = items.findIndex((seen) => seen.app === item.app && seen.kind === item.kind && seen.ref_id === item.ref_id);
      if (at === -1) items.push(item);
      return { inbox_item_id: `inb_${String(at === -1 ? items.length : at + 1)}` };
    },
  };
  return inbox;
}

export function admitted(state: EnvelopeIntrospection = introspection()): AgentAdmission {
  return { kind: "admitted", envelope: state };
}

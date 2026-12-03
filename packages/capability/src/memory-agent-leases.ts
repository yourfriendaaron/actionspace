/**
 * An in-memory `AgentLeaseStore` (`CAP-32`) for tests and the dev stack: the
 * semantics of `createPgAgentLeaseStore` in `@yourfriendaaron/runtime-pg`.
 * One row per target; every acquire, a re-acquire after a release too,
 * increments its fence; a release ends the hold and keeps the fence; a lease
 * past `expires_at` is free to any task.
 */
import type { AgentLeaseStore, AgentLeaseVerdict } from "./agent-ports.js";

export interface MemoryAgentLease {
  readonly resource_type: string;
  readonly resource_id: string;
  readonly task_id: string;
  readonly fence: number;
  readonly expires_at: Date;
}

export interface MemoryAgentLeaseStore extends AgentLeaseStore {
  /** Every target's row, held or not. */
  readonly rows: () => readonly MemoryAgentLease[];
  /** Every acquire, in order, with its verdict. */
  readonly acquires: { readonly task_id: string; readonly resource_id: string; readonly verdict: AgentLeaseVerdict }[];
}

export function createMemoryAgentLeaseStore(): MemoryAgentLeaseStore {
  const leases = new Map<string, MemoryAgentLease>();
  const keyOf = (resource_type: string, resource_id: string): string => JSON.stringify([resource_type, resource_id]);
  const acquires: MemoryAgentLeaseStore["acquires"] = [];
  return {
    rows: () => [...leases.values()],
    acquires,
    async acquire({ resource_type, resource_id, task_id, expires_at, now }) {
      const key = keyOf(resource_type, resource_id);
      const held = leases.get(key);
      let verdict: AgentLeaseVerdict;
      if (held !== undefined && held.task_id !== task_id && held.expires_at.getTime() > now.getTime()) {
        verdict = { ok: false, holder_task_id: held.task_id };
      } else {
        const fence = (held?.fence ?? 0) + 1;
        leases.set(key, { resource_type, resource_id, task_id, fence, expires_at });
        verdict = { ok: true, fence };
      }
      acquires.push({ task_id, resource_id, verdict });
      return verdict;
    },
    async release({ task_id, now }) {
      let released = 0;
      for (const [key, lease] of leases) {
        if (lease.task_id === task_id && lease.expires_at.getTime() > now.getTime()) {
          leases.set(key, { ...lease, expires_at: now });
          released += 1;
        }
      }
      return released;
    },
    async checkFence({ resource_type, resource_id, task_id, fence, now }) {
      const lease = leases.get(keyOf(resource_type, resource_id));
      return lease !== undefined && lease.task_id === task_id && lease.fence === fence && lease.expires_at.getTime() > now.getTime();
    },
  };
}

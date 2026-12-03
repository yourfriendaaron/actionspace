/**
 * An in-memory `HeldEffectStore` (as-fsy.11) for tests and the dev stack: the
 * semantics of `createPgHeldEffectStore` in `@yourfriendaaron/runtime-pg`.
 * `hold` is idempotent on the effect's idempotency key; `due` claims the
 * unresolved effects whose lease has passed, in turns by requester and oldest
 * first within each (`ARCH-22k`), and leases them for `lease_seconds`, so an
 * overlapping run takes none of them (`ARCH-22g`) and a held effect a run
 * re-checked waits behind the others. `indeterminate` effects are the
 * reconciliation drain's alone (`dueReconcile`, `CONN-19`).
 */
import type { HeldEffect, HeldEffectStore } from "./agent-ports.js";
import { HELD_EFFECT_DRAIN } from "./held-effect-drain.js";

interface Row {
  effect: HeldEffect;
  lease_until: Date;
  resolved?: { outcome: "sent" | "failed" | "indeterminate" | "abandoned"; at: Date };
}

export interface MemoryHeldEffectStore extends HeldEffectStore {
  /** Every row, resolved or not, in the order held. */
  readonly rows: readonly {
    readonly effect: HeldEffect;
    readonly resolved?: { readonly outcome: string; readonly at: Date };
  }[];
}

/** Takes due rows in turns by `requester_sub`, oldest first within each (`ARCH-22k`). */
function inTurnsByRequester<T extends { effect: HeldEffect }>(rows: readonly T[]): T[] {
  const oldestFirst = (a: T, b: T): number =>
    a.effect.held_at.getTime() - b.effect.held_at.getTime() || a.effect.held_id.localeCompare(b.effect.held_id);
  const seen = new Map<string, number>();
  const ranked = [...rows].sort(oldestFirst).map((row) => {
    const turn = seen.get(row.effect.requester_sub) ?? 0;
    seen.set(row.effect.requester_sub, turn + 1);
    return { row, turn };
  });
  ranked.sort((a, b) => a.turn - b.turn || oldestFirst(a.row, b.row));
  return ranked.map(({ row }) => row);
}

/** The default lease, the drain's own (`HELD_EFFECT_DRAIN.lease_seconds`), as the PostgreSQL store's is. */
export function createMemoryHeldEffectStore(options: { lease_seconds?: number } = {}): MemoryHeldEffectStore {
  const lease = (options.lease_seconds ?? HELD_EFFECT_DRAIN.lease_seconds) * 1000;
  const rows: Row[] = [];
  const find = (held_id: string): Row | undefined => rows.find((row) => row.effect.held_id === held_id);
  return {
    rows,
    async hold(effect) {
      if (rows.some((row) => row.effect.effect.idempotency_key === effect.effect.idempotency_key)) return;
      rows.push({ effect: { ...effect, effect: { ...effect.effect } }, lease_until: effect.held_at });
    },
    async due({ now, limit }) {
      const owed = rows.filter(
        (row) => row.resolved === undefined && row.effect.reason !== "indeterminate" && row.lease_until.getTime() <= now.getTime(),
      );
      const taken = inTurnsByRequester(owed).slice(0, limit);
      for (const row of taken) row.lease_until = new Date(now.getTime() + lease);
      return taken.map((row) => row.effect);
    },
    async dueReconcile({ now, limit, retry_seconds }) {
      if (!Number.isInteger(limit) || limit <= 0) return [];
      const owed = rows.filter(
        (row) => row.resolved === undefined && row.effect.reason === "indeterminate" && row.lease_until.getTime() <= now.getTime(),
      );
      const taken = inTurnsByRequester(owed).slice(0, limit);
      for (const row of taken) row.lease_until = new Date(now.getTime() + retry_seconds * 1000);
      return taken.map((row) => row.effect);
    },
    async markInboxPosted({ held_id, at }) {
      const row = find(held_id);
      if (row === undefined || row.effect.inbox_posted_at !== undefined) return;
      row.effect = { ...row.effect, inbox_posted_at: at };
    },
    async markIndeterminate({ held_id, at, reconcile_until }) {
      const row = find(held_id);
      if (row === undefined || row.resolved !== undefined || row.effect.reason === "indeterminate") return false;
      row.effect = { ...row.effect, reason: "indeterminate", reconcile_until };
      row.lease_until = at;
      return true;
    },
    async resolve({ held_id, outcome, at }) {
      const row = find(held_id);
      if (row === undefined || row.resolved !== undefined) return;
      row.resolved = { outcome, at };
    },
  };
}

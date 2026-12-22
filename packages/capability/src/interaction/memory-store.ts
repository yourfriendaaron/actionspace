/**
 * The interaction store in memory, for tests and examples. It keeps the
 * port's contract: every move is conditional, and a record is copied in and
 * out, so a caller's object never aliases the stored one. A write on a unit
 * `createMemoryDomainHandles` issued is undone when that unit rolls back, as
 * on a PostgreSQL transaction; on any other handle it stands at once.
 */
import { onMemoryHandleCommit } from "../memory-ports.js";
import { storedText } from "../stored-text.js";
import type { UnitHandle } from "../ports.js";
import type { InteractionRecord, InteractionStore } from "./interaction.js";

export interface MemoryInteractionStore extends InteractionStore {
  /** Every record, for a test's inspection. */
  readonly records: ReadonlyMap<string, InteractionRecord>;
}

const copy = (record: InteractionRecord): InteractionRecord => structuredClone(record);

export function createMemoryInteractionStore(): MemoryInteractionStore {
  const records = new Map<string, InteractionRecord>();
  /** Each open unit's undo steps, run newest first if it rolls back. */
  const undos = new WeakMap<object, (() => void)[]>();
  const put = (unit: UnitHandle, id: string, next: InteractionRecord | undefined): void => {
    const before = records.get(id);
    if (next === undefined) records.delete(id);
    else records.set(id, next);
    const undo = (): void => {
      if (before === undefined) records.delete(id);
      else records.set(id, before);
    };
    const handle = unit.handle;
    if (typeof handle !== "object" || handle === null) return;
    const steps = undos.get(handle);
    if (steps !== undefined) {
      steps.push(undo);
      return;
    }
    const opened = [undo];
    undos.set(handle, opened);
    onMemoryHandleCommit(
      handle,
      () => undos.delete(handle),
      () => {
        undos.delete(handle);
        for (const step of opened.reverse()) step();
      },
    );
  };
  return {
    records,
    async insert(unit, record) {
      if (records.has(record.id)) throw new Error("memory interaction store: a record with that id exists.");
      put(unit, record.id, { ...copy(record), spec: storedText(record.spec), answer: storedText(record.answer) });
    },
    async get(_unit, id) {
      const record = records.get(id);
      return record === undefined ? undefined : copy(record);
    },
    async issued(_unit, { subject, context_id, now }) {
      return [...records.values()]
        .filter((record) => record.subject === subject && record.context_id === context_id && record.status === "issued" && record.expires_at > now)
        .map(copy);
    },
    async answer(unit, { id, subject, now, answer }) {
      const record = records.get(id);
      if (record === undefined || record.subject !== subject || record.status !== "issued" || record.expires_at <= now) return false;
      put(unit, id, { ...record, status: "answered", answered_at: now, answer: storedText(answer) });
      return true;
    },
    async supersede(unit, { subject, context_id, except }) {
      let moved = 0;
      for (const record of [...records.values()]) {
        if (record.subject !== subject || record.context_id !== context_id || record.status !== "issued" || record.id === except) continue;
        put(unit, record.id, { ...record, status: "superseded" });
        moved += 1;
      }
      return moved;
    },
    async prune(unit, { before, limit }) {
      let deleted = 0;
      for (const record of [...records.values()]) {
        if (deleted >= limit) break;
        if (record.expires_at <= before) {
          put(unit, record.id, undefined);
          deleted += 1;
        }
      }
      return deleted;
    },
  };
}

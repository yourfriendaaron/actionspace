/**
 * The `lab` app's records: papers to reproduce, each naming the cloud agent
 * assigned to it, the repository its deposit goes to and the code bundles
 * and dataset files a run reads; the GPU allocations a reproduction holds,
 * which close on their own schedule; the run notes an agent owns; the
 * deposit requests filed; the repositories a mandate may name as targets;
 * and the relationship rows that decide who sees a paper (`AUTHZ-10`).
 * Journey J2 runs in the test tier, so the fixture keeps these in memory,
 * as `migrations/0004_lab.sql` lays them out in PostgreSQL; the handlers
 * reach them only through this interface.
 */
import type { AgentSandboxFile } from "@yourfriendaaron/capability";
import { LAB_NAMES } from "./names.js";

/** One relationship row: `subjectSub` holds `relation` on the paper (`AUTHZ-11`). */
export interface LabRelationRow {
  readonly resource: string;
  readonly id: string;
  readonly relation: string;
  readonly subjectSub: string;
}

/** A repository a deposit is filed with: the record a mandate entry pins as a target. */
export interface RepositoryRow {
  readonly id: string;
  readonly name: string;
}

export interface PaperRow {
  readonly id: string;
  readonly reference: string;
  readonly title: string;
  readonly doi: string;
  readonly licence: string;
  /** The cloud agent the paper is assigned to: the field the record-change route reads. */
  readonly assigned_agent_id: string;
  /** The repository the paper's deposit goes to, as recorded. */
  readonly repository_id: string;
  /** The code a run executes: one bundle per run. */
  readonly bundles: readonly string[];
  /** The dataset's files, handed to every run of the paper. */
  readonly dataset: readonly AgentSandboxFile[];
  /** The allocation its reproduction reserves. */
  readonly allocation_id: string;
  /** `CAP-22`: the record's version, which keys its record-change trigger. */
  readonly version: number;
}

export type AllocationState = "open" | "held" | "released";

/** A GPU allocation: held for its days once reserved, closing on its own at `ends_at`. */
export interface AllocationRow {
  readonly id: string;
  readonly paper_id: string;
  /** The vendor's rate, in micro-units of USD per day. */
  readonly rate_micro_per_day: number;
  readonly state: AllocationState;
  readonly holder_sub: string | null;
  readonly days: number;
  readonly ends_at: Date | null;
  /** `CAP-22`: bumped on every write, so a release never overwrites a newer change. */
  readonly version: number;
}

/** What one run left: a note its agent owns (`CAP-19` owner form). */
export interface RunNoteRow {
  readonly id: string;
  readonly paper_id: string;
  readonly owner_sub: string;
  readonly exit: number;
  readonly pruned: boolean;
}

/** A deposit request: one per paper, its slot values copied from the paper record. */
export interface DepositRequestRow {
  readonly id: string;
  readonly paper_id: string;
  readonly repository_id: string;
  readonly slots: Readonly<Record<string, string>>;
  readonly filed_by: string;
  readonly filed_at: Date;
}

/** The outward acts an agent stages for a person instead of doing (`CAP-30`, `SEC-21f`). */
export type StagedActCapability = typeof LAB_NAMES.file_deposit_request | typeof LAB_NAMES.reserve_gpu_allocation;

export type StagedActStatus = "staged" | "confirmed" | "refused" | "lapsed";

/** A staged act: the app's own record of what its confirmer is shown, and runs once they confirm it. */
export interface StagedActRow {
  readonly id: string;
  readonly capability: StagedActCapability;
  readonly paper_id: string;
  /** The act's input as it would run: the values the paper record holds, never the caller's words (`SEC-21a`). */
  readonly input: Readonly<Record<string, unknown>>;
  /** Hex sha-256 of the canonical `{ capability, input }`: the version the confirmer saw (`SEC-21e`). */
  readonly payload_hash: string;
  readonly rendered: string;
  /** The requester on request, the grantor mandated: whom `acting_for` names. */
  readonly recipient_sub: string;
  readonly requester_sub: string;
  readonly agent_sub: string;
  readonly deadline: Date;
  readonly status: StagedActStatus;
  readonly staged_at: Date;
  readonly settled_at?: Date;
  readonly settled_by?: string;
}

/** One changed paper, as the record-change read finds it (`DATA-14`). */
export interface PaperChange {
  readonly seq: number;
  readonly id: string;
  readonly version: number;
}

/** The paper fields a deposit may release: the typed slots a strict mandate lists (`IDN-15`). */
export const PAPER_SLOTS = ["title", "doi", "licence"] as const;
export type PaperSlot = (typeof PAPER_SLOTS)[number];

export interface LabStore {
  readonly papers: Map<string, PaperRow>;
  readonly repositories: Map<string, RepositoryRow>;
  readonly allocations: Map<string, AllocationRow>;
  readonly runNotes: Map<string, RunNoteRow>;
  readonly deposits: Map<string, DepositRequestRow>;
  readonly relations: LabRelationRow[];
  /** Every paper write, in order. */
  readonly changes: PaperChange[];
  /** Writes a paper, version 1, and records its change. */
  insertPaper(row: Omit<PaperRow, "version">): PaperRow;
  /** The allocation as of `now`: one held past its `ends_at` reads closed. */
  allocationAt(id: string, now: Date): AllocationRow | undefined;
  /** Holds an open allocation for `days`; one already held by the same subject answers as it is. */
  holdAllocation(id: string, change: { holder_sub: string; days: number; now: Date }): AllocationRow | undefined;
  /** Releases a held allocation at `expected_version`; `undefined` when it moved or is not held. */
  releaseAllocation(id: string, expected_version: number, now: Date): AllocationRow | undefined;
  insertRunNote(row: Omit<RunNoteRow, "pruned">): RunNoteRow;
  pruneRunNote(id: string): RunNoteRow | undefined;
  /** Inserts once per paper: a second filing answers the first. */
  insertDeposit(row: DepositRequestRow): { row: DepositRequestRow; inserted: boolean };
  depositFor(paperId: string): DepositRequestRow | undefined;
  readonly stagedActs: Map<string, StagedActRow>;
  /**
   * Stages an act once per capability and paper while one is open: the same
   * payload answers the open one; another payload is `undefined`, so a
   * staged act stays what its confirmer was shown (`SEC-21e`).
   */
  insertStagedAct(row: StagedActRow): StagedActRow | undefined;
  /** The worker tasks each orchestrator task started, by the orchestrator's task id: what `max_workers` counts. */
  readonly startedWorkers: Map<string, Set<string>>;
  /** Settles a staged act once; a settled one answers as it is. */
  settleStagedAct(id: string, change: { status: Exclude<StagedActStatus, "staged">; at: Date; by?: string }): StagedActRow | undefined;
}

export function createLabStore(): LabStore {
  const papers = new Map<string, PaperRow>();
  const repositories = new Map<string, RepositoryRow>();
  const allocations = new Map<string, AllocationRow>();
  const runNotes = new Map<string, RunNoteRow>();
  const deposits = new Map<string, DepositRequestRow>();
  const stagedActs = new Map<string, StagedActRow>();
  const startedWorkers = new Map<string, Set<string>>();
  const relations: LabRelationRow[] = [];
  const changes: PaperChange[] = [];
  const closedAt = (row: AllocationRow, now: Date): AllocationRow =>
    row.state === "held" && row.ends_at !== null && row.ends_at.getTime() <= now.getTime()
      ? { ...row, state: "released", holder_sub: null }
      : row;
  return {
    papers,
    repositories,
    allocations,
    runNotes,
    deposits,
    relations,
    changes,
    insertPaper(input) {
      const row: PaperRow = { ...input, version: 1 };
      papers.set(row.id, row);
      changes.push({ seq: changes.length + 1, id: row.id, version: row.version });
      return row;
    },
    allocationAt(id, now) {
      const row = allocations.get(id);
      return row === undefined ? undefined : closedAt(row, now);
    },
    holdAllocation(id, change) {
      const row = allocations.get(id);
      if (row === undefined) return undefined;
      const current = closedAt(row, change.now);
      if (current.state === "held") return current.holder_sub === change.holder_sub ? current : undefined;
      const held: AllocationRow = {
        ...current,
        state: "held",
        holder_sub: change.holder_sub,
        days: change.days,
        ends_at: new Date(change.now.getTime() + change.days * 24 * 3600 * 1000),
        version: current.version + 1,
      };
      allocations.set(id, held);
      return held;
    },
    releaseAllocation(id, expected_version, now) {
      const row = allocations.get(id);
      if (row === undefined) return undefined;
      const current = closedAt(row, now);
      if (current.state !== "held" || current.version !== expected_version) return undefined;
      const released: AllocationRow = { ...current, state: "released", holder_sub: null, ends_at: now, version: current.version + 1 };
      allocations.set(id, released);
      return released;
    },
    insertRunNote(input) {
      const row: RunNoteRow = { ...input, pruned: false };
      runNotes.set(row.id, row);
      return row;
    },
    pruneRunNote(id) {
      const row = runNotes.get(id);
      if (row === undefined) return undefined;
      const pruned = { ...row, pruned: true };
      runNotes.set(id, pruned);
      return pruned;
    },
    insertDeposit(row) {
      const held = [...deposits.values()].find((deposit) => deposit.paper_id === row.paper_id);
      if (held !== undefined) return { row: held, inserted: false };
      deposits.set(row.id, row);
      return { row, inserted: true };
    },
    depositFor(paperId) {
      return [...deposits.values()].find((deposit) => deposit.paper_id === paperId);
    },
    stagedActs,
    startedWorkers,
    insertStagedAct(row) {
      // A staged act past its deadline lapsed: it no longer occupies the slot.
      for (const [id, one] of stagedActs) {
        if (one.status === "staged" && one.deadline.getTime() <= row.staged_at.getTime()) stagedActs.set(id, { ...one, status: "lapsed", settled_at: row.staged_at });
      }
      const open = [...stagedActs.values()].find((one) => one.status === "staged" && one.capability === row.capability && one.paper_id === row.paper_id);
      if (open !== undefined) return open.payload_hash === row.payload_hash ? open : undefined;
      stagedActs.set(row.id, row);
      return row;
    },
    settleStagedAct(id, change) {
      const row = stagedActs.get(id);
      if (row === undefined || row.status !== "staged") return row;
      const settled: StagedActRow = { ...row, status: change.status, settled_at: change.at, ...(change.by === undefined ? {} : { settled_by: change.by }) };
      stagedActs.set(id, settled);
      return settled;
    },
  };
}

/** Who holds `relation` on the paper. */
export function relatedTo(store: LabStore, paperId: string, relation: string): string[] {
  return store.relations
    .filter((row) => row.resource === LAB_NAMES.resource_paper && row.id === paperId && row.relation === relation)
    .map((row) => row.subjectSub);
}

/** The papers written after `afterSeq`, oldest first: the record-change read a trigger source takes (`DATA-14`). */
export function paperChanges(store: LabStore, afterSeq: number): readonly PaperChange[] {
  return store.changes.filter((change) => change.seq > afterSeq);
}

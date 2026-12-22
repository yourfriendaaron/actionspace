/**
 * In-memory runtime ports for tests and examples, shipped from the public
 * test kit (`./testing`). Each one keeps the behaviour of its
 * `@yourfriendaaron/runtime-pg` counterpart that a caller can observe: the
 * same windows, refusals, leases and commit boundary, held to it by one
 * shared port-contract suite that runs over both (`AUD-10`, `API-13`,
 * `CAP-17`, `CAP-18`, `DATA-05`, `DATA-14`). Nothing here is durable or
 * shared between processes; never wire it into a running app.
 */

import type { AuditEmitter, AuditEnvelope, AuditExternalRef } from "./audit.js";
import { mergeLogEvents, permittedLogFields } from "./log-events.js";
import { reportedMicroUnits } from "./invocation-context.js";
import type { LogEventCatalog } from "./log-events.js";
import type {
  AuditOutboxDrain,
  AuditQuarantineBacklog,
  StagedAuditRow,
} from "./audit-client.js";
import { storedText } from "./stored-text.js";
import type { SpendCap } from "./descriptor.js";
import type {
  EffectContext,
  EffectOutcome,
  EffectPrincipal,
  EffectResult,
  ExternalEffect,
  ReportedSpend,
} from "./invocation-context.js";
import type {
  AuditOutbox,
  BudgetKey,
  BudgetLedger,
  CapabilityRuntimePorts,
  ChangeMarkStore,
  DomainHandles,
  EffectIntent,
  EffectRefusal,
  EffectsPort,
  KeptIntent,
  ReconcileAnswer,
  ReconciledSent,
  FreezeStore,
  IdempotencyClaim,
  IdempotencyStore,
  Logger,
  RateLimiter,
  RelationStore,
  UnitOfWork,
} from "./ports.js";

type Clock = () => Date;

/** What runs when an open unit commits, and when it rolls back, for the units `createMemoryDomainHandles` issued. */
const unitWork = new WeakMap<UnitOfWork, { commit: (() => void)[]; rollback: (() => void)[] }>();
/** Every unit `createMemoryDomainHandles` issued, open or ended. */
const issuedUnits = new WeakSet<UnitOfWork>();

/**
 * Runs `work` when `unit` commits, `undo` if it rolls back. A unit that
 * ended is refused, as runtime-pg refuses a statement on an ended unit. With
 * no unit, or one a test built itself, whose commit this module cannot see,
 * `work` runs now: the one place these ports are looser than runtime-pg,
 * which refuses a handle it did not issue.
 */
function onCommit(unit: UnitOfWork | undefined, work: () => void, undo?: () => void): void {
  if (unit === undefined || !issuedUnits.has(unit)) {
    work();
    return;
  }
  const pending = unitWork.get(unit);
  if (pending === undefined) throw new Error("memory runtime ports: this unit of work has ended.");
  pending.commit.push(work);
  if (undo !== undefined) pending.rollback.push(undo);
}

/** The unit each issued handle belongs to, for a store that reaches its unit only through `ctx.db`. */
const unitsByHandle = new WeakMap<object, UnitOfWork>();

/**
 * Runs `work` when the unit whose handle is `handle` commits, `undo` if it
 * rolls back, as `onCommit` does for a unit; a handle no unit here issued
 * runs `work` now. A read-only unit refuses the write at once, as
 * runtime-pg's `BEGIN READ ONLY` refuses the statement, so a store that
 * reaches its unit only through `ctx.db` cannot write past a capability
 * whose side effects declare no write.
 */
export function onMemoryHandleCommit(handle: unknown, work: () => void, undo?: () => void): void {
  const unit = typeof handle === "object" && handle !== null ? unitsByHandle.get(handle) : undefined;
  if (unit !== undefined && unit.read_only) {
    throw new Error("memory runtime ports: this unit of work is read-only; a write is refused.");
  }
  onCommit(unit, work, undo);
}

// --- Domain handles -------------------------------------------------------

/** One unit the in-memory handle provider opened, and how it ended. */
export interface MemoryUnitRecord {
  readonly domain: string;
  readonly read_only: boolean;
  /** An object, one per unit (`CAP-20`). */
  readonly handle: { readonly uow: string };
  ended: "commit" | "rollback" | undefined;
}

/**
 * Units of work (`DATA-05`, `DATA-14`): what an outbox row or an idempotency
 * completion staged on a unit takes effect when it commits and never after a
 * rollback, as on a PostgreSQL transaction. A unit ends once.
 */
export function createMemoryDomainHandles(units: MemoryUnitRecord[] = []): DomainHandles {
  return {
    begin: async ({ domain, read_only }) => {
      const record: MemoryUnitRecord = {
        domain,
        read_only,
        handle: { uow: `uow_${String(units.length + 1)}` },
        ended: undefined,
      };
      units.push(record);
      const end = async (how: "commit" | "rollback"): Promise<void> => {
        if (record.ended !== undefined) return;
        record.ended = how;
        const work = unitWork.get(unit) ?? { commit: [], rollback: [] };
        unitWork.delete(unit);
        for (const run of how === "commit" ? work.commit : work.rollback) run();
      };
      const unit: UnitOfWork = {
        domain,
        read_only,
        handle: record.handle,
        commit: () => end("commit"),
        rollback: () => end("rollback"),
      };
      unitWork.set(unit, { commit: [], rollback: [] });
      issuedUnits.add(unit);
      unitsByHandle.set(record.handle, unit);
      return unit;
    },
  };
}

// --- Audit ----------------------------------------------------------------

/** One envelope the in-memory outbox took, and whether it rode a unit. */
export interface MemoryStagedRow {
  readonly envelope: AuditEnvelope;
  readonly atomic: boolean;
}

export interface MemoryAuditOutbox {
  /** The pipeline's port: write-only (`AUD-11`). */
  readonly outbox: AuditOutbox;
  /** The drain's reader over the same rows, never part of the ports bag (`AUD-11`). */
  readonly drain: AuditOutboxDrain;
  /** Every `stage` call, committed or not, in order. */
  readonly staged: MemoryStagedRow[];
}

/**
 * The audit outbox (`AUD-10`): a row staged on a unit joins the queue when
 * the unit commits; `pending` is undelivered, unquarantined rows, oldest
 * staged first; a quarantined row is kept and counted, never edited.
 */
export function createMemoryAuditOutbox(options: { now?: Clock; staged?: MemoryStagedRow[] } = {}): MemoryAuditOutbox {
  const now = options.now ?? (() => new Date());
  const staged = options.staged ?? [];
  const queue: { row: StagedAuditRow; delivered: boolean; quarantined: boolean }[] = [];
  /** Ids staged and not rolled back: the outbox's primary key. */
  const taken = new Set<string>();
  return {
    staged,
    outbox: {
      stage: async ({ envelope, unit }) => {
        if (taken.has(envelope.id)) {
          throw new Error(`memory outbox: an envelope with id ${envelope.id} is already staged.`);
        }
        const row: StagedAuditRow = { id: envelope.id, envelope, staged_at: now().toISOString() };
        onCommit(
          unit,
          () => {
          queue.push({ row, delivered: false, quarantined: false });
          // Oldest staged first, then by id, as the PostgreSQL reader orders.
            queue.sort((a, b) =>
              a.row.staged_at === b.row.staged_at ? (a.row.id < b.row.id ? -1 : 1) : a.row.staged_at < b.row.staged_at ? -1 : 1,
            );
          },
          () => {
            taken.delete(envelope.id);
          },
        );
        taken.add(envelope.id);
        staged.push({ envelope, atomic: unit !== undefined });
      },
    },
    drain: {
      pending: async (limit) =>
        queue
          .filter((held) => !held.delivered && !held.quarantined)
          .slice(0, limit)
          .map((held) => held.row),
      markDelivered: async (id) => {
        const held = queue.find((entry) => entry.row.id === id);
        if (held !== undefined) held.delivered = true;
      },
      markQuarantined: async (id) => {
        const held = queue.find((entry) => entry.row.id === id);
        if (held !== undefined && !held.delivered) held.quarantined = true;
      },
      quarantineBacklog: async (): Promise<AuditQuarantineBacklog> => {
        const set = queue.filter((held) => held.quarantined && !held.delivered);
        return { count: set.length, oldest_staged_at: set[0]?.row.staged_at ?? null };
      },
    },
  };
}

/** An emitter that keeps each envelope it is handed, standing in for the kernel's audit endpoint. */
export function createMemoryAuditEmitter(rows: AuditEnvelope[] = []): AuditEmitter & { readonly rows: AuditEnvelope[] } {
  return {
    rows,
    emit: async (envelope) => {
      rows.push(envelope);
    },
  };
}

// --- Idempotency ----------------------------------------------------------

/** One call the in-memory idempotency store saw. */
export interface MemoryKeyCall {
  op: "claim" | "complete" | "release";
  capability: string;
  principalSub: string;
  key: string;
  intent_hash?: string;
  atomic?: boolean;
}

/** What the store holds for one key. A test may seed one to make the next claim a replay. */
export interface MemoryHeldKey {
  intent_hash: string;
  status: "in_flight" | "completed";
  output?: unknown;
  /** Absent on a record a store wrote without the field. */
  unobserved?: AuditExternalRef | null;
  /** A mandated act's standing; absent on a record without one. */
  mandate?: { within: boolean } | null;
  /** Absent on a seeded record, which then no `complete` or `release` matches. */
  claim_token?: string;
  /** Epoch ms; absent, the lease never lapses. */
  lease_expires_ms?: number;
  /** Epoch ms; absent, the response is held past any retention. */
  completed_ms?: number;
}

/** The key under which the in-memory store holds a claim. */
export function memoryKeyOf(capability: string, principalSub: string, key: string): string {
  return `${capability}\u0000${principalSub}\u0000${key}`;
}

export interface MemoryIdempotencyOptions {
  now?: Clock;
  /** Before a duplicate may take the claim over. Default 60, as runtime-pg's. */
  lease_seconds?: number;
  /** Replay window for a completed response. Default and floor 86400 (`API-13`). */
  retention_seconds?: number;
  held?: Map<string, MemoryHeldKey>;
  calls?: MemoryKeyCall[];
}

/**
 * The idempotency store (`API-13`, `CAP-23`). A claim takes a new key, an
 * expired lease or a completed response past retention; otherwise it reports
 * what is held. `complete` and `release` must present the claim's token on an
 * in-flight record, and throw otherwise; `complete` on a unit takes effect at
 * its commit. A completed response is never released.
 */
export function createMemoryIdempotencyStore(options: MemoryIdempotencyOptions = {}): IdempotencyStore {
  const now = options.now ?? (() => new Date());
  const leaseSeconds = options.lease_seconds ?? 60;
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1) {
    throw new Error("memory idempotency store: lease_seconds must be a whole number of seconds >= 1.");
  }
  const leaseMs = leaseSeconds * 1000;
  const retentionSeconds = options.retention_seconds ?? 86_400;
  if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 86_400) {
    throw new Error("memory idempotency store: retention_seconds must be a whole number >= 86400 (API-13).");
  }
  const retentionMs = retentionSeconds * 1000;
  const held = options.held ?? new Map<string, MemoryHeldKey>();
  const calls = options.calls ?? [];
  const lost = (op: "complete" | "release", capability: string): Error =>
    new Error(`memory idempotency store: ${op} for "${capability}" matched no claim held by this token.`);

  return {
    claim: async ({ capability, principalSub, key, intent_hash }): Promise<IdempotencyClaim> => {
      calls.push({ op: "claim", capability, principalSub, key, intent_hash });
      const id = memoryKeyOf(capability, principalSub, key);
      const at = now().getTime();
      const existing = held.get(id);
      const takeable =
        existing === undefined ||
        (existing.status === "in_flight" && existing.lease_expires_ms !== undefined && existing.lease_expires_ms <= at) ||
        (existing.status === "completed" && existing.completed_ms !== undefined && existing.completed_ms <= at - retentionMs);
      if (takeable) {
        const claim_token = globalThis.crypto.randomUUID();
        held.set(id, { intent_hash, status: "in_flight", claim_token, lease_expires_ms: at + leaseMs });
        return { status: "claimed", claim_token };
      }
      if (existing.status === "completed") {
        return {
          status: "completed",
          intent_hash: existing.intent_hash,
          output: existing.output,
          ...(existing.unobserved === undefined ? {} : { unobserved: existing.unobserved }),
          ...(existing.mandate === undefined ? {} : { mandate: existing.mandate }),
        };
      }
      return { status: "in_flight", intent_hash: existing.intent_hash };
    },
    complete: async ({ capability, principalSub, key, claim_token, output, unobserved, mandate, unit }) => {
      calls.push({ op: "complete", capability, principalSub, key, atomic: unit !== undefined });
      const id = memoryKeyOf(capability, principalSub, key);
      const existing = held.get(id);
      if (existing?.status !== "in_flight" || existing.claim_token !== claim_token) throw lost("complete", capability);
      // A copy, as a row of JSON is: the caller's later edits never reach the stored response.
      // `undefined` is stored as JSON `null`, as a jsonb column holds it.
      const stored = output === undefined ? null : storedText(JSON.parse(JSON.stringify(output)) as unknown);
      const at = now().getTime();
      onCommit(unit, () => {
        if (held.get(id) !== existing) return;
        held.set(id, {
          intent_hash: existing.intent_hash,
          status: "completed",
          output: stored,
          ...(unobserved === undefined ? {} : { unobserved: storedText(unobserved) }),
          ...(mandate === undefined ? {} : { mandate: { ...mandate } }),
          claim_token,
          completed_ms: at,
        });
      });
    },
    release: async ({ capability, principalSub, key, claim_token }) => {
      calls.push({ op: "release", capability, principalSub, key });
      const id = memoryKeyOf(capability, principalSub, key);
      const existing = held.get(id);
      if (existing?.status !== "in_flight" || existing.claim_token !== claim_token) throw lost("release", capability);
      held.delete(id);
    },
  };
}

// --- Rate limiter ---------------------------------------------------------

const TIER_FORM = /^(\d+)\/(second|minute|hour|day)$/;
const UNIT_SECONDS: Readonly<Record<string, number>> = { second: 1, minute: 60, hour: 3600, day: 86_400 };

/** `CAP-17`'s grammar: one to three `<n>/<unit>` tiers, no unit twice. */
function parseTiers(limit: string): { limit: number; window_ms: number }[] {
  const segments = limit.split(",");
  if (segments.length > 3) throw new Error(`Rate limit "${limit}" declares more than 3 tiers (CAP-17).`);
  const units = new Set<string>();
  return segments.map((segment) => {
    const match = TIER_FORM.exec(segment.trim());
    const count = Number(match?.[1]);
    const unit = match?.[2];
    const seconds = unit === undefined ? undefined : UNIT_SECONDS[unit];
    if (unit === undefined || seconds === undefined || !Number.isSafeInteger(count) || count < 1 || units.has(unit)) {
      throw new Error(`Rate limit "${limit}" is not CAP-17's "<N>/<unit>" grammar.`);
    }
    units.add(unit);
    return { limit: count, window_ms: seconds * 1000 };
  });
}

/**
 * The rate limiter (`CAP-17`): sliding windows over a log of admits per
 * capability and principal. A refused take admits nothing and says how long
 * until the admit that frees a slot leaves its window, at least one second
 * (`API-17`). An admit exactly a window old has left it.
 */
export function createMemoryRateLimiter(options: { now?: Clock } = {}): RateLimiter {
  const now = options.now ?? (() => new Date());
  const admits = new Map<string, number[]>();
  return {
    take: async ({ capability, principalSub, limit }) => {
      const tiers = parseTiers(limit);
      const id = memoryKeyOf(capability, principalSub, "");
      const at = now().getTime();
      const longest = Math.max(...tiers.map((tier) => tier.window_ms));
      const log = (admits.get(id) ?? []).filter((admitted) => admitted > at - longest);
      const waits: number[] = [];
      for (const tier of tiers) {
        const inWindow = log.filter((admitted) => admitted > at - tier.window_ms);
        if (inWindow.length < tier.limit) continue;
        const leaving = inWindow[inWindow.length - tier.limit] ?? at;
        waits.push((leaving + tier.window_ms - at) / 1000);
      }
      if (waits.length === 0) log.push(at);
      admits.set(id, log);
      if (waits.length === 0) return { allowed: true };
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil(Math.max(...waits))) };
    },
  };
}

// --- Budget ledger --------------------------------------------------------

/** One spend the in-memory ledger recorded. */
export interface MemorySpend {
  capability: string;
  principalSub: string;
  /** The owner bucket it counts against; absent, the principal's own. */
  bucket?: string;
  spend: ReportedSpend;
}

const MICRO_PER_MINOR = 1_000_000n;

/** An amount in micro-units of a minor unit (`DATA-12`), as `reportedMicroUnits` counts it, or it throws. */
function microUnits(value: number | string, what: string): bigint {
  const micro = reportedMicroUnits(value);
  if (micro === undefined) {
    throw new Error(`memory budget ledger: ${what} is not a non-negative amount of minor units, a string exact to six decimal places (DATA-12).`);
  }
  return micro;
}

/** A cap is whole minor units: a safe integer. */
function capMicroUnits(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`memory budget ledger: spend cap ${String(value)} is not a non-negative whole number of minor units (DATA-12).`);
  }
  return BigInt(value) * MICRO_PER_MINOR;
}

/**
 * The budget ledger (`CAP-18`): spend per capability, principal, owner bucket,
 * UTC day and currency in micro-units (`DATA-12`); a key without a bucket
 * sums the principal's buckets, and the principal-wide key sums the same rows.
 * `hasRoom` reads and never reserves.
 */
export function createMemoryBudgetLedger(options: { now?: Clock; spend?: MemorySpend[] } = {}): BudgetLedger {
  const now = options.now ?? (() => new Date());
  const recorded = options.spend ?? [];
  const totals = new Map<string, bigint>();
  const day = (): string => now().toISOString().slice(0, 10);
  return {
    hasRoom: async ({ key, principalSub, cap }: { key: BudgetKey; principalSub: string; cap: SpendCap }) => {
      const ceiling = capMicroUnits(cap.per_principal_per_day);
      const today = day();
      let total = 0n;
      for (const [id, amount] of totals) {
        const [capability, sub, bucket, window, currency] = id.split("\u0000");
        if (sub !== principalSub || window !== today || currency !== cap.currency) continue;
        if ("capability" in key && capability !== key.capability) continue;
        if (key.bucket !== undefined && bucket !== key.bucket) continue;
        total += amount;
      }
      return total < ceiling;
    },
    record: async ({ capability, principalSub, bucket, spend }) => {
      const amount = microUnits(spend.amount, "reported spend");
      recorded.push({ capability, principalSub, ...(bucket === undefined ? {} : { bucket }), spend });
      const id = [capability, principalSub, bucket ?? principalSub, day(), spend.currency].join("\u0000");
      totals.set(id, (totals.get(id) ?? 0n) + amount);
    },
  };
}

// --- Change marks ---------------------------------------------------------

/** One change mark the in-memory store committed: the writing unit's type and a stand-in transaction id. */
export interface MemoryChangeMark {
  readonly resource_type: string;
  readonly xid: bigint;
  readonly at: Date;
}

/** The marks' in-memory read and write side, with what a test seeds and reads back (`DATA-14`). */
export interface MemoryChangeMarks extends ChangeMarkStore {
  /** Committed marks only; a rolled-back write adds none. */
  readonly marks: MemoryChangeMark[];
  /** The largest transaction id a prune has removed. */
  watermark(): bigint;
  /** Removes marks at or before `before`, then raises the watermark to the largest transaction id it removed, never above, as runtime-pg's prune does. */
  prune(before: Date): number;
}

/**
 * The change marks in memory: a mark lands when its unit commits and never
 * after a rollback, as on a PostgreSQL transaction; a transaction id is a
 * counter that only rises, so the cursor keeps every mark a late commit took
 * an id for. `prune` removes marks at or before `before` and raises the
 * watermark to the largest id it removed, so a cursor at or below it answers
 * every requested type while a newer cursor still gets an exact answer.
 */
export function createMemoryChangeMarks(
  options: { now?: Clock; marks?: MemoryChangeMark[]; watermark?: bigint } = {},
): MemoryChangeMarks {
  const now = options.now ?? (() => new Date());
  const marks = options.marks ?? [];
  let watermark = options.watermark ?? 0n;
  let next = marks.reduce((top, mark) => (mark.xid > top ? mark.xid : top), watermark) + 1n;
  const horizon = (): bigint => next;
  return {
    marks,
    watermark: () => watermark,
    mark: async ({ resource_type, unit }) => {
      onCommit(unit, () => {
        marks.push({ resource_type, xid: next, at: now() });
        next += 1n;
      });
    },
    read: async (_tx, query) => {
      const at = horizon();
      if (query.cursor === undefined) return { cursor: at.toString(), changed: [] };
      const cursor = BigInt(query.cursor);
      const types = [...new Set(query.types)];
      // A cursor at or below the watermark may name marks the prune removed: answer every requested type.
      if (cursor <= watermark) return { cursor: at.toString(), changed: types.sort() };
      const changed = [
        ...new Set(
          marks
            .filter((mark) => mark.xid >= cursor && mark.xid < at && types.includes(mark.resource_type))
            .map((mark) => mark.resource_type),
        ),
      ].sort();
      return { cursor: at.toString(), changed };
    },
    prune: (before) => {
      const kept = marks.filter((mark) => mark.at > before);
      const removed = marks.length - kept.length;
      for (const mark of marks) {
        if (mark.at <= before && mark.xid > watermark) watermark = mark.xid;
      }
      marks.length = 0;
      marks.push(...kept);
      return removed;
    },
  };
}

// --- Freeze, relations, effects -------------------------------------------

/** A kill switch a test throws: `frozen` holds the names refused with `423` (`AUTHZ-08`). */
export function createMemoryFreezeStore(frozen: Set<string> = new Set()): FreezeStore & { readonly frozen: Set<string> } {
  return {
    frozen,
    isFrozen: async (capabilityName) => frozen.has(capabilityName),
  };
}

/** One relationship the in-memory relation store holds (`AUTHZ-10`). */
export interface MemoryRelation {
  resource: string;
  id: string;
  relation: string;
  subjectSub: string;
}

/** Relationships a test declares (`AUTHZ-11`). A malformed id is unrelated, never a throw. */
export function createMemoryRelationStore(
  relations: MemoryRelation[] = [],
): RelationStore & { readonly relations: MemoryRelation[] } {
  return {
    relations,
    isRelated: async ({ resource, id, relations: wanted, subjectSub }) =>
      typeof id === "string" &&
      relations.some(
        (held) => held.resource === resource && held.id === id && held.subjectSub === subjectSub && wanted.includes(held.relation),
      ),
  };
}

/** What the in-memory effects port saw. */
export interface MemoryEffects extends EffectsPort {
  /** Effects staged on a unit that committed, or with no unit, every stage in order. */
  readonly staged: ExternalEffect[];
  readonly sent: ExternalEffect[];
  /** Every `record` call in order, including one the row's settled outcome ignored. */
  readonly outcomes: { effect: ExternalEffect; outcome: EffectOutcome; result?: EffectResult; refusal?: EffectRefusal }[];
  /** The actor each row's first committed stage carried, by provider and key. */
  readonly actors: Map<string, Pick<EffectPrincipal, "sub" | "type">>;
  /** Intents `keep` kept and no record has ended, by provider and key. */
  readonly kept: Map<string, KeptIntent & { next_ask: Date }>;
}

const intentKey = (effect: Pick<ExternalEffect, "provider" | "idempotency_key">): string => `${effect.provider}\u0000${effect.idempotency_key}`;

/** One intent row of the memory effects port. */
interface MemoryIntentRow {
  payload?: ExternalEffect["payload"];
  actor?: Pick<EffectPrincipal, "sub" | "type">;
  capability?: string;
  outcome?: EffectOutcome;
  result?: EffectResult | undefined;
  refusal?: EffectRefusal | undefined;
}

/**
 * An effects port that keeps its intent rows in memory and sends nothing:
 * `send` resolves, unless `send` is given; `reconcile` is there when
 * `reconcile` is given. Its rows hold as runtime-pg's `createPgEffectIntents`
 * table does (`CAP-35`, `DATA-14`): a row is staged on commit and the first
 * stage of a provider and key is kept, an exclusive stage onto another
 * capability's or actor's row answers `"foreign"`, a record writes only a
 * row with no outcome or `indeterminate` or `held`, `read` gives a result
 * only with `sent` and a refusal only with `failed`, and `keep` keeps only
 * an `indeterminate` row.
 */
export function createMemoryEffects(
  options: {
    send?: (effect: ExternalEffect, ctx: EffectContext) => Promise<EffectResult | void>;
    reconcile?: (idempotency_key: string) => Promise<ReconcileAnswer | ReconciledSent>;
  } = {},
): MemoryEffects {
  const staged: ExternalEffect[] = [];
  const sent: ExternalEffect[] = [];
  const outcomes: MemoryEffects["outcomes"] = [];
  const actors: MemoryEffects["actors"] = new Map();
  const kept: MemoryEffects["kept"] = new Map();
  const rows = new Map<string, MemoryIntentRow>();
  const port: MemoryEffects = {
    staged,
    sent,
    outcomes,
    actors,
    kept,
    stage: async ({ effect, unit, actor, capability, exclusive }) => {
      const key = intentKey(effect);
      const first = rows.get(key);
      if (first !== undefined) {
        const same = first.capability === capability && first.actor?.sub === actor?.sub && first.actor?.type === actor?.type;
        if (exclusive === true && !same) return "foreign";
      }
      onCommit(unit, () => {
        staged.push(effect);
        if (rows.has(key)) return;
        rows.set(key, {
          ...(effect.payload === undefined ? {} : { payload: storedText(effect.payload) }),
          ...(actor === undefined ? {} : { actor: { sub: actor.sub, type: actor.type } }),
          ...(capability === undefined ? {} : { capability }),
        });
        if (actor !== undefined) actors.set(key, { sub: actor.sub, type: actor.type });
      });
      return undefined;
    },
    send: async (effect, ctx) => {
      sent.push(effect);
      return options.send === undefined ? undefined : options.send(effect, ctx);
    },
    record: async (args) => {
      outcomes.push(args);
      const key = intentKey(args.effect);
      const row = rows.get(key);
      if (row === undefined || (row.outcome !== undefined && row.outcome !== "indeterminate" && row.outcome !== "held")) return;
      row.outcome = args.outcome;
      row.result = args.outcome === "sent" ? storedText(args.result) : undefined;
      row.refusal = args.outcome === "failed" ? storedText(args.refusal) : undefined;
      kept.delete(key);
    },
    read: async (effect) => {
      const row = rows.get(intentKey(effect));
      if (row === undefined) return undefined;
      const intent: EffectIntent = {
        ...(row.outcome === undefined ? {} : { outcome: row.outcome }),
        ...(row.outcome !== "sent" || row.result === undefined ? {} : { result: row.result }),
        ...(row.outcome !== "failed" || row.refusal === undefined ? {} : { refusal: row.refusal }),
        ...(row.payload === undefined ? {} : { payload: row.payload }),
        ...(row.actor === undefined ? {} : { actor: row.actor }),
        ...(row.capability === undefined ? {} : { capability: row.capability }),
      };
      return intent;
    },
    keep: async ({ effect, capability, correlation_id, at, reconcile_until }) => {
      const key = intentKey(effect);
      if (rows.get(key)?.outcome !== "indeterminate") return false;
      kept.set(key, { capability, effect: { ...effect }, correlation_id, kept_at: at, reconcile_until, next_ask: at });
      return true;
    },
    dueReconcile: async ({ now, limit, retry_seconds }) => {
      const turns = new Map<string | undefined, number>();
      const due = [...kept.values()]
        .filter((row) => row.next_ask.getTime() <= now.getTime())
        .sort((a, b) => a.kept_at.getTime() - b.kept_at.getTime())
        // `ARCH-22k`: in turns by the actor each row was staged for, oldest first within each.
        .map((row) => {
          const actor = actors.get(intentKey(row.effect))?.sub;
          const turn = turns.get(actor) ?? 0;
          turns.set(actor, turn + 1);
          return { row, turn };
        })
        .sort((a, b) => a.turn - b.turn)
        .slice(0, limit)
        .map(({ row }) => row);
      for (const row of due) row.next_ask = new Date(now.getTime() + retry_seconds * 1000);
      return due.map(({ next_ask: _next, ...intent }) => intent);
    },
  };
  if (options.reconcile !== undefined) port.reconcile = options.reconcile;
  return port;
}

// --- The set --------------------------------------------------------------

/** A logger that keeps each line as it came. */
export interface MemoryLogLine {
  event: string;
  fields: Record<string, string | number | boolean>;
}

/** What the in-memory ports hold, for a test to read or seed. */
export interface MemoryRuntime {
  /** Every envelope emitted or staged, in order, committed or not. */
  readonly rows: AuditEnvelope[];
  /** Every `outbox.stage` call, with whether it rode a unit. */
  readonly staged: MemoryStagedRow[];
  /** The outbox's drain reader: committed rows only. */
  readonly drain: AuditOutboxDrain;
  readonly units: MemoryUnitRecord[];
  readonly keys: MemoryKeyCall[];
  /** The idempotency store's contents, keyed by `memoryKeyOf`. */
  readonly held: Map<string, MemoryHeldKey>;
  readonly spend: MemorySpend[];
  /** The pipeline's change marks (`DATA-14`), committed only. */
  readonly changeMarks: MemoryChangeMarks;
  /** Add a capability name to freeze it. */
  readonly frozen: Set<string>;
  readonly logs: MemoryLogLine[];
}

export interface MemoryRuntimeOptions {
  app?: string;
  build_stamp?: string;
  now?: Clock;
  newId?: () => string;
  /** The app's own log catalog (`src/log-events.ts`), merged with the platform's. */
  events?: LogEventCatalog;
  /** The idempotency store's lease and retention, as runtime-pg's. */
  lease_seconds?: number;
  retention_seconds?: number;
}

/** The ports every writing capability needs, all wired, in memory. */
export type MemoryRuntimePorts = CapabilityRuntimePorts &
  Required<Pick<CapabilityRuntimePorts, "handles" | "outbox" | "idempotency">>;

/**
 * A complete ports bag in memory, so an adopter's test is one line:
 * `const { ports, memory } = memoryRuntimePorts()`. Wires freeze, limiter,
 * budget, audit, logger, handles, outbox, idempotency and the change marks;
 * spread `createMemoryRelationStore`, `createMemoryEffects` or a visibility
 * session over it for a capability that needs one.
 */
export function memoryRuntimePorts(options: MemoryRuntimeOptions = {}): { ports: MemoryRuntimePorts; memory: MemoryRuntime } {
  const now = options.now ?? (() => new Date());
  let ids = 0;
  const rows: AuditEnvelope[] = [];
  const units: MemoryUnitRecord[] = [];
  const keys: MemoryKeyCall[] = [];
  const held = new Map<string, MemoryHeldKey>();
  const spend: MemorySpend[] = [];
  const logs: MemoryLogLine[] = [];
  const freeze = createMemoryFreezeStore();
  const outbox = createMemoryAuditOutbox({ now });
  const changeMarks = createMemoryChangeMarks({ now });
  // The catalog's field rule applies here as in production, so a test reads the line production writes.
  const catalog = mergeLogEvents(options.events);
  const logger: Logger = {
    internal: (event, fields) => {
      const spec = Object.hasOwn(catalog, event) ? catalog[event] : undefined;
      logs.push({ event, fields: spec === undefined ? { ...fields } : permittedLogFields(spec, fields) });
    },
  };
  const ports: MemoryRuntimePorts = {
    app: options.app ?? "app",
    // A build stamp, never a release name (`AUD-06c`).
    build_stamp: options.build_stamp ?? "0000000.000000000000.000000000000",
    freeze,
    limiter: createMemoryRateLimiter({ now }),
    budget: createMemoryBudgetLedger({ now, spend }),
    audit: createMemoryAuditEmitter(rows),
    logger,
    handles: createMemoryDomainHandles(units),
    outbox: {
      stage: async (args) => {
        rows.push(args.envelope);
        await outbox.outbox.stage(args);
      },
    },
    changeMarks,
    idempotency: createMemoryIdempotencyStore({
      now,
      held,
      calls: keys,
      ...(options.lease_seconds === undefined ? {} : { lease_seconds: options.lease_seconds }),
      ...(options.retention_seconds === undefined ? {} : { retention_seconds: options.retention_seconds }),
    }),
    now,
    newId: options.newId ?? (() => `aud_${String(++ids).padStart(3, "0")}`),
  };
  return {
    ports,
    memory: {
      rows,
      staged: outbox.staged,
      drain: outbox.drain,
      units,
      keys,
      held,
      spend,
      changeMarks,
      frozen: freeze.frozen,
      logs,
    },
  };
}

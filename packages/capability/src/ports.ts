/** The pipeline's collaborators, supplied by each app's composition root. */

import type { AgentAuthorityPorts, AgentSandbox } from "./agent-ports.js";
import type { AuditEmitter, AuditEnvelope, AuditExternalRef } from "./audit.js";
import type { DataClass } from "./data-class.js";
import type { SpendCap } from "./descriptor.js";
import type {
  EffectContext,
  EffectOutcome,
  EffectPayload,
  EffectPrincipal,
  EffectResult,
  ExternalEffect,
  LineageEntry,
  ReportedSpend,
} from "./invocation-context.js";
export type {
  EffectContext,
  EffectOutcome,
  EffectResult,
  ExternalEffect,
  ReportedSpend,
} from "./invocation-context.js";

/**
 * Uncached; the pipeline owns the cache (`AUTHZ-08`). `isFrozen` reads one
 * switch. `readAll`, where a store has it, reads every switch the store
 * answers for in one read, so the pipeline reads it once per time to live
 * for the whole app; a name the answer leaves out is read with `isFrozen`,
 * never taken as unfrozen. `undefined` is a store that cannot answer that way
 * now (a kernel without the batch route), and the pipeline reads per name.
 */
export interface FreezeStore {
  isFrozen(capabilityName: string): Promise<boolean>;
  readAll?(): Promise<ReadonlyMap<string, boolean> | undefined>;
}

/** Seconds (`AUTHZ-08`). */
export interface FreezeCachePolicy {
  ttl_seconds: number;
  /** Past this age a `restricted` or `destructive` capability is refused. */
  stale_after_seconds: number;
}

/** `CAP-17`. `principalSub` is `limiterBucket(ctx)`. */
export interface RateLimiter {
  take(args: {
    capability: string;
    principalSub: string;
    limit: string;
  }): Promise<{ allowed: boolean; retry_after_seconds?: number }>;
}

/**
 * `CAP-18`; both keys read the same rows. `bucket` narrows either to one
 * owner bucket, `limiterBucket(ctx)` (`CAP-17`); without it a key sums every
 * bucket of the principal.
 */
export type BudgetKey =
  | { capability: string; bucket?: string }
  | { principal_wide: true; bucket?: string };

/** `CAP-18`: the principal-wide ceiling as a value, or a port read on every call that asks it. */
export type SpendCapSource =
  | SpendCap
  | (() => SpendCap | undefined | Promise<SpendCap | undefined>)
  | { read(): SpendCap | undefined | Promise<SpendCap | undefined> };

/** The ceiling a `SpendCapSource` gives now: a value as it is, a port read once per call. */
export async function readSpendCap(source: SpendCapSource | undefined): Promise<SpendCap | undefined> {
  if (source === undefined) return undefined;
  if (typeof source === "function") return source();
  if ("read" in source && typeof source.read === "function") return source.read();
  return source as SpendCap;
}

/**
 * `CAP-18`. Reported usage, never an estimate. The window is the UTC day: a
 * spent window's `Retry-After` counts to the next UTC midnight.
 * `spend.amount` arrives as the reporter gave it, a number or a plain decimal
 * string (`CAP-18`). It counts micro-units, a millionth of a minor unit
 * (`DATA-12`), as `reportedMicroUnits` does: a string exactly, never through a
 * double, and one finer than six decimal places throws; a number rounds up to
 * a whole micro-unit once its float noise is dropped, so float arithmetic
 * never under-counts the cap. A cap is whole minor units, compared in
 * micro-units.
 */
export interface BudgetLedger {
  hasRoom(args: {
    key: BudgetKey;
    principalSub: string;
    cap: SpendCap;
  }): Promise<boolean>;

  /**
   * `bucket` is the owner bucket the spend counts against; absent, the
   * principal's own. `owner` is the verified user and workload the spend is
   * booked for, as the kernel's spend record shows it; absent, the spend is
   * unallocated.
   */
  record(args: {
    capability: string;
    principalSub: string;
    bucket?: string;
    owner?: SpendOwner;
    spend: ReportedSpend;
  }): Promise<void>;

  /**
   * Whether `owner` is under the spend policy's cap for its workload today,
   * counted across capabilities (`CAP-18`). True where the app holds no
   * policy for the user. Absent, no policy is enforced.
   */
  ownerRoom?(args: { owner: SpendOwner }): Promise<boolean>;
}

/** The kernel's two spend workloads: a person's interactive work, and work run for them in the background. */
export type SpendWorkload = "chat" | "background";

/** `CAP-18`: the verified user a spend is booked for, and its workload. */
export interface SpendOwner {
  /** The effective user's subject (`usr_…`). */
  budget_subject: string;
  workload: SpendWorkload;
}

/** Identifiers only (`SEC-05`); a structured bag resists interpolating a body. */
export interface Logger {
  internal(event: string, fields: Record<string, string | number | boolean>): void;
}

/** `AUTHZ-11`. The app's own database only. */
export interface RelationStore {
  /** `id` is unvalidated: parameterize, and return false (never throw) on a malformed id. */
  isRelated(args: {
    resource: string;
    id: unknown;
    relations: readonly string[];
    subjectSub: string;
  }): Promise<boolean>;
}

/** `DATA-21`: `SET LOCAL` the effective principal before the handler. */
export interface VisibilitySession {
  begin(args: {
    effectiveSub: string;
    bypass: boolean;
    unit?: UnitOfWork;
  }): Promise<void>;
}

/** The write and audit row commit together (`AUD-10`). */
export interface UnitOfWork {
  readonly domain: string;
  /** `DATA-05`. */
  readonly read_only: boolean;
  /**
   * What the handler reaches the database through, as `ctx.db`. An object,
   * and one per unit: the pipeline tells a unit from every other by this
   * object's identity when it reads a search write on it (`CAP-20`), so a
   * write on a searchable resource type is refused on a unit whose handle is
   * a primitive or is the object another open unit carries.
   */
  readonly handle: unknown;
  /**
   * Runs `work` so that its failure undoes only what `work` did: on a throw
   * the unit is as it was before, and stays usable. The pipeline reads each
   * `audit_state` side inside one (`AUD-16`), since on PostgreSQL a failed
   * statement otherwise aborts the write's transaction. Absent, a reader's
   * failed statement fails the call.
   */
  savepoint?<T>(work: () => Promise<T>): Promise<T>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** Read-only role for a non-writing capability (`DATA-05`). */
export interface DomainHandles {
  begin(args: { domain: string; read_only: boolean }): Promise<UnitOfWork>;
}

/**
 * `CAP-35`. A sender's declared refusal, as the intent row keeps it beside
 * `failed`: one of the capability's `failure_states` codes with a `4xx`
 * status it declares, and the detail the caller reads (`ERR-07`, `ERR-08`).
 */
export interface EffectRefusal {
  readonly code: string;
  readonly detail: string;
}

/**
 * `CAP-35`, `DATA-14`. One intent row, as `EffectsPort.read` returns it:
 * `outcome` absent while nothing is recorded (undispatched, or its record
 * failed); `result` only with `sent`; `refusal` only with `failed`.
 */
export interface EffectIntent {
  readonly outcome?: EffectOutcome;
  readonly result?: EffectResult;
  readonly refusal?: EffectRefusal;
  readonly payload?: EffectPayload;
  /** Who it was staged for: `sub` and type, never `email` or a token. */
  readonly actor?: Pick<EffectPrincipal, "sub" | "type">;
  /** The capability that staged it; a same-key replay answers only from its own capability's and actor's row. */
  readonly capability?: string;
}

/** `CONN-19`, `CAP-35`. An intent `keep` kept for the reconciliation drain, as `dueReconcile` claims it. */
export interface KeptIntent {
  readonly capability: string;
  readonly effect: ExternalEffect;
  readonly correlation_id: string;
  readonly kept_at: Date;
  readonly reconcile_until: Date;
}

/**
 * `DATA-14`: `stage` in the transaction, `send` after commit, `record` the
 * outcome. The storage half (`stage`, `record`, `read`, `keep`,
 * `dueReconcile`) is runtime-pg's `createPgEffectIntents` over its shipped
 * intent table; the app writes `send`, and `reconcile` where its provider
 * answers one. Other adapters: the contact messages' (`createContactEffects`,
 * over runtime-pg's `createPgContactMessages`), the kernel inbox's
 * (`withInboxEffects`) and the test kit's `createMemoryEffects`.
 */
export interface EffectsPort {
  /**
   * `actor` is the acting principal's `sub` and type and `capability` the
   * staging capability, kept on the row for a drain's send and a replay
   * (`CAP-35`). A second stage of a provider and key keeps the first row.
   * With `exclusive`, which step 5 sets for a capability declaring
   * `respond`, a first row of another capability or actor answers
   * `"foreign"`, and the pipeline refuses the run `409` and rolls it back.
   */
  stage(args: {
    effect: ExternalEffect;
    unit?: UnitOfWork;
    actor?: Pick<EffectPrincipal, "sub" | "type">;
    capability?: string;
    exclusive?: boolean;
  }): Promise<void | "foreign">;
  /**
   * Report usage via `ctx.reportSpend` before returning or throwing
   * (`CAP-18`). Sends under `effect.idempotency_key`. Throws an
   * `Indeterminate` when the call went unanswered; a `DomainError` whose code
   * the capability declares with a `4xx` status in `failure_states` is that
   * refusal, for a call that took no effect (`CAP-35`).
   */
  send(effect: ExternalEffect, ctx: EffectContext): Promise<EffectResult | void>;
  /** Any outcome ends a `keep`. */
  record(args: {
    effect: ExternalEffect;
    outcome: EffectOutcome;
    result?: EffectResult;
    refusal?: EffectRefusal;
  }): Promise<void>;
  /**
   * `CAP-35`, `DATA-14`. The intent row the effect's provider and idempotency
   * key name, `undefined` when there is none. A same-key replay of a
   * capability declaring `respond` reads it, never sends; the held-effect
   * drain reads its payload and actor, so a port whose held effects carry a
   * payload implements it: without it the drain sends identifiers alone and
   * logs `held_effect_sent_unread`. `createInvoker` refuses at boot a
   * registry with a keyed `respond` capability when it is not implemented.
   */
  read?(effect: ExternalEffect): Promise<EffectIntent | undefined>;
  /**
   * `CONN-19`, `CAP-35`. Keeps an `indeterminate` intent of a capability
   * declaring `respond` for the reconciliation drain until `reconcile_until`;
   * step 7b calls it after `record` when this port implements `reconcile`
   * and no held-effect row keeps it. A provider answered only through the
   * drain's `steps` keeps no intent: a same-key replay of its unobserved
   * effect stays `504`. Returns false when no `indeterminate` row matched.
   */
  keep?(args: { effect: ExternalEffect; capability: string; correlation_id: string; at: Date; reconcile_until: Date }): Promise<boolean>;
  /**
   * `CONN-19`. Claims up to `limit` kept intents whose next ask has come, in
   * turns by the actor each was staged for (`ARCH-22k`) and oldest first
   * within each, and moves their next ask `retry_seconds` on.
   */
  dueReconcile?(args: { now: Date; limit: number; retry_seconds: number }): Promise<readonly KeptIntent[]>;
  /**
   * `CONN-19`. The provider's answer for the effect its idempotency key
   * names: `sent`, with its result where the provider returns one, `failed`,
   * or `unknown` while it cannot tell. A provider reached under a mandate
   * implements it and passes the reconcile kit (`runReconcileKit` in
   * `@yourfriendaaron/conformance`); the reconciliation drain asks it, never
   * step 7b. Throws when the provider cannot be reached, which the drain
   * reads as `unknown`.
   */
  reconcile?(idempotency_key: string): Promise<ReconcileAnswer | ReconciledSent>;
}

/** `CONN-19`. What a provider's `reconcile` answers for one idempotency key. */
export type ReconcileAnswer = "sent" | "failed" | "unknown";

/** `CONN-19`, `CAP-35`. A `sent` answer with the result the provider returned for the key, recorded with it. */
export interface ReconciledSent {
  readonly outcome: "sent";
  readonly result: EffectResult;
}

/** `AUD-10`, drained by `createOutboxDrain`; write-only on purpose (`AUD-11`). */
export interface AuditOutbox {
  stage(args: { envelope: AuditEnvelope; unit?: UnitOfWork }): Promise<void>;
}

/** `API-13`; the pipeline, not the store, compares intent hashes. */
export type IdempotencyClaim =
  /** `claim_token` fences out a holder whose lease was taken over. */
  | { status: "claimed"; claim_token: string }
  | { status: "in_flight"; intent_hash: string }
  | {
      status: "completed";
      intent_hash: string;
      output: unknown;
      /** What `complete` was given; absent or `null` reads as a call with no unobserved outcome. */
      unobserved?: AuditExternalRef | null;
      /** A mandated act's standing, as `complete` was given it; absent on a store that keeps none. */
      mandate?: { within: boolean } | null;
    };

/** `API-13`. Commit `claim` before the business transaction; retain records at least 24h. */
export interface IdempotencyStore {
  claim(args: {
    capability: string;
    principalSub: string;
    key: string;
    intent_hash: string;
  }): Promise<IdempotencyClaim>;
  complete(args: {
    capability: string;
    principalSub: string;
    key: string;
    claim_token: string;
    output: unknown;
    /**
     * Set when the handler marked an outcome unobserved (`AUD-17`). Kept with
     * the response and returned by `claim`, so a replay's row reads
     * `indeterminate` too; a store that drops it replays the call as `success`.
     */
    unobserved?: AuditExternalRef;
    /**
     * A mandated act's standing (`CAP-31`): inside its bounds, or staged.
     * Kept with the response, so a replay reports what the first run did.
     */
    mandate?: { within: boolean };
    unit?: UnitOfWork;
  }): Promise<void>;
  /** Best effort; a throw here never replaces the caller's error. */
  release(args: {
    capability: string;
    principalSub: string;
    key: string;
    claim_token: string;
  }): Promise<void>;
}

/** What a handler holds of its unit: `ctx.db` is the handle. A unit of work is one. */
export type UnitHandle = Pick<UnitOfWork, "handle">;

/**
 * `DATA-25`. The domain's lineage table, as the pipeline and the derived
 * erasure reach it on a unit: runtime-pg's `createPgLineageStore`, or
 * `createMemoryLineageStore` in a test. Every call runs on the caller's unit,
 * so it commits or rolls back with the write.
 */
export interface LineageStore {
  /** The stored lineage of `records`, derived records of `domain`: already flat, so one read. */
  sourcesOf(args: { domain: string; records: readonly LineageEntry[]; unit: UnitHandle }): Promise<LineageEntry[]>;
  /** One row per source for `record`, in `domain`'s table; a row already there is kept once. */
  record(args: { domain: string; record: LineageEntry; sources: readonly LineageEntry[]; unit: UnitHandle }): Promise<void>;
  /** Every record of `domain` whose lineage holds one of `sources`: one lookup by source. */
  derivedFrom(args: { domain: string; sources: readonly LineageEntry[]; unit: UnitHandle }): Promise<LineageEntry[]>;
  /** Deletes every lineage row of `records`, and answers how many it deleted. */
  forget(args: { domain: string; records: readonly LineageEntry[]; unit: UnitHandle }): Promise<number>;
}

/** What a change read asks: the cursor last answered, and the resource types the page shows. */
export interface ChangeMarkQuery {
  /** A decimal `xid8`; absent asks for the current horizon and no type. */
  cursor?: string;
  readonly types: readonly string[];
}

/** What a change read answers: the next cursor, and the requested types that changed. */
export interface ChangeMarkPage {
  /** A decimal `xid8`, the horizon that bounds every mark this answer covers. */
  cursor: string;
  /** Resource types only: never an id, a count or a field. */
  changed: string[];
}

/**
 * `DATA-14`. The marks a write leaves and the change read answers. `read` runs
 * on the caller's unit, as search does, so the change domain's runtime role is
 * the one the statement runs as; `mark` runs on the writing capability's unit,
 * inside its transaction, so a rolled-back write leaves none.
 */
export interface ChangeMarkReader {
  read(tx: UnitHandle, query: ChangeMarkQuery): Promise<ChangeMarkPage>;
}

export interface ChangeMarkStore extends ChangeMarkReader {
  /** One row naming one type the write changes and the writing transaction's id. */
  mark(args: { resource_type: string; unit: UnitOfWork }): Promise<void>;
}

/** One declared sort of shared key, with its normaliser. An app adds kinds by declaration. */
export interface KeyKind {
  /** Lowercase snake_case; the search table stores it beside each value. */
  readonly name: string;
  /** The value equal for the same real-world thing in every domain, or `undefined` for text that is no value of this kind. */
  normalise(value: string): string | undefined;
}

/** A pair of key kind and normalised value, equal for the same real-world thing in every domain. */
export interface SharedKey {
  key_kind: string;
  /** Already through the key kind's normaliser. */
  normalised_value: string;
}

/** One record a domain makes searchable, named as the search table names it. */
export interface SearchRecord {
  resource_type: string;
  row_id: string;
}

/** What a domain renders from one record for the search table: one search entry, or one per chunk. */
export interface SearchProjection extends SearchRecord {
  /** The resource whose relationships govern who sees the record, where the app has activated visibility. */
  governing_resource?: { type: string; id: string };
  data_class: DataClass;
  title: string;
  /** The card. */
  card_text: string;
  /** A long record's prose, in order. Each chunk is one entry whose text is the card followed by the chunk. */
  chunks?: readonly string[];
  /** What a surface needs to render the card beyond its text. */
  render_data?: Readonly<Record<string, unknown>>;
  deep_link: string;
  shared_keys?: readonly SharedKey[];
  /** When the record itself last changed. */
  source_updated_at: Date;
}

/**
 * The write side of the app's search table (`DATA-01`). A write capability
 * calls it inside its own unit, so a record's search entries and shared keys
 * commit or roll back with the record. Each of the three reports the write
 * through `recordSearchWrite(tx)` once it has run: the pipeline refuses a
 * write on a searchable resource type whose unit carries no report
 * (`CAP-20`), so a port that reports nothing fails every such write.
 */
export interface SearchProjectionPort {
  /** Writes the record's entries and shared keys as given; a soft-deleted record is live again. */
  project(tx: UnitHandle, entry: SearchProjection): Promise<void>;
  /** The soft delete: every read excludes the record's entries. Returns entries marked. */
  markDeleted(tx: UnitHandle, record: SearchRecord): Promise<number>;
  /** The hard delete: removes the record's entries, their embeddings and its shared keys. Returns entries removed. */
  remove(tx: UnitHandle, record: SearchRecord): Promise<number>;
}

/** The type of a relationship table's subject column. */
export type SearchSubjectType = "text" | "uuid" | "bigint";

/**
 * Where one relation's rows live (`AUTHZ-11`): the table and the two columns
 * that link a principal to a governing resource. The search domain's runtime
 * role reads these columns and no other of the domain's (`DATA-01`).
 */
export interface SearchRelationship {
  /** Schema-qualified: a membership table, or the resource's own table for an `owner_id`. */
  table: string;
  /** The column holding the governing resource's id, compared as text. */
  resource_column: string;
  /** The column holding the principal's `sub`. */
  subject_column: string;
  /**
   * The subject column's type. Default `"text"`. The `sub` is compared as this
   * type, so the column's index answers; a `sub` that cannot be a value of it
   * is nobody's, and the relationship admits no row for that caller.
   */
  subject_type?: SearchSubjectType;
  /** For a generic relationships table: each column named and the values a row may hold in it. */
  where?: Readonly<Record<string, readonly string[]>>;
  /** A column that is null while the relationship holds, where rows are ended in place. */
  revoked_column?: string;
}

/** The resource whose relationships govern who sees a resource type's records (`AUTHZ-10`). */
export interface SearchVisibility {
  /** The governing resource type, as `project` wrote it on the entries. */
  resource: string;
  /** Where each admitting relation's rows live; a row in any one is enough. */
  relationships: readonly SearchRelationship[];
}

/** One resource type whose read scope the caller holds. */
export interface SearchReadableType {
  resource_type: string;
  /** Present where the app has activated visibility for the type. */
  visibility?: SearchVisibility;
}

/** What the pipeline knows about the caller. */
export interface SearchCaller {
  /** The effective principal (`acting_for.sub`). */
  effective_sub: string;
  /** The caller holds `<app>:visibility.bypass` (`AUTHZ-13`). */
  bypass: boolean;
  /** Every resource type whose read scope the caller holds. Nothing of another type is returned. */
  readable: readonly SearchReadableType[];
}

/** What the search port is asked: the capability's input, its shared keys normalised. */
export interface SearchInput {
  text: string;
  /** Narrows the result to these types; absent or empty leaves every readable type. */
  resource_types?: readonly string[];
  /** A record carrying any of these is returned first, whether or not the text matches it. */
  shared_keys?: readonly SharedKey[];
  /** From 1. Default 1. */
  page?: number;
  /** Default `DEFAULT_PAGE_SIZE`. */
  page_size?: number;
  /**
   * The text's embedding, where the app binds an embedder and it answered.
   * Absent, a leg that orders by it has nothing to rank and the other legs
   * answer alone.
   */
  embedding?: SearchEmbedding;
  /**
   * The call is typing-ahead: the text is a fragment still being typed. The
   * keyword leg answers alone, its last word matching as the start of a
   * word, and no leg that orders by an embedding is asked.
   */
  typing_ahead?: boolean;
}

/** One text's vector, with the model that made it: vectors of two models are never compared. */
export interface SearchEmbedding {
  model_id: string;
  vector: readonly number[];
}

/** One card as the search table holds it. */
export interface SearchItem {
  resource_type: string;
  row_id: string;
  title: string;
  /** The card, or the card followed by the record's best-ranked chunk. */
  card_text: string;
  render_data: Record<string, unknown>;
  deep_link: string;
  data_class: DataClass;
  /** `SHARED_KEY_MATCH`, or the reason the best-placed leg gave. */
  match_reason: string;
  /** The record's shared keys, as its domain wrote them. */
  shared_keys?: readonly SharedKey[];
  /** When the record itself last changed, as its domain recorded it. */
  source_updated_at?: Date;
}

/** `API-10`: ranked, with no exact total. */
export interface SearchPage {
  items: SearchItem[];
  page: number;
  page_size: number;
  /** Another permitted record exists past this page. */
  more: boolean;
}

/** What a ranking leg is handed to render its expressions from. */
export interface RankingLegInput {
  /** The text searched for, as given. */
  text: string;
  /** The alias of the search table in the statement, for the leg's column references. */
  entry: string;
  /** Binds a value and returns its placeholder. A leg interpolates no value. */
  bind: (value: unknown) => string;
  /** The text's embedding, where the call carries one. */
  embedding?: SearchEmbedding;
  /** The text is a fragment still being typed: its last word is matched as the start of a word. */
  typing_ahead?: boolean;
}

/**
 * A leg that matches some entries and scores them: expressions over one
 * search entry, in the search port's own language. The port reads every
 * permitted match and orders them.
 */
export interface RankingLegSql {
  /** Boolean: the entry is one of the leg's candidates. */
  match: string;
  /** Numeric, higher first: the leg's order inside a tier (`tier`, where the leg gives one). Entries equal in tier and score share a position. */
  score: string;
  /** Text: why the entry matched, one of the leg's `reasons`. */
  reason: string;
}

/**
 * A leg that orders every entry it can and keeps the nearest: no entry fails
 * to match, so the port reads the permitted entries in the leg's own order
 * and stops at its candidate ceiling. `distance` is the only term of that
 * order, written so an index of the search table can answer it.
 */
export interface OrderedLegSql {
  /** Boolean: the entry is one the leg can order. */
  among: string;
  /** Numeric, lower first: the leg's order, and nothing else is in it. Entries equal in it share a position. */
  distance: string;
  /** Text: why the entry is a candidate, one of the leg's `reasons`. */
  reason: string;
  /** Numeric: the furthest a candidate may be. The port drops what lies past it after the order and the limit. */
  ceiling?: string;
  /**
   * Settings the ordered read needs, each written for the transaction before
   * the statement runs. A name and a value are plain configuration text; the
   * port binds both.
   */
  settings?: Readonly<Record<string, string>>;
}

/** One ordered candidate list that search fuses. */
export interface RankingLeg {
  readonly name: string;
  /** Every match reason the leg reports. */
  readonly reasons: readonly string[];
  /**
   * Present on a leg that orders by the text's embedding: the model whose
   * vectors it reads and their width. `defineSearch` binds such a leg only
   * beside the embedder of that model.
   */
  readonly embedding?: { readonly model_id: string; readonly width: number };
  /** What a position in this leg counts for in the fused rank, beside another leg's. Default 1. */
  readonly weight?: number;
  /** The leg's expressions for this call, or `undefined` when it has nothing to rank. */
  rank(input: RankingLegInput): RankingLegSql | OrderedLegSql | undefined;
}

/**
 * The keyword scorer: the ranking leg that orders entries by the words of the
 * text. The built-in binding is the database's own full-text match; an index
 * the host carries is another.
 */
export type KeywordScorer = RankingLeg;

/**
 * The embedder: turns text into a vector, bound per app to a model client or
 * a local model. A call is `external` and never `inference` (`CAP-08`), and
 * reports what it cost through `ctx.reportSpend` before it returns or throws
 * (`CAP-18`).
 */
export interface Embedder {
  /** Stored beside each embedding, so two models coexist during a change. */
  readonly model_id: string;
  /** The length of every vector it returns. */
  readonly width: number;
  /** How two of its vectors are compared. Default `"cosine"`. */
  readonly distance?: EmbeddingDistance;
  /**
   * One vector per text, in order. A binding bounds its own wait and throws
   * past it; `ctx.signal`, where present, aborts when the caller has stopped
   * waiting.
   */
  embed(texts: readonly string[], ctx: EmbedContext): Promise<readonly (readonly number[])[]>;
}

/** How an embedder's vectors are compared; the vector index is built for it. */
export type EmbeddingDistance = "cosine" | "l2" | "inner_product";

/**
 * Which side of a retrieval a text is on: `"query"` for the text a caller
 * searches with, `"document"` for the entry text the fill stores. A binding
 * whose provider embeds the two sides differently maps it to that option
 * (Voyage `input_type: "query" | "document"`, Cohere `search_query` and
 * `search_document`, Gemini `RETRIEVAL_QUERY` and `RETRIEVAL_DOCUMENT`); one
 * whose provider has none ignores it. Change how a binding maps it only
 * together with a new `model_id`, so the fill re-embeds every entry.
 */
export type EmbedRole = "query" | "document";

/** What an embedder is handed beside the texts. */
export interface EmbedContext extends EffectContext {
  readonly signal?: AbortSignal;
  /** The side every text in the call is on. Search always names it; a caller of its own may leave it out. */
  readonly role?: EmbedRole;
}

/** One search entry the embedding fill read: its id and the card text an embedding describes. */
export interface UnembeddedEntry {
  id: string;
  card_text: string;
}

/** One entry's vector, with the card text it was computed from. */
export interface EmbeddedEntry extends UnembeddedEntry {
  vector: readonly number[];
}

/**
 * The embedding fill's side of the search table. Both calls run on the unit
 * of the search domain, as its runtime role.
 */
export interface EmbeddingFillPort {
  /**
   * Live entries of `resource_types` that carry no embedding of `model_id`,
   * at most `limit`, lowest id first. An entry of any other resource type is
   * never read. With `after`, only entries whose id is greater: one run
   * hands each batch the last id of the one before, so an entry it could not
   * embed does not hold the entries behind it.
   */
  pending(
    tx: UnitHandle,
    query: { model_id: string; resource_types: readonly string[]; limit: number; after?: string },
  ): Promise<UnembeddedEntry[]>;
  /**
   * Writes each vector and the model id to its entry, only where the entry is
   * live and still holds the card text given. Returns how many entries were
   * written: an entry whose text changed since it was read is left for the
   * next run.
   */
  store(tx: UnitHandle, batch: { model_id: string; entries: readonly EmbeddedEntry[] }): Promise<number>;
}

/**
 * The read side of the app's search table: ranked cards, each returned only
 * to a caller whose `readable` types and live relationships admit it
 * (`AUTHZ-06`, `AUTHZ-10`). It runs on the unit of the search domain.
 */
export interface SearchPort {
  /** The ranking legs it fuses, in order; their reasons close the match-reason set. */
  readonly legs: readonly RankingLeg[];
  search(tx: UnitHandle, input: SearchInput, caller: SearchCaller): Promise<SearchPage>;
}

/**
 * The token estimator: how many tokens a text costs the model an app binds.
 * A binding is the model's own tokenizer; it never undercounts, since a
 * pack's cap and a prompt's budget are held by it. The default is one token
 * per UTF-8 byte (`estimateTokens`).
 */
export type TokenEstimator = (text: string) => number;

/** What one model call returned and what the provider reported it cost (`CAP-18`). */
export interface ModelReply<Output> {
  /** Ingested external text (`SEC-08`): the runner checks it against a closed shape before anything is done with it. */
  output: Output;
  /** The provider's reported usage, never an estimate. */
  spend: ReportedSpend;
}

/**
 * A model port: one call of a typed request, bound per app to a model
 * client. A binding that fails after the provider charged throws
 * `ModelCallFailed` carrying the spend.
 */
export type ModelPort<Request, Output> = (request: Request) => Promise<ModelReply<Output>>;

/** A model call that failed after the provider charged for it: the spend is still reported (`CAP-18`). */
export class ModelCallFailed extends Error {
  readonly spend: ReportedSpend | undefined;
  constructor(message: string, spend?: ReportedSpend) {
    super(message);
    this.name = "ModelCallFailed";
    this.spend = spend;
  }
}

/** One call the fallback loop may propose: a capability, and the one input field it fills with text. */
export interface ProposableCall {
  capability: string;
  field: string;
  /** What the text is read as: a value of a key kind, or the text search takes. */
  takes: string;
}

/** The small model's first task: pick the briefing type and extract names. */
export interface ExtractionRequest {
  task: "extract";
  /** The app's closed list; the type is one of these. */
  briefing_types: readonly string[];
  /** The request, wrapped as ingested external text. */
  request: string;
  /** The tag the request is wrapped in. */
  request_tag: string;
  /** The most names the runner takes. */
  names_max: number;
}

/** What extraction returns: a member of the closed list, and names as text. A name is never an id. */
export interface ExtractionOutput {
  briefing_type: string;
  names: string[];
}

/** The small model's second task, inside the fallback loop: propose one more call, or stop. */
export interface NextCallRequest {
  task: "propose_call";
  /** The closed list a proposal is checked against. */
  calls: readonly ProposableCall[];
  request: string;
  request_tag: string;
  /** The pack so far, as JSON; a card of ingested external text is wrapped inside it. */
  pack: string;
  /** The tags of ingested external text a card may be wrapped in. */
  external_tags: readonly string[];
  /** What the loop has done: each proposal's capability and field, and what came of it. */
  made: readonly { capability: string; field: string; outcome: "cards_added" | "nothing_found" | "refused" }[];
}

/** One more call, its argument as text, or `done`. */
export type NextCallOutput = { done: true } | { capability: string; field: string; value: string };

export type SmallModelRequest = ExtractionRequest | NextCallRequest;

/** The small-model port: it reads the request. */
export type SmallModelPort = ModelPort<SmallModelRequest, unknown>;

/** The large model's task: write the answer from the pack, citing cards. */
export interface WritingRequest {
  task: "write";
  /** `null` where the request's type has no playbook. */
  briefing_type: string | null;
  request: string;
  request_tag: string;
  /** The pack, as JSON; a card of ingested external text is wrapped inside it. */
  pack: string;
  external_tags: readonly string[];
  /** The citation keys the draft may cite, each a card of the pack. */
  citable: readonly string[];
  /** Present on the second writing: why the first draft was rejected. */
  rejected?: { reason: "cited_outside_pack" | "uncited" | "malformed"; outside: number };
}

/** A draft and the citation keys of the cards it rests on. */
export interface WritingOutput {
  text: string;
  cites: string[];
}

/** The large-model port: it writes the answer. */
export type LargeModelPort = ModelPort<WritingRequest, unknown>;

/**
 * A presigned link (`SEC-29`): a bearer credential for one object and one
 * method until `expires_at`. Never logged, audited, stored, put in an error
 * body or returned on `mcp`.
 */
export interface ObjectLink {
  readonly method: "PUT" | "GET";
  readonly url: string;
  readonly expires_at: Date;
  /**
   * The headers the sender must send exactly, because they are signed: on an
   * upload `Content-Length`, `Content-Type` and `If-None-Match: *`, which
   * refuses a PUT while the key holds an object. Empty on a download.
   */
  readonly headers: Readonly<Record<string, string>>;
}

/** What `head` and `list` read of an object. */
export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly last_modified: Date;
}

/** One page of `list`; `after` continues it. */
export interface StoredObjectPage {
  readonly objects: readonly StoredObject[];
  readonly after?: string;
}

/**
 * The app's object store (`DATA-23`, `ARCH-21`): one bucket, bound at the
 * composition root like the database handle. Every key is one
 * `newObjectKey` drew; a key of any other shape is refused before a request
 * is made. Errors name the operation and the store's status, never a key, a
 * link or a filename (`OBS-09`).
 */
export interface ObjectStore {
  /**
   * An upload link signed for this length and type (`SEC-29`): a `PUT` of
   * another length or type is refused by the store. `expires_in_seconds` at
   * most `UPLOAD_LINK_MAX_SECONDS`, the default.
   */
  presignPut(args: {
    key: string;
    content_length: number;
    content_type: string;
    expires_in_seconds?: number;
  }): Promise<ObjectLink>;
  /**
   * A download link whose response carries `Content-Disposition: attachment`
   * with `filename` and `Content-Type: content_type`, the sniffed type
   * (`SEC-29`). `expires_in_seconds` at most `DOWNLOAD_LINK_MAX_SECONDS`, the
   * default.
   */
  presignGet(args: {
    key: string;
    filename: string;
    content_type: string;
    expires_in_seconds?: number;
  }): Promise<ObjectLink>;
  /**
   * `null` when no object has the key. An object stored with a
   * `Content-Encoding` other than `identity` throws: its bytes are not the
   * file's, so a confirm never passes it (`SEC-29`).
   */
  head(key: string): Promise<StoredObject | null>;
  /** Up to `length` bytes from `offset`; `null` when no object has the key. A coded object throws, as `head` does. */
  readRange(key: string, range: { offset: number; length: number }): Promise<Uint8Array | null>;
  /** Idempotent: a key with no object is not an error. */
  delete(key: string): Promise<void>;
  /** Keys under `prefix` (`<domain>/` for a domain's prune), in key order. */
  list(prefix: string, page?: { after?: string; limit?: number }): Promise<StoredObjectPage>;
}

export interface CapabilityRuntimePorts {
  app: string;
  /** `AUD-06c`. */
  build_stamp: string;
  freeze: FreezeStore;
  limiter: RateLimiter;
  budget: BudgetLedger;
  audit: AuditEmitter;
  logger: Logger;
  /** Absent means `AUTHZ-08`'s ceiling. */
  freeze_cache?: FreezeCachePolicy;
  /** `CAP-18`; absent means none. A port is read on every call that asks it. */
  principal_spend_cap?: SpendCapSource;
  relations?: RelationStore;
  /** Wire whenever tables carry `DATA-21` policies. */
  visibilitySession?: VisibilitySession;
  handles?: DomainHandles;
  /** Required by any write (`AUD-10`). */
  outbox?: AuditOutbox;
  /**
   * `DATA-14`. The pipeline inserts one mark per type a write changes, its
   * `resource_type` and each it `touches` (`CAP-29`), on the capability's own
   * unit. Unwired, a write leaves none: an app that registers `list_changes`
   * wires it, and its reads then answer the marks.
   */
  changeMarks?: ChangeMarkStore;
  idempotency?: IdempotencyStore;
  effects?: EffectsPort;
  /** The kernel's cloud-agent ports; an agent principal is refused without them (as-fsy). */
  agent_authority?: AgentAuthorityPorts;
  /** `SEC-31a`: where a `sandbox_run` capability's code runs; absent, `ctx.sandbox` refuses. */
  agent_sandbox?: AgentSandbox;
  /** `DATA-25`: the domains' lineage tables; a learning write with lineage is refused without it. */
  lineage?: LineageStore;
  now: () => Date;
  newId: () => string;
}

/**
 * Test-only: build a valid principal without a cast past the brand
 * (`guides/security.md` "Forbidden patterns"), mint tokens the real
 * verifier accepts or refuses (`SEC-27`), and wire a complete ports bag in
 * memory (`memoryRuntimePorts`). Never imported by shipping code.
 */

import { storedText } from "./stored-text.js";
import { ADDRESS_LOOKUP_BATCH_LIMIT, AddressBatchTooLarge } from "./address-lookup.js";
import type { AddressLookup } from "./address-lookup.js";
import type { RoleLookup } from "./role-lookup.js";
import type { KernelVerifier } from "./jwt.js";
import { mergeLogEvents, permittedLogFields } from "./log-events.js";
import type { LogEventCatalog, LogLevel } from "./log-events.js";
import type { EmbedContext, EmbedRole, Embedder, Logger } from "./ports.js";
import type { ReportedSpend } from "./invocation-context.js";
import type { NotificationKind } from "./notification-kind.js";
import type {
  MessageProvider,
  MessageSendResult,
  NotificationDrainStore,
  NotificationOutcome,
  NotificationSendWindow,
  OutboundMessage,
} from "./notification-drain.js";

export { buildAuthzContext } from "./context.js";
export { createFakeObjectStore } from "./object-store-fake.js";
export {
  createMemoryAuditEmitter,
  createMemoryAuditOutbox,
  createMemoryBudgetLedger,
  createMemoryChangeMarks,
  createMemoryDomainHandles,
  createMemoryEffects,
  createMemoryFreezeStore,
  createMemoryIdempotencyStore,
  createMemoryRateLimiter,
  createMemoryRelationStore,
  memoryKeyOf,
  memoryRuntimePorts,
} from "./memory-ports.js";
export type {
  MemoryAuditOutbox,
  MemoryChangeMark,
  MemoryChangeMarks,
  MemoryEffects,
  MemoryHeldKey,
  MemoryIdempotencyOptions,
  MemoryKeyCall,
  MemoryLogLine,
  MemoryRelation,
  MemoryRuntime,
  MemoryRuntimeOptions,
  MemoryRuntimePorts,
  MemorySpend,
  MemoryStagedRow,
  MemoryUnitRecord,
} from "./memory-ports.js";
export type { FakeObjectStore } from "./object-store-fake.js";
export { createMemoryDirectUpload, createMemoryFileIntakeStore, createMemoryUploadTickets } from "./file-intake-fake.js";
export type { MemoryDirectUpload, MemoryFileIntakeStore, MemoryUploadTickets } from "./file-intake-fake.js";
export { createMemoryAgentLeaseStore } from "./memory-agent-leases.js";
export type { MemoryAgentLease, MemoryAgentLeaseStore } from "./memory-agent-leases.js";
export type { AuthzContext, AuthzFields, ClaimStatus } from "./context.js";
// The contacts domain's stand-ins (`SEC-20g`): the scripted channel provider and the stores in memory.
export {
  SCRIPTED_CHANNEL_HEADERS,
  SCRIPTED_CHANNEL_PROVIDER,
  SCRIPTED_OPT_OUT_KEYWORDS,
  createScriptedChannelProvider,
} from "./contact-channel.js";
export type {
  ScriptedChannelOptions,
  ScriptedChannelProvider,
  ScriptedChannelSend,
  ScriptedChannelSendRecord,
  ScriptedInboundItem,
} from "./contact-channel.js";
export { createMemoryContacts } from "./memory-contacts.js";
export type { MemoryContacts } from "./memory-contacts.js";
// The channel kit every channel provider adapter passes (`guides/platform-adapters.md` "Channel provider").
export { CHANNEL_KIT_CHECKS, CHANNEL_KIT_RETRY_AFTER_SECONDS, runChannelProviderKit } from "./contact-channel-kit.js";
export type {
  ChannelKitCheck,
  ChannelKitCheckName,
  ChannelKitDeps,
  ChannelKitExchanges,
  ChannelKitInboundItem,
  ChannelKitOptions,
  ChannelKitReport,
} from "./contact-channel-kit.js";
// The payment port's stand-in and the kit every payment provider adapter passes (`CONN-22`, `guides/platform-adapters.md` "Payment provider").
export { SCRIPTED_PAYMENT_PROVIDER, createScriptedPaymentProvider } from "./payment-provider.js";
export type {
  ScriptedPaymentAnswer,
  ScriptedPaymentCall,
  ScriptedPaymentOptions,
  ScriptedPaymentProvider,
  ScriptedVendorOutcome,
  ScriptedVendorState,
} from "./payment-provider.js";
export {
  PAYMENT_KIT_ACCOUNT_NUMBER,
  PAYMENT_KIT_CASES,
  PAYMENT_KIT_CHECKS,
  PAYMENT_KIT_NOW,
  PAYMENT_KIT_RETRY_AFTER_SECONDS,
  PAYMENT_KIT_WARNINGS,
  PAYMENT_KIT_WIRE_CHECKS,
  paymentKitRequests,
  runPaymentProviderKit,
} from "./payment-provider-kit.js";
export type {
  PaymentKitCase,
  PaymentKitCheck,
  PaymentKitCheckName,
  PaymentKitDeps,
  PaymentKitExchange,
  PaymentKitOptions,
  PaymentKitReport,
  PaymentKitRequests,
  PaymentKitWarning,
  PaymentKitWarningName,
} from "./payment-provider-kit.js";
export { fakeKernelOAuth } from "./surfaces/web-session/fake-kernel.js";
export type { FakeKernelCalls, FakeKernelFault, FakeKernelOAuth, FakeKernelOAuthOptions } from "./surfaces/web-session/fake-kernel.js";
export { SIGN_IN_JOURNEY_CASES, SignInJourneyFailed, expectSignInJourney, signInJourney } from "./testing/sign-in-journey.js";
export { fixtureUiBuild } from "./testing/ui-build.js";
export type {
  SignInJourneyApp,
  SignInJourneyCase,
  SignInJourneyCaseName,
  SignInJourneyDeps,
  SignInJourneyReport,
  SignInJourneyTarget,
} from "./testing/sign-in-journey.js";

export interface CapturedLine {
  readonly event: string;
  /** `warn` for an uncatalogued name (`OBS-04`). */
  readonly level: LogLevel;
  readonly uncatalogued: boolean;
  readonly fields: Readonly<Record<string, string | number | boolean>>;
}

export interface CaptureLogger extends Logger {
  readonly lines: readonly CapturedLine[];
  events(name: string): CapturedLine[];
  /** Throws if none. */
  expectEvent(name: string, fields?: Record<string, string | number | boolean>): CapturedLine;
}

/**
 * `OBS-10`. Never redacts, so a canary secret that reached a field is visible.
 * Drops a string field the event's catalog entry does not permit into
 * `dropped_fields`, as the production logger does (`OBS-09a`), so a test sees
 * the line production writes and a call that drifts from its entry fails.
 */
export function captureLogger(options: { events?: LogEventCatalog } = {}): CaptureLogger {
  const catalog = mergeLogEvents(options.events);
  const lines: CapturedLine[] = [];
  const matches = (line: CapturedLine, fields: Record<string, string | number | boolean>): boolean =>
    Object.entries(fields).every(([key, value]) => line.fields[key] === value);
  return {
    lines,
    internal(event, fields) {
      const spec = Object.hasOwn(catalog, event) ? catalog[event] : undefined;
      lines.push({
        event,
        level: spec?.level ?? "warn",
        uncatalogued: spec === undefined,
        fields: spec === undefined ? { ...fields } : permittedLogFields(spec, fields),
      });
    },
    events(name) {
      return lines.filter((line) => line.event === name);
    },
    expectEvent(name, fields = {}) {
      const found = lines.find((line) => line.event === name && matches(line, fields));
      if (found === undefined) {
        const seen = lines.map((line) => line.event).join(", ") || "none";
        throw new Error(
          `Expected a "${name}" log line with ${JSON.stringify(fields)}; lines seen: ${seen}.`,
        );
      }
      return found;
    },
  };
}

export interface TestTokens {
  readonly issuer: string;
  readonly audience: string;
  /** A `data:` URL holding the throwaway public key, so the verifier fetches no network address. */
  readonly jwksUri: string;
  /**
   * A token signed by the throwaway key: a user with no scopes, issued now and
   * expiring in four minutes, unless `claims` says otherwise. A registered
   * claim (`iss`, `aud`, `iat`, `exp`) given here replaces the default, which
   * is how a test mints an expired token or one for another app.
   */
  mint(claims?: Record<string, unknown>): Promise<string>;
  /** The same token signed by a second key the verifier never sees, under the same key id. */
  mintWithWrongKey(claims?: Record<string, unknown>): Promise<string>;
  /** The real verifier (`createKernelVerifier`) over the throwaway key. */
  verifier(logger: Logger): KernelVerifier;
}

/**
 * Tokens for a test that runs the real verifier (`SEC-27`). Each call makes
 * its own RS256 key pair, held in memory and never written anywhere; nothing
 * outside the test trusts it. `jose` and the verifier load on the first call,
 * so the other exports of this subpath do not need `jose` installed.
 */
export async function createTestTokens(options: { issuer?: string; audience?: string } = {}): Promise<TestTokens> {
  const { SignJWT, exportJWK, generateKeyPair } = await import("jose");
  const { JWT_LIFETIME_CEILINGS, createKernelVerifier } = await import("./jwt.js");
  const issuer = options.issuer ?? "https://kernel.test";
  const audience = options.audience ?? "https://app.test";
  const kid = "test-key";
  const [trusted, stranger] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
  const keys = { keys: [{ ...(await exportJWK(trusted.publicKey)), kid, alg: "RS256", use: "sig" }] };
  const jwksUri = `data:application/json,${encodeURIComponent(JSON.stringify(keys))}`;

  const sign = (key: typeof trusted.privateKey, claims: Record<string, unknown>): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: audience,
      iat: now,
      // A minute inside the shorter ceiling, so a default token holds for either principal type (`JWT-05`).
      exp: now + JWT_LIFETIME_CEILINGS.service_access - 60,
      sub: "usr_test",
      jti: globalThis.crypto.randomUUID(),
      principal_type: "user",
      roles: [],
      scopes: [],
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .sign(key);
  };

  return {
    issuer,
    audience,
    jwksUri,
    mint: (claims = {}) => sign(trusted.privateKey, claims),
    mintWithWrongKey: (claims = {}) => sign(stranger.privateKey, claims),
    verifier: (logger) => createKernelVerifier({ issuer, audience, jwksUri, logger }),
  };
}

/** What `createTestEmbedder` takes. */
export interface TestEmbedderOptions {
  /** The length of every vector: the width the app's search migration was rendered with. */
  width: number;
  /** Default `"test-embedder"`. Two embedders of different ids stand in for two models. */
  model_id?: string;
  /**
   * The paraphrases the tests name: each topic with the words that mean it.
   * Words of one topic embed in one direction, so two texts that share a
   * topic are near whatever words they use. A word is lowercase letters and
   * digits; one word belongs to one topic.
   */
  topics?: Readonly<Record<string, readonly string[]>>;
  /** How many plain words a topic word counts as. Default 1: a topic word is a word, spelt several ways. */
  topic_weight?: number;
  /** Words that carry no direction. Default `TEST_EMBEDDER_STOP_WORDS`. */
  stop_words?: readonly string[];
  /** Reported through `ctx.reportSpend` once per call, as a provider reports usage. */
  spend_per_call?: ReportedSpend;
}

/** The embedder a test binds, with what it was asked. */
export interface TestEmbedder extends Embedder {
  readonly distance: "cosine";
  /** The texts of each call, in order. */
  readonly calls: readonly (readonly string[])[];
  /** The role each call named, in the same order; `undefined` where it named none. */
  readonly roles: readonly (EmbedRole | undefined)[];
}

export const TEST_EMBEDDER_STOP_WORDS: readonly string[] = ["a", "an", "and", "at", "by", "for", "in", "of", "s", "the", "to"];

/** FNV-1a over the UTF-16 code units: the seed of a word's direction. */
function seedOf(word: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < word.length; index += 1) {
    hash ^= word.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Adds `weight` times the direction of `word` to `sum`: `width` values in [-1, 1) from a seeded generator (mulberry32). */
function addDirection(sum: number[], word: string, weight: number): void {
  let state = seedOf(word);
  for (let index = 0; index < sum.length; index += 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    const unit = ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    sum[index] = (sum[index] ?? 0) + weight * (2 * unit - 1);
  }
}

/**
 * A deterministic embedder for a test tier: no provider, no network, no
 * clock, so the same text yields the same vector on every machine.
 *
 * A text is lowercased and cut into words of letters and digits. Each word
 * that is no stop word adds one direction to the sum: its topic's, counted
 * `topic_weight` times, where `topics` names the word, and otherwise its
 * own. A direction is `width` pseudo-random values seeded by a hash of the
 * topic or word. The sum is scaled to length one, and a text with no word
 * left gets the direction of the empty text. Two texts are near by cosine
 * when they share topics or words, each time a word occurs.
 *
 * Its limits: it knows no meaning beyond the table it is handed, no word
 * order, no inflection (a plural is another word unless the table lists it)
 * and no rarity, so a common word counts as much as a name. Directions are
 * near orthogonal only at a width of some hundreds; at a small width
 * unrelated texts land close. It says nothing of how a real model ranks.
 */
export function createTestEmbedder(options: TestEmbedderOptions): TestEmbedder {
  const width = options.width;
  if (!Number.isInteger(width) || width < 1) {
    throw new Error(`createTestEmbedder: the width "${String(width)}" is not a positive whole number.`);
  }
  const topicWeight = options.topic_weight ?? 1;
  if (typeof topicWeight !== "number" || !Number.isFinite(topicWeight) || topicWeight <= 0) {
    throw new Error(`createTestEmbedder: topic_weight "${String(topicWeight)}" is not a positive number.`);
  }
  const topicOf = new Map<string, string>();
  for (const [topic, words] of Object.entries(options.topics ?? {})) {
    for (const word of words) {
      if (!/^[\p{L}\p{N}]+$/u.test(word) || word !== word.toLowerCase()) {
        throw new Error(`createTestEmbedder: the word "${word}" of the topic "${topic}" is not lowercase letters and digits.`);
      }
      const known = topicOf.get(word);
      if (known !== undefined && known !== topic) {
        throw new Error(`createTestEmbedder: the word "${word}" is named under two topics, "${known}" and "${topic}".`);
      }
      topicOf.set(word, topic);
    }
  }
  const stop = new Set(options.stop_words ?? TEST_EMBEDDER_STOP_WORDS);
  const calls: (readonly string[])[] = [];
  const roles: (EmbedRole | undefined)[] = [];

  const vectorOf = (text: string): number[] => {
    const sum = new Array<number>(width).fill(0);
    const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !stop.has(word));
    if (words.length === 0) addDirection(sum, "", 1);
    for (const word of words) {
      const topic = topicOf.get(word);
      // The prefix keeps a topic's direction apart from that of a word spelt like its name.
      if (topic === undefined) addDirection(sum, `word:${word}`, 1);
      else addDirection(sum, `topic:${topic}`, topicWeight);
    }
    const length = Math.sqrt(sum.reduce((total, value) => total + value * value, 0));
    // A sum that cancels to nothing has no direction: the first axis stands for it.
    return length === 0 ? sum.map((_, index) => (index === 0 ? 1 : 0)) : sum.map((value) => value / length);
  };

  return {
    model_id: options.model_id ?? "test-embedder",
    width,
    distance: "cosine",
    calls,
    roles,
    embed(texts: readonly string[], ctx: EmbedContext): Promise<readonly (readonly number[])[]> {
      calls.push([...texts]);
      roles.push(ctx.role);
      if (options.spend_per_call !== undefined) ctx.reportSpend(options.spend_per_call);
      return Promise.resolve(texts.map(vectorOf));
    },
  };
}

/** The seeded address lookup: the kernel's `IDN-12` lookup as local and test bind it (`NTF-11`). */
export interface TestAddressLookup extends AddressLookup {
  /** The subjects each call named, in order. */
  readonly calls: readonly (readonly string[])[];
}

/**
 * A lookup over a fixed map from kernel subject to address. A subject not
 * seeded has no address. It refuses more than `ADDRESS_LOOKUP_BATCH_LIMIT`
 * subjects as the kernel does, before recording the call.
 */
export function createTestAddressLookup(addresses: Readonly<Record<string, string>> = {}): TestAddressLookup {
  const seeded = new Map(Object.entries(addresses));
  const calls: (readonly string[])[] = [];
  return {
    calls,
    lookup(subjects: readonly string[]): Promise<ReadonlyMap<string, string>> {
      if (subjects.length > ADDRESS_LOOKUP_BATCH_LIMIT) return Promise.reject(new AddressBatchTooLarge(subjects.length));
      calls.push([...subjects]);
      const found = new Map<string, string>();
      for (const subject of subjects) {
        const address = seeded.get(subject);
        if (address !== undefined) found.set(subject, address);
      }
      return Promise.resolve(found);
    },
  };
}

/** The seeded role lookup: the kernel's `read_app_roles` (`IDN-12` 12c) as local and test bind it. */
export interface TestRoleLookup extends RoleLookup {
  /** The subjects each call named, in order. */
  readonly calls: readonly (readonly string[])[];
  /** Sets a subject's roles on the app, as a grant or revoke would; an empty list removes them. */
  set(subject: string, roles: readonly string[]): void;
}

/**
 * A lookup over a map from kernel subject to its role names on the app, which
 * `set` changes between calls. A subject not seeded, or set to no roles, holds
 * none and is absent. It refuses more than `ADDRESS_LOOKUP_BATCH_LIMIT`
 * subjects as the kernel does, before recording the call.
 */
export function createTestRoleLookup(roles: Readonly<Record<string, readonly string[]>> = {}): TestRoleLookup {
  const seeded = new Map<string, readonly string[]>();
  const set = (subject: string, names: readonly string[]): void => {
    if (names.length === 0) seeded.delete(subject);
    else seeded.set(subject, [...new Set(names)].sort());
  };
  for (const [subject, names] of Object.entries(roles)) set(subject, names);
  const calls: (readonly string[])[] = [];
  return {
    calls,
    set,
    lookup(subjects: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
      if (subjects.length > ADDRESS_LOOKUP_BATCH_LIMIT) return Promise.reject(new AddressBatchTooLarge(subjects.length));
      calls.push([...subjects]);
      const found = new Map<string, readonly string[]>();
      for (const subject of subjects) {
        const names = seeded.get(subject);
        if (names !== undefined) found.set(subject, [...names]);
      }
      return Promise.resolve(found);
    },
  };
}

/** One send the capture provider took: the message as the drain built it, its links, and its key. */
export interface CapturedMessage {
  readonly message: OutboundMessage;
  /** Every distinct URL the message carries, as the capture read it: the text's bare URLs, then the HTML part's hrefs. */
  readonly links: readonly string[];
  readonly idempotency_key: string;
  readonly result: MessageSendResult | "threw" | "hung";
}

/** A scripted answer: a result, a throw, or a send that never answers (the drain's bound then passes). */
export type ScriptedSend = MessageSendResult | "throw" | "hang";

/** The capture provider (`NTF-11`), with every send it took. */
export interface CaptureMessageProvider extends MessageProvider {
  /** Every send, in order, whatever it was answered. */
  readonly calls: readonly CapturedMessage[];
  /** The sends answered `sent`. */
  readonly delivered: readonly CapturedMessage[];
  /** Answers the next sends with these, in order; once they run out, every send is `sent`. */
  respond(...answers: ScriptedSend[]): void;
}

/** The distinct URLs a message carries: bare URLs in its text, then hrefs in its HTML part, unescaped. */
function linksIn(message: OutboundMessage): readonly string[] {
  // A drain-built URL holds only these characters, so punctuation after one in the text is not part of it.
  const found = [...message.text.matchAll(/https?:\/\/[A-Za-z0-9._~\/:%-]+/g)].map((match) => match[0].replace(/[.:]+$/, ""));
  for (const match of (message.html ?? "").matchAll(/\shref="([^"]*)"/g)) {
    found.push((match[1] ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  }
  return [...new Set(found)];
}

/**
 * The provider local and test bind (`NTF-11`): it records each send in
 * memory and reaches no address. It answers `sent` unless a test scripted
 * another answer, and refuses nothing it is not told to.
 */
export function createCaptureMessageProvider(name = "capture"): CaptureMessageProvider {
  const calls: CapturedMessage[] = [];
  const script: ScriptedSend[] = [];
  return {
    name,
    calls,
    get delivered() {
      return calls.filter((call) => typeof call.result === "object" && call.result.outcome === "sent");
    },
    respond(...answers) {
      script.push(...answers);
    },
    send(message, idempotency_key) {
      const answer = script.shift() ?? { outcome: "sent" };
      const result = answer === "throw" ? "threw" : answer === "hang" ? "hung" : answer;
      calls.push({ message: { ...message }, links: linksIn(message), idempotency_key, result });
      if (answer === "throw") return Promise.reject(new Error("capture provider: scripted failure"));
      if (answer === "hang") return new Promise<MessageSendResult>(() => undefined);
      return Promise.resolve(answer);
    },
  };
}

/** One row of the memory store: the notifications table's columns the drain reads and writes. */
export interface MemoryNotificationRow {
  id: string;
  kind: string;
  recipient_sub: string;
  record_id: string;
  parameters: unknown;
  idempotency_key: string;
  correlation_id: string;
  staged_at: Date;
  expires_at: Date;
  retry_from: Date;
  status: "pending" | NotificationOutcome;
  attempt_count: number;
  next_attempt_at: Date;
  outcome_at: Date | null;
  refusal_status: number | null;
  /** `NTF-08b`: an agent invocation's staging: its envelope and the agent. */
  envelope_id?: string;
  principal_sub?: string;
  /** The person the staging acted for. */
  origin_sub?: string;
}

/** What a test stages in the memory store, as a staging port would. */
export interface MemoryStaging {
  readonly kind: Pick<NotificationKind, "name" | "ttl_seconds">;
  readonly recipient_sub: string;
  readonly record_id: string;
  readonly parameters: unknown;
  readonly idempotency_key: string;
  readonly staged_at: Date;
  readonly correlation_id?: string;
  /** The person the staging acted for, whose turn the row is claimed in (`ARCH-22k`); the recipient where a test names none. */
  readonly origin_sub?: string;
  /** `NTF-08b`: staged by an agent invocation under this envelope, by `principal_sub` for `origin_sub`. */
  readonly agent?: { readonly envelope_id: string; readonly principal_sub: string; readonly origin_sub: string };
}

/** The memory store, with its rows and the preferences a test sets. */
export interface MemoryNotificationDrainStore extends NotificationDrainStore {
  readonly rows: readonly MemoryNotificationRow[];
  /** Adds a row as staging would; a repeat (kind, key) adds none. Returns the row's id. */
  stage(staging: MemoryStaging): string;
  optOut(recipient_sub: string, kind: string, opted_out?: boolean): void;
  /** The operator's re-drive: a quarantined row owed again from `now`, its retry horizon counted from `now`. */
  redrive(id: string, now: Date): void;
  row(id: string): MemoryNotificationRow;
}

/**
 * The notifications table as the drain sees it, in memory, for `pnpm test`
 * and an example's tests. It keeps the PostgreSQL store's semantics: a claim
 * moves `next_attempt_at` to the lease, and `record` writes only a row still
 * owed.
 */
export function createMemoryNotificationDrainStore(): MemoryNotificationDrainStore {
  const rows: MemoryNotificationRow[] = [];
  const opted = new Map<string, boolean>();
  const owed = (row: MemoryNotificationRow): boolean => row.status === "pending" || row.status === "indeterminate" || row.status === "held";
  const waitingToSend = (row: MemoryNotificationRow): boolean => row.status === "pending" || row.status === "indeterminate";
  const find = (id: string): MemoryNotificationRow => {
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) throw new Error(`memory notification store: no row ${id}.`);
    return row;
  };
  return {
    rows,
    row: find,
    stage(staging) {
      const held = rows.find((row) => row.kind === staging.kind.name && row.idempotency_key === staging.idempotency_key);
      if (held !== undefined) return held.id;
      const id = String(rows.length + 1);
      rows.push({
        id,
        kind: staging.kind.name,
        recipient_sub: staging.recipient_sub,
        record_id: staging.record_id,
        parameters: storedText(staging.parameters),
        idempotency_key: staging.idempotency_key,
        correlation_id: staging.correlation_id ?? `cor_staging_${id}`,
        staged_at: staging.staged_at,
        expires_at: new Date(staging.staged_at.getTime() + staging.kind.ttl_seconds * 1000),
        retry_from: staging.staged_at,
        status: "pending",
        attempt_count: 0,
        next_attempt_at: staging.staged_at,
        outcome_at: null,
        refusal_status: null,
        ...(staging.origin_sub === undefined ? {} : { origin_sub: staging.origin_sub }),
        ...(staging.agent === undefined ? {} : { ...staging.agent }),
      });
      return id;
    },
    optOut(recipient_sub, kind, opted_out = true) {
      opted.set(`${recipient_sub}\u0000${kind}`, opted_out);
    },
    redrive(id, now) {
      const row = find(id);
      if (row.status !== "quarantined") return;
      Object.assign(row, { status: "pending", refusal_status: null, next_attempt_at: now, retry_from: now });
    },
    claimDue(now, lease_until, limit) {
      const turns = new Map<string, number>();
      const due = rows
        .filter((row) => owed(row) && row.next_attempt_at.getTime() <= now.getTime())
        .sort((a, b) => a.next_attempt_at.getTime() - b.next_attempt_at.getTime() || Number(a.id) - Number(b.id))
        // `ARCH-22k`: in turns by the person each row was staged for, oldest first within each.
        .map((row) => {
          const turn = turns.get(row.origin_sub ?? row.recipient_sub) ?? 0;
          turns.set(row.origin_sub ?? row.recipient_sub, turn + 1);
          return { row, turn };
        })
        .sort((a, b) => a.turn - b.turn)
        .slice(0, limit)
        .map(({ row }) => row);
      for (const row of due) row.next_attempt_at = lease_until;
      return Promise.resolve(
        due.map((row) => ({
          id: row.id,
          kind: row.kind,
          recipient_sub: row.recipient_sub,
          record_id: row.record_id,
          parameters: structuredClone(row.parameters),
          idempotency_key: row.idempotency_key,
          correlation_id: row.correlation_id,
          staged_at: row.staged_at,
          expires_at: row.expires_at,
          retry_from: row.retry_from,
          status: row.status as "pending" | "indeterminate" | "held",
          attempt_count: row.attempt_count,
          ...(row.envelope_id === undefined ? {} : { envelope_id: row.envelope_id, principal_sub: row.principal_sub ?? "", origin_sub: row.origin_sub ?? "" }),
        })),
      );
    },
    sendsSince(recipients, since) {
      const wanted = new Set(recipients);
      const buckets = new Map<string, NotificationSendWindow>();
      for (const row of rows) {
        if (row.status !== "sent" || row.outcome_at === null || row.outcome_at.getTime() <= since.getTime()) continue;
        if (!wanted.has(row.recipient_sub)) continue;
        const key = `${row.recipient_sub}\u0000${row.kind}`;
        const held = buckets.get(key);
        buckets.set(key, {
          recipient_sub: row.recipient_sub,
          kind: row.kind,
          count: (held?.count ?? 0) + 1,
          oldest: held === undefined || row.outcome_at < held.oldest ? row.outcome_at : held.oldest,
        });
      }
      return Promise.resolve([...buckets.values()]);
    },
    optedOut(pairs) {
      const out = new Set<string>();
      for (const pair of pairs) {
        const key = `${pair.recipient_sub}\u0000${pair.kind}`;
        if (opted.get(key) === true) out.add(key);
      }
      return Promise.resolve(out);
    },
    record(id, update) {
      const row = find(id);
      if (!owed(row)) return Promise.resolve();
      const { status, attempt_count, next_attempt_at, outcome_at, refusal_status } = update;
      Object.assign(row, { status, attempt_count, next_attempt_at, outcome_at, refusal_status });
      return Promise.resolve();
    },
    backlog() {
      const waiting = rows.filter(waitingToSend).map((row) => row.staged_at.getTime());
      return Promise.resolve({
        oldest_owed_staged_at: waiting.length === 0 ? null : new Date(Math.min(...waiting)),
        quarantined: rows.filter((row) => row.status === "quarantined").length,
        undeliverable: rows.filter((row) => row.status === "undeliverable").length,
      });
    },
  };
}

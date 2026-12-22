// SECURITY: issues upload tickets, bearer credentials a host's sandbox spends, serves the unauthenticated route that spends them, and fetches a host's file links, `contracts/security.md` "Security-sensitive paths".
/**
 * File intake (`SEC-29`, `SEC-23`, `SEC-25`, `MCP-33`, `DATA-23`): a file only
 * a person's chat holds reaches a capability without its bytes passing through
 * a tool call.
 *
 * An app opts in by declaring a capability with `defineFileIntake`. Nothing
 * here runs, mounts or migrates for an app that declares none: `mountRest`
 * serves `PUT /v1/uploads/<ticket>` only where the registry holds such a
 * capability, and the ticket table is a migration template the app renders
 * into its own migrations only when it opts in.
 *
 * 1. **Issue.** The capability takes `{ file_name, size_bytes, media_type,
 *    sha256 }` and answers an **upload ticket**: 256 random bits, stored as
 *    their SHA-256 alone, bound to the calling principal (`limiterBucket`),
 *    one file kind and the declared size, type and hash, living 10 minutes
 *    and spent once. The answer is the app's own URL, `PUT`, its headers, a
 *    command template whose `<path>` the host's sandbox fills in, the
 *    **file reference** the upload becomes, and the allowlist hint naming the
 *    app's exact host. The issue is the audited act; its row names the file
 *    reference, never the ticket.
 * 2. **Upload.** The route looks the ticket up by its hash and compares in
 *    constant time, streams the body against the declared size, checks the
 *    SHA-256 and the sniffed type against the kind's allowlist, then in one
 *    unit spends the ticket and writes the bytes through the app's
 *    `FileIntakeStore`. A refused body spends the ticket too, so a holder
 *    gets one attempt. Nothing echoes the ticket: no log line, audit row,
 *    error body or table holds it.
 * 3. **Use.** A consuming capability takes the file as a `fileRef(kind)`
 *    field, `{ file_ref, file_name, size_bytes }`, so the host's approval of
 *    that call shows what is attached, and its handler calls
 *    `intake.resolve`, which refuses a reference another principal uploaded,
 *    one of another kind, one unattached for 24 hours, and a name or size that
 *    differs from the stored file.
 *
 * **Direct upload.** A body past the app function's request cap goes
 * straight to the object store: where the app configures `direct`, a ticket
 * whose declared size is over `threshold_bytes` is a direct ticket. Its
 * command makes two requests, so the body never passes through the app: a
 * bodiless PUT to the route, which checks the ticket and answers `307` to a
 * PUT presigned for the key
 * `<key_prefix><file reference>`, this exact length and SHA-256 and
 * `If-None-Match: *`, on the app's own origin, so the store refuses another
 * body and a second write; then the body, to that `Location`. The
 * presigned URL reaches only that redirect,
 * never a tool result, log line, audit row or table. The first `resolve` of
 * its reference inspects the object, sniffs its head and adopts it into the
 * app's store, consuming and attaching the ticket on one unit.
 *
 * A host that hands a tool its own file link (`_meta["openai/fileParams"]`)
 * reaches the same path: a `fileRef(kind, { host_file: true })` field also
 * takes `{ download_url, file_id }`, which `resolve` fetches only from the
 * https origins the app configures, following no redirect, under the kind's
 * size cap and a deadline. That leg is built from the host's published
 * reference and is unverified against a live host.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { limiterBucket } from "./context.js";
import { domainOf } from "./descriptor.js";
import type { CapabilityFields, QualifiedResourceType, RegisteredCapability } from "./descriptor.js";
import { DomainError, Forbidden, NotFound } from "./errors.js";
import type { ProblemIssue } from "./errors.js";
import { fetchWithDeadline, OutboundCallFailed, OutboundResponseTooLarge } from "./fetch-with-deadline.js";
import { FILE_KIND_MAX_BYTES } from "./file-kind.js";
import type { FileKind } from "./file-kind.js";
import type { InvocationContext } from "./invocation-context.js";
import type { DomainHandles, Logger, UnitHandle } from "./ports.js";
import type { Registry } from "./registry.js";
import { defineBuilt } from "./registry.js";
import { compoundDirectoryInHead, compoundDirectoryRange, judgeContentType, sniffContentType, SNIFF_BYTES } from "./sniff.js";
import type { StorableContentType } from "./sniff.js";

/** `SEC-29`. An upload ticket's life. */
export const UPLOAD_TICKET_SECONDS = 10 * 60;

/** `SEC-25`. How long the route may take reading one upload body; past it the ticket is spent. */
export const UPLOAD_BODY_SECONDS = 120;

/** A file reference not attached within this long resolves no more. */
export const FILE_REF_UNATTACHED_SECONDS = 24 * 60 * 60;

/** The route `mountRest` serves for an app that declares file intake. */
export const UPLOAD_ROUTE = "/v1/uploads/:ticket";

/** The path prefix of every upload URL. */
export const UPLOAD_PATH_PREFIX = "/v1/uploads/";

/** The host file param's wire name, the one vendor name in the core's code paths. */
export const HOST_FILE_PARAMS_META = "openai/fileParams";

/** How long a host file fetch may take, end to end, unless the app sets another. */
export const HOST_FILE_DEADLINE_MS = 30_000;

/** The JSON Schema keyword a `fileRef()` field carries, naming its file kind. */
export const FILE_REF_SCHEMA_KEY = "x-actionspace-file-kind";

/** The keyword marking a field that also takes a host file param. */
const HOST_FILE_SCHEMA_KEY = "x-actionspace-host-file";

/** `MCP-33`: declared sizes above this go to the object store directly, unless the app sets another; under a function's 6 MB request cap after framing. */
export const DIRECT_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;

/** The key prefix every direct upload lands under, unless the app sets another. */
export const DIRECT_UPLOAD_KEY_PREFIX = "intake/";

/** The longest a legacy Office file's directory may lie into a direct upload for its type to be read; past it the file is refused as an unknown type. */
const DIRECT_DIRECTORY_MAX_OFFSET = 8 * 1024 * 1024;

/** A key prefix: lower-case path segments, each ending in `/`. */
const KEY_PREFIX = /^(?:[a-z0-9][a-z0-9-]*\/)+$/;

/** 256 bits, base64url without padding. */
const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** `fref_` and 128 random bits, hex. */
export const FILE_REF_PATTERN = /^fref_[0-9a-f]{32}$/;

/** `SEC-23`: bounded, with no character a table, a header or a shell line refuses. */
const FileName = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !/[\u0000-\u001f\u007f]/.test(name), "A file name holds no control character.");

/** A row's states: `issued` until its upload, then `ready` or `refused`; `attached` once a capability resolved it. */
export const UPLOAD_TICKET_STATES = ["issued", "ready", "refused", "attached"] as const;

export type UploadTicketState = (typeof UPLOAD_TICKET_STATES)[number];

/** One ticket and the file reference it becomes: one row. */
export interface UploadTicketRecord {
  /** The file reference, `fref_<hex>`. */
  readonly id: string;
  /** SHA-256 of the ticket, hex; `null` on a reference a host file param made, which no ticket names. */
  readonly ticket_hash: string | null;
  /** `limiterBucket` of the issuing call: the acting principal, and under delegation the person acted for. */
  readonly principal: string;
  /** The subject the file belongs to: under delegation the person acted for, else the caller: `acting_for.sub`. */
  readonly owner: string;
  /** The file kind's name. */
  readonly kind: string;
  readonly file_name: string;
  readonly media_type: string;
  readonly size_bytes: number;
  /** Hex. */
  readonly sha256: string;
  readonly state: UploadTicketState;
  /** The ticket's expiry. */
  readonly expires_at: Date;
  /** The id the `FileIntakeStore` answered; set from `ready` on. */
  readonly stored_id: string | null;
  /** The sniffed type; set from `ready` on. */
  readonly content_type: string | null;
  readonly uploaded_at: Date | null;
  readonly attached_at: Date | null;
}

/**
 * The ticket table (runtime-pg's `createPgUploadTickets`, or
 * `createMemoryUploadTickets` in a test). Every call runs on the caller's
 * unit. A conditional write answers whether it moved the row, so two
 * uploads racing on one ticket leave one winner.
 */
export interface UploadTicketStore {
  insert(unit: UnitHandle, row: UploadTicketRecord): Promise<void>;
  /** The row whose ticket hashes to `ticket_hash`. */
  findByTicketHash(unit: UnitHandle, ticket_hash: string): Promise<UploadTicketRecord | undefined>;
  get(unit: UnitHandle, id: string): Promise<UploadTicketRecord | undefined>;
  /** `issued` and unexpired at `now` to `ready`, uploaded at `now` with its sniffed type; `false` when the row was not. */
  consume(unit: UnitHandle, args: { id: string; now: Date; content_type: string }): Promise<boolean>;
  /** Records where a consumed row's bytes went, on the same unit. */
  stored(unit: UnitHandle, args: { id: string; stored_id: string }): Promise<void>;
  /** `issued` to `refused`; `false` when the row was not `issued`. */
  refuse(unit: UnitHandle, args: { id: string; now: Date }): Promise<boolean>;
  /** `ready` to `attached`; a row already attached stays as it is. */
  attach(unit: UnitHandle, args: { id: string; now: Date }): Promise<void>;
  /**
   * Deletes up to `limit` rows past use: tickets refused and expired, tickets
   * expired unspent longer than `FILE_REF_UNATTACHED_SECONDS` ago (a direct
   * upload's object is written before its ticket expires and resolved after),
   * and references attached, or left unattached, longer than
   * `FILE_REF_UNATTACHED_SECONDS` ago. Answers the stored ids of the
   * unattached ones, whose files the caller removes, and every deleted row a
   * ticket named; an attached file is the domain's.
   */
  prune(unit: UnitHandle, args: { now: Date; limit: number }): Promise<PrunedTickets>;
}

/** What one prune batch deleted. */
export interface PrunedTickets {
  readonly deleted: number;
  /** The stored ids of references deleted unattached, whose files the caller removes. */
  readonly unattached: string[];
  /** Every deleted row a ticket named, so the caller removes a direct upload's object (`MCP-33`). */
  readonly ticketed: readonly { readonly id: string; readonly size_bytes: number; readonly stored_id: string | null }[];
}

/** One validated file, as the route or a host file fetch hands it to the store. */
export interface IntakeFile {
  readonly file_ref: string;
  readonly kind: FileKind;
  /** `limiterBucket` of the issuing call. */
  readonly principal: string;
  /** The subject whose row the file is (`DATA-21`): under delegation the person acted for, else the caller. */
  readonly owner: string;
  readonly file_name: string;
  /** The sniffed type, in the kind's allowlist. */
  readonly content_type: StorableContentType;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

/**
 * Where an app keeps a received file: its own files table and object store,
 * or a table of bytes. `put` runs on the unit that spends the ticket, so a
 * failed write leaves the ticket unspent. On the upload route that unit is
 * anonymous: the file's `owner` is the subject the row belongs to. A kind whose
 * scan stance names a scanner is held quarantined by the store until its
 * verdict, as the domain's files table holds any stored file (`DATA-23`).
 */
export interface FileIntakeStore {
  /** Stores the file; answers the id the domain reads it back by. */
  put(unit: UnitHandle, file: IntakeFile): Promise<{ stored_id: string }>;
  /** Removes files whose references lapsed unattached. A missing id is not an error. */
  remove(unit: UnitHandle, stored_ids: readonly string[]): Promise<void>;
  /**
   * Records a file a direct upload already wrote to the object store at
   * `key` (`MCP-33`), on the unit that consumes its ticket. It copies the
   * object to a key of its own (`DATA-23`), since `key` is a staging key that
   * prune and the bucket's lifecycle remove, and answers the id the domain
   * reads the copy back by. Required where the app configures `direct`.
   */
  adopt?(unit: UnitHandle, file: Omit<IntakeFile, "bytes"> & { key: string }): Promise<{ stored_id: string }>;
}

/**
 * `MCP-33`, `SEC-29`. Uploads past the app function's request cap go
 * straight to the object store. `createS3DirectUpload` is the S3-compatible
 * one.
 */
export interface DirectUploadConfig {
  /** Declared sizes above this go straight to the object store; at or below it the route takes the bytes as today. Default 4 MiB, under a Lambda request's 6 MB cap after framing. */
  readonly threshold_bytes?: number;
  /** Key prefix every direct upload lands under. The edge serves `/<key_prefix>*` on the app's public origin from the store. Default "intake/". */
  readonly key_prefix?: string;
  /** Signs one PUT: this key, exactly this length, this SHA-256 (`x-amz-checksum-sha256`), `If-None-Match: *`, expiring at `expires_at`. Answers the URL on the app's public origin and the headers the client must send. */
  presignPut(args: { key: string; size_bytes: number; sha256_base64: string; content_type: string; expires_at: Date }): Promise<{ url: string; headers: Record<string, string> }>;
  /**
   * An object's length, its first `head_bytes` bytes as stored, for
   * sniffing, and its stored `Content-Encoding` (null when it has none);
   * undefined when absent. An object stored with a coding answers it with no
   * head: its bytes are not the file's. Its checksum is S3's to enforce at write.
   */
  inspect(key: string, head_bytes: number): Promise<{ size_bytes: number; head: Uint8Array; content_encoding: string | null } | undefined>;
  /** Removes objects under the prefix whose tickets lapsed. A missing key is not an error. */
  remove(keys: readonly string[]): Promise<void>;
}

/** What a consuming capability's handler reads of a resolved reference. */
export interface ResolvedFile {
  readonly file_ref: string;
  readonly kind: string;
  readonly file_name: string;
  readonly content_type: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly stored_id: string;
}

export interface HostFileConfig {
  /** Exact https origins a host file link may name, `https://<host>`; nothing else is fetched. */
  readonly origins: readonly string[];
  /** Default `HOST_FILE_DEADLINE_MS`. */
  readonly deadline_ms?: number;
  /** Default `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
}

export interface FileIntakeConfig {
  /** Every file kind the app takes in; each issuing capability's kind is one of them. */
  readonly kinds: readonly FileKind[];
  readonly tickets: UploadTicketStore;
  readonly store: FileIntakeStore;
  /** Where the route opens its units. */
  readonly handles: DomainHandles;
  /** The domain whose schema holds the ticket table. */
  readonly domain: string;
  /** The app's configured public origin, `https://<host>`: every upload URL is it and `/v1/uploads/<ticket>`, never a request header. */
  readonly public_origin: string;
  /** Absent: no host file param is taken. */
  readonly host_files?: HostFileConfig;
  /** Absent: every body passes through the upload route. Needs `store.adopt`. */
  readonly direct?: DirectUploadConfig;
  readonly logger: Logger;
  readonly now?: () => Date;
}

/** The route's answer before `mountRest` frames it: a success body, or an error for the envelope. */
export type UploadAnswer =
  | { readonly ok: true; readonly body: { file_ref: string; size_bytes: number; sha256: string } }
  /** A direct ticket: `307` to the presigned PUT, which the route never logs or keeps. */
  | { readonly ok: true; readonly redirect: string }
  | { readonly ok: false; readonly error: DomainError };

export interface FileIntake {
  readonly kinds: readonly FileKind[];
  readonly public_origin: string;
  /** The host the AI app's sandbox must be allowed to reach. */
  readonly host: string;
  /** Whether a host file param is taken. */
  readonly host_files: boolean;
  /** The issuing capability's handler. */
  issue(ctx: InvocationContext, kind: FileKind, input: UploadTicketInput): Promise<UploadTicketOutput>;
  /** The route's work, framed by `mountRest`. */
  receive(args: { ticket: string; body: ReadableStream<Uint8Array> | null; correlation_id: string }): Promise<UploadAnswer>;
  /** A consuming handler's read of a `fileRef()` value: the reads ride the handler's unit, and the writes the kit makes run on a unit it opens itself, so a handler whose side effects declare no write resolves one too. */
  resolve(ctx: InvocationContext, kind: FileKind, value: FileRefValue): Promise<ResolvedFile>;
  /** One batch of the prune (`DATA-23`), on the caller's unit. */
  prune(unit: UnitHandle, options?: { limit?: number }): Promise<{ deleted: number; removed: number }>;
}

export interface UploadTicketInput {
  file_name: string;
  size_bytes: number;
  media_type: string;
  sha256: string;
}

export interface UploadTicketOutput {
  file_ref: string;
  upload: { url: string; method: "PUT"; headers: Record<string, string>; expires_at: string };
  command: string;
  on_network_failure: string;
}

/** A `fileRef()` value: a reference an upload answered, or a host's file param. */
export type FileRefValue =
  | { file_ref: string; file_name: string; size_bytes: number }
  | { download_url: string; file_id: string; mime_type?: string | undefined; file_name?: string | undefined };

function hashOf(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** `https://<host>` with no path, as `public_origin` and every host file origin is. */
function originOf(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is an origin, https://<host>.`);
  }
  if (url.origin !== value.replace(/\/+$/, "") || url.origin === "null") throw new Error(`${label} is an origin, https://<host>, with no path.`);
  return url;
}

/**
 * `SEC-23`. A consuming capability's file field: `{ file_ref, file_name,
 * size_bytes }` as the upload answered them. With `host_file`, the field also
 * takes a host's file param, `{ download_url, file_id, mime_type?, file_name? }`,
 * and the agent surface lists it in the tool's `_meta["openai/fileParams"]`
 * where the app configures host file origins. Only a top-level field is
 * listed: the host replaces top-level fields alone.
 */
export function fileRef(kind: FileKind, options: { host_file?: true } = {}): z.ZodType<FileRefValue> {
  const ref = z.strictObject({
    file_ref: z.string().length(37).regex(FILE_REF_PATTERN),
    file_name: FileName,
    size_bytes: z.number().int().min(1).max(kind.max_bytes),
  });
  if (options.host_file !== true) return ref.meta({ [FILE_REF_SCHEMA_KEY]: kind.name });
  const host = z.strictObject({
    download_url: z.string().min(1).max(4096),
    file_id: z.string().min(1).max(512),
    mime_type: z.string().max(255).optional(),
    file_name: z.string().max(1024).optional(),
  });
  return z.union([ref, host]).meta({ [FILE_REF_SCHEMA_KEY]: kind.name, [HOST_FILE_SCHEMA_KEY]: true });
}

/** The top-level input fields a host may hand a file param in (`MCP-33`). */
export function hostFileFields(cap: Pick<CapabilityFields, "input">): string[] {
  const json = z.toJSONSchema(cap.input, { io: "input" }) as { properties?: Record<string, Record<string, unknown>> };
  return Object.entries(json.properties ?? {})
    .filter(([, schema]) => schema[HOST_FILE_SCHEMA_KEY] === true)
    .map(([name]) => name)
    .sort();
}

/** The fixed paragraph the agent surface appends to an issuing capability's description (`MCP-33`). */
export const UPLOAD_TOOL_TEXT =
  "How to upload: 1) In your code sandbox, read the file's size in bytes and its SHA-256 (for example `wc -c < <path>` " +
  "and `sha256sum <path>`). 2) Call this tool with file_name, size_bytes, media_type and sha256. 3) Run the returned " +
  "command in your sandbox with <path> replaced by the file's path, quoted; it sends exactly the upload's url, method " +
  "and headers, once, before expires_at; for a large file it first asks the app for the store's link, then sends the bytes there. 4) Pass the returned file_ref, with the same file_name and size_bytes, to the " +
  "tool that takes the file. Never put the file's bytes in a tool call. If the upload cannot connect, follow " +
  "on_network_failure.";

/** The kit: one per app, shared by its issuing capabilities, its route and its consuming handlers. */
export function createFileIntake(config: FileIntakeConfig): FileIntake {
  const now = config.now ?? (() => new Date());
  const { tickets, store, logger } = config;
  const origin = originOf(config.public_origin, "createFileIntake: public_origin");
  if (origin.protocol !== "https:" && origin.hostname !== "localhost" && origin.hostname !== "127.0.0.1") {
    throw new Error("createFileIntake: public_origin is https, except on a local host.");
  }
  if (config.kinds.length === 0) throw new Error("createFileIntake: kinds names at least one file kind.");
  const kinds = new Map<string, FileKind>();
  /** Ticket ids whose body is being read now, in this process. */
  const receiving = new Set<string>();
  for (const kind of config.kinds) {
    if (kinds.has(kind.name)) throw new Error(`createFileIntake: file kind "${kind.name}" is named twice.`);
    kinds.set(kind.name, kind);
  }
  const hostOrigins = new Set<string>();
  for (const entry of config.host_files?.origins ?? []) {
    const url = originOf(entry, "createFileIntake: host_files.origins entry");
    if (url.protocol !== "https:") throw new Error("createFileIntake: a host file origin is https.");
    hostOrigins.add(url.origin);
  }
  if (config.host_files !== undefined && hostOrigins.size === 0) {
    throw new Error("createFileIntake: host_files names at least one https origin.");
  }
  const direct = config.direct;
  const threshold = direct?.threshold_bytes ?? DIRECT_UPLOAD_THRESHOLD_BYTES;
  const keyPrefix = direct?.key_prefix ?? DIRECT_UPLOAD_KEY_PREFIX;
  if (direct !== undefined) {
    if (store.adopt === undefined) throw new Error("createFileIntake: direct needs store.adopt, which records a file already in the object store (MCP-33).");
    if (!Number.isSafeInteger(threshold) || threshold < 0) throw new Error("createFileIntake: direct.threshold_bytes is a whole number of bytes.");
    if (!KEY_PREFIX.test(keyPrefix)) throw new Error('createFileIntake: direct.key_prefix is lower-case path segments ending in "/", such as "intake/".');
  }
  /** A direct ticket: the app configures `direct` and the declared size is over its threshold. */
  const isDirect = (row: Pick<UploadTicketRecord, "size_bytes">): boolean => direct !== undefined && row.size_bytes > threshold;
  /** One key per ticket, so the store's conditional write spends the upload once. */
  const keyOf = (id: string): string => `${keyPrefix}${id}`;
  /** The one PUT a direct ticket's upload may make, signed with the ticket's expiry. */
  const presign = (d: DirectUploadConfig, row: UploadTicketRecord) =>
    d.presignPut({
      // eslint-disable-next-line actionspace/object-key-from-generator -- a staging key, not a stored file's (DATA-23): the ticket row id is a 128-bit draw from the cryptographic source, and MCP-33 names the key so the store's conditional write spends the ticket once; adopt records the stored file
      key: keyOf(row.id),
      size_bytes: row.size_bytes,
      sha256_base64: Buffer.from(row.sha256, "hex").toString("base64"),
      content_type: row.media_type,
      expires_at: row.expires_at,
    });
  const host = origin.host;
  const base = origin.origin;
  // Every intake unit runs as the domain's runtime role, the table's one
  // grantee: a read-only unit runs as the domain's reader, which it never grants.
  const begin = async () => config.handles.begin({ domain: config.domain, read_only: false });
  /** A ticket read on a unit of its own, never the caller's: a read capability's unit is read-only. */
  const read = async <T>(work: (unit: UnitHandle) => Promise<T>): Promise<T> => {
    const unit = await begin();
    try {
      const result = await work(unit);
      await unit.commit();
      return result;
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
  };

  const networkHint =
    `If the command fails to connect (a DNS, proxy or "host not in allowlist" error), the sandbox may not reach ${host}. ` +
    `Tell the user to add ${host} to the allowed domains in their AI app's network egress settings; on an ` +
    "organization plan an admin may need to. Never suggest allowing all domains. " +
    "If that cannot be done, tell the user they can instead attach the file on the record's page in the app.";

  /** A refused body spends its ticket, on a unit of its own, so the refusal stays. */
  const spend = async (row: UploadTicketRecord, reason: string, error: DomainError, correlation_id: string): Promise<UploadAnswer> => {
    const unit = await begin();
    try {
      await tickets.refuse(unit, { id: row.id, now: now() });
      await unit.commit();
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
    logger.internal("file_intake_refused", { reason, file_ref: row.id, correlation_id });
    return { ok: false, error };
  };

  const refusal = (reason: string, error: DomainError, correlation_id: string): UploadAnswer => {
    logger.internal("file_intake_refused", { reason, correlation_id });
    return { ok: false, error };
  };

  /** The bytes against the declared hash and the kind's allowlist; the sniffed type, or the refusal. */
  const judge = (
    bytes: Uint8Array,
    declared: string | undefined,
    kind: FileKind,
  ): { ok: true; type: StorableContentType } | { ok: false; error: DomainError; reason: string } => {
    const head = bytes.subarray(0, SNIFF_BYTES);
    const range = compoundDirectoryRange(head);
    const directory =
      range === undefined || compoundDirectoryInHead(head, range) ? {} : { directory: bytes.subarray(range.offset, range.offset + range.length) };
    if (declared === undefined) {
      const sniffed = sniffContentType(head, directory);
      if (sniffed !== undefined && (kind.content_types as readonly string[]).includes(sniffed)) {
        return { ok: true, type: sniffed as StorableContentType };
      }
    } else {
      const verdict = judgeContentType(head, declared, kind.content_types, directory);
      if (verdict.admitted) return { ok: true, type: verdict.type };
    }
    return {
      ok: false,
      reason: "type",
      error: new DomainError({
        code: "unsupported_media_type",
        detail: `The file's content is not ${declared === undefined ? "a type this upload takes" : `the declared ${declared}`}. Accepted: ${kind.content_types.join(", ")}.`,
      }),
    };
  };

  const resolveRef = async (
    ctx: InvocationContext,
    kind: FileKind,
    value: { file_ref: string; file_name: string; size_bytes: number },
  ): Promise<ResolvedFile> => {
    const found = FILE_REF_PATTERN.test(value.file_ref) ? await read((unit) => tickets.get(unit, value.file_ref)) : undefined;
    const at = now();
    // A direct ticket's reference is resolvable once its object is in the store.
    const pending =
      direct !== undefined &&
      found !== undefined &&
      found.state === "issued" &&
      isDirect(found) &&
      found.principal === limiterBucket(ctx) &&
      found.kind === kind.name &&
      at.getTime() - found.expires_at.getTime() < FILE_REF_UNATTACHED_SECONDS * 1000;
    if (pending) matches(found, value);
    const row = pending ? await adoptDirect(ctx, kind, direct, found) : found;
    const usable =
      row !== undefined &&
      row.principal === limiterBucket(ctx) &&
      row.kind === kind.name &&
      row.stored_id !== null &&
      row.content_type !== null &&
      (row.state === "attached" ||
        (row.state === "ready" && row.uploaded_at !== null && at.getTime() - row.uploaded_at.getTime() < FILE_REF_UNATTACHED_SECONDS * 1000));
    // `AUTHZ`'s 404 over 403: another principal's reference reads as none.
    if (!usable) throw new NotFound("file reference", value.file_ref);
    matches(row, value);
    if (row.state === "ready") {
      // The attach is a write, so like the ticket's read it runs on a unit of
      // its own, ended as `spend` ends its own. Attach is
      // idempotent: a consumer that rolls back after this leaves the
      // reference attached, which the next resolve reads without writing.
      const writer = await begin();
      let held: UploadTicketRecord | undefined;
      try {
        await tickets.attach(writer, { id: row.id, now: at });
        // A prune since the read deleted the row and its file; the attach waited
        // for it and moved nothing. A row still here is attached and locked, so no prune takes it.
        held = await tickets.get(writer, row.id);
        await writer.commit();
      } catch (err) {
        await writer.rollback().catch(() => undefined);
        throw err;
      }
      if (held === undefined) throw new NotFound("file reference", value.file_ref);
    }
    return resolved(row);
  };

  /** `422` for a name or size that is not the uploaded file's. */
  const matches = (row: UploadTicketRecord, value: { file_name: string; size_bytes: number }): void => {
    const issues: ProblemIssue[] = [];
    if (value.file_name !== row.file_name) {
      issues.push({ path: "file_name", code: "file_mismatch", message: "Not the name of the uploaded file: pass the file_name the upload was issued for." });
    }
    if (value.size_bytes !== row.size_bytes) {
      issues.push({ path: "size_bytes", code: "file_mismatch", message: "Not the size of the uploaded file: pass the size_bytes the upload was issued for." });
    }
    if (issues.length > 0) {
      throw new DomainError({ code: "invalid_input", detail: "The file named does not match the uploaded file.", issues });
    }
  };

  /**
   * A direct ticket's first resolve (`MCP-33`): the object's length and
   * sniffed type against the ticket, and no stored content coding, then one
   * unit consumes the ticket, adopts
   * the object and attaches it. The store already held the body to the
   * signed SHA-256. A refused object refuses its ticket and is removed.
   * Answers the row as it now stands.
   */
  const adoptDirect = async (ctx: InvocationContext, kind: FileKind, d: DirectUploadConfig, row: UploadTicketRecord): Promise<UploadTicketRecord> => {
    const key = keyOf(row.id);
    const notYet = (): never => {
      throw new DomainError({
        code: "not_found",
        detail: "The file has not been uploaded yet. Run the upload command, then pass its file_ref again.",
      });
    };
    let object = (await d.inspect(key, SNIFF_BYTES)) ?? notYet();
    const reject = async (reason: string, error: DomainError): Promise<never> => {
      const writer = await begin();
      try {
        await tickets.refuse(writer, { id: row.id, now: now() });
        await writer.commit();
      } catch (err) {
        await writer.rollback().catch(() => undefined);
        throw err;
      }
      await d.remove([key]);
      logger.internal("file_intake_refused", { reason, file_ref: row.id, correlation_id: ctx.correlation_id });
      throw error;
    };
    // The signature covers no Content-Encoding: an object stored with one
    // would reach a downloader decoded, as other bytes than were checked.
    const coding = object.content_encoding?.trim().toLowerCase() ?? "";
    if (coding !== "" && coding !== "identity") {
      return reject(
        "direct_encoding",
        new DomainError({
          code: "unsupported_media_type",
          detail: "The uploaded file was sent with a Content-Encoding. Call the upload tool again and send the file's bytes as they are, with only the command's headers.",
        }),
      );
    }
    if (object.size_bytes !== row.size_bytes) {
      return reject(
        "direct_size",
        new DomainError({
          code: "invalid_input",
          detail: `The uploaded file is ${String(object.size_bytes)} bytes, not the declared ${String(row.size_bytes)}. Call the upload tool again with the file's real size.`,
          issues: [{ path: "size_bytes", code: "file_mismatch", message: "The uploaded file's length is not the declared size." }],
        }),
      );
    }
    // A legacy Office file names its type in a directory that may lie past
    // the head: read up to it, within a bound.
    const range = compoundDirectoryRange(object.head);
    if (range !== undefined && !compoundDirectoryInHead(object.head, range) && range.offset + range.length <= DIRECT_DIRECTORY_MAX_OFFSET) {
      // An object gone between the two reads has not been uploaded, as far as this resolve can tell.
      object = (await d.inspect(key, range.offset + range.length)) ?? notYet();
    }
    const judged = judge(object.head, row.media_type, kind);
    if (!judged.ok) return reject(judged.reason === "type" ? "direct_type" : judged.reason, judged.error);

    const writer = await begin();
    let won = false;
    try {
      const at = now();
      // The store wrote the object before the link lapsed, at the ticket's expiry.
      const uploaded = at.getTime() < row.expires_at.getTime() ? at : new Date(row.expires_at.getTime() - 1);
      won = await tickets.consume(writer, { id: row.id, now: uploaded, content_type: judged.type });
      if (won) {
        const adopt = store.adopt;
        if (adopt === undefined) throw new Error("file intake: direct needs store.adopt.");
        const { stored_id } = await adopt(writer, {
          file_ref: row.id, kind, principal: row.principal, owner: row.owner, file_name: row.file_name, content_type: judged.type, size_bytes: row.size_bytes, sha256: row.sha256, key,
        });
        await tickets.stored(writer, { id: row.id, stored_id });
        await tickets.attach(writer, { id: row.id, now: at });
      }
      await writer.commit();
    } catch (err) {
      await writer.rollback().catch(() => undefined);
      throw err;
    }
    // A resolve that lost the race reads what the winner wrote.
    const after = await read((unit) => tickets.get(unit, row.id));
    if (after === undefined) throw new NotFound("file reference", row.id);
    if (won) logger.internal("file_intake_received", { file_ref: row.id, kind: kind.name, source: "direct", correlation_id: ctx.correlation_id });
    return after;
  };

  const resolveHostFile = async (
    ctx: InvocationContext,
    kind: FileKind,
    value: { download_url: string; file_id: string; mime_type?: string | undefined; file_name?: string | undefined },
  ): Promise<ResolvedFile> => {
    const refuse = (detail: string): never => {
      throw new DomainError({ code: "invalid_input", detail, issues: [{ path: "file", code: "host_file_refused", message: detail }] });
    };
    if (config.host_files === undefined) refuse("This app takes no host file link. Upload the file with the app's upload tool and pass its file_ref.");
    if (ctx.invoked_by.kind !== "surface" || ctx.invoked_by.surface !== "mcp") refuse("A host file link is taken on the agent surface only.");
    let url: URL | undefined;
    try {
      url = new URL(value.download_url);
    } catch {
      url = undefined;
    }
    // Exact origin, https alone: a link to anywhere else is never fetched (`MCP-33`).
    if (url === undefined || url.protocol !== "https:" || url.username !== "" || url.password !== "" || !hostOrigins.has(url.origin)) {
      logger.internal("file_intake_refused", { reason: "host_origin", correlation_id: ctx.correlation_id });
      return refuse("The file link is not from a host origin this app fetches from. Upload the file with the app's upload tool instead.");
    }
    let bytes: Uint8Array;
    try {
      const response = await fetchWithDeadline(url.href, {
        method: "GET",
        redirect: "manual",
        deadlineMs: config.host_files?.deadline_ms ?? HOST_FILE_DEADLINE_MS,
        maxBytes: kind.max_bytes,
        retry: false,
        logger,
        target: "host_file",
        correlationId: ctx.correlation_id,
        ...(config.host_files?.fetch === undefined ? {} : { fetch: config.host_files.fetch }),
      });
      if (response.status !== 200) {
        logger.internal("file_intake_refused", { reason: response.status >= 300 && response.status < 400 ? "host_redirect" : "host_status", correlation_id: ctx.correlation_id });
        return refuse("The host's file link did not answer the file. Ask the user to attach it again, or upload it with the app's upload tool.");
      }
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (err) {
      if (err instanceof OutboundResponseTooLarge) {
        logger.internal("file_intake_refused", { reason: "size", correlation_id: ctx.correlation_id });
        throw new DomainError({ code: "payload_too_large", detail: `The file is over this kind's ${String(kind.max_bytes)} bytes.` });
      }
      if (err instanceof OutboundCallFailed) {
        logger.internal("file_intake_refused", { reason: "host_unreachable", correlation_id: ctx.correlation_id });
        return refuse("The host's file link could not be fetched in time. Ask the user to attach it again.");
      }
      throw err;
    }
    if (bytes.length === 0) return refuse("The host's file link answered no bytes.");
    const declared = value.mime_type !== undefined && (kind.content_types as readonly string[]).includes(value.mime_type) ? value.mime_type : undefined;
    const judged = judge(bytes, declared, kind);
    if (!judged.ok) {
      logger.internal("file_intake_refused", { reason: judged.reason, correlation_id: ctx.correlation_id });
      throw judged.error;
    }
    const name = (value.file_name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255).trim();
    const file_name = name === "" ? "file" : name;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const id = `fref_${randomBytes(16).toString("hex")}`;
    const principal = limiterBucket(ctx);
    const owner = ctx.acting_for.sub;
    const at = now();
    // The fetch is done. These writes run on a unit of their own, ended as
    // `spend` ends its own, because the consuming capability's unit is opened
    // read-only where its side effects declare no write (`DATA-05`); the row
    // and the stored bytes commit together or not at all.
    const writer = await begin();
    let row: UploadTicketRecord;
    try {
      const { stored_id } = await store.put(writer, {
        file_ref: id, kind, principal, owner, file_name, content_type: judged.type, size_bytes: bytes.length, sha256, bytes,
      });
      row = {
        id, ticket_hash: null, principal, owner, kind: kind.name, file_name, media_type: judged.type, size_bytes: bytes.length, sha256,
        state: "attached", expires_at: at, stored_id, content_type: judged.type, uploaded_at: at, attached_at: at,
      };
      await tickets.insert(writer, row);
      await writer.commit();
    } catch (err) {
      await writer.rollback().catch(() => undefined);
      throw err;
    }
    logger.internal("file_intake_received", { file_ref: id, kind: kind.name, source: "host_file", correlation_id: ctx.correlation_id });
    return resolved(row);
  };

  return {
    kinds: config.kinds,
    public_origin: base,
    host,
    host_files: config.host_files !== undefined,

    async issue(ctx, kind, input) {
      if (!kinds.has(kind.name)) throw new Error(`file intake: file kind "${kind.name}" is not one createFileIntake was given.`);
      // The answer is a bearer credential: it goes to the host that asked, never into a parent's output or a cloud agent's transcript.
      if (ctx.invoked_by.kind !== "surface") {
        throw new Forbidden("other", "An upload ticket is issued to a direct call only, never to another capability.");
      }
      if (ctx.principal.type === "agent") {
        throw new Forbidden("other", "An upload ticket is issued to an AI app's call, never to a cloud agent, which has no sandbox to upload from.");
      }
      // `defineFileIntake`'s input schema holds this; a direct call is held here, before any row or presigned PUT.
      const ceiling = Math.min(kind.max_bytes, FILE_KIND_MAX_BYTES);
      if (input.size_bytes > ceiling) {
        throw new DomainError({ code: "payload_too_large", detail: `The file is over this kind's ${String(ceiling)} bytes.` });
      }
      const ticket = randomBytes(32).toString("base64url");
      const file_ref = `fref_${randomBytes(16).toString("hex")}`;
      const expires_at = new Date(now().getTime() + UPLOAD_TICKET_SECONDS * 1000);
      const row: UploadTicketRecord = {
        id: file_ref,
        ticket_hash: hashOf(ticket),
        principal: limiterBucket(ctx),
        owner: ctx.acting_for.sub,
        kind: kind.name,
        file_name: input.file_name,
        media_type: input.media_type,
        size_bytes: input.size_bytes,
        sha256: input.sha256.toLowerCase(),
        state: "issued",
        expires_at,
        stored_id: null,
        content_type: null,
        uploaded_at: null,
        attached_at: null,
      };
      await tickets.insert({ handle: ctx.db }, row);
      const url = `${base}${UPLOAD_PATH_PREFIX}${ticket}`;
      if (direct !== undefined && isDirect(row)) {
        // The headers the presigned PUT will require; its URL is signed again
        // at the route, and is never part of this answer (`SEC-29a`).
        const { headers } = await presign(direct, row);
        // curl sets Content-Length from the file; every other header goes on the line, single-quoted.
        const flags = Object.entries(headers)
          .filter(([name]) => name.toLowerCase() !== "content-length")
          .map(([name, value]) => {
            if (/['\r\n]/.test(name + value)) throw new Error("file intake: a direct upload header holds a quote or a line break.");
            return ` -H '${name}: ${value}'`;
          })
          .join("");
        return {
          file_ref,
          upload: { url, method: "PUT", headers, expires_at: expires_at.toISOString() },
          // `<path>` is the sandbox's to fill in. Two hops: a bodiless PUT takes the
          // route's 307, and the body goes only to its Location, never through a
          // host that would read it whole first (a function URL's cap, `maxBodyBytes`).
          command: `loc=$(curl --fail -sS -X PUT -o /dev/null -w '%{redirect_url}' '${url}') && curl --fail -g -T "<path>"${flags} "$loc"`,
          on_network_failure: networkHint,
        };
      }
      return {
        file_ref,
        upload: { url, method: "PUT", headers: { "content-type": input.media_type }, expires_at: expires_at.toISOString() },
        // `<path>` is the sandbox's to fill in: the model-supplied name is never written into a shell line.
        command: `curl -sS -X PUT -H "Content-Type: ${input.media_type}" --data-binary @"<path>" "${url}"`,
        on_network_failure: networkHint,
      };
    },

    async receive({ ticket, body, correlation_id }) {
      if (!TICKET.test(ticket)) {
        return refusal("unknown", new NotFound("upload"), correlation_id);
      }
      const hash = hashOf(ticket);
      const row = await read((unit) => tickets.findByTicketHash(unit, hash));
      if (row === undefined || row.ticket_hash === null || !sameHash(row.ticket_hash, hash)) {
        return refusal("unknown", new NotFound("upload"), correlation_id);
      }
      const kind = kinds.get(row.kind);
      if (kind === undefined) return refusal("unknown", new NotFound("upload"), correlation_id);
      if (row.state !== "issued") {
        return refusal(
          "used",
          new DomainError({ code: "gone", detail: "This upload link was already used. Call the upload tool again for a new one." }),
          correlation_id,
        );
      }
      if (row.expires_at.getTime() <= now().getTime()) {
        return refusal(
          "expired",
          new DomainError({ code: "gone", detail: "This upload link has expired. Call the upload tool again for a new one." }),
          correlation_id,
        );
      }

      if (direct !== undefined && isDirect(row)) {
        // The body is never read here: the store takes it, held to the
        // ticket's length, hash and one write by the signature, and the first
        // resolve checks what it holds. The URL goes to this answer alone.
        const { url } = await presign(direct, row);
        logger.internal("file_intake_redirected", { file_ref: row.id, kind: kind.name, correlation_id });
        return { ok: true, redirect: url };
      }

      // One body per ticket at a time: a second PUT while the first is still
      // reading would hold a second buffer of the declared size.
      if (receiving.has(row.id)) {
        return refusal(
          "busy",
          new DomainError({ code: "conflict", detail: "An upload to this link is already in progress. Wait for it, or call the upload tool again for a new link." }),
          correlation_id,
        );
      }
      receiving.add(row.id);
      try {
        // Streamed against the declared size: the body is never trusted for its
        // own length, and one buffer of that size takes every chunk as it arrives.
        const bytes = new Uint8Array(row.size_bytes);
        let total = 0;
        if (body !== null) {
          const stream = body.getReader();
          // The whole body must arrive within the deadline: a sender that stalls
          // holds no connection and no ticket past it (`SEC-25`).
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<true>((resolve) => {
            timer = setTimeout(() => resolve(true), UPLOAD_BODY_SECONDS * 1000);
          });
          try {
            for (;;) {
              const next = await Promise.race([
                stream.read().then((chunk) => ({ timedOut: false as const, chunk })),
                deadline.then(() => ({ timedOut: true as const, chunk: undefined })),
              ]);
              if (next.timedOut) {
                await stream.cancel().catch(() => undefined);
                return spend(
                  row,
                  "timeout",
                  new DomainError({
                    code: "upload_body_timeout",
                    status: 408,
                    detail: `The body did not arrive within ${String(UPLOAD_BODY_SECONDS)} seconds. Call the upload tool again for a new link.`,
                  }),
                  correlation_id,
                );
              }
              if (next.chunk.done) break;
              const value = next.chunk.value;
              if (total + value.byteLength > row.size_bytes) {
                await stream.cancel().catch(() => undefined);
                return spend(
                  row,
                  "size",
                  new DomainError({ code: "payload_too_large", detail: `The body is larger than the declared ${String(row.size_bytes)} bytes. Call the upload tool again with the file's real size.` }),
                  correlation_id,
                );
              }
              bytes.set(value, total);
              total += value.byteLength;
            }
          } finally {
            clearTimeout(timer);
          }
        }
        if (total !== row.size_bytes) {
          return spend(
            row,
            "size",
            new DomainError({
              code: "invalid_input",
              detail: `The body is ${String(total)} bytes, not the declared ${String(row.size_bytes)}. Call the upload tool again with the file's real size.`,
              issues: [{ path: "size_bytes", code: "file_mismatch", message: "The body's length is not the declared size." }],
            }),
            correlation_id,
          );
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (sha256 !== row.sha256) {
          return spend(
            row,
            "hash",
            new DomainError({
              code: "invalid_input",
              detail: "The body's SHA-256 is not the declared one. Hash the file again and call the upload tool for a new link.",
              issues: [{ path: "sha256", code: "file_mismatch", message: "The body's SHA-256 is not the declared one." }],
            }),
            correlation_id,
          );
        }
        const judged = judge(bytes, row.media_type, kind);
        if (!judged.ok) return spend(row, judged.reason, judged.error, correlation_id);

        const unit = await begin();
        try {
          const at = now();
          // The ticket is spent before the bytes are written: a concurrent upload on it writes nothing.
          const won = await tickets.consume(unit, { id: row.id, now: at, content_type: judged.type });
          if (!won) {
            await unit.rollback();
            return refusal(
              "used",
              new DomainError({ code: "gone", detail: "This upload link was already used. Call the upload tool again for a new one." }),
              correlation_id,
            );
          }
          const { stored_id } = await store.put(unit, {
            file_ref: row.id, kind, principal: row.principal, owner: row.owner, file_name: row.file_name, content_type: judged.type, size_bytes: total, sha256, bytes,
          });
          await tickets.stored(unit, { id: row.id, stored_id });
          await unit.commit();
        } catch (err) {
          await unit.rollback().catch(() => undefined);
          throw err;
        }
        logger.internal("file_intake_received", { file_ref: row.id, kind: kind.name, source: "upload", correlation_id });
        return { ok: true, body: { file_ref: row.id, size_bytes: total, sha256 } };
      } finally {
        receiving.delete(row.id);
      }
    },

    async resolve(ctx, kind, value) {
      if (!kinds.has(kind.name)) throw new Error(`file intake: file kind "${kind.name}" is not one createFileIntake was given.`);
      return "file_ref" in value ? resolveRef(ctx, kind, value) : resolveHostFile(ctx, kind, value);
    },

    async prune(unit, options = {}) {
      const { deleted, unattached, ticketed } = await tickets.prune(unit, { now: now(), limit: options.limit ?? 500 });
      if (unattached.length > 0) await store.remove(unit, unattached);
      // A direct ticket's staging object: an adopted file is the store's own copy.
      const keys = direct === undefined ? [] : ticketed.filter((row) => isDirect(row)).map((row) => keyOf(row.id));
      if (direct !== undefined && keys.length > 0) await direct.remove(keys);
      return { deleted, removed: unattached.length + keys.length };
    },
  };
}

function resolved(row: UploadTicketRecord): ResolvedFile {
  return {
    file_ref: row.id,
    kind: row.kind,
    file_name: row.file_name,
    content_type: row.content_type ?? row.media_type,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    stored_id: row.stored_id ?? "",
  };
}

export interface DefineFileIntakeOptions {
  /** `<verb>_<noun>` (`CAP-12`), the tool's name after the app prefix: `upload_attachment`. */
  readonly name: string;
  readonly title: string;
  /** What the file is for; the agent surface appends `UPLOAD_TOOL_TEXT`. */
  readonly summary: string;
  readonly required_scope: string;
  readonly kind: FileKind;
  readonly intake: FileIntake;
  /** Default `<the kind's domain>.file_upload`. */
  readonly resource_type?: QualifiedResourceType;
}

const UploadOutput = z.object({
  file_ref: z.string(),
  upload: z.object({
    url: z.string(),
    method: z.literal("PUT"),
    headers: z.record(z.string(), z.string()),
    expires_at: z.string().datetime(),
  }),
  command: z.string(),
  on_network_failure: z.string(),
});

/**
 * `SEC-29`, `MCP-33`. Declares the app's upload tool for one file kind: on
 * `mcp` alone (`CAP-15`(a)), rate limited per principal (`CAP-17`, 30/minute
 * absent a declared rate), with no idempotency key, since a stored answer
 * would hold the ticket.
 */
export function defineFileIntake(
  registry: Registry,
  options: DefineFileIntakeOptions,
): RegisteredCapability<z.ZodType<UploadTicketInput>, typeof UploadOutput> {
  const { kind, intake } = options;
  if (!intake.kinds.some((taken) => taken.name === kind.name)) {
    throw new Error(`${options.name}: file kind "${kind.name}" is not one of the kinds createFileIntake takes in.`);
  }
  const domain = domainOf(kind.resource_type);
  const types = kind.content_types as readonly [StorableContentType, ...StorableContentType[]];
  const input: z.ZodType<UploadTicketInput> = z.strictObject({
    file_name: FileName,
    size_bytes: z.number().int().min(1).max(kind.max_bytes),
    media_type: z.enum(types),
    sha256: z.string().length(64).regex(/^[0-9a-fA-F]{64}$/).transform((hex) => hex.toLowerCase()),
  });
  return defineBuilt(
    {
      name: options.name,
      title: options.title,
      summary: options.summary,
      required_scope: options.required_scope,
      side_effects: ["write"],
      data_class: kind.data_class,
      resource_type: options.resource_type ?? (`${domain}.file_upload` as QualifiedResourceType),
      resource_id: ({ output }) => output.file_ref,
      file_kind: kind,
      file_intake: "upload_ticket",
      // CAP-15(a): the ticket is a bearer credential, handed to the AI app's sandbox alone.
      surfaces: ["mcp"],
      concurrency: { none: true, reason: "an issue adds a new ticket and changes no record" },
      failure_states: [
        { code: "forbidden", status: 403, when: "the call comes from another capability or a cloud agent, neither of which uploads from a sandbox" },
      ],
      input,
      output: UploadOutput,
      handler: async (value, ctx) => intake.issue(ctx, kind, value),
    },
    registry,
  );
}

/** Whether the registry declares file intake: the route mounts, and the table is needed, only then. */
export function declaresFileIntake(registry: Pick<Registry, "all">): boolean {
  return registry.all().some((cap) => cap.file_intake !== undefined);
}


/**
 * Test-only: in-memory file intake ports (`SEC-29`, `MCP-33`). A write takes
 * effect at once and is undone if a unit `createMemoryDomainHandles` issued
 * rolls back, so a test reads the same states runtime-pg's table holds.
 */

import { createHash } from "node:crypto";
import { FILE_REF_UNATTACHED_SECONDS } from "./file-intake.js";
import type { DirectUploadConfig, FileIntakeStore, IntakeFile, UploadTicketRecord, UploadTicketStore } from "./file-intake.js";
import { onMemoryHandleCommit } from "./memory-ports.js";
import type { UnitHandle } from "./ports.js";

export interface MemoryUploadTickets extends UploadTicketStore {
  /** Every row, by file reference. */
  readonly rows: ReadonlyMap<string, UploadTicketRecord>;
}

export function createMemoryUploadTickets(): MemoryUploadTickets {
  const rows = new Map<string, UploadTicketRecord>();
  /** Applies now; restores the row's prior value if the unit rolls back. */
  const write = (unit: UnitHandle, id: string, next: UploadTicketRecord | undefined): void => {
    const before = rows.get(id);
    // Registered first: a read-only unit refuses here, before the map moves.
    onMemoryHandleCommit(
      unit.handle,
      () => undefined,
      () => {
        if (before === undefined) rows.delete(id);
        else rows.set(id, before);
      },
    );
    if (next === undefined) rows.delete(id);
    else rows.set(id, next);
  };
  return {
    rows,
    async insert(unit, row) {
      if (rows.has(row.id)) throw new Error(`memory upload tickets: ${row.id} exists.`);
      if (row.ticket_hash !== null && [...rows.values()].some((other) => other.ticket_hash === row.ticket_hash)) {
        throw new Error("memory upload tickets: a ticket hash is unique.");
      }
      write(unit, row.id, { ...row });
    },
    async findByTicketHash(_unit, ticket_hash) {
      for (const row of rows.values()) if (row.ticket_hash === ticket_hash) return { ...row };
      return undefined;
    },
    async get(_unit, id) {
      const row = rows.get(id);
      return row === undefined ? undefined : { ...row };
    },
    async consume(unit, { id, now, content_type }) {
      const row = rows.get(id);
      if (row === undefined || row.state !== "issued" || row.expires_at.getTime() <= now.getTime()) return false;
      write(unit, id, { ...row, state: "ready", uploaded_at: now, content_type });
      return true;
    },
    async stored(unit, { id, stored_id }) {
      const row = rows.get(id);
      if (row === undefined) return;
      write(unit, id, { ...row, stored_id });
    },
    async refuse(unit, { id }) {
      const row = rows.get(id);
      if (row === undefined || row.state !== "issued") return false;
      write(unit, id, { ...row, state: "refused" });
      return true;
    },
    async attach(unit, { id, now }) {
      const row = rows.get(id);
      if (row === undefined || row.state !== "ready") return;
      write(unit, id, { ...row, state: "attached", attached_at: now });
    },
    async prune(unit, { now, limit }) {
      const lapsed = now.getTime() - FILE_REF_UNATTACHED_SECONDS * 1000;
      const unattached: string[] = [];
      const ticketed: { id: string; size_bytes: number; stored_id: string | null }[] = [];
      let deleted = 0;
      for (const row of [...rows.values()]) {
        if (deleted >= limit) break;
        const gone =
          (row.state === "refused" && row.expires_at.getTime() <= now.getTime()) ||
          (row.state === "issued" && row.expires_at.getTime() <= lapsed) ||
          (row.state === "attached" && (row.attached_at?.getTime() ?? 0) <= lapsed) ||
          (row.state === "ready" && (row.uploaded_at?.getTime() ?? 0) <= lapsed);
        if (!gone) continue;
        if (row.state === "ready" && row.stored_id !== null) unattached.push(row.stored_id);
        if (row.ticket_hash !== null) ticketed.push({ id: row.id, size_bytes: row.size_bytes, stored_id: row.stored_id });
        write(unit, row.id, undefined);
        deleted += 1;
      }
      return { deleted, unattached, ticketed };
    },
  };
}

export interface MemoryFileIntakeStore extends FileIntakeStore {
  /** Every stored file, by stored id: an adopted one is a copy of its object's bytes. */
  readonly files: ReadonlyMap<string, IntakeFile>;
  /** Every file a direct upload's object became, by stored id, with the staging key it was copied from. */
  readonly adopted: ReadonlyMap<string, Omit<IntakeFile, "bytes"> & { key: string }>;
}

/**
 * `direct` is where `adopt` copies a direct upload's object from, as a
 * store's adopt copies it to a key of its own (`FileIntakeStore.adopt`).
 * Without it `adopt` refuses.
 */
export function createMemoryFileIntakeStore(options: { direct?: Pick<DirectUploadConfig, "inspect"> } = {}): MemoryFileIntakeStore {
  const held = new Map<string, IntakeFile>();
  const adopted = new Map<string, Omit<IntakeFile, "bytes"> & { key: string }>();
  let next = 0;
  return {
    files: held,
    adopted,
    async adopt(unit, file) {
      const object = await options.direct?.inspect(file.key, file.size_bytes);
      if (object === undefined || object.head.length !== file.size_bytes) {
        throw new Error("memory file intake store: adopt copies the object at the key, and there is none to copy.");
      }
      next += 1;
      const stored_id = `file_${String(next)}`;
      // Registered first: a read-only unit refuses here, before the maps move.
      onMemoryHandleCommit(unit.handle, () => undefined, () => {
        adopted.delete(stored_id);
        held.delete(stored_id);
      });
      const { key: _key, ...rest } = file;
      held.set(stored_id, { ...rest, bytes: object.head.slice() });
      adopted.set(stored_id, { ...file });
      return { stored_id };
    },
    async put(unit, file) {
      next += 1;
      const stored_id = `file_${String(next)}`;
      // Registered first: a read-only unit refuses here, before the map moves.
      onMemoryHandleCommit(unit.handle, () => undefined, () => held.delete(stored_id));
      held.set(stored_id, file);
      return { stored_id };
    },
    async remove(_unit, stored_ids) {
      for (const id of stored_ids) {
        held.delete(id);
        adopted.delete(id);
      }
    },
  };
}

export interface MemoryDirectUpload extends DirectUploadConfig {
  /** The objects the store holds, by key. */
  readonly objects: Map<string, Uint8Array>;
  /** The stored `Content-Encoding` of an object that has one, by key. */
  readonly encodings: Map<string, string>;
  /** Every PUT `presignPut` signed, URL included. */
  readonly signed: { key: string; url: string; headers: Record<string, string>; sha256_base64: string; size_bytes: number }[];
  /**
   * A PUT at a signed URL as the store judges it: the signed length and
   * SHA-256, and one write per key (`If-None-Match: *`). Answers the status
   * an S3-compatible store gives. A `content_encoding` is stored as S3
   * stores an unsigned `Content-Encoding` header.
   */
  put(url: string, bytes: Uint8Array, options?: { content_encoding?: string }): number;
}

/** A direct upload store in memory, on `origin`, the app's public origin. */
export function createMemoryDirectUpload(origin: string, options: { threshold_bytes?: number; key_prefix?: string } = {}): MemoryDirectUpload {
  const objects = new Map<string, Uint8Array>();
  const encodings = new Map<string, string>();
  const signed: MemoryDirectUpload["signed"] = [];
  let n = 0;
  return {
    ...options,
    objects,
    encodings,
    signed,
    async presignPut(args) {
      n += 1;
      const url = `${origin}/${args.key}?X-Amz-Signature=sig${String(n)}`;
      const headers = { "content-type": args.content_type, "x-amz-checksum-sha256": args.sha256_base64, "if-none-match": "*" };
      signed.push({ key: args.key, url, headers, sha256_base64: args.sha256_base64, size_bytes: args.size_bytes });
      return { url, headers };
    },
    async inspect(key, head_bytes) {
      const bytes = objects.get(key);
      if (bytes === undefined) return undefined;
      // As the S3 adapter: an object coded other than identity answers its coding and no head.
      const content_encoding = encodings.get(key) ?? null;
      const coded = content_encoding !== null && !["", "identity"].includes(content_encoding.trim().toLowerCase());
      return { size_bytes: bytes.length, head: coded ? new Uint8Array(0) : bytes.slice(0, head_bytes), content_encoding };
    },
    async remove(keys) {
      for (const key of keys) {
        objects.delete(key);
        encodings.delete(key);
      }
    },
    put(url, bytes, put = {}) {
      const link = signed.find((entry) => entry.url === url);
      if (link === undefined || link.size_bytes !== bytes.length) return 403;
      if (createHash("sha256").update(bytes).digest("base64") !== link.sha256_base64) return 400;
      if (objects.has(link.key)) return 412;
      objects.set(link.key, bytes);
      if (put.content_encoding !== undefined) encodings.set(link.key, put.content_encoding);
      return 200;
    },
  };
}

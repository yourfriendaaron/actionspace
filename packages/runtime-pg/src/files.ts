// SECURITY: the files table's row-level security and the prune that deletes stored objects, `contracts/security.md` "Security-sensitive paths".
/**
 * A domain's stored files (`DATA-23`): the files table's migration template,
 * the state queries a domain's capabilities run on the unit's handle, and the
 * per-domain prune.
 *
 * `renderFilesMigration` renders the files table into the owning domain's
 * schema for the app's migrations directory. Where the app activates
 * visibility for the files' governing records, the table is under row-level
 * security that binds the runtime role (`DATA-21`): a row is read or written
 * only where a relationship row links the effective principal to its
 * governing record, read live in the same statement, as search does, or under
 * the bypass (`AUTHZ-13`).
 *
 * The states follow `DATA-23`'s two phases: `reserve` writes the row
 * `reserved`; `confirm` moves a reserved row to `quarantined`, `ready` or
 * `rejected`; `mark` moves a quarantined row to `ready` or `blocked`; the
 * prune marks a ready row whose object vanished `missing`. `writeGenerated`
 * takes a server-generated file through both phases at once (`DATA-26`). `forLink` is the
 * one read a link-issuing capability takes: a `ready` row not soft-deleted.
 * `softDelete` stamps `deleted_at`, which stops every link issue at once
 * (`DATA-20`); `erase` hard-deletes the rows. Both remove the file's search
 * entries where the domain projects files. No query here deletes an object:
 * `erase` and `prune` return the keys whose objects the caller deletes after
 * its unit commits (`DATA-14`), through `deleteStoredObjects`.
 *
 * No key, link or filename reaches a log line or an error message here
 * (`OBS-09`); the one log line, a vanished object, names the file's id.
 */

import { fileURLToPath } from "node:url";
import { FILE_KIND_MAX_BYTES, isDataClass, isObjectKey, UPLOAD_LINK_MAX_SECONDS } from "@yourfriendaaron/capability";
import type {
  DataClass,
  Logger,
  ObjectStore,
  SearchProjectionPort,
  SearchVisibility,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { pruneLimits } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { checkRelationship } from "./search-query.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";

export const FILES_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/files.sql", import.meta.url),
);

export const STORED_FILE_STATES = ["reserved", "quarantined", "ready", "rejected", "blocked", "missing"] as const;

export type StoredFileState = (typeof STORED_FILE_STATES)[number];

/** The longest sender's filename a row holds, in characters. */
export const FILENAME_MAX_CHARS = 255;

/**
 * The prune's timing (`ARCH-22a`, `ARCH-22d`): the host runs each domain's
 * prune every `period_seconds`, early or late by up to `jitter_seconds`. A
 * reservation stays for `RESERVE_WINDOW_SECONDS`: its upload link's longest
 * life, then one period, the jitter and one missed run, so a file uploaded
 * at the last moment of its link is never pruned before its confirm can run.
 */
export const STORED_FILE_PRUNE = Object.freeze({
  /** `SEC-29`'s longest upload link. */
  upload_link_seconds: UPLOAD_LINK_MAX_SECONDS,
  /** The host's schedule: one run every hour. */
  period_seconds: 60 * 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 5 * 60,
});

/** `DATA-23`'s reserve window, and the age an object with no row must pass before the prune removes it. 2 hours 20 minutes. */
export const RESERVE_WINDOW_SECONDS =
  STORED_FILE_PRUNE.upload_link_seconds +
  STORED_FILE_PRUNE.period_seconds +
  STORED_FILE_PRUNE.jitter_seconds +
  STORED_FILE_PRUNE.period_seconds;

/** One row of a files table. */
export interface StoredFile {
  id: string;
  governing_resource_type: string;
  governing_resource_id: string;
  object_key: string;
  declared_content_type: string;
  sniffed_content_type: string | null;
  byte_size: number;
  filename: string;
  state: StoredFileState;
  data_class: DataClass;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

/** The governing record a file belongs to. */
export interface GoverningRecord {
  type: string;
  id: string;
}

/** One file by its id, or every file of one governing record. */
export type StoredFileTarget = { id: string } | { governing: GoverningRecord };

const DOMAIN = /^[a-z][a-z0-9-]*$/;
/** `CAP-27`'s resource type, as `defineFileKind` holds it. */
const RESOURCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/** A relationship filter value, interpolated as a literal into the policy, so held to text that needs no quoting. */
const FILTER_VALUE = /^[A-Za-z0-9_.:-]+$/;
/** A custom setting name: `prefix.name`, lowercase, as `createPgVisibilitySession` holds it. */
const SETTING = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function setting(name: string | undefined, fallback: string): string {
  const value = name ?? fallback;
  if (!SETTING.test(value)) throw new Error(`runtime-pg: "${value}" is not a custom setting name (prefix.name).`);
  return value;
}

function domainOf(value: unknown): string {
  if (typeof value !== "string" || !DOMAIN.test(value)) {
    throw new Error(`runtime-pg: the files domain "${String(value)}" is not lower-case letters, digits and '-', starting with a letter.`);
  }
  return value;
}

/** The files table of a domain whose schema is `schema`. */
export function filesTable(schema: string): string {
  return `${assertIdentifier(schema, "files schema")}.files`;
}

export interface FilesMigrationOptions {
  /** The owning domain: the prefix of every object key (`newObjectKey(domain)`). */
  domain: string;
  /** The domain's schema. Default the domain, which must then be an identifier. */
  schema?: string;
  /**
   * Present where the app activates visibility for the files' governing
   * records: each governing resource type and the relations that admit a
   * principal to its records, as the search read is given them. The table is
   * then under row-level security, and a row of a governing type named here
   * or in `open` is the only kind a principal without the bypass reaches.
   */
  visibility?: readonly SearchVisibility[];
  /** Governing resource types under no visibility, whose files any caller holding the scope reaches. Only with `visibility`. */
  open?: readonly string[];
  /** Default `app.effective_sub`, as `createPgVisibilitySession` writes it. */
  subjectSetting?: string;
  /** Default `app.visibility_bypass`. */
  bypassSetting?: string;
}

function resourceType(value: unknown, what: string): string {
  if (typeof value !== "string" || !RESOURCE_TYPE.test(value)) {
    throw new Error(`runtime-pg: ${what} "${String(value)}" is not a lowercase <domain>.<resource> name.`);
  }
  return value;
}

/** The principal as the relationship column's type, or null where the setting cannot be one, so no cast raises. */
function subjectAs(type: "text" | "uuid" | "bigint", subject: string): string {
  // A custom setting any session can `set_config`: read as a value the policy
  // compares, never trusted as a boundary of its own (see `renderFilesMigration`).
  const read = `current_setting('${subject}', true)`;
  if (type === "text") return read;
  const shape = type === "uuid" ? "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" : "^-?[0-9]{1,18}$";
  return `(CASE WHEN ${read} ~ '${shape}' THEN ${read}::${type} END)`;
}

/** The policy's admitting branches after the bypass, or `undefined` where no visibility is active. */
function visibleWhen(options: FilesMigrationOptions): string | undefined {
  const visibility = options.visibility;
  if (visibility === undefined) {
    if (options.open !== undefined) throw new Error("runtime-pg: open governing types are named only beside visibility.");
    return undefined;
  }
  if (visibility.length === 0) throw new Error("runtime-pg: visibility names at least one governing resource type.");
  const subject = setting(options.subjectSetting, "app.effective_sub");
  const seen = new Set<string>();
  const admit = (type: string): string => {
    if (seen.has(type)) throw new Error(`runtime-pg: the governing resource type "${type}" is named twice.`);
    seen.add(type);
    return type;
  };
  const branches = visibility.map((entry) => {
    const governing = admit(resourceType(entry.resource, "governing resource type"));
    if (entry.relationships.length === 0) {
      throw new Error(`runtime-pg: the governing resource type "${governing}" names no relationship; name it in open instead.`);
    }
    const related = entry.relationships.map((source) => {
      const relation = checkRelationship(source);
      const conditions = [
        `r.${relation.subject} = ${subjectAs(relation.subjectType, subject)}`,
        ...relation.where.map(([column, values]) => {
          for (const value of values) {
            if (!FILTER_VALUE.test(value)) {
              throw new Error(`runtime-pg: the filter value "${value}" on ${relation.table}.${column} is not letters, digits and _.:-.`);
            }
          }
          return `r.${column} = ANY (ARRAY[${values.map((value) => `'${value}'`).join(", ")}]::text[])`;
        }),
        ...(relation.revoked === undefined ? [] : [`r.${relation.revoked} IS NULL`]),
      ];
      return `SELECT r.${relation.resource}::text FROM ${relation.table} r WHERE ${conditions.join(" AND ")}`;
    });
    return [
      `    OR (governing_resource_type = '${governing}' AND governing_resource_id IN (`,
      related.map((select) => `      ${select}`).join("\n      UNION ALL\n"),
      "    ))",
    ].join("\n");
  });
  const open = (options.open ?? []).map((type) => admit(resourceType(type, "open governing resource type")));
  return [...branches, ...(open.length === 0 ? [] : [`    OR governing_resource_type IN (${open.map((type) => `'${type}'`).join(", ")})`])].join(
    "\n",
  );
}

/** The SQL of one migration file, statements separated by the runner's breakpoints.
 *
 * Where visibility is active, the policy it renders keys on the custom
 * settings `createPgVisibilitySession` writes, and a custom setting is
 * something any SQL session can `set_config`: the policy bounds an app
 * statement that forgot its own permission filter, not a role that runs SQL
 * of its own. The runtime roles never execute caller-composed SQL, so the
 * settings stand behind the app's parameterized statements and nothing else.
 */
export function renderFilesMigration(options: FilesMigrationOptions): string {
  const domain = domainOf(options.domain);
  const schema = assertIdentifier(options.schema ?? domain, "files schema");
  const visible = visibleWhen(options);
  const bypass = setting(options.bypassSetting, "app.visibility_bypass");
  const values: Record<string, string> = {
    SCHEMA: schema,
    DOMAIN: domain,
    MAX_BYTES: String(FILE_KIND_MAX_BYTES),
    FILENAME_MAX_CHARS: String(FILENAME_MAX_CHARS),
  };
  if (visible !== undefined) {
    values.BYPASS_SETTING = bypass;
    values.VISIBLE_WHEN = visible;
  }
  return renderTemplate(FILES_MIGRATION_TEMPLATE, values, "files", visible === undefined ? "no-visibility" : "visibility");
}

export interface PgStoredFilesConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** The owning domain, as the migration was rendered for. */
  domain: string;
  /** Default `<domain>.files`; `filesTable(schema)` where the schema is another name. */
  table?: string;
  /** Where the domain projects its files into search: their entries go with a soft delete or an erasure. */
  search?: { projection: SearchProjectionPort; resource_type: string };
  /** The bypass setting the prune checks for under row-level security. Default `app.visibility_bypass`. */
  bypassSetting?: string;
  /** The clock objects' ages are measured by. Rows are aged by the database's. */
  now?: () => Date;
}

export interface ReserveInput {
  /** The new file's id, from the runtime's `newId`. */
  id: string;
  governing: GoverningRecord;
  /** A key `newObjectKey(domain)` drew. */
  object_key: string;
  /** The type the sender declared, which the upload link is signed for. */
  declared_content_type: string;
  /** The declared length, which the upload link is signed for. */
  byte_size: number;
  filename: string;
  /** The governing record's class, or the file kind's where higher. */
  data_class: DataClass;
}

export interface ConfirmInput {
  /** `quarantined` where the domain scans, `ready` where it declares no scan, `rejected` on a size or type mismatch. */
  state: "quarantined" | "ready" | "rejected";
  /** The type sniffed from the object's first bytes; null only for a rejection with nothing sniffed. */
  sniffed_content_type: string | null;
}

export interface ListFilesOptions {
  /** At least one state. */
  states: readonly StoredFileState[];
  limit: number;
  offset: number;
}

export interface FilesPruneOptions extends PruneBatchOptions {
  /** The app's object store; the prune lists the domain's prefix and deletes nothing itself. */
  store: ObjectStore;
  /** Where a vanished object is reported, at error level. */
  logger: Logger;
  /** How long a soft-deleted row is kept before the prune removes it and its object (`DATA-20`). */
  soft_deleted_retention_seconds: number;
  /** Default `RESERVE_WINDOW_SECONDS`; never shorter. */
  reserve_window_seconds?: number;
  /** Keys one listing page holds: 1 to 1000, default 1000. */
  page_size?: number;
}

export interface FilesPruneReport {
  /** Rows left `reserved` past the window, removed. */
  expired: number;
  /** Soft-deleted rows past their retention, removed. */
  retention_ended: number;
  /** Objects under the domain's prefix with no row and older than the window. */
  orphaned: number;
  /** Ready rows whose object vanished, marked `missing`. */
  missing: string[];
  /** The objects to delete once the unit commits: those of the removed rows, and the orphans. */
  object_keys: string[];
}

export interface PgStoredFiles {
  /** Writes the row `reserved`. A key, governing type or size of the wrong shape is refused before any statement. */
  reserve(tx: UnitHandle, input: ReserveInput): Promise<StoredFile>;
  /**
   * A server-generated file (`DATA-26`): the row written `ready`, its declared
   * type the one the server's own sniff read, with no upload link and no scan.
   * It is reserved and confirmed in the caller's unit, so the grants that
   * never insert a row ready still hold.
   */
  writeGenerated(tx: UnitHandle, input: ReserveInput): Promise<StoredFile>;
  /** Moves a reserved row on; `undefined` where no live reserved row has the id. */
  confirm(tx: UnitHandle, id: string, input: ConfirmInput): Promise<StoredFile | undefined>;
  /** A scan verdict on a quarantined row; `undefined` where no live quarantined row has the id. */
  mark(tx: UnitHandle, id: string, verdict: "ready" | "blocked"): Promise<StoredFile | undefined>;
  /** Any row not soft-deleted. */
  get(tx: UnitHandle, id: string): Promise<StoredFile | undefined>;
  /** The link-issuing read: a `ready` row not soft-deleted, or `undefined`. */
  forLink(tx: UnitHandle, id: string): Promise<StoredFile | undefined>;
  /** One governing record's files not soft-deleted, in the states given, oldest first, a page at a time, with the count of that set. */
  list(tx: UnitHandle, governing: GoverningRecord, options: ListFilesOptions): Promise<{ rows: StoredFile[]; total: number }>;
  /**
   * `quarantined` rows not soft-deleted that have waited at least `older_than_seconds`
   * since their last write, oldest first: the scans a domain's drain sends again.
   */
  quarantined(tx: UnitHandle, options: { older_than_seconds: number; limit: number }): Promise<StoredFile[]>;
  /** Stamps `deleted_at` and removes the files' search entries; answers the rows newly deleted. */
  softDelete(tx: UnitHandle, target: StoredFileTarget): Promise<number>;
  /** Hard-deletes the rows and their search entries in the caller's unit; answers the keys whose objects go after it commits. */
  erase(tx: UnitHandle, target: StoredFileTarget): Promise<{ erased: number; object_keys: string[] }>;
  /**
   * One run of the domain's prune (`DATA-23`), in the caller's unit under the
   * visibility bypass where the table is under row-level security. It
   * removes rows left reserved past the window and soft-deleted rows past
   * their retention, in bounded batches by index; walks the domain's prefix a
   * page at a time beside the rows of the same keys, taking an object with no
   * row older than the window as an orphan and marking a ready row whose
   * object is not listed `missing`, with one error-level line each.
   */
  prune(tx: UnitHandle, options: FilesPruneOptions): Promise<FilesPruneReport>;
}

const COLUMNS =
  "id, governing_resource_type, governing_resource_id, object_key, declared_content_type, sniffed_content_type, byte_size, filename, state, data_class, created_at, updated_at, deleted_at";

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`runtime-pg: a stored file's ${what} must be a non-empty string.`);
  return value;
}

function mediaType(value: unknown, what: string): string {
  if (typeof value !== "string" || !MEDIA_TYPE.test(value)) {
    throw new Error(`runtime-pg: a stored file's ${what} is not a media type with no parameters.`);
  }
  return value;
}

function seconds(value: unknown, what: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`runtime-pg: the ${what} must be a whole number of seconds from ${min}.`);
  }
  return value;
}

function rowOf(row: Record<string, unknown>): StoredFile {
  return {
    id: String(row["id"]),
    governing_resource_type: String(row["governing_resource_type"]),
    governing_resource_id: String(row["governing_resource_id"]),
    object_key: String(row["object_key"]),
    declared_content_type: String(row["declared_content_type"]),
    sniffed_content_type: row["sniffed_content_type"] === null ? null : String(row["sniffed_content_type"]),
    byte_size: Number(row["byte_size"]),
    filename: String(row["filename"]),
    state: row["state"] as StoredFileState,
    data_class: row["data_class"] as DataClass,
    created_at: new Date(row["created_at"] as string | Date),
    updated_at: new Date(row["updated_at"] as string | Date),
    deleted_at: row["deleted_at"] === null ? null : new Date(row["deleted_at"] as string | Date),
  };
}

/** The target's values: an id alone, or a governing record's type and id. */
function targetOf(target: StoredFileTarget): { byId: true; values: [string] } | { byId: false; values: [string, string] } {
  if ("id" in target) return { byId: true, values: [text(target.id, "id")] };
  return {
    byId: false,
    values: [resourceType(target.governing.type, "governing resource type"), text(target.governing.id, "governing resource id")],
  };
}

export function createPgStoredFiles(config: PgStoredFilesConfig): PgStoredFiles {
  const domain = domainOf(config.domain);
  const table = assertTableName(config.table ?? `${assertIdentifier(domain, "files schema")}.files`, "files table");
  const bypass = setting(config.bypassSetting, "app.visibility_bypass");
  const prefix = `${domain}/`;
  const clock = clockOf(config);
  const search = config.search;
  if (search !== undefined) resourceType(search.resource_type, "files search resource type");

  const one = async (tx: UnitHandle, sql: string, values: readonly unknown[]): Promise<StoredFile | undefined> => {
    const found = await config.handleOf(tx).query(sql, values);
    const row = found.rows[0];
    return row === undefined ? undefined : rowOf(row);
  };

  const unsearch = async (tx: UnitHandle, ids: readonly string[]): Promise<void> => {
    if (search === undefined) return;
    for (const id of ids) await search.projection.remove(tx, { resource_type: search.resource_type, row_id: id });
  };

  /**
   * The prune's two aged deletes, each one batch: `$1` the age in seconds, `$2` the batch's row
   * limit. Each reads its partial index oldest first and repeats its predicate beside the id match,
   * so a row a concurrent write changed after the read is left alone.
   */
  const EXPIRED = `DELETE FROM ${table}
          WHERE id = ANY(ARRAY(SELECT id FROM ${table}
                                WHERE state = 'reserved' AND created_at < now() - make_interval(secs => $1::int)
                                ORDER BY created_at LIMIT $2::int))
            AND state = 'reserved' AND created_at < now() - make_interval(secs => $1::int)
      RETURNING object_key`;
  const RETENTION_ENDED = `DELETE FROM ${table}
          WHERE id = ANY(ARRAY(SELECT id FROM ${table}
                                WHERE deleted_at IS NOT NULL AND deleted_at < now() - make_interval(secs => $1::int)
                                ORDER BY deleted_at LIMIT $2::int))
            AND deleted_at IS NOT NULL AND deleted_at < now() - make_interval(secs => $1::int)
      RETURNING object_key`;

  /** One governing record's live files in the states `$3`, oldest first: a page, then the count of the set. */
  const LISTED = `governing_resource_type = $1 AND governing_resource_id = $2 AND state = ANY($3::text[]) AND deleted_at IS NULL`;
  const LIST = `SELECT ${COLUMNS} FROM ${table} WHERE ${LISTED} ORDER BY created_at, id LIMIT $4 OFFSET $5`;
  const COUNT = `SELECT count(*)::int AS total FROM ${table} WHERE ${LISTED}`;
  /** Quarantined rows last written at least `$1` seconds ago, oldest first, `$2` at most. */
  const QUARANTINED = `SELECT ${COLUMNS} FROM ${table}
          WHERE state = 'quarantined' AND deleted_at IS NULL AND updated_at <= now() - make_interval(secs => $1::int)
          ORDER BY updated_at, id LIMIT $2::int`;

  /** Runs one of the aged deletes in batches up to `max_rows`, collecting the removed rows' keys. */
  const removeAged = async (
    db: Queryable,
    statement: string,
    age: number,
    limits: { batchSize: number; maxRows: number },
    keys: string[],
  ): Promise<number> => {
    let removed = 0;
    for (;;) {
      const limit = Math.min(limits.batchSize, limits.maxRows - removed);
      if (limit < 1) return removed;
      const gone = await db.query(statement, [age, limit]);
      for (const row of gone.rows) keys.push(String(row["object_key"]));
      removed += gone.rows.length;
      if (gone.rows.length < limit) return removed;
    }
  };

  const files: PgStoredFiles = {
    async reserve(tx, input) {
      const id = text(input.id, "id");
      const governingType = resourceType(input.governing?.type, "governing resource type");
      const governingId = text(input.governing?.id, "governing resource id");
      if (!isObjectKey(input.object_key) || !input.object_key.startsWith(prefix)) {
        throw new Error(`runtime-pg: a stored file's object key must be one newObjectKey("${domain}") drew (DATA-23).`);
      }
      const type = mediaType(input.declared_content_type, "declared content type");
      const size = input.byte_size;
      if (!Number.isSafeInteger(size) || size < 1 || size > FILE_KIND_MAX_BYTES) {
        throw new Error(`runtime-pg: a stored file's byte size must be a whole number from 1 to ${FILE_KIND_MAX_BYTES}.`);
      }
      // The filename is not echoed: it is record content (OBS-09).
      if (typeof input.filename !== "string" || input.filename.length === 0 || [...input.filename].length > FILENAME_MAX_CHARS) {
        throw new Error(`runtime-pg: a stored file's filename must be 1 to ${FILENAME_MAX_CHARS} characters.`);
      }
      if (!isDataClass(input.data_class)) throw new Error(`runtime-pg: a stored file's data_class "${String(input.data_class)}" is not a data class.`);
      const row = await one(
        tx,
        `INSERT INTO ${table}
                (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, byte_size, filename, data_class)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING ${COLUMNS}`,
        [id, governingType, governingId, input.object_key, type, size, input.filename, input.data_class],
      );
      if (row === undefined) throw new Error("runtime-pg: the files table returned no reserved row.");
      return row;
    },

    async writeGenerated(tx, input) {
      const type = mediaType(input.declared_content_type, "declared content type");
      const reserved = await files.reserve(tx, input);
      const ready = await files.confirm(tx, reserved.id, { state: "ready", sniffed_content_type: type });
      if (ready === undefined) throw new Error("runtime-pg: the files table returned no ready row for a generated file.");
      return ready;
    },

    async confirm(tx, id, input) {
      if (input.state !== "quarantined" && input.state !== "ready" && input.state !== "rejected") {
        throw new Error(`runtime-pg: confirm moves a reserved file to quarantined, ready or rejected, not "${String(input.state)}".`);
      }
      const sniffed =
        input.sniffed_content_type === null && input.state === "rejected"
          ? null
          : mediaType(input.sniffed_content_type, "sniffed content type");
      return one(
        tx,
        `UPDATE ${table} SET state = $2, sniffed_content_type = $3
          WHERE id = $1 AND state = 'reserved' AND deleted_at IS NULL
      RETURNING ${COLUMNS}`,
        [text(id, "id"), input.state, sniffed],
      );
    },

    async mark(tx, id, verdict) {
      if (verdict !== "ready" && verdict !== "blocked") {
        throw new Error(`runtime-pg: a scan verdict moves a quarantined file to ready or blocked, not "${String(verdict)}".`);
      }
      return one(
        tx,
        `UPDATE ${table} SET state = $2
          WHERE id = $1 AND state = 'quarantined' AND deleted_at IS NULL
      RETURNING ${COLUMNS}`,
        [text(id, "id"), verdict],
      );
    },

    async get(tx, id) {
      return one(tx, `SELECT ${COLUMNS} FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [text(id, "id")]);
    },

    async forLink(tx, id) {
      return one(tx, `SELECT ${COLUMNS} FROM ${table} WHERE id = $1 AND state = 'ready' AND deleted_at IS NULL`, [
        text(id, "id"),
      ]);
    },

    async list(tx, governing, options) {
      const type = resourceType(governing?.type, "governing resource type");
      const id = text(governing?.id, "governing resource id");
      const states = options.states;
      if (!Array.isArray(states) || states.length === 0 || states.some((state) => !(STORED_FILE_STATES as readonly string[]).includes(state))) {
        throw new Error(`runtime-pg: a files list names at least one of the states ${STORED_FILE_STATES.join(", ")}.`);
      }
      const { limit, offset } = options;
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("runtime-pg: a files list takes a whole limit from 1 and a whole offset from 0.");
      }
      const db = config.handleOf(tx);
      const found = await db.query(LIST, [type, id, states, limit, offset]);
      const counted = await db.query(COUNT, [type, id, states]);
      return { rows: found.rows.map(rowOf), total: Number(counted.rows[0]?.["total"] ?? 0) };
    },

    async quarantined(tx, options) {
      const age = seconds(options.older_than_seconds, "quarantine age", 0);
      const limit = options.limit;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("runtime-pg: a quarantined read takes a whole limit from 1.");
      const found = await config.handleOf(tx).query(QUARANTINED, [age, limit]);
      return found.rows.map(rowOf);
    },

    async softDelete(tx, target) {
      const found = targetOf(target);
      const db = config.handleOf(tx);
      const marked = found.byId
        ? await db.query(`UPDATE ${table} SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`, found.values)
        : await db.query(
            `UPDATE ${table} SET deleted_at = now()
              WHERE governing_resource_type = $1 AND governing_resource_id = $2 AND deleted_at IS NULL
          RETURNING id`,
            found.values,
          );
      const ids = marked.rows.map((row) => String(row["id"]));
      await unsearch(tx, ids);
      return ids.length;
    },

    async erase(tx, target) {
      const found = targetOf(target);
      const db = config.handleOf(tx);
      const gone = found.byId
        ? await db.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id, object_key`, found.values)
        : await db.query(
            `DELETE FROM ${table} WHERE governing_resource_type = $1 AND governing_resource_id = $2 RETURNING id, object_key`,
            found.values,
          );
      await unsearch(
        tx,
        gone.rows.map((row) => String(row["id"])),
      );
      return { erased: gone.rows.length, object_keys: gone.rows.map((row) => String(row["object_key"])) };
    },

    async prune(tx, options) {
      const db = config.handleOf(tx);
      const limits = pruneLimits(options);
      const window = seconds(options.reserve_window_seconds ?? RESERVE_WINDOW_SECONDS, "reserve window", RESERVE_WINDOW_SECONDS);
      const retention = seconds(options.soft_deleted_retention_seconds, "soft-deleted retention", 0);
      const pageSize = options.page_size ?? 1000;
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
        throw new Error("runtime-pg: a prune's page_size must be a whole number from 1 to 1000.");
      }

      // Under row-level security without the bypass the rows are a principal's few, and every
      // other object would look orphaned: the walk is refused before it lists anything.
      const reach = await db.query(
        `SELECT row_security_active($1::regclass) AS bound, current_setting($2, true) AS bypass, clock_timestamp() AS started`,
        [table, bypass],
      );
      const state = reach.rows[0] ?? {};
      if (state["bound"] === true && state["bypass"] !== "on") {
        throw new Error(
          `runtime-pg: the prune of ${table} reads every row, and row-level security binds this unit without the visibility bypass; run it under a principal holding <app>:visibility.bypass (AUTHZ-13).`,
        );
      }
      const started = state["started"];

      const object_keys: string[] = [];
      const expired = await removeAged(db, EXPIRED, window, limits, object_keys);
      const retentionEnded = await removeAged(db, RETENTION_ENDED, retention, limits, object_keys);

      // The walk: each page of keys beside the rows of the same keys, and the ready rows whose
      // keys fall between the last page's and this one's but were not listed.
      const cutoff = clock().getTime() - window * 1000;
      // The objects of the rows removed above are listed with no row now; they are owed once.
      const owed = new Set(object_keys);
      const missing: string[] = [];
      let orphaned = 0;
      let lower: string | undefined;
      let after: string | undefined;
      for (;;) {
        const page = await options.store.list(prefix, { ...(after === undefined ? {} : { after }), limit: pageSize });
        // A listed object outside the prefix, with a key the store never drew, or
        // with no finite timestamp is not evidence of an orphan: it bounds nothing
        // and is never deleted.
        const usable = page.objects.filter(
          (object) =>
            isObjectKey(object.key) &&
            object.key.startsWith(prefix) &&
            object.last_modified instanceof Date &&
            Number.isFinite(object.last_modified.getTime()),
        );
        const keys = usable.map((object) => object.key);
        // Every listed key is present, usable or not: an object kept from deletion is still no vanished row.
        const listed = page.objects.map((object) => object.key);
        if (keys.length > 0) {
          const held = await db.query(`SELECT object_key FROM ${table} WHERE object_key = ANY($1::text[])`, [keys]);
          const rows = new Set(held.rows.map((row) => String(row["object_key"])));
          for (const object of usable) {
            if (rows.has(object.key) || owed.has(object.key) || object.last_modified.getTime() >= cutoff) continue;
            object_keys.push(object.key);
            orphaned += 1;
          }
        }
        // A truncated page may carry no key: nothing bounds its range, so it marks nothing and the walk goes on.
        if (page.after !== undefined && !listed.some((key) => key.startsWith(prefix))) {
          after = page.after;
          continue;
        }
        // The range's bound is the last listed key under the prefix: a key outside it bounds nothing.
        const inPrefix = listed.filter((key) => key.startsWith(prefix));
        const last = page.after === undefined ? undefined : inPrefix[inPrefix.length - 1];
        // An open end of the range is a null bound, which the statement's own plan folds away.
        const vanished = await db.query(
          `UPDATE ${table} SET state = 'missing'
            WHERE state = 'ready' AND deleted_at IS NULL AND updated_at < $1::timestamptz
              AND NOT (object_key = ANY($2::text[]))
              AND ($3::text IS NULL OR object_key > $3::text)
              AND ($4::text IS NULL OR object_key <= $4::text)
        RETURNING id`,
          [started, listed, lower ?? null, last ?? null],
        );
        for (const row of vanished.rows) {
          const id = String(row["id"]);
          missing.push(id);
          options.logger.internal("stored_file_missing", { file_id: id });
        }
        if (page.after === undefined) break;
        lower = last;
        after = page.after;
      }

      return { expired, retention_ended: retentionEnded, orphaned, missing, object_keys };
    },
  };
  return files;
}

/** Deletes the objects `erase` or `prune` answered, once the unit that removed their rows has committed. Idempotent. */
export async function deleteStoredObjects(store: ObjectStore, keys: readonly string[]): Promise<void> {
  for (const key of keys) await store.delete(key);
}

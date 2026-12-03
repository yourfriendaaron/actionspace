/**
 * A domain's file kinds (`DATA-23`, `SEC-23`, `SEC-29`): what a stored file of
 * one kind may be, declared once and read by every capability touching it.
 * `define()` holds a capability to its file kind; `defineFileKind()` refuses a
 * bad declaration where it is written.
 */

import { isDataClass } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import { STORABLE_CONTENT_TYPES } from "./sniff.js";
import type { StorableContentType } from "./sniff.js";

/** `DATA-23`. The core's single-PUT ceiling, 100 MiB; a file kind may declare less. */
export const FILE_KIND_MAX_BYTES = 100 * 1024 * 1024;

/**
 * `SEC-29`. Which link a capability issues: `upload` signs one `PUT` for the
 * declared length and type (the reserve); `download` signs one `GET`.
 */
export const PRESIGNED_LINKS = ["upload", "download"] as const;

export type PresignedLink = (typeof PRESIGNED_LINKS)[number];

/** `SEC-29`, `MCP-33`. The file intake a capability issues for its `file_kind`: an upload ticket, on `mcp` alone. */
export const FILE_INTAKE_FACTS = ["upload_ticket"] as const;

export type FileIntakeFact = (typeof FILE_INTAKE_FACTS)[number];

/** `CAP-17`. What a capability issuing an upload link is held to, absent a declared rate. */
export const UPLOAD_LINK_RATE_LIMIT: { readonly per_principal: string } = Object.freeze({
  per_principal: "30/minute",
});

/**
 * `SEC-23`. The domain's scan stance for this kind: the scanner it binds at the
 * composition root, by name, or no scan with the reason, which reaches the
 * registry snapshot and the security addendum.
 */
export type ScanStance =
  | { readonly scanner: string }
  | { readonly none: true; readonly reason: string };

export interface FileKind {
  /** snake_case, unique in the registry. */
  readonly name: string;
  /** The record a file of this kind belongs to, whose permission it takes (`DATA-23`). */
  readonly resource_type: `${string}.${string}`;
  /** At most `FILE_KIND_MAX_BYTES`. */
  readonly max_bytes: number;
  /** The closed allowlist the sniffed type must be in: entries of `STORABLE_CONTENT_TYPES` only. */
  readonly content_types: readonly StorableContentType[];
  readonly scan: ScanStance;
  /** The governing record's class or higher; every capability touching the file declares at least this (`CAP-16`). */
  readonly data_class: DataClass;
}

const NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
/** `CAP-27`, as `registry.ts` holds it. */
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

function filled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Every refusal names its rule. `fail` throws with the caller's label: the
 * capability's name under `define()`, the kind's under `defineFileKind()`.
 */
export function assertFileKind(kind: unknown, fail: (msg: string) => never): asserts kind is FileKind {
  if (typeof kind !== "object" || kind === null) {
    fail("file_kind is a file kind declaration: name, resource_type, max_bytes, content_types, scan and data_class (DATA-23).");
  }
  const raw = kind as Record<string, unknown>;
  const name = raw["name"];
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    fail(`file_kind.name must be snake_case. Got "${String(name)}" (DATA-23).`);
  }
  const at = `file kind "${String(name)}"`;
  if (typeof raw["resource_type"] !== "string" || !RESOURCE_TYPE_PATTERN.test(raw["resource_type"])) {
    fail(
      `${at} names its governing record's resource_type as <domain>.<resource>. ` +
        `Got "${String(raw["resource_type"])}" (DATA-23, CAP-27).`,
    );
  }
  const max = raw["max_bytes"];
  if (max === undefined) {
    fail(`${at} declares max_bytes, its maximum byte size (SEC-23, DATA-23).`);
  }
  if (typeof max !== "number" || !Number.isSafeInteger(max) || max <= 0) {
    fail(`${at}: max_bytes is a positive whole number of bytes. Got ${String(max)} (SEC-23).`);
  }
  if (max > FILE_KIND_MAX_BYTES) {
    fail(
      `${at}: max_bytes ${max} is over the core's single-PUT ceiling of ${FILE_KIND_MAX_BYTES} ` +
        `bytes (100 MiB) (DATA-23, SEC-23).`,
    );
  }
  const types = raw["content_types"];
  if (!Array.isArray(types) || types.length === 0) {
    fail(`${at} declares content_types, a closed allowlist of at least one type (SEC-23).`);
  }
  for (const type of types as readonly unknown[]) {
    if (!(STORABLE_CONTENT_TYPES as readonly unknown[]).includes(type)) {
      fail(
        `${at}: content_types names "${String(type)}", which is not one of the types the core sniffs ` +
          `from content, ${JSON.stringify(STORABLE_CONTENT_TYPES)}. The allowlist is closed: no wildcard, ` +
          `no markup, no type the sniffer cannot confirm (SEC-23).`,
      );
    }
  }
  if (new Set(types).size !== types.length) {
    fail(`${at}: content_types names a type twice (SEC-23).`);
  }
  const scan = raw["scan"];
  if (typeof scan !== "object" || scan === null) {
    fail(
      `${at} declares its scan stance: { scanner: "<name>" }, or { none: true, reason } with the ` +
        `reason in the field (SEC-23).`,
    );
  }
  const stance = scan as Record<string, unknown>;
  if ("scanner" in stance === "none" in stance) {
    fail(`${at}: scan is { scanner } or { none: true, reason }, never both and never neither (SEC-23).`);
  }
  if ("scanner" in stance) {
    if (!filled(stance["scanner"])) fail(`${at}: scan.scanner names the scanner the domain binds (SEC-23).`);
  } else {
    if (stance["none"] !== true) fail(`${at}: a no-scan stance is { none: true, reason } (SEC-23).`);
    if (!filled(stance["reason"])) {
      fail(`${at}: a no-scan stance carries its reason in the field, which reaches the snapshot and the addendum (SEC-23).`);
    }
  }
  if (!isDataClass(raw["data_class"])) {
    fail(`${at}: data_class "${String(raw["data_class"])}" is not on the data_class ladder (CAP-16, DATA-23).`);
  }
}

/** A frozen copy, so a declaration read by two capabilities cannot move between them. */
export function freezeFileKind(kind: FileKind): FileKind {
  return Object.freeze({
    name: kind.name,
    resource_type: kind.resource_type,
    max_bytes: kind.max_bytes,
    content_types: Object.freeze([...kind.content_types]),
    scan: Object.freeze(
      "scanner" in kind.scan
        ? { scanner: kind.scan.scanner }
        : { none: true as const, reason: kind.scan.reason },
    ),
    data_class: kind.data_class,
  });
}

/** `DATA-23`, `SEC-23`. Declares a domain's file kind, refused where it is written. */
export function defineFileKind(kind: FileKind): FileKind {
  const label = typeof kind === "object" && kind !== null && filled(kind.name) ? kind.name : "<unnamed file kind>";
  assertFileKind(kind, (msg) => {
    throw new Error(`${label}: ${msg}`);
  });
  return freezeFileKind(kind);
}

/** The snapshot's form: allowlist sorted, so a reordering moves nothing. */
export interface SerializedFileKind {
  name: string;
  resource_type: string;
  max_bytes: number;
  content_types: string[];
  scan: { scanner: string } | { none: true; reason: string };
  data_class: DataClass;
}

export function serializeFileKind(kind: FileKind): SerializedFileKind {
  return {
    name: kind.name,
    resource_type: kind.resource_type,
    max_bytes: kind.max_bytes,
    content_types: [...kind.content_types].sort(),
    scan: "scanner" in kind.scan ? { scanner: kind.scan.scanner } : { none: true, reason: kind.scan.reason },
    data_class: kind.data_class,
  };
}

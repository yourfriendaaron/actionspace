/**
 * What a list capability's input says about shared keys and related records
 * (`API-12`): `keyFilter` declares a filter on a key kind, and `givenKey` and
 * `givenRecord` declare what a link capability's records are related to.
 * Each is a field of `listInput({ filters })`; the registry reads them from
 * the input schema and serializes them (`CAP-14`), so the capabilities that
 * filter on a key kind are read from the snapshot alone.
 */

import { z } from "zod";
import type { QualifiedResourceType } from "./descriptor.js";
import { SHARED_KEY_VALUE_MAX } from "./pagination.js";
import type { KeyKind } from "./ports.js";

/** A shared key's value, as the handler receives it: through the key kind's normaliser. */
export type KeyValueSchema = z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;

/** `keyFilter`'s schema: absent, or a value of the key kind. */
export type KeyFilterSchema = z.ZodOptional<KeyValueSchema>;

/** `givenRecord`'s schema: the id of the record a link capability starts from. */
export type GivenRecordSchema<Id extends z.ZodType<string, string>> = z.ZodPipe<Id, z.ZodTransform<string, string>>;

/** One input field that filters on a key kind, as the registry serializes it (`CAP-14`). */
export interface KeyFilterDeclaration {
  /** The top-level input field. */
  readonly field: string;
  readonly key_kind: string;
  /** `true` on the shared key a link capability is given; a filter is optional. */
  readonly required: boolean;
}

/**
 * What marks a list capability as a link capability, as the registry
 * serializes it (`CAP-14`): the one input field that names what its records
 * are related to, a record of `resource_type` by its id or a shared key of
 * `key_kind`.
 */
export type LinkDeclaration =
  | { readonly given: "record"; readonly field: string; readonly resource_type: string }
  | { readonly given: "shared_key"; readonly field: string; readonly key_kind: string };

type Mark =
  | { readonly role: "filter" | "given"; readonly key_kind: string }
  | { readonly role: "given"; readonly resource_type: string };

/**
 * Keyed by each builder's transform function, which every copy Zod makes of
 * the schema (`.describe()`, `.meta()`, `.optional()`) still holds.
 */
const MARKS = new WeakMap<object, Mark>();

function keyValue(kind: KeyKind, role: "filter" | "given", builder: string): KeyValueSchema {
  if (typeof kind?.name !== "string" || typeof kind.normalise !== "function") {
    throw new Error(`${builder}: takes a key kind, as keyKind() declares one.`);
  }
  const normalise = (value: string, ctx: z.core.$RefinementCtx<string>): string => {
    const normalised = kind.normalise(value);
    if (normalised !== undefined) return normalised;
    ctx.issues.push({ code: "custom", message: `Not a value of the key kind "${kind.name}".`, input: value });
    return z.NEVER;
  };
  MARKS.set(normalise, { role, key_kind: kind.name });
  return z.string().min(1).max(SHARED_KEY_VALUE_MAX).transform(normalise);
}

/**
 * A filter on a key kind (`API-12`): an optional field of
 * `listInput({ filters })`. The handler receives the value through the key
 * kind's normaliser. The column it is compared with holds what the same
 * normaliser yields, which is the app's to keep: the write stores the
 * normalised value, or a column or expression derives exactly it. Text the
 * normaliser reads as no value of the kind is a validation error (`ERR-09`),
 * never an empty page.
 */
export function keyFilter(kind: KeyKind): KeyFilterSchema {
  return keyValue(kind, "filter", "keyFilter").optional();
}

/**
 * The shared key a link capability's records are related to: a required
 * field of `listInput({ filters })`, normalised as `keyFilter` normalises.
 */
export function givenKey(kind: KeyKind): KeyValueSchema {
  return keyValue(kind, "given", "givenKey");
}

/**
 * The record a link capability's records are related to: a required field of
 * `listInput({ filters })` holding the id of one record of `resource_type`,
 * in the capability's own domain. `id` is the id's schema where the app's ids
 * are not plain text of at most 64 characters.
 */
export function givenRecord(resource_type: QualifiedResourceType): GivenRecordSchema<z.ZodString>;
export function givenRecord<Id extends z.ZodType<string, string>>(
  resource_type: QualifiedResourceType,
  id: Id,
): GivenRecordSchema<Id>;
export function givenRecord(
  resource_type: QualifiedResourceType,
  id: z.ZodType<string, string> = z.string().min(1).max(64),
): GivenRecordSchema<z.ZodType<string, string>> {
  if (typeof resource_type !== "string" || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/.test(resource_type)) {
    throw new Error(`givenRecord: "${String(resource_type)}" is not a <domain>.<resource> resource type (CAP-27).`);
  }
  const given = (value: string): string => value;
  MARKS.set(given, { role: "given", resource_type });
  return id.transform(given);
}

/**
 * The wrappers a field's declaration is read through, those among them that
 * let the field be absent, and those no marked field takes: `.catch()` turns
 * a value the normaliser rejects into a value, and `.nullable()` admits a
 * `null` no column equals.
 */
const OPTIONAL: readonly unknown[] = ["optional", "default", "prefault"];
const REFUSED: readonly unknown[] = ["catch", "nullable"];
const TRANSPARENT: readonly unknown[] = [...OPTIONAL, ...REFUSED, "nonoptional", "readonly"];

function defOf(node: unknown): Record<string, unknown> | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const def = (node as { _zod?: { def?: unknown } })._zod?.def;
  return typeof def === "object" && def !== null ? (def as Record<string, unknown>) : undefined;
}

function markOf(def: Record<string, unknown> | undefined): Mark | undefined {
  if (def?.["type"] !== "pipe") return undefined;
  const transform = defOf(def["out"])?.["transform"];
  return typeof transform === "function" ? MARKS.get(transform) : undefined;
}

/** Whether any schema under `node` carries a mark; `seen` ends a recursive schema. */
function holdsMark(node: unknown, seen: WeakSet<object>): boolean {
  if (Array.isArray(node)) return node.some((item) => holdsMark(item, seen));
  if (typeof node !== "object" || node === null || seen.has(node)) return false;
  seen.add(node);
  const def = defOf(node);
  if (def === undefined) return Object.values(node).some((value) => holdsMark(value, seen));
  if (markOf(def) !== undefined) return true;
  return Object.entries(def).some(([key, value]) => key !== "checks" && holdsMark(value, seen));
}

/** What `readListFilters` found, and each way the input declares it wrongly. */
export interface ListFilters {
  /** Sorted by field. */
  readonly key_filters: readonly KeyFilterDeclaration[];
  readonly link: LinkDeclaration | undefined;
  readonly problems: readonly string[];
}

/**
 * Reads an input schema's key-kind filters and its link declaration from its
 * top-level fields. `define()` refuses an input with a problem; `serialize()`
 * writes the rest.
 */
export function readListFilters(input: unknown): ListFilters {
  const key_filters: KeyFilterDeclaration[] = [];
  const problems: string[] = [];
  const given: LinkDeclaration[] = [];
  let root = defOf(input);
  while (root !== undefined && TRANSPARENT.includes(root["type"])) root = defOf(root["innerType"]);
  const shape = root?.["type"] === "object" && typeof root["shape"] === "object" && root["shape"] !== null
    ? (root["shape"] as Record<string, unknown>)
    : undefined;
  if (shape === undefined) {
    if (holdsMark(input, new WeakSet())) problems.push("a key-kind filter or a given record stands outside an object's fields");
    return { key_filters, link: undefined, problems };
  }
  for (const field of Object.keys(shape).sort()) {
    let def = defOf(shape[field]);
    let optional = false;
    let refused: unknown;
    while (def !== undefined && TRANSPARENT.includes(def["type"])) {
      optional ||= OPTIONAL.includes(def["type"]);
      if (REFUSED.includes(def["type"])) refused ??= def["type"];
      def = defOf(def["innerType"]);
    }
    const mark = markOf(def);
    if (mark === undefined) {
      if (holdsMark(shape[field], new WeakSet())) {
        problems.push(`"${field}" nests a key-kind filter or a given record below the input's top level`);
      }
      continue;
    }
    if (refused !== undefined) {
      problems.push(
        `"${field}" wraps a key-kind filter or a given record in .${String(refused)}(), which answers a value the schema refuses`,
      );
      continue;
    }
    if (mark.role === "given" && optional) {
      problems.push(`"${field}" is what a link capability is given, and is optional: a filter is keyFilter()`);
      continue;
    }
    if ("key_kind" in mark) key_filters.push({ field, key_kind: mark.key_kind, required: !optional });
    if (mark.role === "given") {
      given.push(
        "key_kind" in mark
          ? { given: "shared_key", field, key_kind: mark.key_kind }
          : { given: "record", field, resource_type: mark.resource_type },
      );
    }
  }
  if (given.length > 1) {
    problems.push(
      `${given.map((link) => `"${link.field}"`).join(" and ")} are each what a link capability is given: it is given one record or one shared key`,
    );
  }
  if ((key_filters.length > 0 || given.length > 0) && !(Object.hasOwn(shape, "page") && Object.hasOwn(shape, "page_size"))) {
    problems.push("a key-kind filter or a given record stands in an input that does not page: build it with listInput({ filters })");
  }
  return { key_filters, link: given.length === 1 ? given[0] : undefined, problems };
}

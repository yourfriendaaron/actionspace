// SECURITY: the document-template escaper and its static-markup check (`DATA-26`), `contracts/security.md` "Security-sensitive paths": a slot reaching HTML unescaped runs model text as markup.
/**
 * Generated documents, HTML only (`DATA-26`, `DATA-23`, `DATA-25`).
 *
 * `defineDocumentTemplate` is domain code: named slots, each filled from a
 * declared field of a recorded source (`recorded`) or from agent text
 * (`external`), and a `render` that lays them out with the `html` tag.
 * `render` never sees a slot's value: it receives one `EscapedFragment` per
 * slot, which `html` alone can place, and `html` refuses anything else. A
 * fragment holds the value through `escapeElementText`, the one escaper, and
 * an external slot's sits inside `<aside data-agent-drafted>`, labelled
 * "Drafted by an agent". The static markup is read at definition as a
 * browser would tokenize it: a slot inside a tag (an attribute or a URL), a
 * comment, a declaration, `<script>`, `<style>` or another raw-text element
 * fails `defineDocumentTemplate`, as does a document that does not open with
 * `<!doctype html>`. Rendering reads no clock and no random source, so one
 * fill renders the same bytes on every run.
 *
 * `defineGeneratedDocuments` registers a domain's generated-document type as
 * a derived type (`registerDerivedType`) and returns `generate`, which a
 * write handler calls: it renders, puts the object under a fresh key, sniffs
 * it back, writes the file row `ready` with no upload link and no scan, and
 * records lineage from `ctx.lineage`, the recorded slots' sources and the
 * governing record. The generating capability declares `idempotency: "key"`,
 * so its operation id deduplicates a replay before the handler runs
 * (`CAP-23`), and spreads `LEARNING_FAILURE_STATES` into its `failure_states`:
 * `generate` answers the lineage refusals (`cross_app`, `lineage_unnamed`,
 * `class_exceeded`) as a learning write does (`CAP-21`). A unit that rolls
 * back after the put leaves an object no row
 * holds, which the domain's files prune removes. The type's remover hard-
 * deletes the file rows and stages each object's deletion (`DATA-14`).
 */

import { atLeast, isDataClass } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import { InternalError } from "./errors.js";
import { FILE_KIND_MAX_BYTES } from "./file-kind.js";
import type { FileKind } from "./file-kind.js";
import type { ExternalEffect, InvocationContext, LineageEntry } from "./invocation-context.js";
import { frozenLineage, learningRefused, lineageRefusal, recordLineage } from "./lineage.js";
import { newObjectKey } from "./object-store.js";
import { fetchWithDeadline } from "./fetch-with-deadline.js";
import type { LineageStore, Logger, ObjectStore, UnitHandle } from "./ports.js";
import type { DerivedType, Registry } from "./registry.js";
import { SNIFF_BYTES, sniffContentType } from "./sniff.js";

/** The one type a generated document is stored as. */
export const GENERATED_DOCUMENT_CONTENT_TYPE = "text/html";

/** The scan stance every generated-document file kind declares: the server rendered the bytes itself (`DATA-23`, `SEC-23`). */
export const SERVER_RENDERED_SCAN = Object.freeze({ none: true, reason: "server-rendered" } as const);

/** The label an external slot's text sits under. */
export const AGENT_DRAFTED_LABEL = "Drafted by an agent";

/** A slot filled from a recorded source's field, or from agent text. */
export type DocumentSlot = { readonly kind: "recorded"; readonly field: string } | { readonly kind: "external" };

export type DocumentSlots = Readonly<Record<string, DocumentSlot>>;

/**
 * A generated document's file kind (`DATA-23`): a `FileKind` whose type is
 * fixed to `text/html` and whose scan stance is `SERVER_RENDERED_SCAN`.
 */
export interface DocumentFileKind extends Omit<FileKind, "content_types" | "scan"> {
  readonly scan: { readonly none: true; readonly reason: "server-rendered" };
}

declare const ESCAPED: unique symbol;
declare const RENDERED: unique symbol;

/** One slot's value as `render` receives it: escaped element text, placeable only by `html`. */
export interface EscapedFragment {
  readonly [ESCAPED]: true;
}

/** What `html` returns and `render` answers. */
export interface RenderedHtml {
  readonly [RENDERED]: true;
}

/** What a recorded slot is filled from: the source record's id, for its lineage, and the record, whose declared field is read. */
export interface RecordedFill {
  readonly source: LineageEntry;
  readonly record: Readonly<Record<string, unknown>>;
}

/** A template's fill: a recorded source per recorded slot, the agent's text per external slot. */
export type DocumentFill<S extends DocumentSlots> = {
  readonly [K in keyof S]: S[K] extends { readonly kind: "recorded" } ? RecordedFill : string;
};

export interface DocumentTemplateDeclaration<S extends DocumentSlots> {
  /** snake_case. */
  readonly name: string;
  readonly file_kind: DocumentFileKind;
  readonly slots: S;
  /** Lays the slots out with `html`; called once at definition with stand-in fragments. */
  readonly render: (slots: { readonly [K in keyof S]: EscapedFragment }) => RenderedHtml;
}

export interface DocumentTemplate<S extends DocumentSlots = DocumentSlots> {
  readonly name: string;
  readonly file_kind: DocumentFileKind;
  readonly slots: S;
  /** The document's HTML for `fill`: the same text for the same fill on every run. */
  render(fill: DocumentFill<S>): string;
}

const fragments = new WeakMap<object, string>();
const rendered = new WeakMap<object, string>();
const checkedMarkup = new WeakSet<TemplateStringsArray>();

/**
 * `DATA-26`. The one escaper: `&`, `<`, `>`, `"` and `'` as character
 * references, for element text only. A control character a sniff would read
 * as binary becomes U+FFFD first.
 */
export function escapeElementText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, "�")
    .replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"));
}

function fragment(markup: string): EscapedFragment {
  const out = Object.freeze({}) as EscapedFragment;
  fragments.set(out, markup);
  return out;
}

function recordedFragment(text: string): EscapedFragment {
  return fragment(escapeElementText(text));
}

function externalFragment(text: string): EscapedFragment {
  return fragment(
    `<aside data-agent-drafted><p>${AGENT_DRAFTED_LABEL}</p><div style="white-space: pre-line">${escapeElementText(text)}</div></aside>`,
  );
}

/** Stands for a slot in the static markup while it is tokenized; refused in the markup itself. */
const SLOT = "￿";
const NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
const DOCTYPE = /^\s*<!doctype html>/i;
/** Elements whose content a browser does not read as markup: a slot inside one is no element text. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
const WHITESPACE = new Set(["\t", "\n", "\f", "\r", " "]);
const LETTER = /^[A-Za-z]$/;

type Tag = "before_name" | "name" | "after_name" | "before_value" | "double" | "single" | "unquoted" | "after_value";

/**
 * `DATA-26`. Where every slot of `markup` (the static parts joined by
 * `SLOT`) sits, read with the HTML tokenizer's states: each must be element
 * text. Answers the refusal, or `undefined`.
 */
function slotRefusal(markup: string): string | undefined {
  let i = 0;
  const n = markup.length;
  /** Reads a tag from just after its name to its `>`; answers the index after it, or a refusal. */
  const tag = (from: number): number | string => {
    let state: Tag = "before_name";
    for (let at = from; at < n; at++) {
      const c = markup[at] as string;
      if (c === SLOT) return "a slot sits inside a tag, in an attribute or a URL";
      switch (state) {
        case "double":
          if (c === '"') state = "after_value";
          continue;
        case "single":
          if (c === "'") state = "after_value";
          continue;
        case "unquoted":
          if (WHITESPACE.has(c)) state = "before_name";
          else if (c === ">") return at + 1;
          continue;
        case "before_value":
          if (WHITESPACE.has(c)) continue;
          if (c === '"') state = "double";
          else if (c === "'") state = "single";
          else if (c === ">") return at + 1;
          else state = "unquoted";
          continue;
        case "name":
          if (WHITESPACE.has(c)) state = "after_name";
          else if (c === "/") state = "before_name";
          else if (c === "=") state = "before_value";
          else if (c === ">") return at + 1;
          continue;
        case "after_name":
          if (WHITESPACE.has(c)) continue;
          if (c === "/") state = "before_name";
          else if (c === "=") state = "before_value";
          else if (c === ">") return at + 1;
          else state = "name";
          continue;
        case "after_value":
        case "before_name":
          if (WHITESPACE.has(c) || c === "/") state = "before_name";
          else if (c === ">") return at + 1;
          else state = "name";
          continue;
      }
    }
    return "the markup ends inside a tag";
  };
  while (i < n) {
    const c = markup[i] as string;
    if (c !== "<") {
      i += 1;
      continue;
    }
    const next = markup[i + 1] ?? "";
    if (next === SLOT) return "a slot follows a '<', where its text would open a tag";
    if (markup.startsWith("<!--", i)) {
      const end = markup.indexOf("-->", i + 4);
      const body = markup.slice(i + 4, end === -1 ? n : end);
      if (body.includes(SLOT)) return "a slot sits inside a comment";
      if (end === -1) return "the markup ends inside a comment";
      i = end + 3;
      continue;
    }
    if (next === "!" || next === "?" || (next === "/" && !LETTER.test(markup[i + 2] ?? ""))) {
      if (next === "/" && markup[i + 2] === SLOT) return "a slot follows a '</', where its text would close a tag";
      const end = markup.indexOf(">", i + 2);
      const body = markup.slice(i + 2, end === -1 ? n : end);
      if (body.includes(SLOT)) return "a slot sits inside a declaration";
      if (end === -1) return "the markup ends inside a declaration";
      i = end + 1;
      continue;
    }
    const closing = next === "/";
    const start = closing ? i + 2 : i + 1;
    if (!LETTER.test(markup[start] ?? "")) {
      // A '<' that opens nothing is text.
      i += 1;
      continue;
    }
    let end = start;
    while (end < n && !WHITESPACE.has(markup[end] as string) && markup[end] !== "/" && markup[end] !== ">") {
      if (markup[end] === SLOT) return "a slot sits inside a tag name";
      end += 1;
    }
    const name = markup.slice(start, end).toLowerCase();
    const after = tag(end);
    if (typeof after === "string") return after;
    i = after;
    if (closing || !RAW_TEXT.has(name)) continue;
    // Raw text: nothing is markup until the element's own end tag.
    const closer = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "i");
    const found = closer.exec(markup.slice(i));
    const body = found === null ? markup.slice(i) : markup.slice(i, i + found.index);
    if (body.includes(SLOT)) return `a slot sits inside <${name}>`;
    if (found === null) return `the markup ends inside <${name}>`;
    i += found.index;
  }
  return undefined;
}

function isTemplateStrings(value: unknown): value is TemplateStringsArray {
  if (!Array.isArray(value) || !Object.isFrozen(value)) return false;
  const raw = (value as unknown as { raw?: unknown }).raw;
  return Array.isArray(raw) && Object.isFrozen(raw) && raw.length === value.length;
}

/**
 * `DATA-26`. The tag `render` lays a document out with: static markup from a
 * template literal, and in it only the fragments `render` received, each as
 * element text. Throws on any other value, on markup not from a template
 * literal, and on a slot outside element text.
 */
export function html(strings: TemplateStringsArray, ...values: readonly EscapedFragment[]): RenderedHtml {
  if (!isTemplateStrings(strings) || strings.length !== values.length + 1) {
    throw new TypeError("html is a template-literal tag: its markup is the literal's own text (DATA-26).");
  }
  if (!checkedMarkup.has(strings)) {
    const parts = strings as readonly (string | undefined)[];
    if (parts.some((part) => part === undefined || part.includes(SLOT))) {
      throw new TypeError("A document template's markup holds an invalid escape or the character U+FFFF (DATA-26).");
    }
    const refusal = slotRefusal(parts.join(SLOT));
    if (refusal !== undefined) throw new TypeError(`A document template places every slot as element text; ${refusal} (DATA-26).`);
    checkedMarkup.add(strings);
  }
  let out = strings[0] as string;
  values.forEach((value, index) => {
    const markup = typeof value === "object" && value !== null ? fragments.get(value) : undefined;
    if (markup === undefined) {
      throw new TypeError("html places only the escaped fragments render receives, never a value of its own (DATA-26).");
    }
    out += markup + (strings[index + 1] as string);
  });
  const result = Object.freeze({}) as RenderedHtml;
  rendered.set(result, out);
  return result;
}

function documentOf(result: unknown, what: string): string {
  const out = typeof result === "object" && result !== null ? rendered.get(result) : undefined;
  if (out === undefined) throw new TypeError(`${what}: render answers what the html tag returned (DATA-26).`);
  if (!DOCTYPE.test(out)) throw new TypeError(`${what}: a generated document opens with <!doctype html> (DATA-26).`);
  return out;
}

function assertDocumentFileKind(kind: unknown, fail: (msg: string) => never): asserts kind is DocumentFileKind {
  if (typeof kind !== "object" || kind === null) fail("file_kind is a generated-document file kind: name, resource_type, max_bytes, scan and data_class (DATA-23).");
  const raw = kind as Record<string, unknown>;
  if (typeof raw["name"] !== "string" || !NAME_PATTERN.test(raw["name"])) fail(`file_kind.name must be snake_case. Got "${String(raw["name"])}" (DATA-23).`);
  if (typeof raw["resource_type"] !== "string" || !RESOURCE_TYPE_PATTERN.test(raw["resource_type"])) {
    fail(`file_kind names its governing record's resource_type as <domain>.<resource>. Got "${String(raw["resource_type"])}" (DATA-23, CAP-27).`);
  }
  const max = raw["max_bytes"];
  if (typeof max !== "number" || !Number.isSafeInteger(max) || max <= 0 || max > FILE_KIND_MAX_BYTES) {
    fail(`file_kind.max_bytes is a whole number of bytes from 1 to ${FILE_KIND_MAX_BYTES}. Got ${String(max)} (DATA-23, SEC-23).`);
  }
  if ("content_types" in raw) fail(`file_kind declares no content_types: a generated document is ${GENERATED_DOCUMENT_CONTENT_TYPE} (DATA-26).`);
  const scan = raw["scan"] as Record<string, unknown> | undefined;
  if (typeof scan !== "object" || scan === null || scan["none"] !== true || scan["reason"] !== SERVER_RENDERED_SCAN.reason || "scanner" in scan) {
    fail(`file_kind.scan is { none: true, reason: "${SERVER_RENDERED_SCAN.reason}" }: the server rendered the bytes itself (DATA-23, SEC-23).`);
  }
  if (!isDataClass(raw["data_class"])) fail(`file_kind.data_class "${String(raw["data_class"])}" is not on the data_class ladder (CAP-16, DATA-23).`);
}

/**
 * `DATA-26`. Declares a document template, refused where it is written: a
 * bad name, file kind or slot, a slot outside element text, or a `render`
 * that does not answer one `html` document opening with `<!doctype html>`.
 */
export function defineDocumentTemplate<const S extends DocumentSlots>(declaration: DocumentTemplateDeclaration<S>): DocumentTemplate<S> {
  const raw = (typeof declaration === "object" && declaration !== null ? declaration : {}) as Partial<DocumentTemplateDeclaration<S>>;
  const label = typeof raw.name === "string" && raw.name !== "" ? raw.name : "<unnamed document template>";
  const fail = (msg: string): never => {
    throw new Error(`${label}: ${msg}`);
  };
  if (typeof raw.name !== "string" || !NAME_PATTERN.test(raw.name)) fail(`a document template's name is snake_case (DATA-26).`);
  const name = raw.name as string;
  assertDocumentFileKind(raw.file_kind, fail);
  const kind = raw.file_kind;
  const file_kind: DocumentFileKind = Object.freeze({
    name: kind.name,
    resource_type: kind.resource_type,
    max_bytes: kind.max_bytes,
    scan: SERVER_RENDERED_SCAN,
    data_class: kind.data_class,
  });
  if (typeof raw.slots !== "object" || raw.slots === null) fail("slots names each slot: { kind: 'recorded', field } or { kind: 'external' } (DATA-26).");
  const slots: Record<string, DocumentSlot> = {};
  for (const [slot, value] of Object.entries(raw.slots as Record<string, unknown>)) {
    if (!NAME_PATTERN.test(slot)) fail(`the slot "${slot}" is not snake_case (DATA-26).`);
    const declared = value as Record<string, unknown> | null;
    if (declared?.["kind"] === "external" && Object.keys(declared).length === 1) {
      slots[slot] = Object.freeze({ kind: "external" });
    } else if (declared?.["kind"] === "recorded" && typeof declared["field"] === "string" && declared["field"] !== "" && Object.keys(declared).length === 2) {
      slots[slot] = Object.freeze({ kind: "recorded", field: declared["field"] });
    } else {
      fail(`the slot "${slot}" is { kind: 'recorded', field } or { kind: 'external' } (DATA-26).`);
    }
  }
  Object.freeze(slots);
  const render = raw.render;
  if (typeof render !== "function") fail("render lays the slots out with the html tag (DATA-26).");
  const run = (filled: Record<string, EscapedFragment>): string => {
    let result: unknown;
    try {
      result = (render as DocumentTemplateDeclaration<S>["render"])(Object.freeze(filled) as { readonly [K in keyof S]: EscapedFragment });
    } catch (error) {
      if (error instanceof TypeError) throw new Error(`${label}: ${error.message}`);
      throw error;
    }
    return documentOf(result, label);
  };
  // Every slot as a stand-in, so the static markup is checked where it is declared.
  run(Object.fromEntries(Object.entries(slots).map(([slot, s]) => [slot, s.kind === "external" ? externalFragment("") : recordedFragment("")])));

  return Object.freeze({
    name,
    file_kind,
    slots: slots as unknown as S,
    render(fill: DocumentFill<S>): string {
      if (typeof fill !== "object" || fill === null) throw new InternalError(`${name}: a document is rendered from a fill of every slot (DATA-26).`);
      const given = fill as Record<string, unknown>;
      const extra = Object.keys(given).find((slot) => !(slot in slots));
      if (extra !== undefined) throw new InternalError(`${name}: the fill names "${extra}", which is no slot of the template (DATA-26).`);
      const filled: Record<string, EscapedFragment> = {};
      for (const [slot, declared] of Object.entries(slots)) {
        const value = given[slot];
        if (declared.kind === "external") {
          if (typeof value !== "string") throw new InternalError(`${name}: the external slot "${slot}" is filled with text (DATA-26).`);
          filled[slot] = externalFragment(value);
          continue;
        }
        filled[slot] = recordedFragment(recordedText(name, slot, declared.field, value));
      }
      return run(filled);
    },
  });
}

/** A recorded slot's value: its record's declared field, text or a number; null renders nothing. Never echoed. */
function recordedText(template: string, slot: string, field: string, fill: unknown): string {
  const record = (fill as Partial<RecordedFill> | null)?.record;
  if (typeof record !== "object" || record === null || !Object.hasOwn(record, field)) {
    throw new InternalError(`${template}: the recorded slot "${slot}" is filled from a record holding its field "${field}" (DATA-26).`);
  }
  const value = record[field];
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new InternalError(`${template}: the recorded slot "${slot}" reads text or a number from "${field}" (DATA-26).`);
}

/** One server-generated file row, as `createPgStoredFiles().writeGenerated` writes it `ready`. */
export interface GeneratedFileInput {
  id: string;
  governing: { type: string; id: string };
  object_key: string;
  /** The type the server's own sniff read. */
  declared_content_type: string;
  byte_size: number;
  filename: string;
  data_class: DataClass;
}

/** The files table as generating a document and its remover reach it: `createPgStoredFiles` answers it. */
export interface GeneratedDocumentFiles {
  writeGenerated(tx: UnitHandle, input: GeneratedFileInput): Promise<{ id: string }>;
  erase(tx: UnitHandle, target: { id: string }): Promise<{ erased: number; object_keys: string[] }>;
}

export interface GeneratedDocumentsOptions {
  /** The owning domain: its object-key prefix, its files table and its lineage table. */
  readonly domain: string;
  /** The generated-document type, `<domain>.<resource>`; a file's id is its record id. */
  readonly resource_type: DerivedType["resource_type"];
  /** The type's one class; a source above it is refused, and a template's file kind is at least it. */
  readonly data_class: DataClass;
  readonly files: GeneratedDocumentFiles;
  /** The app's bucket; the object is put through a link the server signs and uses itself, never one a caller sees. */
  readonly store: ObjectStore;
  readonly lineage: LineageStore;
  /** The effect that deletes one object once the remover's unit commits, as the domain's effects port sends it (`DATA-14`). */
  readonly object_deletion: (object_key: string) => ExternalEffect | Promise<ExternalEffect>;
  /** The client the server's own PUT to the store goes through, inside `fetchWithDeadline`. Default `globalThis.fetch`. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The PUT's deadline per attempt, from sending to the last body byte. Default 10 s (`ARCH-21b`). */
  readonly deadline_ms?: number;
  /** Writes `outbound_call_failed` for each failed PUT attempt (`ARCH-21b`). */
  readonly logger: Logger;
  /** A new file's id. Default `fil_<UUID>`. */
  readonly new_id?: () => string;
}

export interface GenerateArgs<S extends DocumentSlots> {
  /** The record the file belongs to, of the template's file kind's resource type. */
  readonly governing_id: string;
  readonly fill: DocumentFill<S>;
  /** Default `<template name>.html`. */
  readonly filename?: string;
}

export interface GeneratedDocuments {
  readonly type: DerivedType;
  /**
   * Inside a write handler declaring `idempotency: "key"`: renders `template`,
   * stores it `ready` on the handler's unit with its lineage, and answers the
   * new file's id. Refused `learning_refused` codes as a learning write is.
   */
  generate<S extends DocumentSlots>(
    ctx: Pick<InvocationContext, "db" | "lineage">,
    template: DocumentTemplate<S>,
    args: GenerateArgs<S>,
  ): Promise<{ file_id: string }>;
}

/**
 * `DATA-26`, `DATA-25`. Registers the domain's generated-document type on
 * `registry` and answers its `generate`. Its remover hard-deletes the named
 * file rows in the caller's unit and stages each object's deletion. A
 * capability whose handler calls `generate` spreads
 * `LEARNING_FAILURE_STATES` into its `failure_states`, beside the
 * `idempotency: "key"` its replay rests on: `generate` answers the lineage
 * refusals as a learning write does (`CAP-21`).
 */
export function defineGeneratedDocuments(registry: Registry, options: GeneratedDocumentsOptions): GeneratedDocuments {
  const { domain, files, store, lineage } = options;
  const given = options.fetch;
  const deadlineMs = options.deadline_ms ?? 10_000;
  const logger = options.logger;
  // The PUT repeats harmlessly, so it is retried once on no answer, 429 or 5xx (`ARCH-21b`).
  const put = (url: string, headers: Record<string, string>, body: Uint8Array<ArrayBuffer>): Promise<Response> =>
    fetchWithDeadline(url, {
      method: "PUT",
      headers,
      body,
      deadlineMs,
      target: "object_store",
      logger,
      ...(given === undefined ? {} : { fetch: (input: string | URL | Request, sent?: RequestInit) => given(String(input), sent ?? {}) }),
    });
  const newId = options.new_id ?? (() => `fil_${globalThis.crypto.randomUUID()}`);
  const type = registry.registerDerivedType({
    domain,
    resource_type: options.resource_type,
    data_class: options.data_class,
    // `DATA-26`: every generated document is written with lineage, so the snapshot holds its erasure owed.
    generated_document: true,
    remover: async (ids, ctx) => {
      const unit: UnitHandle = { handle: ctx.db };
      let removed = 0;
      for (const id of ids) {
        const gone = await files.erase(unit, { id });
        removed += gone.erased;
        // DATA-14: each object goes after this unit commits.
        for (const key of gone.object_keys) await ctx.dispatch(await options.object_deletion(key));
      }
      return removed;
    },
  });

  return Object.freeze({
    type,
    async generate<S extends DocumentSlots>(
      ctx: Pick<InvocationContext, "db" | "lineage">,
      template: DocumentTemplate<S>,
      args: GenerateArgs<S>,
    ): Promise<{ file_id: string }> {
      const kind = template.file_kind;
      if (!atLeast(kind.data_class, type.data_class)) {
        throw new InternalError(`${template.name}: its file kind is below the generated-document type's class "${type.data_class}" (DATA-23, DATA-25).`);
      }
      const filename = args.filename ?? `${template.name}.html`;
      if (typeof filename !== "string" || filename.length === 0 || [...filename].length > 255 || /[\u0000-\u001f\u007f]/.test(filename)) {
        throw new InternalError(`${template.name}: a generated document's filename is 1 to 255 characters with no control character (DATA-23).`);
      }
      if (typeof args.governing_id !== "string" || args.governing_id === "") {
        throw new InternalError(`${template.name}: a generated document names the record it belongs to (DATA-23).`);
      }
      const governing = { resource_type: kind.resource_type, id: args.governing_id };
      const recorded = Object.entries(template.slots)
        .filter(([, slot]) => slot.kind === "recorded")
        .map(([slot]) => (args.fill as Record<string, RecordedFill | undefined>)[slot]?.source);
      const sources = frozenLineage([...ctx.lineage, ...recorded, governing]);
      if (sources === undefined) {
        throw new InternalError(`${template.name}: every recorded slot names its source as { resource_type, id } (DATA-25).`);
      }
      const refusal = lineageRefusal(registry, type, sources);
      if (refusal !== undefined) throw learningRefused(refusal);

      const bytes = new TextEncoder().encode(template.render(args.fill));
      if (bytes.length > kind.max_bytes) throw new InternalError(`${template.name}: the document is over its file kind's max_bytes (DATA-23).`);
      const key = newObjectKey(domain);
      const link = await store.presignPut({ key, content_length: bytes.length, content_type: GENERATED_DOCUMENT_CONTENT_TYPE });
      const stored = await put(link.url, { ...link.headers }, bytes);
      if (!stored.ok) throw new InternalError(`${template.name}: the object store refused the document with ${String(stored.status)} (DATA-23).`);
      // DATA-23: written ready after the server's own sniff of what the store holds.
      const head = await store.head(key);
      const first = await store.readRange(key, { offset: 0, length: SNIFF_BYTES });
      if (head?.size !== bytes.length || first === null || sniffContentType(first) !== GENERATED_DOCUMENT_CONTENT_TYPE) {
        throw new InternalError(`${template.name}: the stored document does not read back as the ${GENERATED_DOCUMENT_CONTENT_TYPE} rendered (DATA-23).`);
      }
      const unit: UnitHandle = { handle: ctx.db };
      const row = await files.writeGenerated(unit, {
        id: newId(),
        governing: { type: kind.resource_type, id: args.governing_id },
        object_key: key,
        declared_content_type: GENERATED_DOCUMENT_CONTENT_TYPE,
        byte_size: bytes.length,
        filename,
        data_class: kind.data_class,
      });
      // After the row: the lineage table's row-level security reads the derived record's own.
      await recordLineage({ registry, store: lineage, derived: type, record_id: row.id, lineage: sources, unit });
      return { file_id: row.id };
    },
  });
}

/**
 * Notification kinds (`NTF-02`), what a handler stages (`NTF-03`), and the
 * renderer a kind's body leaves through (`NTF-04`, `NTF-05`).
 *
 * A kind is declared once per app with `defineNotificationKind` and listed in
 * the `notifies` of every capability that stages it. A handler stages through
 * the app's `NotificationStagingPort`, on its own unit; the port reports each
 * staging through `recordNotificationStaged`, which hands back the facts the
 * row carries about who staged it. The pipeline refuses (`500`) and rolls
 * back a run that staged a kind its descriptor does not list (`capability.md`
 * "The pipeline", step 5), and records the kinds and count on the run's audit
 * row (`AUD-06e`). Nothing here calls a provider: the drain delivers.
 */

import type { z } from "zod";
import { AUDIT_EXTRA_VALUE_MAX, secretShapeIn } from "./audit.js";
import type { QualifiedResourceType } from "./descriptor.js";
import { writes } from "./descriptor.js";
import { InternalError } from "./errors.js";
import { notificationKindProblem } from "./notification-kind.js";
import type { NotificationHtmlBlock, NotificationKind, NotificationLink } from "./notification-kind.js";
import type { UnitHandle } from "./ports.js";
import { stagingWatchOf } from "./unit-watch.js";

export {
  EMAIL_DATA_CLASS_CEILING,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_KIND_NAME_PATTERN,
  defineNotificationKind,
  notificationKindProblem,
} from "./notification-kind.js";
export type {
  NotificationBody,
  NotificationChannel,
  NotificationHtmlBlock,
  NotificationInline,
  NotificationInlines,
  NotificationKind,
  NotificationKindDeclaration,
  NotificationLink,
} from "./notification-kind.js";

/** A subject line's bound, in UTF-16 code units. */
export const NOTIFICATION_SUBJECT_MAX = 200;

/** A plain-text body's bound, in UTF-16 code units. */
export const NOTIFICATION_TEXT_MAX = 4000;

const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

/** `value` cut to at most `max` UTF-16 code units on a code point boundary, so no lone surrogate is left. */
function cutAt(value: string, max: number): string {
  if (value.length <= max) return value;
  const code = value.charCodeAt(max - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * A label as a kind's parameters take it, from a name or label the
 * configuration or a person supplied: control and format characters become
 * spaces, runs of space collapse, and the result is trimmed and cut to `max`
 * on a code point boundary; empty, it is `fallback`. A label passed through
 * here never fails the kind's bound at staging or render.
 */
export function fitNotificationLabel(raw: string | undefined, max: number, fallback: string): string {
  const fitted = cutAt((raw ?? "").replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim(), max).trim();
  return fitted === "" ? fallback : fitted;
}

/** A rendered subject cut to `NOTIFICATION_SUBJECT_MAX` with an ellipsis, so a long label never quarantines a row. */
export function fitNotificationSubject(subject: string): string {
  return subject.length <= NOTIFICATION_SUBJECT_MAX ? subject : `${cutAt(subject, NOTIFICATION_SUBJECT_MAX - 1).trimEnd()}…`;
}

/** The `extra` keys, after the domain, a staging run's audit row carries (`AUD-06e`, `NTF-10`). */
export const NOTIFICATION_KINDS_KEY = "notification_kinds";
export const NOTIFICATION_COUNT_KEY = "notifications_staged";

/** How `NOTIFICATION_KINDS_KEY` joins the distinct kinds a run staged, sorted. */
export const NOTIFICATION_KINDS_SEPARATOR = "/";

/** `NTF-04`. An HTML body's bound, in UTF-8 bytes (100 KB); the plain-text part with its links is held to the same. */
export const NOTIFICATION_HTML_MAX_BYTES = 100_000;

/** `NTF-05`. The most distinct route-built links one message carries, beside its record link. */
export const NOTIFICATION_LINKS_MAX = 50;

/**
 * `NTF-04`, `NTF-05`. One rendered notification: its subject, its text with
 * each route-built link as its bare URL, its record link, and, for a kind
 * with `render_html`, the HTML body ending in the record link.
 */
export interface RenderedNotification {
  readonly subject: string;
  readonly text: string;
  readonly link: string;
  readonly html?: string;
  /** The distinct route-built links, in the order the body first names them. */
  readonly links: readonly string[];
}

/**
 * `NTF-02`, `CAP-08`. The descriptor's side of the declaration, run by
 * `define()`: every listed kind is a kind, named once; a capability that
 * stages declares `external`, and `write` or `destructive` so its unit can
 * hold the row (`DATA-05`); the names fit the audit row's one `extra` value.
 */
export function assertNotifies(
  cap: { readonly notifies?: readonly NotificationKind[]; readonly side_effects: readonly string[] },
  fail: (msg: string) => never,
): void {
  const notifies: unknown = cap.notifies;
  if (notifies === undefined) return;
  if (!Array.isArray(notifies) || notifies.length === 0) {
    fail("notifies lists the notification kinds this stages; omit it where it stages none (NTF-02).");
  }
  const names = new Set<string>();
  for (const kind of notifies as unknown[]) {
    const problem = notificationKindProblem(kind);
    if (problem !== undefined) fail(problem);
    const name = (kind as NotificationKind).name;
    if (names.has(name)) fail(`notifies lists ${name} twice (NTF-02).`);
    names.add(name);
  }
  if (!cap.side_effects.includes("external")) {
    fail('this stages notifications, work set in motion, so side_effects must include "external" (CAP-08, NTF-02).');
  }
  if (!writes(cap)) {
    fail(
      'this stages notifications, a row on its own unit, so side_effects must include "write": ' +
        "a capability that writes nothing runs on a read-only unit (DATA-05, NTF-03).",
    );
  }
  if (joinKinds([...names]).length > AUDIT_EXTRA_VALUE_MAX) {
    fail(
      `the kinds notifies lists, joined, exceed the ${String(AUDIT_EXTRA_VALUE_MAX)} characters ` +
        "of the audit row's one value that names them (AUD-06e, NTF-10).",
    );
  }
}

/** The names a descriptor's `notifies` lists. */
export function notifiedKinds(cap: { readonly notifies?: readonly NotificationKind[] }): readonly string[] {
  return (cap.notifies ?? []).map((kind) => kind.name);
}

/** The value of `NOTIFICATION_KINDS_KEY`: the distinct kinds, sorted, joined. */
export function joinKinds(kinds: readonly string[]): string {
  return [...new Set(kinds)].sort().join(NOTIFICATION_KINDS_SEPARATOR);
}

/** `NTF-03`. When a row staged at `stagedAt` expires. */
export function notificationExpiresAt(kind: Pick<NotificationKind, "ttl_seconds">, stagedAt: Date): Date {
  return new Date(stagedAt.getTime() + kind.ttl_seconds * 1000);
}

/** `NTF-03`, `IDN-07`. What the pipeline, never the handler, says about a staging. */
export interface NotificationOrigin {
  /** The staging capability. */
  readonly capability: string;
  /** The originating subject: `acting_for.sub`. */
  readonly origin_sub: string;
  /** The acting principal: `principal.sub`. */
  readonly principal_sub: string;
  readonly correlation_id: string;
  /** `NTF-08b`: the envelope of the agent invocation that staged it, which the drain checks before sending. */
  readonly envelope_id?: string;
  /**
   * With `envelope_id`: the envelope's cloud agent, which the drain checks it
   * for. A token an app derived from an agent's has its own `principal_sub`.
   */
  readonly agent_sub?: string;
}

/** `NTF-01`, `NTF-03`. What a handler hands the staging port. */
export interface StagedNotification {
  readonly kind: NotificationKind;
  /** A kernel `sub` from a record the domain wrote, never from input (`NTF-01`). */
  readonly recipient_sub: string;
  /** The subject record, which the link points at (`NTF-05`). */
  readonly record: { readonly type: QualifiedResourceType; readonly id: string };
  /** Parsed against the kind's `parameters` by the port before the row is written. */
  readonly parameters: unknown;
  /** Derived from the domain record, so a repeat stages nothing new (`NTF-03`, `DATA-14`). */
  readonly idempotency_key: string;
}

/**
 * `NTF-03`. Writes one notification row on the handler's unit. Each
 * implementation calls `recordNotificationStaged` before its insert and
 * writes the origin that returns; no provider is called.
 */
export interface NotificationStagingPort {
  stage(tx: UnitHandle, notification: StagedNotification): Promise<void>;
}

/**
 * Reports that a notification of `kind` is being staged on `tx`, and returns
 * the origin its row records. Every `NotificationStagingPort` calls it before
 * its insert. The report lands on the unit whose handle `tx` carries: a
 * staging on a pool, a second connection or another capability's unit is not
 * the calling handler's. Throws `InternalError` on a kind the running
 * capability's `notifies` does not list, and the pipeline refuses the run
 * even when the handler catches it (`NTF-02`); throws on a handle no pipeline
 * is watching, since that row would have no origin.
 */
export function recordNotificationStaged(tx: UnitHandle, kind: Pick<NotificationKind, "name">): NotificationOrigin {
  const watch = stagingWatchOf<NotificationOrigin>(tx.handle, "notifications");
  if (watch === undefined) {
    throw new InternalError(
      "A notification is staged only inside a capability's handler, on its own unit (NTF-03).",
    );
  }
  watch.staged.push(kind.name);
  if (!watch.declared.has(kind.name)) {
    throw new InternalError(
      `${watch.origin.capability}: staged the notification kind ${kind.name}, which its notifies does not list (NTF-02).`,
    );
  }
  return watch.origin;
}


/** Why a notification could not be rendered; the drain quarantines the row. */
export type NotificationRenderRefusal =
  | "parameters_invalid"
  | "origin_invalid"
  | "link_invalid"
  | "subject_invalid"
  | "text_invalid"
  | "html_invalid"
  | "html_over_cap"
  | "links_over_cap"
  | "body_carries_link"
  | "body_carries_identifier"
  | "body_carries_secret";

export class NotificationRenderRefused extends Error {
  readonly code: NotificationRenderRefusal;
  constructor(kind: string, code: NotificationRenderRefusal) {
    // The code alone: the body is never in a message, a log line or a row (`NTF-10`).
    super(`notification kind ${kind}: render refused (${code}).`);
    this.name = "NotificationRenderRefused";
    this.code = code;
  }
}

/** Control characters but the line feed, and the bidirectional overrides that reorder what a reader sees. */
const UNSAFE_CHARACTERS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/;
const UNSAFE_CHARACTERS_GLOBAL = new RegExp(UNSAFE_CHARACTERS.source, "g");

/** `DSN-07`. A UUID, in any case. */
const UUID = /(?<![0-9A-Za-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9A-Za-z])/i;
/** `DSN-07`. A ULID: 26 Crockford base32 characters holding a digit, in any case. */
const ULID = /(?<![0-9A-Za-z])(?=[0-9A-HJKMNP-TV-Z]{0,25}[0-9])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/i;

/** `NTF-04`. The body names something a person reads, never a machine identifier. */
export function identifierIn(text: string): "uuid" | "ulid" | undefined {
  if (UUID.test(text)) return "uuid";
  if (ULID.test(text)) return "ulid";
  return undefined;
}

/**
 * `SEC-08`. A string parameter as inert text: one line, no control or
 * bidirectional character, and no `://`, so ingested text names no second
 * link and breaks no header.
 */
export function inertText(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(UNSAFE_CHARACTERS_GLOBAL, "")
    .replaceAll("://", "[:]//");
}

function inert(value: unknown): unknown {
  if (typeof value === "string") return inertText(value);
  if (Array.isArray(value)) return value.map(inert);
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inert(item)]));
  }
  return value;
}

/** The hosts plain `http` is allowed on: loopback alone, the developer's own machine. */
export const HTTP_LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/**
 * Whether `url`'s scheme may carry the traffic as it stands: `https`, or
 * plain `http` on a loopback host for local work. One rule for every config
 * an app takes a URL in: a notification origin, an object-store endpoint,
 * an allowed browser origin.
 */
export function isHttpsOrLoopbackHttp(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && HTTP_LOOPBACK_HOSTS.includes(url.hostname));
}

/** An `https` origin, or `http` on a loopback host for local work, with nothing after it. */
function originOf(origin: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return undefined;
  }
  if (!isHttpsOrLoopbackHttp(url) || url.origin !== origin.replace(/\/$/, "")) return undefined;
  return url;
}

/** `NTF-05`. An id a route-built link carries: a record id's characters, never free text. */
const LINK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const HTML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** `SEC-08`. Every value the HTML body carries, text and attribute alike, escaped. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

/** `NTF-04`. The inline styles the package writes; a renderer supplies none. */
const HTML_STYLE = {
  body: "margin:0;padding:24px;background:#ffffff;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5",
  h1: "margin:0 0 16px;font-size:24px;line-height:1.25",
  h2: "margin:0 0 12px;font-size:20px;line-height:1.3",
  h3: "margin:0 0 8px;font-size:17px;line-height:1.35",
  p: "margin:0 0 16px",
  list: "margin:0 0 16px;padding-left:24px",
  li: "margin:0 0 4px",
  table: "margin:0 0 16px;border-collapse:collapse",
  th: "padding:6px 10px;border:1px solid #d0d0d0;background:#f4f4f4;text-align:left",
  td: "padding:6px 10px;border:1px solid #d0d0d0;text-align:left",
  a: "color:#0b57d0",
  button: "display:inline-block;padding:10px 18px;border-radius:4px;background:#0b57d0;color:#ffffff;font-weight:bold;text-decoration:none",
} as const;

/** Every string a parsed parameter value holds, at any depth: the ids a route-built link may carry. */
function stringsIn(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === "string") into.add(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, into);
  else if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    for (const item of Object.values(value)) stringsIn(item, into);
  }
  return into;
}

const keysOf = (value: object): string => Object.keys(value).sort().join(",");

/** Refuses the content checks `NTF-04` and `DSN-07` hold every part of a body to. */
function checkContent(part: string, refuse: (code: NotificationRenderRefusal) => never): void {
  if (part.includes("://")) refuse("body_carries_link");
  if (identifierIn(part) !== undefined) refuse("body_carries_identifier");
  if (secretShapeIn(part) !== undefined) refuse("body_carries_secret");
}

/**
 * `NTF-04`, `NTF-05`. Renders a notification of `kind` from its row's
 * parameters, record id and the app's configured origin. Throws
 * `NotificationRenderRefused` on parameters the kind refuses, on a link that
 * leaves the origin or carries a query or fragment, and on a body that
 * carries a URL, a machine identifier or a secret shape. Each route-built
 * link is the origin, a route the kind declares and an id the parameters
 * carry; past `NOTIFICATION_LINKS_MAX` of them, or an HTML body past
 * `NOTIFICATION_HTML_MAX_BYTES`, it refuses.
 */
export function renderNotification<P extends z.ZodType>(
  kind: NotificationKind<P>,
  args: { readonly parameters: unknown; readonly record_id: string; readonly origin: string },
): RenderedNotification {
  const refuse = (code: NotificationRenderRefusal): never => {
    throw new NotificationRenderRefused(kind.name, code);
  };
  const parsed = kind.parameters.safeParse(args.parameters);
  if (!parsed.success) refuse("parameters_invalid");
  const base = originOf(args.origin) ?? refuse("origin_invalid");

  /** `NTF-05`. The origin plus `path`, refused off the origin or with a query, fragment or user. */
  const linkAt = (path: unknown): string => {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
      refuse("link_invalid");
    }
    const url = new URL(path as string, base);
    if (url.origin !== base.origin || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
      refuse("link_invalid");
    }
    return url.href;
  };
  const link = linkAt(kind.link_path(encodeURIComponent(args.record_id)));

  const parameters = inert(parsed.data) as z.output<P>;
  const carried = stringsIn(parameters, new Set());
  const built = new Map<string, string>();
  /**
   * `NTF-05`. A route-built link: a declared route and, where its template
   * holds `{id}`, an id-shaped string the parameters carry; a fixed route
   * takes no id. Never free input.
   */
  const linkOf = (ref: NotificationLink): string => {
    const { route, id } = ref;
    const template = typeof route === "string" && kind.routes !== undefined && Object.hasOwn(kind.routes, route) ? kind.routes[route] : undefined;
    if (template === undefined) return refuse("link_invalid");
    const takesId = template.includes("{id}");
    if (takesId ? typeof id !== "string" || !LINK_ID.test(id) || !carried.has(id) : id !== undefined) return refuse("link_invalid");
    const key = `${route}\u0000${id ?? ""}`;
    const known = built.get(key);
    if (known !== undefined) return known;
    if (built.size >= NOTIFICATION_LINKS_MAX) refuse("links_over_cap");
    const href = linkAt(takesId ? template.replace("{id}", encodeURIComponent(id as string)) : template);
    built.set(key, href);
    return href;
  };
  const isLinkRef = (value: unknown): value is NotificationLink =>
    typeof value === "object" && value !== null && !Array.isArray(value) && (keysOf(value) === "id,route" || keysOf(value) === "route");

  const body = kind.render(parameters);
  const subject: unknown = body?.subject;
  const rawText: unknown = body?.text;
  if (
    typeof subject !== "string" ||
    subject.trim() === "" ||
    subject.length > NOTIFICATION_SUBJECT_MAX ||
    subject.includes("\n") ||
    UNSAFE_CHARACTERS.test(subject)
  ) {
    refuse("subject_invalid");
  }
  // The prose is the text but its route-built links; the checks and the bound hold it, never a link.
  let prose = "";
  let proseLength = 0;
  let text = "";
  if (typeof rawText === "string") {
    prose = text = rawText;
    proseLength = rawText.length;
  } else if (Array.isArray(rawText)) {
    for (const part of rawText as unknown[]) {
      if (typeof part === "string") {
        prose += part;
        proseLength += part.length;
        text += part;
      } else if (isLinkRef(part)) {
        prose += " ";
        text += linkOf(part);
      } else refuse("text_invalid");
    }
  } else refuse("text_invalid");
  if (
    prose.trim() === "" ||
    proseLength > NOTIFICATION_TEXT_MAX ||
    new TextEncoder().encode(text).length > NOTIFICATION_HTML_MAX_BYTES ||
    UNSAFE_CHARACTERS.test(prose)
  ) {
    refuse("text_invalid");
  }
  checkContent(subject as string, refuse);
  checkContent(prose, refuse);

  let html: string | undefined;
  if (kind.render_html !== undefined) {
    html = renderHtml(kind.render_html(parameters), link, linkOf, refuse);
  }
  return Object.freeze({
    subject: subject as string,
    text,
    link,
    ...(html === undefined ? {} : { html }),
    links: Object.freeze([...built.values()]),
  });
}

/**
 * `NTF-04`, `SEC-08`. The HTML body from a renderer's blocks: only the
 * allowlist's elements (headings, paragraphs, lists, a simple table, strong,
 * em, links and a button-styled link), the package's inline styles, every
 * value escaped, every href route-built, and the record link last. Its text
 * passes the checks the plain text does.
 */
function renderHtml(
  blocks: unknown,
  link: string,
  linkOf: (ref: NotificationLink) => string,
  refuse: (code: NotificationRenderRefusal) => never,
): string {
  const seen: string[] = [];
  const text = (value: unknown): string => {
    if (typeof value !== "string" || UNSAFE_CHARACTERS.test(value)) return refuse("html_invalid");
    seen.push(value);
    return escapeHtml(value);
  };
  const anchor = (value: Record<string, unknown>, style: string): string => {
    const ref = value["id"] === undefined ? { route: value["route"] as string } : { route: value["route"] as string, id: value["id"] as string };
    return `<a href="${escapeHtml(linkOf(ref))}" style="${style}">${text(value["label"])}</a>`;
  };
  const isAnchorKeys = (keys: string): boolean => keys === "id,label,route" || keys === "label,route";
  const inline = (value: unknown): string => {
    if (typeof value === "string") return text(value);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const o = value as Record<string, unknown>;
      const keys = keysOf(o);
      if (keys === "strong") return `<strong>${text(o["strong"])}</strong>`;
      if (keys === "em") return `<em>${text(o["em"])}</em>`;
      if (isAnchorKeys(keys)) return anchor(o, HTML_STYLE.a);
    }
    return refuse("html_invalid");
  };
  // One element's runs join with nothing between them; a newline ends the element, so text in two cells is never one URL.
  const inlines = (value: unknown): string => {
    const html = Array.isArray(value) ? value.map(inline).join("") : inline(value);
    seen.push("\n");
    return html;
  };
  const cells = (value: unknown, tag: "th" | "td"): string => {
    if (!Array.isArray(value) || value.length === 0) return refuse("html_invalid");
    return `<tr>${value.map((cell) => `<${tag} style="${HTML_STYLE[tag]}">${inlines(cell)}</${tag}>`).join("")}</tr>`;
  };
  const block = (value: unknown): string => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("html_invalid");
    const o = value as Record<string, unknown>;
    switch (keysOf(o)) {
      case "heading":
      case "heading,level": {
        const level = o["level"] ?? 2;
        if (level !== 1 && level !== 2 && level !== 3) return refuse("html_invalid");
        return `<h${String(level)} style="${HTML_STYLE[`h${level}`]}">${inlines(o["heading"])}</h${String(level)}>`;
      }
      case "paragraph":
        return `<p style="${HTML_STYLE.p}">${inlines(o["paragraph"])}</p>`;
      case "list":
      case "list,ordered": {
        const items = o["list"];
        const ordered = o["ordered"] ?? false;
        if (!Array.isArray(items) || items.length === 0 || typeof ordered !== "boolean") return refuse("html_invalid");
        const tag = ordered ? "ol" : "ul";
        return `<${tag} style="${HTML_STYLE.list}">${items.map((item) => `<li style="${HTML_STYLE.li}">${inlines(item)}</li>`).join("")}</${tag}>`;
      }
      case "table": {
        const table = o["table"];
        if (typeof table !== "object" || table === null || Array.isArray(table)) return refuse("html_invalid");
        const t = table as Record<string, unknown>;
        const keys = keysOf(t);
        if ((keys !== "rows" && keys !== "head,rows") || !Array.isArray(t["rows"])) return refuse("html_invalid");
        const head = t["head"] === undefined ? "" : `<thead>${cells(t["head"], "th")}</thead>`;
        return `<table style="${HTML_STYLE.table}">${head}<tbody>${(t["rows"] as unknown[]).map((row) => cells(row, "td")).join("")}</tbody></table>`;
      }
      case "button": {
        const button = o["button"];
        if (typeof button !== "object" || button === null || !isAnchorKeys(keysOf(button))) return refuse("html_invalid");
        const html = `<p style="${HTML_STYLE.p}">${anchor(button as Record<string, unknown>, HTML_STYLE.button)}</p>`;
        seen.push("\n");
        return html;
      }
      default:
        return refuse("html_invalid");
    }
  };
  if (!Array.isArray(blocks) || blocks.length === 0) refuse("html_invalid");
  const content = (blocks as readonly NotificationHtmlBlock[]).map(block).join("");
  // Joined, so a URL split across two runs of one element is still one a reader sees.
  checkContent(seen.join(""), refuse);
  const record = `<p style="${HTML_STYLE.p}"><a href="${escapeHtml(link)}" style="${HTML_STYLE.a}">${escapeHtml(link)}</a></p>`;
  const html = `<!DOCTYPE html><html><body style="${HTML_STYLE.body}">${content}${record}</body></html>`;
  if (new TextEncoder().encode(html).length > NOTIFICATION_HTML_MAX_BYTES) refuse("html_over_cap");
  return html;
}

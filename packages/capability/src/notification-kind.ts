/**
 * The notification kind (`NTF-02`): its declaration and the check
 * `defineNotificationKind` and `define()` share. It imports nothing of the
 * descriptor, so the descriptor can name it; staging and rendering are
 * `notification.ts`.
 */

import { z } from "zod";
import { DATA_CLASS_ORDER, atLeast, isDataClass } from "./data-class.js";
import type { DataClass } from "./data-class.js";

/** `NTF-02`. Email alone; the field leaves room for another channel. */
export const NOTIFICATION_CHANNELS = ["email"] as const;

export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** `NTF-04`, `CAP-16`. The highest class an email kind's parameters may carry. */
export const EMAIL_DATA_CLASS_CEILING: DataClass = "internal";

/** `NTF-02`. `<domain>.<event>`, lower snake case. */
export const NOTIFICATION_KIND_NAME_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** `NTF-02`. A route name in a kind's `routes`. */
const NOTIFICATION_ROUTE_NAME_PATTERN =/^[a-z][a-z0-9_]*$/;

/** `NTF-05`. A route template: an absolute path of plain segments holding `{id}` once. */
const ROUTE_TEMPLATE = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*\{id\}[A-Za-z0-9._~-]*(?:\/[A-Za-z0-9._~-]+)*\/?$/;

/** `NTF-05`. A fixed route: an absolute path of plain segments and no `{id}`, as `/to-dos`. */
const FIXED_ROUTE = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/;

/**
 * `NTF-05`. A link the drain builds: the configured origin, the route the
 * kind declares under `route`, and `id`, a string the parameters carry. The
 * renderer never writes a URL.
 */
export interface NotificationLink {
  readonly route: string;
  /** The record id, for a route whose template holds `{id}`; absent for a fixed route. */
  readonly id?: string;
}

/** `NTF-04`. Inline content of an HTML block: text, emphasis, or a drain-built link with its label. */
export type NotificationInline =
  | string
  | { readonly strong: string }
  | { readonly em: string }
  | (NotificationLink & { readonly label: string });

/** One inline, or a run of them. */
export type NotificationInlines = NotificationInline | readonly NotificationInline[];

/**
 * `NTF-04`. One block of an HTML body. The package writes the elements and
 * their inline styles and escapes every value; a renderer names no element,
 * attribute or style.
 */
export type NotificationHtmlBlock =
  | { readonly heading: NotificationInlines; readonly level?: 1 | 2 | 3 }
  | { readonly paragraph: NotificationInlines }
  | { readonly list: readonly NotificationInlines[]; readonly ordered?: boolean }
  | {
      readonly table: {
        readonly head?: readonly NotificationInlines[];
        readonly rows: readonly (readonly NotificationInlines[])[];
      };
    }
  | { readonly button: NotificationLink & { readonly label: string } };

/**
 * What a kind's renderer returns: the body, without its record link. `text`
 * is a string, or parts in which a `NotificationLink` stands as its bare URL.
 */
export interface NotificationBody {
  readonly subject: string;
  readonly text: string | readonly (string | NotificationLink)[];
}

/** `NTF-02`. One declared sort of notification an app stages. */
export interface NotificationKind<P extends z.ZodType = z.ZodType> {
  /** `<domain>.<event>`. */
  readonly name: string;
  readonly channel: NotificationChannel;
  /** The highest class among its parameters; an email kind is at most `internal`. */
  readonly data_class: DataClass;
  /** `false`, or the reason it is sent whatever the recipient's preference says (`NTF-06`). */
  readonly required: false | { readonly reason: string };
  /** From staging; past it the row is expired and never sent (`NTF-08`). */
  readonly ttl_seconds: number;
  /** The typed parameters a row carries. Labels, never machine identifiers (`DSN-07`). */
  readonly parameters: P;
  /**
   * The path of the app's own page for the subject record, from its id
   * alone, URL-encoded before it is passed (`NTF-05`). The link is the
   * configured origin plus this path: no query, no fragment, no token.
   */
  readonly link_path: (record_id: string) => string;
  /**
   * `NTF-05`. Further links' route templates by name, each an absolute path
   * holding `{id}` once, as `/candidates/{id}`, or a fixed path with none, as
   * `/to-dos`. A `NotificationLink` names one and, where the template holds
   * `{id}`, an id its parameters carry; absent, the body has no link but the
   * record's.
   */
  readonly routes?: Readonly<Record<string, string>>;
  /**
   * The subject line and plain-text body from the parsed parameters. Every
   * string parameter arrives inert (`SEC-08`): one line, no control
   * character, no URL scheme separator.
   */
  readonly render: (parameters: z.output<P>) => NotificationBody;
  /**
   * `NTF-04`. An HTML body beside the text, as blocks the package writes
   * through its element allowlist; absent, the message is plain text alone.
   */
  readonly render_html?: (parameters: z.output<P>) => readonly NotificationHtmlBlock[];
}

/** The fields a kind declares; `defineNotificationKind` checks and freezes them. */
export type NotificationKindDeclaration<P extends z.ZodType> = NotificationKind<P>;

/** `NTF-02`. Why `kind` is no notification kind, or nothing when it is one. */
export function notificationKindProblem(kind: unknown): string | undefined {
  if (typeof kind !== "object" || kind === null) return "a notification kind is an object (NTF-02).";
  const k = kind as Record<string, unknown>;
  const label = typeof k["name"] === "string" ? `notification kind "${k["name"]}"` : "a notification kind";
  if (typeof k["name"] !== "string" || !NOTIFICATION_KIND_NAME_PATTERN.test(k["name"])) {
    return `${label}: name is <domain>.<event> in lower snake case (NTF-02). Got ${JSON.stringify(k["name"])}.`;
  }
  if (!(NOTIFICATION_CHANNELS as readonly unknown[]).includes(k["channel"])) {
    return `${label}: channel is one of ${JSON.stringify(NOTIFICATION_CHANNELS)} (NTF-02).`;
  }
  if (!isDataClass(k["data_class"])) {
    return `${label}: data_class "${String(k["data_class"])}" is not on the ladder ${JSON.stringify(DATA_CLASS_ORDER)} (CAP-16).`;
  }
  if (k["channel"] === "email" && atLeast(k["data_class"], "confidential")) {
    return (
      `${label}: an email kind carries at most "${EMAIL_DATA_CLASS_CEILING}" data, and this one declares ` +
      `"${k["data_class"]}". Keep what is confidential behind the link (NTF-04, CAP-16).`
    );
  }
  const required = k["required"];
  if (required !== false) {
    const reason = typeof required === "object" && required !== null ? (required as { reason?: unknown }).reason : undefined;
    if (typeof reason !== "string" || reason.trim() === "") {
      return `${label}: required is false, or { reason } with the reason in the field (NTF-02, NTF-06).`;
    }
  }
  const ttl = k["ttl_seconds"];
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
    return `${label}: ttl_seconds is a positive whole number of seconds (NTF-02).`;
  }
  if (!(k["parameters"] instanceof z.ZodType)) {
    return `${label}: parameters is a Zod schema (NTF-02).`;
  }
  if (typeof k["link_path"] !== "function") {
    return `${label}: link_path builds the record page's path from the record id (NTF-05).`;
  }
  if (typeof k["render"] !== "function") {
    return `${label}: render builds the subject line and plain-text body (NTF-02).`;
  }
  if (k["render_html"] !== undefined && typeof k["render_html"] !== "function") {
    return `${label}: render_html, where declared, builds the HTML body's blocks (NTF-04).`;
  }
  const routes = k["routes"];
  if (routes !== undefined) {
    if (typeof routes !== "object" || routes === null || Array.isArray(routes)) {
      return `${label}: routes maps each route name to its path template (NTF-05).`;
    }
    for (const [name, template] of Object.entries(routes)) {
      if (!NOTIFICATION_ROUTE_NAME_PATTERN.test(name)) {
        return `${label}: route name ${JSON.stringify(name)} is lower snake case (NTF-05).`;
      }
      if (
        typeof template !== "string" ||
        !(ROUTE_TEMPLATE.test(template) || FIXED_ROUTE.test(template)) ||
        // A dot segment would resolve to another page than the one declared.
        template.split("/").some((segment) => segment === "." || segment === "..")
      ) {
        return (
          `${label}: route ${name} is an absolute path of plain segments holding {id} at most once, ` +
          `with no query, fragment, host or dot segment, as "/records/{id}" or "/records" (NTF-05).`
        );
      }
    }
  }
  return undefined;
}

/** `NTF-02`. Checks a kind, refusing an email kind above `internal`, and freezes it. */
export function defineNotificationKind<P extends z.ZodType>(
  kind: NotificationKindDeclaration<P>,
): NotificationKind<P> {
  const problem = notificationKindProblem(kind);
  if (problem !== undefined) throw new Error(problem);
  return Object.freeze({
    ...kind,
    required: kind.required === false ? false : Object.freeze({ reason: kind.required.reason }),
    ...(kind.routes === undefined ? {} : { routes: Object.freeze({ ...kind.routes }) }),
  });
}

/**
 * The contact message kind (`CNT-02`, `CNT-10`): its declaration and the check
 * `defineContactKind` and `define()` share. It imports nothing of the
 * descriptor, so the descriptor can name it; staging, rendering and dispatch
 * are `contacts.ts`.
 */

import { z } from "zod";
import { DATA_CLASS_ORDER, atLeast, isDataClass } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import { CONTACT_CHANNELS, isContactChannel } from "./contact-channel.js";
import type { ContactChannel } from "./contact-channel.js";

/** `CNT-02`. `<domain>.<event>`, lower snake case. */
export const CONTACT_KIND_NAME_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** `CNT-02`, `CNT-04`. A purpose is an open snake_case string, the unit consent is recorded for. */
export const CONTACT_PURPOSE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** A locale tag: a language, and optionally a region (`pl`, `en-GB`). */
export const CONTACT_LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

/** `HH:MM`, 24-hour. */
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** `CNT-10`. The core's label where a kind declares none for a locale. */
export function defaultDisclosureLabel(organisation: string): string {
  return `Sent by an automated assistant for ${organisation}`;
}

/** A disclosure label's bound, in UTF-16 code units. */
export const DISCLOSURE_LABEL_MAX = 200;

/** What a renderer returns: the text, and a vendor template's parameters where the kind names one. */
export interface ContactRenderResult {
  readonly text: string;
  readonly template_params?: Readonly<Record<string, string>>;
}

/** `CNT-09`. Local times in the contact's time zone; a window may cross midnight. */
export interface QuietHours {
  readonly start: string;
  readonly end: string;
}

/** `CNT-02`. One declared sort of contact message an app stages. */
export interface ContactKind<P extends z.ZodType = z.ZodType> {
  /** `<domain>.<event>`. */
  readonly name: string;
  readonly channels: readonly ContactChannel[];
  /** The purpose consent is checked for, snake_case (`CNT-04`). */
  readonly purpose: string;
  /** Per channel the kind sends on, the highest class its parameters may carry there; never `restricted`. */
  readonly data_class_ceiling: Readonly<Partial<Record<ContactChannel, DataClass>>>;
  /**
   * The class of each parameter field a staging may carry (`CAP-16`); a field
   * not named is `internal`. A staging is refused when a field it fills sits
   * above the channel's ceiling (`<app>.above_class`).
   */
  readonly parameter_classes?: Readonly<Record<string, DataClass>>;
  /** From staging; past it the message is `expired` and never sent (`CNT-06`). */
  readonly ttl_seconds: number;
  readonly quiet_hours?: QuietHours;
  /** The vendor's template for a `whatsapp` send outside the vendor's 24-hour window (`CNT-02`). */
  readonly whatsapp_template_id?: string;
  /** The typed parameters a row carries. */
  readonly parameters: P;
  /** The locale a missing one renders in; it has a renderer. */
  readonly fallback_locale: string;
  /** A renderer per locale. Every string parameter arrives inert (`SEC-08`). */
  readonly renderers: Readonly<Record<string, (parameters: z.output<P>) => ContactRenderResult>>;
  /** `CNT-10`. The label per locale; one missing uses `defaultDisclosureLabel`. */
  readonly disclosure_labels?: Readonly<Record<string, string>>;
}

export type ContactKindDeclaration<P extends z.ZodType> = ContactKind<P>;

/** `CNT-02`. Why `kind` is no contact message kind, or nothing when it is one. */
export function contactKindProblem(kind: unknown): string | undefined {
  if (typeof kind !== "object" || kind === null) return "a contact message kind is an object (CNT-02).";
  const k = kind as Record<string, unknown>;
  const label = typeof k["name"] === "string" ? `contact message kind "${k["name"]}"` : "a contact message kind";
  if (typeof k["name"] !== "string" || !CONTACT_KIND_NAME_PATTERN.test(k["name"])) {
    return `${label}: name is <domain>.<event> in lower snake case (CNT-02). Got ${JSON.stringify(k["name"])}.`;
  }
  const channels = k["channels"];
  if (!Array.isArray(channels) || channels.length === 0 || !channels.every(isContactChannel) || new Set(channels).size !== channels.length) {
    return `${label}: channels lists one or more of ${JSON.stringify(CONTACT_CHANNELS)}, each once (CNT-02).`;
  }
  if (typeof k["purpose"] !== "string" || !CONTACT_PURPOSE_PATTERN.test(k["purpose"])) {
    return `${label}: purpose is a snake_case string (CNT-02, CNT-04).`;
  }
  const ceiling = k["data_class_ceiling"];
  if (typeof ceiling !== "object" || ceiling === null) return `${label}: data_class_ceiling names a class per channel (CNT-02).`;
  for (const channel of channels as ContactChannel[]) {
    const cls = (ceiling as Record<string, unknown>)[channel];
    if (!isDataClass(cls)) {
      return `${label}: data_class_ceiling.${channel} is a class on the ladder ${JSON.stringify(DATA_CLASS_ORDER)} (CNT-02, CAP-16).`;
    }
    if (atLeast(cls, "restricted")) return `${label}: data_class_ceiling.${channel} is restricted, which no channel carries (CNT-02).`;
  }
  for (const key of Object.keys(ceiling)) {
    if (!(channels as string[]).includes(key)) return `${label}: data_class_ceiling names ${key}, a channel the kind does not send on (CNT-02).`;
  }
  const classes = k["parameter_classes"];
  if (classes !== undefined) {
    if (typeof classes !== "object" || classes === null) return `${label}: parameter_classes maps a field to its class (CAP-16).`;
    for (const [field, cls] of Object.entries(classes)) {
      if (!isDataClass(cls)) return `${label}: parameter_classes.${field} is not a class on the ladder (CAP-16).`;
    }
  }
  const ttl = k["ttl_seconds"];
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
    return `${label}: ttl_seconds is a positive whole number of seconds (CNT-02).`;
  }
  const quiet = k["quiet_hours"];
  if (quiet !== undefined) {
    const q = quiet as Record<string, unknown>;
    if (typeof q["start"] !== "string" || typeof q["end"] !== "string" || !CLOCK_TIME.test(q["start"]) || !CLOCK_TIME.test(q["end"]) || q["start"] === q["end"]) {
      return `${label}: quiet_hours is { start, end }, two different HH:MM times (CNT-09).`;
    }
  }
  const template = k["whatsapp_template_id"];
  if (template !== undefined) {
    if (typeof template !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(template)) return `${label}: whatsapp_template_id is the vendor's template name (CNT-02).`;
    if (!(channels as string[]).includes("whatsapp")) return `${label}: whatsapp_template_id is for a kind that sends on whatsapp (CNT-02).`;
  }
  if (!(k["parameters"] instanceof z.ZodType)) return `${label}: parameters is a Zod schema (CNT-02).`;
  const renderers = k["renderers"];
  if (typeof renderers !== "object" || renderers === null || Object.keys(renderers).length === 0) {
    return `${label}: renderers maps each locale to its renderer (CNT-02).`;
  }
  for (const [locale, render] of Object.entries(renderers)) {
    if (!CONTACT_LOCALE_PATTERN.test(locale)) return `${label}: "${locale}" is not a locale tag such as pl or en-GB (CNT-02).`;
    if (typeof render !== "function") return `${label}: renderers.${locale} is a function (CNT-02).`;
  }
  if (typeof k["fallback_locale"] !== "string" || !Object.hasOwn(renderers, k["fallback_locale"])) {
    return `${label}: fallback_locale is one of the locales it renders (CNT-02).`;
  }
  const labels = k["disclosure_labels"];
  if (labels !== undefined) {
    if (typeof labels !== "object" || labels === null) return `${label}: disclosure_labels maps a locale to its label (CNT-10).`;
    for (const [locale, text] of Object.entries(labels)) {
      if (!Object.hasOwn(renderers, locale)) return `${label}: disclosure_labels names ${locale}, a locale it does not render (CNT-10).`;
      if (typeof text !== "string" || text.trim() === "" || text.length > DISCLOSURE_LABEL_MAX || /[\r\n]/.test(text)) {
        return `${label}: disclosure_labels.${locale} is one line of at most ${String(DISCLOSURE_LABEL_MAX)} characters (CNT-10).`;
      }
    }
  }
  return undefined;
}

/** `CNT-02`. Checks a kind, refusing a `restricted` ceiling, and freezes it. */
export function defineContactKind<P extends z.ZodType>(kind: ContactKindDeclaration<P>): ContactKind<P> {
  const problem = contactKindProblem(kind);
  if (problem !== undefined) throw new Error(problem);
  return Object.freeze({
    ...kind,
    channels: Object.freeze([...kind.channels]),
    data_class_ceiling: Object.freeze({ ...kind.data_class_ceiling }),
    ...(kind.parameter_classes === undefined ? {} : { parameter_classes: Object.freeze({ ...kind.parameter_classes }) }),
    ...(kind.quiet_hours === undefined ? {} : { quiet_hours: Object.freeze({ ...kind.quiet_hours }) }),
    renderers: Object.freeze({ ...kind.renderers }),
    ...(kind.disclosure_labels === undefined ? {} : { disclosure_labels: Object.freeze({ ...kind.disclosure_labels }) }),
  });
}

/** The locales a kind renders. */
export function contactKindLocales(kind: Pick<ContactKind, "renderers">): readonly string[] {
  return Object.keys(kind.renderers).sort();
}

/** `CNT-10`. The locales a kind renders and declares no label for: what conformance refuses on a kind a cloud agent reaches. */
export function localesWithoutLabel(kind: Pick<ContactKind, "renderers" | "disclosure_labels">): readonly string[] {
  return contactKindLocales(kind).filter((locale) => kind.disclosure_labels?.[locale] === undefined);
}

/**
 * `CNT-02a`, `CAP-08`. Run by `define()`: every listed kind is a kind, named
 * once; a capability that stages declares `external`, and `write` so its unit
 * can hold the row (`DATA-05`).
 */
export function assertContactKinds(
  cap: { readonly contact_kinds?: readonly ContactKind[]; readonly side_effects: readonly string[] },
  fail: (msg: string) => never,
): void {
  const listed: unknown = cap.contact_kinds;
  if (listed === undefined) return;
  if (!Array.isArray(listed) || listed.length === 0) {
    fail("contact_kinds lists the contact message kinds this stages; omit it where it stages none (CNT-02).");
  }
  const names = new Set<string>();
  for (const kind of listed as unknown[]) {
    const problem = contactKindProblem(kind);
    if (problem !== undefined) fail(problem);
    const name = (kind as ContactKind).name;
    if (names.has(name)) fail(`contact_kinds lists ${name} twice (CNT-02).`);
    names.add(name);
  }
  if (!cap.side_effects.includes("external")) {
    fail('this stages contact messages, work set in motion, so side_effects must include "external" (CAP-08, CNT-02).');
  }
  // `writes()` of the descriptor, which names this module, so it is not imported here.
  if (!cap.side_effects.includes("write") && !cap.side_effects.includes("destructive")) {
    fail(
      'this stages contact messages, a row on its own unit, so side_effects must include "write": ' +
        "a capability that writes nothing runs on a read-only unit (DATA-05, CNT-06).",
    );
  }
}

/** The names a descriptor's `contact_kinds` lists. */
export function contactKindNames(cap: { readonly contact_kinds?: readonly ContactKind[] }): readonly string[] {
  return (cap.contact_kinds ?? []).map((kind) => kind.name);
}


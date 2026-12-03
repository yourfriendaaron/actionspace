/**
 * TEMPLATE — the closed log-event catalog test (`contracts/observability.md`
 * `OBS-02`). Copy to `apps/<app>/test/log-events.test.ts`, beside
 * `src/log-events.ts`.
 *
 * Fails when a `.internal(` call under `src/` names an uncatalogued event or
 * uses a non-literal name (unreadable here and unmatchable by an alert; a file
 * that genuinely forwards a caught name goes in `FORWARDS_EVENT_NAMES` with its
 * reason), the app catalog reuses a platform name or an off-ladder level, or
 * an error-level app event (and `connector_call_failed`, once `src/` logs it)
 * is named in no test under `test/` that uses `captureLogger` (`OBS-10`), or a
 * catalogued field matches the logger's `SENSITIVE_KEY` (`OBS-09`): the logger
 * drops that field from every line, so name a count `*_units`, never
 * `*_token*`. That the test drives the failure and asserts no canary reached
 * the line is review.
 *
 * Also fails when a call's object literal names a field its event's catalog
 * entry lists in neither `fields` nor `numbers` and `COMMON_LOG_FIELDS` does
 * not hold (`OBS-09b`): the logger drops an unlisted string in production,
 * so a field the code sends is lost without a failing test. A value written
 * as a number or boolean literal is kept unlisted and is not read here; every
 * other value is held to the entry, so list a computed count in `numbers`.
 * The object literals inside a spread (`...(retried ? { attempt } : {})`)
 * are read like the call's own; a spread of a name, or a fields object built
 * elsewhere, is not read.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMMON_LOG_FIELDS, LOG_LEVELS, mergeLogEvents } from "@yourfriendaaron/capability";
import { checkMustLogTests } from "@yourfriendaaron/conformance";
import { SENSITIVE_KEY } from "@yourfriendaaron/runtime-pg";
import { APP_EVENTS } from "../src/log-events.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TESTS = fileURLToPath(new URL("./", import.meta.url));

/** `src/`-relative files allowed a non-literal event name, each with its reason. */
const FORWARDS_EVENT_NAMES = new Set<string>([]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = sourceFiles(SRC).map((path) => ({
  file: relative(SRC, path),
  source: readFileSync(path, "utf8"),
}));

/**
 * The opening of each `.internal(` argument that makes the event name
 * non-literal: a first character that is not a quote, a template with an
 * interpolation (an escaped backtick in it included), a quoted or template
 * literal concatenated with anything else, or an identifier or array literal
 * assembled with `.concat(`/`.join(`.
 */
function nonLiteralEventNames(source: string): string[] {
  const pattern =
    /\.internal\(\s*([^\s"'`]|`(?:\\`|[^`])*\$\{|["'][^"']*["']\s*\+|`(?:\\`|[^`])*`\s*\+|(?:[A-Za-z_$]|\[)[^)\n]*\.(?:concat|join)\()/g;
  return [...source.matchAll(pattern)].map((match) => match[1] ?? "");
}

/**
 * The index just past the string, template literal or comment that opens at
 * `at`, or `at` itself when none opens there. A template literal's `${...}`
 * is skipped whole.
 */
function skipQuoted(source: string, at: number): number {
  const open = source[at];
  if (open === "/" && source[at + 1] === "/") {
    const end = source.indexOf("\n", at);
    return end === -1 ? source.length : end;
  }
  if (open === "/" && source[at + 1] === "*") {
    const end = source.indexOf("*/", at + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (open !== '"' && open !== "'" && open !== "`") return at;
  let index = at + 1;
  while (index < source.length && source[index] !== open) {
    if (source[index] === "\\") index += 2;
    else if (open === "`" && source[index] === "$" && source[index + 1] === "{") index = closeOf(source, index + 1);
    else index += 1;
  }
  return index + 1;
}

/** The index just past the bracket that closes the one at `at`. */
function closeOf(source: string, at: number): number {
  let depth = 0;
  let index = at;
  while (index < source.length) {
    const skipped = skipQuoted(source, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    const char = source[index] ?? "";
    if ("([{".includes(char)) depth += 1;
    if (")]}".includes(char)) depth -= 1;
    index += 1;
    if (depth === 0) return index;
  }
  return index;
}

/**
 * `text` split at its top-level occurrences of `separator`, outside brackets,
 * strings and comments.
 */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const skipped = skipQuoted(text, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    const char = text[index] ?? "";
    if ("([{".includes(char)) {
      index = closeOf(text, index);
      continue;
    }
    if (char === separator) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

/** A value the logger keeps whether or not the entry lists it: a number or boolean literal. */
const NUMBER_OR_BOOLEAN = /^(?:-?\s*(?:\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?|0x[\da-f]+)|true|false)$/i;

/** One property of an object literal: its key and whether its value needs the entry to list it. */
const PROPERTY = /^(?:([A-Za-z_$][\w$]*)|"([^"]*)"|'([^']*)')\s*(?::([\s\S]*))?$/;

/**
 * The field names the object literals in `text` send that an entry must list:
 * the literals at its top level, so each branch of a conditional counts, and
 * those inside a spread's expression. A spread of a name, a method or a
 * computed key is not read.
 */
function literalFields(text: string): string[] {
  const fields: string[] = [];
  let index = 0;
  while (index < text.length) {
    const skipped = skipQuoted(text, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    if (text[index] !== "{") {
      index += 1;
      continue;
    }
    const end = closeOf(text, index);
    for (const part of splitTopLevel(text.slice(index + 1, end - 1), ",")) {
      const bare = part.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "").trim();
      if (bare.startsWith("...")) {
        fields.push(...literalFields(bare.slice(3)));
        continue;
      }
      const property = PROPERTY.exec(bare);
      if (property === null) continue;
      const key = property[1] ?? property[2] ?? property[3] ?? "";
      const value = property[4]?.trim();
      if (value === undefined || !NUMBER_OR_BOOLEAN.test(value)) fields.push(key);
    }
    index = end;
  }
  return fields;
}

/** Each `.internal("<event>", <fields>)` call in `source`: its event, line and the field names its object literals send. */
function loggedFields(source: string): { event: string; line: number; fields: string[] }[] {
  const calls: { event: string; line: number; fields: string[] }[] = [];
  for (const match of source.matchAll(/\.internal\(\s*(["'`])([A-Za-z0-9_.]+)\1\s*,/g)) {
    const start = (match.index ?? 0) + match[0].length;
    // The argument runs to the call's closing parenthesis or a top-level comma.
    const call = source.slice(start, closeOf(source, source.indexOf("(", match.index ?? 0)) - 1);
    const argument = splitTopLevel(call, ",")[0] ?? "";
    calls.push({ event: match[2] ?? "", line: source.slice(0, match.index ?? 0).split("\n").length, fields: literalFields(argument) });
  }
  return calls;
}

describe("the log-event catalog (OBS-02)", () => {
  const catalog = mergeLogEvents(APP_EVENTS);

  it("names every event a call site emits", () => {
    const missing: string[] = [];
    for (const { file, source } of files) {
      for (const match of source.matchAll(/\.internal\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)) {
        const name = match[1] ?? "";
        if (!Object.hasOwn(catalog, name)) missing.push(`${file}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("finds no event named by anything but a literal", () => {
    const dynamic: string[] = [];
    for (const { file, source } of files) {
      if (FORWARDS_EVENT_NAMES.has(file)) continue;
      for (const opener of nonLiteralEventNames(source)) dynamic.push(`${file}: .internal(${opener}…`);
    }
    expect(dynamic).toEqual([]);
  });

  it("sends only the fields each event's catalog entry lists (OBS-09b)", () => {
    const common = new Set<string>(COMMON_LOG_FIELDS);
    const unlisted: string[] = [];
    for (const { file, source } of files) {
      for (const call of loggedFields(source)) {
        // An uncatalogued event is the first case's finding.
        if (!Object.hasOwn(catalog, call.event)) continue;
        const listed = new Set([...(catalog[call.event]?.fields ?? []), ...(catalog[call.event]?.numbers ?? [])]);
        for (const field of call.fields) {
          if (!common.has(field) && !listed.has(field)) unlisted.push(`${file}:${String(call.line)}: ${call.event}.${field}`);
        }
      }
    }
    expect(unlisted).toEqual([]);
  });

  it("keeps the app's events off the platform's names and on the level ladder", () => {
    for (const [name, spec] of Object.entries(APP_EVENTS)) {
      expect(LOG_LEVELS, name).toContain(spec.level);
    }
  });

  it("catalogs no field the logger drops as sensitive (OBS-09)", () => {
    const sensitive = Object.entries(catalog).flatMap(([name, spec]) =>
      [...(spec.fields ?? []), ...(spec.numbers ?? [])].filter((field) => SENSITIVE_KEY.test(field)).map((field) => `${name}: ${field}`),
    );
    expect(sensitive).toEqual([]);
  });

  it("names every must-log event in a captureLogger test (OBS-10, OBS-05b)", () => {
    const verdict = checkMustLogTests({
      events: APP_EVENTS,
      // An authentication-failure event this app logs itself is held to a test too.
      sources: new Map(files.map(({ file, source }) => [file, source])),
      tests: new Map(sourceFiles(TESTS).map((path) => [relative(TESTS, path), readFileSync(path, "utf8")])),
      also: files.some(({ source }) => /["'`]connector_call_failed["'`]/.test(source)) ? ["connector_call_failed"] : [],
    });
    expect(verdict.ok, verdict.report).toBe(true);
  });
});

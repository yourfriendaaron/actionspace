/**
 * The platform's half of the closed catalog (`OBS-02`): every event name a
 * platform package passes to `Logger.internal` is in `PLATFORM_EVENTS`, read
 * from the source so a new call site cannot land uncatalogued. It also holds
 * `OBS-10` over the platform catalog: a captureLogger test in the platform
 * packages names every error-level event, and holds every package's call
 * sites of a platform event to that event's entry with the template's own
 * field scan (`OBS-09b`), since an app cannot redefine a platform entry. An
 * app runs the same checks with `templates/log-events.test.ts`.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkMustLogTests } from "../../conformance/src/must-log.js";
import { COMMON_LOG_FIELDS, PLATFORM_EVENTS, mergeLogEvents } from "../src/index.js";
import type { LogEventCatalog, LogEventSpec } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { APP_EVENTS } from "../../../templates/log-events.js";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const TESTS = ["capability/test", "runtime-pg/test"].map((dir) => join(PACKAGES, dir));
const SOURCES = ["capability/src", "runtime-pg/src"].map((dir) => join(PACKAGES, dir));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every literal event name: `.internal("x"` and the two refusal helpers' first argument. */
function eventNames(source: string): string[] {
  const names: string[] = [];
  for (const re of [
    /\.internal\(\s*"([a-z0-9_]+)"/g,
    /\brefuse(?:Unwired|Blind)\(\s*"([a-z0-9_]+)"/g,
    /\bevent \?\? "([a-z0-9_]+)"/g,
  ]) {
    for (const match of source.matchAll(re)) if (match[1] !== undefined) names.push(match[1]);
  }
  return names;
}

// BEGIN the template scan: `templates/log-events.test.ts`'s field scan (`OBS-09b`), copied verbatim; a test below holds the copy to it.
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

// END the template scan.

describe("PLATFORM_EVENTS", () => {
  const used = new Map<string, string>();
  // An example's own events are its app's, catalogued beside it and merged by its composition (`OBS-02`).
  for (const file of SOURCES.flatMap(sourceFiles).filter((path) => !relative(PACKAGES, path).includes("/examples/"))) {
    for (const name of eventNames(readFileSync(file, "utf8"))) used.set(name, file);
  }

  it("finds the call sites it is checking", () => {
    // A scan that silently matched nothing would make the next check pass.
    expect(used.size).toBeGreaterThan(30);
  });

  it("catalogs every event a platform package emits", () => {
    const missing = [...used.entries()].filter(([name]) => !Object.hasOwn(PLATFORM_EVENTS, name));
    expect(missing).toEqual([]);
  });

  it("names every must-log event in a captureLogger test (OBS-10)", () => {
    // This file is left out: it imports captureLogger and names events, so a literal here would satisfy the check without a provoking test.
    const self = fileURLToPath(import.meta.url);
    const tests = new Map(
      TESTS.flatMap(sourceFiles)
        .filter((path) => path !== self)
        .map((path) => [relative(PACKAGES, path), readFileSync(path, "utf8")]),
    );
    expect(tests.size).toBeGreaterThan(0);
    const sources = new Map(SOURCES.flatMap(sourceFiles).map((path) => [relative(PACKAGES, path), readFileSync(path, "utf8")]));
    const verdict = checkMustLogTests({ events: PLATFORM_EVENTS, tests, sources });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("a job's success event is catalogued at info", () => {
    // `OBS-11`'s stopped-success alert keys on `job_finished`, which `runJob` and `runSteps` log only on success
    // (surface-logging.test.ts drives both): a failure or a deferral never shares its name or its level.
    expect(PLATFORM_EVENTS.job_finished).toMatchObject({ level: "info", fields: ["job"] });
    expect(PLATFORM_EVENTS.job_finished.numbers).toContain("duration_ms");
    expect(PLATFORM_EVENTS.job_failed.level).toBe("error");
    expect(PLATFORM_EVENTS.job_deferred.level).toBe("warn");
  });

  it("merges the template app catalog without a collision", () => {
    const merged = mergeLogEvents(APP_EVENTS);
    expect(Object.keys(merged)).toEqual(expect.arrayContaining(Object.keys(APP_EVENTS)));
  });

  it("lists no platform field as both a string and a number, nor a common field as a number", () => {
    const strings = (spec: LogEventSpec) => new Set<string>([...(spec.fields ?? []), ...COMMON_LOG_FIELDS]);
    const both = Object.entries(PLATFORM_EVENTS as LogEventCatalog).flatMap(([name, spec]) =>
      (spec.numbers ?? []).filter((field) => strings(spec).has(field)).map((field) => `${name}.${field}`),
    );
    expect(both).toEqual([]);
  });

  it("drops a string sent under a numbers name from the line a test captures, as production does", () => {
    const logger = captureLogger();
    logger.internal("connector_call_failed", { provider: "acme", operation: "send", attempt: 2, status: "a@example.com" });
    expect(logger.lines[0]?.fields).toMatchObject({ provider: "acme", attempt: 2, dropped_fields: "status" });
    expect(JSON.stringify(logger.lines)).not.toContain("a@example.com");
  });

  it("refuses an app event that reuses a platform name", () => {
    expect(() => mergeLogEvents({ auth_failed: { level: "info" } })).toThrow(/platform event/);
    expect(mergeLogEvents({ invoice_synced: { level: "info" } })["invoice_synced"]).toEqual({ level: "info" });
  });
});

describe("the template's must-log check (OBS-10)", () => {
  const events = APP_EVENTS;
  const driven = 'const log = captureLogger(); log.expectEvent("credential_decryption_failed");';

  it("fails an error-level app event and a logged connector failure no captureLogger test names", () => {
    const verdict = checkMustLogTests({ events, tests: new Map(), sources: new Map(), also: ["connector_call_failed"] });
    expect(verdict.findings.map((finding) => finding.event)).toEqual([
      "connector_call_failed",
      "credential_decryption_failed",
    ]);
    expect(verdict.report).toContain("OBS-10 (");
  });

  it("passes once a test that uses captureLogger names it", () => {
    expect(checkMustLogTests({ events, tests: new Map([["sync.test.ts", driven]]), sources: new Map() }).ok).toBe(true);
  });
});

describe("captureLogger", () => {
  it("keeps every line with its catalog level, and marks an uncatalogued one", () => {
    const log = captureLogger({ events: { invoice_synced: { level: "info" } } });
    log.internal("surface_error", { correlation_id: "cor_1" });
    log.internal("invoice_synced", { count: 3 });
    log.internal("made_up", {});
    expect(log.lines.map((l) => [l.event, l.level, l.uncatalogued])).toEqual([
      ["surface_error", "error", false],
      ["invoice_synced", "info", false],
      ["made_up", "warn", true],
    ]);
    expect(log.events("invoice_synced")).toHaveLength(1);
  });

  it("finds an event by its fields, and says what it saw when there is none", () => {
    const log = captureLogger();
    log.internal("auth_failed", { reason: "expired", surface: "rest" });
    expect(log.expectEvent("auth_failed", { reason: "expired" }).fields.surface).toBe("rest");
    expect(() => log.expectEvent("auth_failed", { reason: "malformed" })).toThrow(/lines seen: auth_failed/);
    expect(() => log.expectEvent("job_failed")).toThrow(/job_failed/);
  });

  it("neither redacts nor drops, so a canary that reached a field is visible", () => {
    const log = captureLogger();
    log.internal("surface_error", { error_message: "canary-0c4" });
    expect(JSON.stringify(log.lines)).toContain("canary-0c4");
  });
});

describe("the platform's call sites under the template's field scan (OBS-09b)", () => {
  // Every package's source, examples included: a platform event an app cannot redefine is held to its entry wherever it is sent.
  const sources = readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(PACKAGES, entry.name, "src"))
    .filter((dir) => existsSync(dir))
    .flatMap(sourceFiles);
  const calls = sources.flatMap((path) =>
    loggedFields(readFileSync(path, "utf8"))
      .filter((call) => Object.hasOwn(PLATFORM_EVENTS, call.event))
      .map((call) => ({ ...call, file: relative(PACKAGES, path) })),
  );

  it("is the template's scan, verbatim", () => {
    const own = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const copy = own.slice(own.indexOf("\n", own.indexOf("// BEGIN the template scan")) + 1, own.indexOf("// END the template scan."));
    expect(copy.length).toBeGreaterThan(1000);
    expect(readFileSync(join(PACKAGES, "..", "templates", "log-events.test.ts"), "utf8")).toContain(copy);
  });

  it("finds the call sites it is checking", () => {
    expect(calls.length).toBeGreaterThan(100);
    for (const event of ["surface_error", "connector_call_failed", "job_finished", "job_deferred"]) {
      expect(calls.some((call) => call.event === event), event).toBe(true);
    }
  });

  it("sends only the fields each platform event's entry lists", () => {
    const common = new Set<string>(COMMON_LOG_FIELDS);
    const unlisted = calls.flatMap((call) => {
      const spec = (PLATFORM_EVENTS as LogEventCatalog)[call.event];
      const listed = new Set<string>([...(spec?.fields ?? []), ...(spec?.numbers ?? [])]);
      return call.fields
        .filter((field) => !common.has(field) && !listed.has(field))
        .map((field) => `${call.file}:${String(call.line)}: ${call.event}.${field}`);
    });
    expect(unlisted).toEqual([]);
  });
});

/**
 * What the template's scan leaves unread at the platform's call sites, read
 * here: a spread of a name, resolved to the object literals the `const` of
 * that name in the same file is set to, or else to the fields declared for it
 * below; and an event named by an expression, resolved to the literals a
 * conditional picks between, or to the calls of the file's logging helper
 * declared for it below, or to the events declared for it.
 */
const SPREAD_CARRIES: Readonly<Record<string, readonly string[]>> = {
  // `JobStep.run` answers `Record<string, number>`: a step's own counts, numbers the logger keeps unlisted.
  "capability/src/surfaces/job.ts#counts": [],
  // `NotificationDrainCounts`, built from `COUNT_KEYS`.
  "capability/src/notification-drain.ts#counts": [
    "sent", "indeterminate", "quarantined", "suppressed", "undeliverable", "expired", "failed", "deferred", "retried", "released", "held",
  ],
  // A `StoreAnswer`'s `error_fields`, from `storeErrorLogFields`: common fields only.
  "capability/src/dispatch-effect.ts#answer": [],
  "capability/src/pipeline.ts#recorded": [],
  "capability/src/held-effect-drain.ts#recorded": [],
  "capability/src/held-effect-drain.ts#error_fields": [],
  "capability/src/reconciliation-drain.ts#error_fields": [],
  "capability/src/reconciliation-drain.ts#storeErrorLogFields": [],
};

/**
 * `<file>#<event expression>` for a logging helper: `helper` is the `const`
 * function whose calls name the event as their first argument, `extra` the
 * position of the argument whose object literal it spreads into its line
 * (`-1`: none). Where a file has two, the one defined nearest before the call
 * is its.
 */
const HELPERS: Readonly<Record<string, readonly { readonly helper: string; readonly extra: number }[]>> = {
  "capability/src/contact-drain.ts#event": [{ helper: "log", extra: 2 }],
  "capability/src/contacts.ts#event": [{ helper: "log", extra: 3 }],
  "capability/src/notification-drain.ts#event": [{ helper: "log", extra: 2 }],
  "capability/src/metric-evaluation-job.ts#event": [{ helper: "finish", extra: 1 }],
  // `refuseUnwired` sends only common fields, for the events its own calls and `refuseNeed`'s table name.
  "capability/src/pipeline.ts#event": [
    { helper: "refuseUnwired", extra: -1 },
    { helper: "refuseBlind", extra: -1 },
  ],
};

/** `<file>#<event expression>`: the events a call naming its event otherwise can log. */
const EVENTS_NAMED_BY: Readonly<Record<string, readonly string[]>> = {
  // `runMain`'s `event`: `migrate_failed` for the migration command.
  "runtime-pg/src/process.ts#options.event ?? \"boot_failed\"": ["boot_failed", "migrate_failed"],
  // A forwarder: each caller's own call is read where it is written.
  "kernel/src/runtime.ts#event": [],
};

/** Helpers whose spread sends only `COMMON_LOG_FIELDS`. */
const COMMON_ONLY = new Set(["errorLogFields"]);

interface InternalCall {
  readonly file: string;
  /** The call's offset in its source. */
  readonly at: number;
  readonly line: number;
  readonly eventText: string;
  readonly argument: string;
}

function internalCalls(file: string, source: string): InternalCall[] {
  return [...source.matchAll(/\.internal\(/g)].map((match) => {
    const open = (match.index ?? 0) + match[0].length - 1;
    const parts = splitTopLevel(source.slice(open + 1, closeOf(source, open) - 1), ",");
    return {
      file,
      at: match.index ?? 0,
      line: source.slice(0, match.index ?? 0).split("\n").length,
      eventText: (parts[0] ?? "").trim(),
      argument: parts[1] ?? "",
    };
  });
}

/** The names a fields argument spreads, at any depth, and whether each is called. */
function spreadNames(text: string): { name: string; called: boolean }[] {
  return [...text.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)(\s*\()?/g)].map((match) => ({ name: match[1] ?? "", called: match[2] !== undefined }));
}

/**
 * The expression the nearest `const <name> =` (typed or not) before `before`
 * in `source` is set to, when it holds an object literal; else `undefined`.
 */
function constLiteral(source: string, name: string, before: number): string | undefined {
  const match = [...source.slice(0, before).matchAll(new RegExp(`\\bconst\\s+${name}\\s*(?::[^=]+)?=`, "g"))].at(-1);
  if (match === undefined) return undefined;
  const expression = splitTopLevel(source.slice(match.index + match[0].length), ";")[0] ?? "";
  return expression.includes("{") && !/=>|\bawait\b/.test(expression) ? expression : undefined;
}

/** The offset of the nearest `const <name> =` before `before`, or -1. */
function definedAt(source: string, name: string, before: number): number {
  return [...source.slice(0, before).matchAll(new RegExp(`\\bconst\\s+${name}\\s*=`, "g"))].at(-1)?.index ?? -1;
}

/** Each call of `helper` in `source`: the event literal its first argument names and its argument at `extra`. */
function helperCalls(source: string, helper: string, extra: number): { event: string; argument: string }[] {
  return [...source.matchAll(new RegExp(`\\b(?:${helper})\\(\\s*"([a-z0-9_]+)"`, "g"))].map((match) => {
    const open = (match.index ?? 0) + match[0].indexOf("(");
    const parts = splitTopLevel(source.slice(open + 1, closeOf(source, open) - 1), ",");
    return { event: match[1] ?? "", argument: parts[extra] ?? "" };
  });
}

describe("the platform's call sites, through their spreads and named events (OBS-09b)", () => {
  const sources = readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(PACKAGES, entry.name, "src"))
    .filter((dir) => existsSync(dir))
    .flatMap(sourceFiles)
    .map((path) => ({ file: relative(PACKAGES, path), source: readFileSync(path, "utf8") }))
    // The conformance package's lint rules name `.internal(` in their own text; it logs nothing.
    .filter(({ file }) => !file.startsWith("conformance/"));
  const unresolved: string[] = [];

  /** The fields a spread of `name` in `file` sends, or `undefined` when it cannot be told. */
  const carried = (file: string, source: string, at: number, spread: { name: string; called: boolean }, depth = 0): string[] | undefined => {
    if (COMMON_ONLY.has(spread.name)) return [];
    const declared = SPREAD_CARRIES[`${file}#${spread.name}`];
    if (declared !== undefined) return [...declared];
    const literal = spread.called || depth > 2 ? undefined : constLiteral(source, spread.name, at);
    if (literal === undefined) return undefined;
    const fields = literalFields(literal);
    for (const inner of spreadNames(literal)) {
      const more = carried(file, source, at, inner, depth + 1);
      if (more === undefined) return undefined;
      fields.push(...more);
    }
    return fields;
  };

  const sites = sources.flatMap(({ file, source }) =>
    internalCalls(file, source).flatMap((call) => {
      const helper = HELPERS[`${file}#${call.eventText}`]
        ?.map((each) => ({ ...each, defined: definedAt(source, each.helper, call.at) }))
        .sort((a, b) => b.defined - a.defined)[0];
      if (helper !== undefined) {
        const own = literalFields(call.argument);
        const spreads = spreadNames(call.argument).flatMap((spread) => {
          const more = carried(file, source, call.at, spread);
          // The helper's `extra` parameter: read at each of its calls instead.
          return more ?? [];
        });
        const calls = helperCalls(source, helper.helper, helper.extra);
        if (calls.length === 0) unresolved.push(`${file}:${String(call.line)}: no call of ${helper.helper} found`);
        return calls
          .filter((each) => Object.hasOwn(PLATFORM_EVENTS, each.event))
          .map((each) => ({ ...call, event: each.event, fields: [...own, ...spreads, ...literalFields(each.argument)] }));
      }
      const literal = /^(["'`])([A-Za-z0-9_.-]+)\1$/.exec(call.eventText);
      const choices = /^[^"'`]*\?\s*(["'])([a-z0-9_]+)\1\s*:\s*(["'])([a-z0-9_]+)\3$/.exec(call.eventText);
      const events =
        literal !== null ? [literal[2] ?? ""] : choices !== null ? [choices[2] ?? "", choices[4] ?? ""] : EVENTS_NAMED_BY[`${file}#${call.eventText}`];
      if (events === undefined) {
        unresolved.push(`${file}:${String(call.line)}: the event ${call.eventText}`);
        return [];
      }
      const fields = literal === null ? literalFields(call.argument) : [];
      for (const spread of spreadNames(call.argument)) {
        const more = carried(file, source, call.at, spread);
        if (more === undefined) {
          if (events.some((event) => Object.hasOwn(PLATFORM_EVENTS, event))) unresolved.push(`${file}:${String(call.line)}: ...${spread.name}`);
          continue;
        }
        fields.push(...more);
      }
      return events.filter((event) => Object.hasOwn(PLATFORM_EVENTS, event)).map((event) => ({ ...call, event, fields }));
    }),
  );

  it("can tell what every spread and every named event at a platform event's call site sends", () => {
    expect(unresolved).toEqual([]);
  });

  it("sends through them only the fields each platform event's entry lists", () => {
    const common = new Set<string>(COMMON_LOG_FIELDS);
    const unlisted = sites.flatMap((site) => {
      const spec = (PLATFORM_EVENTS as LogEventCatalog)[site.event];
      const listed = new Set<string>([...(spec?.fields ?? []), ...(spec?.numbers ?? [])]);
      return site.fields.filter((field) => !common.has(field) && !listed.has(field)).map((field) => `${site.file}:${String(site.line)}: ${site.event}.${field}`);
    });
    expect([...new Set(unlisted)]).toEqual([]);
  });
});

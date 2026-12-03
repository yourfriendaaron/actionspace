/**
 * The structured logger: one JSON line on stdout, identifiers only (`OBS-01`).
 * The only stdout writer. Every field comes from the port's structured bag
 * (`SEC-05`) plus the stamps and counters below.
 *
 * Redaction is the default (`ERR-09`): a `SENSITIVE_KEY` field is dropped,
 * its name kept in `dropped_fields` so a measurement named into the pattern is
 * seen missing, and every string passes `redactSecrets`, since a driver error
 * quoting a connection string is the line a call site forgets. Token identity
 * is `jti` and `sub` (`JWT-08`).
 *
 * The catalog sets the level (`OBS-02`, `OBS-04`, `OBS-09`); an unpermitted
 * string field, one under a name the entry lists as `numbers` included, is
 * dropped into `dropped_fields`, and an uncatalogued event
 * permits no string field of its own, so every string outside
 * `COMMON_LOG_FIELDS` is dropped the same way. An uncatalogued event writes
 * at `warn` with `uncatalogued: true`. `strict` throws on each of these
 * instead, for tests only: a production log call must never throw (`OBS-07`).
 *
 * `ts`, `app`, `event`, `level` and `build` are spread LAST so a caller field
 * cannot relabel the line. A throwing `write` is counted and reported on the
 * next line as `log_write_failures` (`OBS-07`). A `bounded` event writes at
 * most `bound.per_window` lines per `reason` per window, then reports
 * `log_lines_suppressed` once the window closes (`OBS-08`).
 */

import { COMMON_LOG_FIELDS, mergeLogEvents, redactSecrets } from "@yourfriendaaron/capability";
import type { LogEventCatalog, LogEventSpec, LogLevel, Logger } from "@yourfriendaaron/capability";

/** A key naming a credential: its field is dropped whatever its value. */
export const SENSITIVE_KEY = /token|authorization|secret|password|cookie/i;

type Fields = Record<string, string | number | boolean>;

/** The fields with every string redacted, and the names of the sensitive ones dropped. */
function redactFields(fields: Fields): { out: Fields; dropped: string[] } {
  const out: Fields = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEY.test(key)) dropped.push(key);
    else out[key] = typeof value === "string" ? redactSecrets(value) : value;
  }
  return { out, dropped };
}

/** `dropped_fields` names each field left off the line, sorted; absent when none was. */
function withDropped(fields: Fields, dropped: readonly string[]): Fields {
  return dropped.length === 0 ? fields : { ...fields, dropped_fields: [...dropped].sort().join(",") };
}

/** `OBS-08`'s defaults: twenty lines per reason per minute. */
export const DEFAULT_LOG_BOUND = { per_window: 20, window_seconds: 60 } as const;

export interface LoggerConfig {
  /** As `AUD-06`'s `app` field spells it. */
  app: string;
  /** `AUD-06c`. */
  build: string;
  /** The app's own catalog (`src/log-events.ts`), merged with `PLATFORM_EVENTS`. */
  events?: LogEventCatalog;
  /** Throw on an uncatalogued event or unpermitted field. Tests and local runs only. */
  strict?: boolean;
  /** Write `debug` lines. Off in production (`OBS-04`). */
  debug?: boolean;
  write?: (line: string) => void;
  bound?: { per_window: number; window_seconds: number };
  now?: () => Date;
}

const COMMON = new Set<string>(COMMON_LOG_FIELDS);

interface Window {
  readonly event: string;
  readonly reason: string;
  readonly start_ms: number;
  seen: number;
  suppressed: number;
}

export function createLogger(config: LoggerConfig): Logger {
  const catalog = mergeLogEvents(config.events);
  const now = config.now ?? (() => new Date());
  const bound = config.bound ?? DEFAULT_LOG_BOUND;
  const write =
    config.write ??
    ((line: string): void => {
      // The logger is the one stdout writer `OBS-01` permits.
      // eslint-disable-next-line actionspace/no-raw-console
      process.stdout.write(`${line}\n`);
    });

  let writeFailures = 0;
  const windows = new Map<string, Window>();

  const emit = (event: string, level: LogLevel, fields: Fields, at: Date): void => {
    const failures = writeFailures;
    const line = JSON.stringify({
      ...fields,
      ...(failures > 0 ? { log_write_failures: failures } : {}),
      ts: at.toISOString(),
      app: config.app,
      event,
      level,
      build: config.build,
    });
    try {
      write(line);
      writeFailures = 0;
    } catch {
      // `OBS-07`: counted, reported on the next written line, never thrown.
      writeFailures = failures + 1;
    }
  };

  const closeWindows = (at: Date): void => {
    const windowMs = bound.window_seconds * 1000;
    for (const [key, w] of windows) {
      if (at.getTime() - w.start_ms < windowMs) continue;
      windows.delete(key);
      if (w.suppressed > 0) {
        emit(
          "log_lines_suppressed",
          catalog["log_lines_suppressed"]?.level ?? "warn",
          {
            suppressed_event: w.event,
            reason: w.reason,
            count: w.suppressed,
            window_seconds: bound.window_seconds,
          },
          at,
        );
      }
    }
  };

  const admit = (event: string, fields: Fields, at: Date): boolean => {
    const reason = typeof fields["reason"] === "string" ? fields["reason"] : "";
    const key = `${event}\u0000${reason}`;
    let w = windows.get(key);
    if (w === undefined) {
      w = { event, reason, start_ms: at.getTime(), seen: 0, suppressed: 0 };
      windows.set(key, w);
    }
    w.seen += 1;
    if (w.seen <= bound.per_window) return true;
    w.suppressed += 1;
    return false;
  };

  const redacted = (event: string, fields: Fields): { out: Fields; dropped: string[] } => {
    const result = redactFields(fields);
    if (result.dropped.length > 0 && config.strict === true) {
      throw new Error(
        `Log event "${event}" carries field(s) ${result.dropped.join(", ")} whose key matches ` +
          "SENSITIVE_KEY, so every line drops them (OBS-09).",
      );
    }
    return result;
  };

  const permitted = (event: string, spec: LogEventSpec, fields: Fields, sensitive: readonly string[]): Fields => {
    const allowed = new Set(spec.fields ?? []);
    const numbers = new Set(spec.numbers ?? []);
    const out: Fields = {};
    const dropped: string[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value !== "string" || (!numbers.has(key) && (COMMON.has(key) || allowed.has(key)))) out[key] = value;
      else dropped.push(key);
    }
    if (dropped.length > 0 && config.strict === true) {
      throw new Error(`Log event "${event}" does not permit string field(s) ${dropped.join(", ")} (OBS-09).`);
    }
    return withDropped(out, [...sensitive, ...dropped]);
  };

  return {
    internal(event: string, fields: Fields): void {
      const at = now();
      closeWindows(at);
      const spec = Object.hasOwn(catalog, event) ? catalog[event] : undefined;
      if (spec === undefined) {
        if (config.strict === true) {
          throw new Error(`Log event "${event}" is not in the catalog (OBS-02).`);
        }
        const { out, dropped } = redactFields(fields);
        emit(event, "warn", { ...permitted(event, { level: "warn" }, out, dropped), uncatalogued: true }, at);
        return;
      }
      if (spec.level === "debug" && config.debug !== true) return;
      const { out, dropped } = redacted(event, fields);
      if (spec.bounded === true && !admit(event, fields, at)) return;
      emit(event, spec.level, permitted(event, spec, out, dropped), at);
    },
  };
}

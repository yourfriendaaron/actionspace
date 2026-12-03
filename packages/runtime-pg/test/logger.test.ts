/** The structured logger (`SEC-05`, `ERR-09`, `OBS-02`, `OBS-04`, `OBS-07`, `OBS-08`, `OBS-09`). */
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import type { LoggerConfig } from "../src/logger.js";

const PASSWORD = ["hunter", "2-not-real"].join("");
const b64url = (value: string): string => Buffer.from(value).toString("base64url");
const JWT = [b64url('{"alg":"EdDSA"}'), b64url('{"sub":"usr_01"}'), "c2ln"].join(".");
const BUILD = "abc123def456.lock01.reg01";

function capture(extra: Partial<LoggerConfig> = {}) {
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    app: "crm",
    build: BUILD,
    write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    ...extra,
  });
  return { logger, lines };
}

describe("createLogger", () => {
  it("writes one JSON object per event, stamped with ts, app, event, level and build", () => {
    const { logger, lines } = capture();
    logger.internal("handler_error", { capability: "create_firm", correlation_id: "cor_1", n: 3 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      app: "crm",
      event: "handler_error",
      level: "warn",
      build: BUILD,
      capability: "create_firm",
      correlation_id: "cor_1",
      n: 3,
    });
    expect(typeof lines[0]?.ts).toBe("string");
  });

  it("lets the platform's own keys win over a caller's field of the same name", () => {
    const { logger, lines } = capture();
    logger.internal("surface_error", {
      app: "kernel",
      event: "spoofed",
      ts: "1970-01-01",
      level: "debug",
      build: "forged",
    });
    expect(lines[0]).toMatchObject({ app: "crm", event: "surface_error", level: "error", build: BUILD });
    expect(lines[0]?.ts).not.toBe("1970-01-01");
  });

  it("writes an uncatalogued event at warn and marks it, dropping its strings, or throws when strict", () => {
    const { logger, lines } = capture();
    logger.internal("made_up_event", { n: 1, email: "a@example.com" });
    expect(lines[0]).toMatchObject({ event: "made_up_event", level: "warn", uncatalogued: true, n: 1, dropped_fields: "email" });
    expect(JSON.stringify(lines)).not.toContain("a@example.com");

    const strict = capture({ strict: true });
    expect(() => strict.logger.internal("made_up_event", {})).toThrow(/OBS-02/);
    expect(strict.lines).toEqual([]);
  });

  it("drops a string field the entry does not permit and names it; counts always pass", () => {
    const { logger, lines } = capture();
    logger.internal("auth_failed", { reason: "expired", email: "a@example.com", attempts: 2 });
    expect(lines[0]).toMatchObject({ reason: "expired", attempts: 2, dropped_fields: "email" });
    expect(JSON.stringify(lines)).not.toContain("a@example.com");

    const strict = capture({ strict: true });
    expect(() => strict.logger.internal("auth_failed", { email: "a@example.com" })).toThrow(/OBS-09/);
  });

  it("keeps a number or boolean under a numbers name and drops a string sent under one", () => {
    const { logger, lines } = capture({ events: { invoice_sync_counted: { level: "info", fields: ["provider"], numbers: ["invoices", "complete"] } } });
    logger.internal("invoice_sync_counted", { provider: "xero", invoices: 3, complete: true });
    logger.internal("invoice_sync_counted", { provider: "xero", invoices: "a@example.com" });
    expect(lines[0]).toMatchObject({ provider: "xero", invoices: 3, complete: true });
    expect(lines[0]?.dropped_fields).toBeUndefined();
    expect(lines[1]).toMatchObject({ provider: "xero", dropped_fields: "invoices" });
    expect(JSON.stringify(lines)).not.toContain("a@example.com");

    const strict = capture({ strict: true, events: { invoice_sync_counted: { level: "info", numbers: ["invoices"] } } });
    expect(() => strict.logger.internal("invoice_sync_counted", { invoices: "3" })).toThrow(/OBS-09/);
  });

  it("refuses an app entry naming a field as both a string and a number, or a common field as a number", () => {
    expect(() => capture({ events: { invoice_sync_counted: { level: "info", fields: ["invoices"], numbers: ["invoices"] } } })).toThrow(/as a number and as a string/);
    expect(() => capture({ events: { invoice_sync_counted: { level: "info", numbers: ["correlation_id"] } } })).toThrow(/as a number and as a string/);
  });

  it("merges the app's catalog, and refuses an app event reusing a platform name", () => {
    const { logger, lines } = capture({
      events: { invoice_sync_lagging: { level: "warn", fields: ["provider"] } },
    });
    logger.internal("invoice_sync_lagging", { provider: "xero", lag_seconds: 90 });
    expect(lines[0]).toMatchObject({ level: "warn", provider: "xero", lag_seconds: 90 });
    expect(lines[0]?.uncatalogued).toBeUndefined();

    expect(() => capture({ events: { surface_error: { level: "info" } } })).toThrow(/platform event/);
  });

  it("drops debug lines unless debug is on", () => {
    const off = capture();
    off.logger.internal("route_not_found", { method: "GET" });
    expect(off.lines).toEqual([]);
    const on = capture({ debug: true });
    on.logger.internal("route_not_found", { method: "GET" });
    expect(on.lines[0]).toMatchObject({ event: "route_not_found", level: "debug" });
  });

  it("never throws for a failing writer, and reports the count on the next written line", () => {
    const lines: Array<Record<string, unknown>> = [];
    let failing = true;
    const logger = createLogger({
      app: "crm",
      build: BUILD,
      write: (line) => {
        if (failing) throw new Error("EPIPE");
        lines.push(JSON.parse(line) as Record<string, unknown>);
      },
    });
    expect(() => logger.internal("surface_error", {})).not.toThrow();
    expect(() => logger.internal("surface_error", {})).not.toThrow();
    failing = false;
    logger.internal("job_started", { job: "sync" });
    logger.internal("job_finished", { job: "sync" });
    expect(lines[0]).toMatchObject({ event: "job_started", log_write_failures: 2 });
    expect(lines[1]?.log_write_failures).toBeUndefined();
  });

  it("bounds a repeated unauthenticated failure per reason, then reports one aggregate", () => {
    let now = new Date("2026-10-01T00:00:00.000Z");
    const { logger, lines } = capture({
      bound: { per_window: 2, window_seconds: 60 },
      now: () => now,
    });
    for (let i = 0; i < 5; i += 1) logger.internal("auth_failed", { reason: "expired" });
    logger.internal("auth_failed", { reason: "signature_invalid" });
    expect(lines.map((l) => l.reason)).toEqual(["expired", "expired", "signature_invalid"]);

    now = new Date("2026-10-01T00:01:00.000Z");
    logger.internal("job_started", { job: "sync" });
    expect(lines.slice(3)).toMatchObject([
      {
        event: "log_lines_suppressed",
        level: "warn",
        suppressed_event: "auth_failed",
        reason: "expired",
        count: 3,
        window_seconds: 60,
      },
      { event: "job_started" },
    ]);
    logger.internal("auth_failed", { reason: "expired" });
    expect(lines.at(-1)).toMatchObject({ event: "auth_failed", reason: "expired" });
  });

  // Secret-shaped values on purpose: these prove they are dropped and redacted (SEC-05).
  /* eslint-disable actionspace/no-secret-logging */
  it("redacts connection-string passwords and JWTs in every string value", () => {
    const { logger, lines } = capture();
    logger.internal("handler_error", {
      error_message: `connect failed postgres://app:${PASSWORD}@db:5432/crm`,
      error_name: `saw ${JWT}`,
    });
    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain(PASSWORD);
    expect(line).not.toContain(JWT);
    expect(lines[0]?.error_message).toBe("connect failed postgres://app:[REDACTED]@db:5432/crm");
  });

  it("drops fields whose key names a credential, and keeps identifiers", () => {
    const { logger, lines } = capture();
    logger.internal("token_claims_invalid", {
      access_token: "x",
      Authorization: "Bearer x",
      client_secret: "x",
      db_password: "x",
      cookie: "x",
      jti: "tok_01",
      sub: "usr_01",
    });
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual([
      "app",
      "build",
      "dropped_fields",
      "event",
      "jti",
      "level",
      "sub",
      "ts",
    ]);
  });

  it("a sensitive key is named in dropped_fields", () => {
    const { logger, lines } = capture();
    logger.internal("handler_error", { capability: "draft_reply", input_token_count: 812, error_name: "TypeError" });
    expect(lines[0]).toMatchObject({ capability: "draft_reply", dropped_fields: "input_token_count" });
    expect(lines[0]).not.toHaveProperty("input_token_count");

    // Alongside a field the entry does not permit, and on an uncatalogued event.
    logger.internal("auth_failed", { reason: "expired", email: "a@example.com", session_cookie: "x" });
    expect(lines[1]).toMatchObject({ reason: "expired", dropped_fields: "email,session_cookie" });
    logger.internal("made_up_event", { api_secret: "x", n: 1 });
    expect(lines[2]).toMatchObject({ uncatalogued: true, n: 1, dropped_fields: "api_secret" });
    expect(JSON.stringify(lines)).not.toContain('"x"');
  });

  it("strict mode throws on a sensitive key", () => {
    const strict = capture({ strict: true });
    expect(() => strict.logger.internal("handler_error", { output_token_count: 40 })).toThrow(
      /output_token_count[\s\S]*SENSITIVE_KEY[\s\S]*OBS-09/,
    );
    expect(strict.lines).toEqual([]);
  });
  /* eslint-enable actionspace/no-secret-logging */
});

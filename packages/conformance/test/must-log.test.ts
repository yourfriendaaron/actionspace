import { describe, expect, it } from "vitest";
import { AUTH_FAILURE_EVENTS, checkMustLogTests } from "../src/must-log.js";

const events = {
  job_failed: { level: "error" },
  job_started: { level: "info" },
  connector_call_failed: { level: "warn" },
};

const none = new Map<string, string>();

describe("checkMustLogTests", () => {
  it("fails an error-level event no test names, citing OBS-10", () => {
    const verdict = checkMustLogTests({
      events,
      tests: new Map([["a.test.ts", "captureLogger(); expect('job_started')"]]),
      sources: none,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => f.event)).toEqual(["job_failed"]);
    expect(verdict.report).toContain("OBS-10");
  });

  it("requires the file to use captureLogger", () => {
    const verdict = checkMustLogTests({
      events,
      tests: new Map([["a.test.ts", "expect(line.event).toBe('job_failed')"]]),
      sources: none,
    });
    expect(verdict.ok).toBe(false);
  });

  it("holds the names in `also` to the same test", () => {
    const tests = new Map([["a.test.ts", `captureLogger(); x("job_failed");`]]);
    expect(checkMustLogTests({ events, tests, sources: none }).ok).toBe(true);
    const verdict = checkMustLogTests({ events, tests, sources: none, also: ["connector_call_failed"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.event).toBe("connector_call_failed");
    const both = new Map(tests).set("b.test.ts", "captureLogger(); y(`connector_call_failed`)");
    expect(checkMustLogTests({ events, tests: both, sources: none, also: ["connector_call_failed"] }).ok).toBe(true);
  });

  it("holds an authentication-failure event in the catalog to a test whatever its level, citing OBS-05b", () => {
    const catalog = { ...events, auth_failed: { level: "warn" }, token_verification_failed: { level: "warn" } };
    const driven = `captureLogger(); x("job_failed"); log.expectEvent("token_verification_failed", { reason: "expired" });`;
    const verdict = checkMustLogTests({ events: catalog, tests: new Map([["a.test.ts", driven]]), sources: none });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => f.event)).toEqual(["auth_failed"]);
    expect(verdict.report).toContain("OBS-05b (");
    const both = new Map([["a.test.ts", driven], ["b.test.ts", `captureLogger(); log.expectEvent("auth_failed", { reason: "session_expired" });`]]);
    expect(checkMustLogTests({ events: catalog, tests: both, sources: none }).ok).toBe(true);
  });

  it("holds an authentication-failure event the app's source names, though its catalog does not carry it", () => {
    const tests = new Map([["a.test.ts", `captureLogger(); x("job_failed");`]]);
    const sources = new Map([["surfaces/session.ts", `deps.logger.internal("auth_failed", { reason: "session_expired" });`]]);
    expect(checkMustLogTests({ events, tests, sources: none }).ok).toBe(true);
    const verdict = checkMustLogTests({ events, tests, sources });
    expect(verdict.findings.map((f) => f.event)).toEqual(["auth_failed"]);
    expect(verdict.report).toContain("OBS-05b (");
    // A mention in a comment's prose is not a literal.
    expect(checkMustLogTests({ events, tests, sources: new Map([["a.ts", "// logs auth_failed elsewhere"]]) }).ok).toBe(true);
    // A test that names it without captureLogger does not count.
    const bare = new Map(tests).set("b.test.ts", `expect(line.event).toBe("auth_failed")`);
    expect(checkMustLogTests({ events, tests: bare, sources }).ok).toBe(false);
  });

  it("keeps the library's own authentication-failure tests in place", () => {
    for (const event of AUTH_FAILURE_EVENTS) {
      const verdict = checkMustLogTests({ events: { [event]: { level: "warn" } }, tests: new Map(), sources: none });
      expect(verdict.findings.map((f) => f.event), event).toEqual([event]);
    }
  });

  it("refuses to run with no sources, so an app's own authentication-failure events are never left unread", () => {
    // @ts-expect-error: the type requires it; a JavaScript caller meets the throw.
    expect(() => checkMustLogTests({ events, tests: new Map() })).toThrow(/sources is required.*OBS-05b/);
  });
});

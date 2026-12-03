/**
 * Checks that each must-log event has a test that drives it (`OBS-10`): every
 * error-level event in the catalog, plus the names an adopter adds in `also`,
 * appears as a string literal in a test file that uses `captureLogger`.
 *
 * The authentication-failure events are held whatever their level
 * (`OBS-05b`): each one the catalog carries or the app's source names needs
 * the same test. The surfaces and the verifier log them from a fixed reason
 * (`packages/capability/test/surface-logging.test.ts`,
 * `auth-failure-logging.test.ts`), so an app's own are its session, callback
 * and code-exchange paths.
 *
 * It cannot judge that the test drives the failure or asserts the canary, and
 * it sees no failure path that logs nothing. That the logged `reason` is a
 * fixed one is the `auth-failure-reason-fixed` lint's.
 */

import { cite } from "./cite.js";
import type { Check } from "./check.js";

/** The events an authentication failure is logged as (`OBS-05b`). */
export const AUTH_FAILURE_EVENTS = [
  "auth_failed",
  "token_verification_failed",
  "token_claims_invalid",
  "key_set_fetch_failed",
] as const;

export interface MustLogFinding {
  event: string;
  message: string;
}

export interface MustLogVerdict {
  ok: boolean;
  findings: MustLogFinding[];
  report: string;
}

export interface MustLogOptions {
  events: Record<string, { level: string }>;
  /** Test path to text. */
  tests: ReadonlyMap<string, string>;
  /** App-added must-log names, such as `connector_call_failed`. */
  also?: readonly string[];
  /**
   * Source path to text: an authentication-failure event it names is held to
   * a test. Required, so an app's own events are never left unread; a caller
   * with a catalog and no source of its own passes an empty map.
   */
  sources: ReadonlyMap<string, string>;
}

const literal = (event: string): RegExp =>
  new RegExp(`(["'\`])${event.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`);

export function checkMustLogTests(options: MustLogOptions): MustLogVerdict {
  const capturing = [...options.tests.values()].filter((text) => text.includes("captureLogger"));
  const candidate: unknown = options.sources;
  if (!(candidate instanceof Map)) {
    throw new TypeError(`checkMustLogTests: sources is required, the app's source path to text (${cite("OBS-05b")}).`);
  }
  const sources = [...options.sources.values()];
  const required = new Map<string, string>();
  for (const event of AUTH_FAILURE_EVENTS) {
    if (Object.hasOwn(options.events, event) || sources.some((text) => literal(event).test(text))) {
      required.set(event, "OBS-05b");
    }
  }
  for (const name of options.also ?? []) if (!required.has(name)) required.set(name, "OBS-10");
  for (const [name, spec] of Object.entries(options.events)) {
    if (spec.level === "error" && !required.has(name)) required.set(name, "OBS-10");
  }
  const findings: MustLogFinding[] = [];
  for (const [event, rule] of [...required.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!capturing.some((text) => literal(event).test(text))) {
      findings.push({
        event,
        message:
          rule === "OBS-05b"
            ? `${event}: no test that uses captureLogger names this authentication-failure event. Drive the failure, assert the line and its fixed reason, and that no token, code or verifier content reached it: ${cite("OBS-05b")}, ${cite("OBS-10")}.`
            : `${event}: no test that uses captureLogger names this event. Drive the failure, assert the line and that no canary secret reached it: ${cite("OBS-10")}.`,
      });
    }
  }
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok ? "Every must-log event has a captureLogger test." : findings.map((f) => f.message).join("\n"),
  };
}

export const mustLogTestsCheck: Check = {
  name: "checkMustLogTests",
  enforces: ["OBS-10", "OBS-05b"],
  gates: ["templates/log-events.test.ts", "packages/capability/test/log-events.test.ts"],
  description:
    "Every error-level catalog event, and every authentication-failure event the catalog or the app's source names, is named in a test that uses captureLogger.",
};

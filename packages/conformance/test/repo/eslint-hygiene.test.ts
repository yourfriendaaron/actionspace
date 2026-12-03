/**
 * The repository's own test-hygiene lint rules
 * (packages/conformance/repo/eslint-hygiene.mjs), each held to a sample it
 * reports and one it passes, and the grandfathered real-clock list to files
 * that exist.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import hygiene, { readGrandfathered } from "../../repo/eslint-hygiene.mjs";

/** Each sample: one test body, named <rule>.<case>. */
const SAMPLES: Readonly<Record<string, string>> = {
  "listen.probe": [
    "async function freePort(): Promise<number> {",
    "  const server = createServer();",
    "  await new Promise<void>((resolve) => server.listen(0, \"127.0.0.1\", resolve));",
    "  const { port } = server.address() as AddressInfo;",
    "  await new Promise<void>((resolve) => server.close(() => resolve()));",
    "  return port;",
    "}",
  ].join("\n"),
  "listen.object": [
    "function freePort(): Promise<number> {",
    "  return new Promise((resolve) => {",
    "    const server = createServer();",
    "    server.listen({ port: 0, host: \"127.0.0.1\" }, () => {",
    "      const { port } = server.address() as AddressInfo;",
    "      server.close(() => resolve(port));",
    "    });",
    "  });",
    "}",
  ].join("\n"),
  "listen.finally": [
    "it(\"a\", async () => {",
    "  const taken = createServer();",
    "  await new Promise<void>((resolve) => taken.listen(0, \"127.0.0.1\", resolve));",
    "  try {",
    "    expect(await bind((taken.address() as AddressInfo).port)).toBe(\"EADDRINUSE\");",
    "  } finally {",
    "    await new Promise<void>((resolve) => taken.close(() => resolve()));",
    "  }",
    "});",
  ].join("\n"),
  "listen.teardown": [
    "it(\"a\", async () => {",
    "  const listener = createServer();",
    "  await new Promise<void>((resolve) => listener.listen(0, \"127.0.0.1\", resolve));",
    "  closers.push(() => new Promise<void>((resolve) => listener.close(() => resolve())));",
    "  const url = `http://127.0.0.1:${String((listener.address() as AddressInfo).port)}/`;",
    "  expect((await fetch(url)).status).toBe(200);",
    "});",
  ].join("\n"),
  "clock.date-now": [
    "it(\"a\", () => {",
    "  const started = Date.now();",
    "  run();",
    "  expect(Date.now() - started).toBeLessThan(1000);",
    "});",
  ].join("\n"),
  "clock.new-date": [
    "it(\"a\", () => {",
    "  const ledger = createLedger({ now: () => new Date() });",
    "  expect(ledger.day()).toBe(new Date(0).toISOString().slice(0, 10));",
    "  expect(Date().length).toBeGreaterThan(0);",
    "  expect(performance.now()).toBeGreaterThan(0);",
    "});",
  ].join("\n"),
  "clock.faked": [
    "beforeEach(() => vi.useFakeTimers());",
    "it(\"a\", () => {",
    "  expect(Date.now()).toBe(new Date().getTime());",
    "  expect(performance.now()).toBeGreaterThanOrEqual(0);",
    "});",
  ].join("\n"),
  "clock.system-time": [
    "it(\"a\", () => {",
    "  vi.setSystemTime(new Date(\"2026-03-02T12:00:00Z\"));",
    "  expect(new Date().toISOString()).toBe(\"2026-03-02T12:00:00.000Z\");",
    "});",
  ].join("\n"),
  "clock.to-fake": [
    "beforeEach(() => vi.useFakeTimers({ toFake: [\"setTimeout\"] }));",
    "it(\"a\", () => {",
    "  expect(Date.now()).toBeGreaterThan(0);",
    "});",
  ].join("\n"),
  "clock.real-time": [
    "it(\"a stall is cut off at its deadline\", async () => {",
    "  // real time: the deadline cuts a stall that never answers off.",
    "  const started = Date.now();",
    "  await call();",
    "  expect(Date.now() - started).toBeLessThan(2_000);",
    "});",
    "it(\"b\", () => {",
    "  expect(Date.now()).toBeGreaterThan(0);",
    "});",
  ].join("\n"),
  "clock.real-time-file": [
    "// real time: the measurement times real queries against a real server.",
    "import { it } from \"vitest\";",
    "it(\"a\", () => {",
    "  const started = performance.now();",
    "  expect(performance.now() - started).toBeLessThan(100);",
    "});",
  ].join("\n"),
  "clock.one": [
    "it(\"a\", () => {",
    "  expect(seen({ at: new Date() })).toBe(true);",
    "});",
  ].join("\n"),
  "clock.none": [
    "it(\"a\", () => {",
    "  expect(seen({ at: new Date(0) })).toBe(true);",
    "});",
  ].join("\n"),
};

const R = "hygiene/no-real-clock";

/** The messages the plugin reports on a sample; a count lists it as grandfathered for that many reads. */
function lint(sample: string, count = 0): Linter.LintMessage[] {
  const grandfathered = count > 0 ? { "sample.ts": count } : {};
  const linter = new Linter({ configType: "flat" });
  return linter.verify(
    SAMPLES[sample] ?? "",
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tsParser, ecmaVersion: 2023, sourceType: "module" },
        plugins: { hygiene },
        rules: {
          "hygiene/listen-zero-then-close": "error",
          "hygiene/no-real-clock": ["error", { grandfathered }],
        },
      },
    ],
    "sample.ts",
  );
}
const findings = (sample: string, count = 0): string[] => lint(sample, count).map((m) => m.ruleId ?? `fatal: ${m.message}`).sort();
const rules = (sample: string): string[] => lint(sample).map((m) => /\(WF-\d+\)/.exec(m.message)?.[0] ?? m.message);

describe("listen-zero-then-close", () => {
  it("reports a listen(0) probe read then closed, and a { port: 0 } probe closed in listen's callback", () => {
    expect(findings("listen.probe")).toEqual(["hygiene/listen-zero-then-close"]);
    expect(findings("listen.object")).toEqual(["hygiene/listen-zero-then-close"]);
  });
  it.each(["listen.finally", "listen.teardown"])("passes %s", (sample) => {
    expect(findings(sample)).toEqual([]);
  });
});

describe("no-real-clock", () => {
  it("reports each real read", () => {
    expect(findings("clock.date-now")).toEqual([R, R]);
    expect(findings("clock.new-date")).toEqual([R, R, R]);
    expect(findings("clock.to-fake")).toEqual([R]);
  });
  it("passes faked timers and a set system time", () => {
    expect(findings("clock.faked")).toEqual([]);
    expect(findings("clock.system-time")).toEqual([]);
  });
  it("takes a real time comment for its own function, or the file at the top level", () => {
    expect(findings("clock.real-time")).toEqual([R]);
    expect(findings("clock.real-time-file")).toEqual([]);
  });
  it("holds a grandfathered file to its count", () => {
    expect(findings("clock.one", 1)).toEqual([]);
    expect(findings("clock.date-now", 1)).toEqual([R]);
    expect(findings("clock.none", 1)).toEqual([R]);
  });
  it("names every grandfathered path that is a file", () => {
    const list = new URL("../../repo/real-clock-grandfathered.txt", import.meta.url);
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    expect(Object.keys(readGrandfathered(list)).filter((path) => !existsSync(`${root}${path}`))).toEqual([]);
  });
});

describe("each refusal names the rule it holds", () => {
  it("cites WF-35 and WF-36", () => {
    expect(rules("clock.date-now")).toEqual(["(WF-35)", "(WF-35)"]);
    expect(rules("listen.probe")).toEqual(["(WF-36)"]);
  });
});

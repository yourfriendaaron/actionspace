/**
 * `templates/log-events.test.ts` run as an adopter runs it: copied into an
 * app's `test/` beside a fixture `src/log-events.ts`, under its own vitest
 * process. A catalog field the logger drops as sensitive fails it (`OBS-09`);
 * the same app with the field named `*_units` passes. A call that sends a
 * field its entry lists in neither `fields` nor `numbers` fails it
 * (`OBS-09b`), in either branch of a conditional or inside a conditional
 * spread; a number literal and a spread of a name are not held to the entry.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const pkg = (name: string): string => join(ROOT, "packages", name, "src", "index.ts");

interface Report {
  testResults: { name: string; assertionResults: { title: string; status: string }[] }[];
}

// The real path: vitest reports files by it, and the temporary directory can sit behind a link (/var on macOS).
const work = realpathSync(mkdtempSync(join(tmpdir(), "log-events-template-")));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** One adopter app whose catalog lists `fields` and `numbers` on one event, and whose calls send `calls` (each a fields argument). */
function app(name: string, fields: readonly string[], calls: readonly string[] = [`{ ${fields[0] ?? ""}: "1" }`], numbers: readonly string[] = []): void {
  mkdirSync(join(work, name, "src"), { recursive: true });
  mkdirSync(join(work, name, "test"), { recursive: true });
  writeFileSync(
    join(work, name, "src", "log-events.ts"),
    `export const APP_EVENTS = { model_call_counted: { level: "info", fields: ${JSON.stringify(fields)}, numbers: ${JSON.stringify(numbers)} } } as const;\n` +
      `type Log = { internal(e: string, f: Record<string, unknown>): void };\n` +
      calls
        .map((call, index) => `export const count${String(index)} = (logger: Log, on: boolean, extra: Record<string, unknown>, id: string) =>\n  logger.internal("model_call_counted", ${call});\n`)
        .join(""),
  );
  copyFileSync(join(ROOT, "templates", "log-events.test.ts"), join(work, name, "test", "log-events.test.ts"));
}

/** Both apps under one vitest process, the packages resolved to source as the workspace runner does. */
function run(): Map<string, Map<string, string>> {
  const config = join(work, "vitest.config.mjs");
  const alias = {
    "@yourfriendaaron/capability/app-declarations": join(ROOT, "packages", "capability", "src", "app-declarations.ts"),
    "@yourfriendaaron/capability/automatic-grant": join(ROOT, "packages", "capability", "src", "automatic-grant.ts"),
    ...Object.fromEntries(["capability", "conformance", "runtime-pg"].map((name) => [`@yourfriendaaron/${name}`, pkg(name)])),
  };
  writeFileSync(
    config,
    `export default ${JSON.stringify({ resolve: { alias }, test: { include: ["*/test/*.test.ts"], maxWorkers: 1 } })};\n`,
  );
  const out = join(work, "report.json");
  spawnSync(
    process.execPath,
    [join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--root", work, "--config", config, "--reporter=json", `--outputFile=${out}`],
    { cwd: work, encoding: "utf8", timeout: 120_000 },
  );
  const report = JSON.parse(readFileSync(out, "utf8")) as Report;
  return new Map(
    report.testResults.map((file) => [
      file.name.slice(work.length + 1).split("/")[0] ?? "",
      new Map(file.assertionResults.map((test) => [test.title, test.status])),
    ]),
  );
}

describe("the log-events template over an adopter's catalog (OBS-09)", () => {
  let results = new Map<string, Map<string, string>>();
  beforeAll(() => {
    app("sensitive", ["input_token_count"]);
    app("clean", ["input_units"]);
    app("unlisted", ["stub_id"], ['{ stub_id: id, other_id: id }']);
    app("unlisted_branch", ["stub_id"], ['on ? { stub_id: id } : { other_id: id }']);
    app("unlisted_spread", ["stub_id"], ['{ stub_id: id, ...(on ? { other_id: id } : {}) }']);
    app(
      "shapes",
      ["stub_id", "other_id"],
      [
        '{ stub_id: id, attempt: 1, ratio: 0.5, retried: false }',
        '{ ...extra, stub_id: id }',
        'on ? { stub_id: id } : { other_id: id }',
        '{ stub_id: id, count: Number(id), ...(on ? { waited_ms: Number(id) } : {}) }',
      ],
      ["count", "waited_ms"],
    );
    results = run();
  }, 180_000);
  const SENSITIVE_TEST = "catalogs no field the logger drops as sensitive (OBS-09)";
  const FIELDS_TEST = "sends only the fields each event's catalog entry lists (OBS-09b)";

  /** The tests of `name` that did not pass. */
  const notPassed = (name: string) => [...(results.get(name)?.entries() ?? [])].filter(([, status]) => status !== "passed");

  it("fails a catalog field named input_token_count", () => {
    const sensitive = results.get("sensitive");
    expect(sensitive?.get(SENSITIVE_TEST)).toBe("failed");
    // Nothing else in the template fails it.
    expect([...(sensitive?.entries() ?? [])].filter(([, status]) => status !== "passed")).toEqual([[SENSITIVE_TEST, "failed"]]);
  });

  it("passes the same catalog with the count named input_units", () => {
    const clean = results.get("clean");
    expect(clean?.get(SENSITIVE_TEST)).toBe("passed");
    expect([...(clean?.values() ?? [])].every((status) => status === "passed")).toBe(true);
  });

  it("fails a call that sends a field its entry does not list, in a plain literal, one branch of a conditional or a conditional spread", () => {
    expect(notPassed("unlisted")).toEqual([[FIELDS_TEST, "failed"]]);
    expect(notPassed("unlisted_branch")).toEqual([[FIELDS_TEST, "failed"]]);
    expect(notPassed("unlisted_spread")).toEqual([[FIELDS_TEST, "failed"]]);
  });

  it("passes number and boolean literals unlisted, a spread of a name unread, both listed branches of a conditional, and computed counts listed in numbers", () => {
    expect(results.get("shapes")?.get(FIELDS_TEST)).toBe("passed");
    expect(notPassed("shapes")).toEqual([]);
  });
});

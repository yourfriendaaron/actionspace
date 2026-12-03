/**
 * scripts/assert-live-report.mjs, the guard on the live tier's Vitest report:
 * a live tier can go green having run nothing. Reports are written as
 * Vitest's JSON reporter writes them, into a scratch working directory. A
 * green run with every required file passes, by --require, --require-list and
 * --require-glob; a required file that did not run, a skipped test, a failed
 * run and zero tests are refused; so are an empty or unreadable list and
 * globs that match nothing.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TOOL = fileURLToPath(new URL("../../../../scripts/assert-live-report.mjs", import.meta.url));
let dir = "";
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "live-report-")));
  mkdirSync(join(dir, "test/live"), { recursive: true });
  for (const name of ["a", "b"]) writeFileSync(join(dir, `test/live/${name}.test.ts`), "");
  writeFileSync(join(dir, "live.list"), "# the live inventory\n\ntest/live/a.test.ts\ntest/live/b.test.ts\n");
  writeFileSync(join(dir, "none.list"), "# nothing\n\n");
  report("green.json", true, "passed");
  report("missing.json", true, "passed", false);
  report("skipped.json", true, "skipped");
  report("red.json", false, "failed");
  writeFileSync(join(dir, "empty.json"), '{"success": true, "numTotalTests": 0, "testResults": []}');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A report where a.test.ts ends `status`, and b.test.ts passed unless `bRan` is false. */
function report(file: string, success: boolean, status: string, bRan = true): void {
  const total = bRan ? 2 : 1;
  const failed = status === "failed" ? 1 : 0;
  const pending = status === "skipped" ? 1 : 0;
  const results = [{ name: `${dir}/test/live/a.test.ts`, assertionResults: [{ status }] }];
  if (bRan) results.push({ name: `${dir}/test/live/b.test.ts`, assertionResults: [{ status: "passed" }] });
  const body = { success, numTotalTests: total, numPassedTests: total - failed - pending, numFailedTests: failed, numPendingTests: pending, numTodoTests: 0, testResults: results };
  writeFileSync(join(dir, file), JSON.stringify(body));
}

const run = (...args: string[]): { rc: number; out: string } => {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: "utf8" });
  return { rc: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
};

describe("a green report", () => {
  it("passes by --require, saying what ran", () => {
    const { rc, out } = run("green.json", "--require", "test/live/a.test.ts");
    expect(rc).toBe(0);
    expect(out).toContain("ok - 2 test(s) in 2 file(s) ran and passed");
  });

  it.each([
    ["--require-list", ["--require-list", "live.list"]],
    ["--require-glob", ["--require-glob", "test/live/*.test.ts"]],
    ["a list and a glob together", ["--require-list", "live.list", "--require-glob", "test/live/*.test.ts"]],
  ])("passes by %s", (_what, args) => {
    expect(run("green.json", ...args).rc).toBe(0);
  });
});

describe("a report is refused", () => {
  it("when a listed file did not run, naming it", () => {
    const { rc, out } = run("missing.json", "--require-list", "live.list");
    expect(rc).toBe(1);
    expect(out).toContain("required live test file 'test/live/b.test.ts' is not in the report");
  });

  it("when a matched file did not run", () => {
    expect(run("missing.json", "--require-glob", "test/live/*.test.ts").rc).toBe(1);
  });

  it("when a test was skipped, saying so", () => {
    const { rc, out } = run("skipped.json");
    expect(rc).toBe(1);
    expect(out).toContain("did not pass (skipped)");
  });

  it.each([["a failed run", "red.json"], ["zero tests", "empty.json"]])("for %s", (_what, file) => {
    expect(run(file).rc).toBe(1);
  });

  it("when the list names no file, saying why", () => {
    const { rc, out } = run("green.json", "--require-list", "none.list");
    expect(rc).toBe(1);
    expect(out).toContain("names no file; an empty inventory cannot prove a live test ran");
  });

  it.each([
    ["an unreadable list", ["--require-list", "absent.list"]],
    ["globs that match nothing", ["--require-glob", "nowhere/*.test.ts"]],
  ])("for %s", (_what, args) => {
    expect(run("green.json", ...args).rc).toBe(1);
  });
});

describe("usage", () => {
  it.each([
    ["--require-list with no file", ["green.json", "--require-list"]],
    ["no report", []],
    ["an unknown option", ["green.json", "--nope"]],
  ])("%s exits 2", (_what, args) => {
    expect(run(...args).rc).toBe(2);
  });
});

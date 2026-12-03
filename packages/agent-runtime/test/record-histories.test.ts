/**
 * `support/record-histories.ts` records nothing silently: run with a
 * scenario name that matches none, it exits non-zero naming it, before it
 * starts the time-skipping server or writes a history.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

describe("record-histories", () => {
  it("exits non-zero naming each scenario name that matches none", () => {
    const run = spawnSync(
      process.execPath,
      ["--import", "./test/support/ts-loader.mjs", "./test/support/record-histories.ts", "transcript-store-v9", "no-such-scenario"],
      { cwd: PACKAGE, encoding: "utf8", timeout: 60_000 },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("No scenario is named transcript-store-v9, no-such-scenario");
    expect(run.stdout).not.toContain("recorded");
  }, 60_000);
});

/**
 * scripts/release-version.mjs: the stable version a push to main publishes,
 * from the tags, and the one a rerun keeps.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT_URL = new URL("../../../../scripts/release-version.mjs", import.meta.url);
const SCRIPT = fileURLToPath(SCRIPT_URL);
const { carriedStable: carried, nextStable: next } = (await import(SCRIPT_URL.href)) as {
  nextStable: (major: number, tags: string[]) => string;
  carriedStable: (major: number, tags: string[]) => string | null;
};

describe("the next stable", () => {
  it("opens the major at .0.0 and then counts minors past the newest", () => {
    expect(next(9, [])).toBe("9.0.0");
    expect(next(9, ["v8.4.0", "v9.0.0-rc.3"])).toBe("9.0.0");
    expect(next(9, ["v9.0.0", "v9.2.0", "v9.1.0", "v10.0.0"])).toBe("9.3.0");
    expect(next(9, ["v9.2.1", "v9.1.0"])).toBe("9.2.0");
  });

  it("keeps the stable a commit carries, the newest of its major", () => {
    expect(carried(9, ["v9.1.0", "v9.0.0", "v8.3.0"])).toBe("9.1.0");
    expect(carried(9, ["v8.3.0", "v9.1.0-rc.1"])).toBeNull();
  });
});

describe("the command", () => {
  const repo = mkdtempSync(join(tmpdir(), "release-version-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "a"), "a\n");
  git("add", "a");
  git("commit", "-q", "-m", "a");
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: "utf8" });

  it("prints the next version, and on a tagged commit the one it carries", () => {
    git("tag", "v9.0.0");
    expect(run("next", "--major", "9").stdout).toBe("version=9.0.0\nreused=true\n");
    writeFileSync(join(repo, "a"), "b\n");
    git("commit", "-q", "-am", "b");
    expect(run("next", "--major", "9", "--at", git("rev-parse", "HEAD")).stdout).toBe("version=9.1.0\nreused=false\n");
  });

  it("refuses a usage it does not know", () => {
    expect(run("rc", "--major", "9").status).toBe(2);
    expect(run("next").status).toBe(2);
  });
});

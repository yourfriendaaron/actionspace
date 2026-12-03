/**
 * The build scaffolding an adopter starts from (ADOPTION.md "What you write"):
 * this repository's own `eslint.config.js`, `.dependency-cruiser.js`,
 * `.gitignore` and `vitest.config.ts`, and the reference adopter's under
 * `test/canary/`.
 *
 * An agent's worktree is a whole other checkout inside the tree:
 * a `.worktrees/<name>` and Claude Code's
 * `.claude/worktrees/<name>`. A lint over `.` that reaches one lints and
 * cruises that checkout's every file, so each tool's ignores name both roots.
 *
 * A vitest config that leaves a project's worker count to its default starts a
 * worker per hardware thread and oversubscribes the machine it shares.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { afterEach, describe, expect, it, vi } from "vitest";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ROOTS = { "this repository": REPO, "the reference adopter": join(REPO, "test/canary") };
const WORKTREES = [".worktrees/lane/apps/web/src/index.ts", ".claude/worktrees/agent-1/apps/web/src/index.ts"];
const SOURCE = "apps/web/src/index.ts";

describe.each(Object.entries(ROOTS))("%s's scaffolding ignores every agent worktree root", (_name, root) => {
  it("eslint ignores both roots and still lints the tree's own source", async () => {
    const eslint = new ESLint({ cwd: root });
    for (const path of WORKTREES) expect(await eslint.isPathIgnored(join(root, path)), path).toBe(true);
    expect(await eslint.isPathIgnored(join(root, SOURCE))).toBe(false);
  });

  it("dependency-cruiser excludes both roots and still cruises the tree's own source", async () => {
    const config = ((await import(pathToFileURL(join(root, ".dependency-cruiser.js")).href)) as { default: { options: { exclude: { path: string } } } }).default;
    const exclude = new RegExp(config.options.exclude.path);
    for (const path of WORKTREES) expect(exclude.test(path), path).toBe(true);
    expect(exclude.test(SOURCE)).toBe(false);
  });

  it(".gitignore ignores both roots", () => {
    const repo = mkdtempSync(join(tmpdir(), "scaffolding-ignore-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      copyFileSync(join(root, ".gitignore"), join(repo, ".gitignore"));
      const ignored = execFileSync("git", ["-C", repo, "check-ignore", "--no-index", ...WORKTREES, SOURCE], { encoding: "utf8" }).trim().split("\n");
      expect(ignored).toEqual(WORKTREES);
    } catch (error) {
      // check-ignore exits 1 when it ignores none of the paths.
      if ((error as { status?: number }).status === 1) expect.fail("the .gitignore ignores neither worktree root");
      throw error;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe.each(Object.entries(ROOTS))("%s's vitest.config.ts", (_name, root) => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sets the worker count of every project", async () => {
    vi.stubEnv("TEST_MAX_WORKERS", "");
    vi.stubEnv("LIVE_DB_MAX_WORKERS", "");
    // A query makes a module of its own, evaluated under these variables.
    const config = ((await import(`${pathToFileURL(join(root, "vitest.config.ts")).href}?workers`)) as {
      default: { test?: { maxWorkers?: unknown; projects?: { test?: { name?: string; maxWorkers?: unknown } }[] } };
    }).default;
    const counts = [
      ["root", config.test?.maxWorkers],
      ...(config.test?.projects ?? []).map((project) => [project.test?.name ?? "a project", project.test?.maxWorkers] as const),
    ];
    // A runner left to its default starts a worker per thread.
    expect(counts.some(([, count]) => count !== undefined)).toBe(true);
    for (const [project, count] of counts) {
      if (count === undefined && project !== "root") expect.fail(`${project} sets no maxWorkers, so it starts a worker per thread`);
      if (count !== undefined) expect(count, String(project)).toBeGreaterThanOrEqual(1);
    }
  });
});

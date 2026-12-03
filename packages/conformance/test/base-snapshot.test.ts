/**
 * `API-15a`, `CAP-14`. The previous side of the compatibility check is the
 * merge base's snapshot, not the committed copy in this tree: a pull request
 * that drops a field and regenerates its snapshot is still compared with what
 * callers were built against. The local base branch is the fallback when the
 * fetched one is absent, and no snapshot on the base is the first commit that
 * carries one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readBaseSnapshot } from "../src/index.js";

const PATH = "apps/example/capability-snapshot.json";
const ROWS = JSON.stringify([{ name: "list_invoices", input: { type: "object" } }]);

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "base-snapshot-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  mkdirSync(join(root, "apps/example"), { recursive: true });
  return root;
}

function commit(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

describe("readBaseSnapshot", () => {
  it("reads the snapshot from the merge base of main", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");

    // The branch's regenerated snapshot, with a field removed.
    writeFileSync(join(root, PATH), JSON.stringify([{ name: "list_invoices" }]));
    commit(root, "regenerate");

    const base = readBaseSnapshot({ root, path: PATH });
    expect(base?.ref).toBe("main");
    expect(base?.entries).toEqual([{ name: "list_invoices", input: { type: "object" }, compat_level: 1 }]);
  });

  it("prefers the fetched base branch when the checkout has it", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "base");
    git(root, "update-ref", "refs/remotes/origin/main", "main");
    git(root, "checkout", "-q", "-b", "feature");

    expect(readBaseSnapshot({ root, path: PATH })?.ref).toBe("origin/main");
  });

  it("falls back to the local base branch when origin is absent", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");

    const base = readBaseSnapshot({ root, path: PATH });
    expect(base?.ref).toBe("main");
    expect(base?.entries).toHaveLength(1);
  });

  it("returns undefined when the base has no snapshot at that path", () => {
    const root = repository();
    writeFileSync(join(root, "README.md"), "base\n");
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    mkdirSync(join(root, "apps/example"), { recursive: true });
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "add the snapshot");

    expect(readBaseSnapshot({ root, path: PATH })).toBeUndefined();
  });

  it("records the registry's old default level on a snapshot written before compat_level", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");

    expect(readBaseSnapshot({ root, path: PATH })?.entries[0]?.["compat_level"]).toBe(1);
  });
});

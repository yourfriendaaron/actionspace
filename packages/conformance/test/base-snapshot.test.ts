/**
 * `API-15a`, `CAP-14`. The previous side of the compatibility check is the
 * merge base's snapshot, not the committed copy in this tree: a pull request
 * that drops a field and regenerates its snapshot is still compared with what
 * callers were built against. The local base branch is the fallback when the
 * fetched one is absent, and no snapshot on the base is the first commit that
 * carries one. The delta gate reads the same base: a loosening regenerated into
 * the branch's snapshot fails until the branch adds its approval marker.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { auditBaseRegistryDelta, checkRepository, classifyRegistryDelta, classifyRegistryReach, markerFor, readBaseSnapshot, readRepository, stableStringify } from "../src/index.js";
import type { ApprovalMarker } from "../src/index.js";

const PATH = "apps/example/capability-snapshot.json";
const MARKERS = "apps/example/capability-approvals.json";
const ROWS = JSON.stringify([{ name: "list_invoices", input: { type: "object" } }]);

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A repository whose first branch is `branch`: `main`, or another name when the test wants no `main` at all. */
function repository(branch = "main"): string {
  const root = mkdtempSync(join(tmpdir(), "base-snapshot-"));
  roots.push(root);
  git(root, "init", "-q", "-b", branch);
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

  it("reads main when the base is given empty, as a CI variable with no value passes it", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");

    expect(readBaseSnapshot({ root, path: PATH, base: "" })?.ref).toBe("main");
  });

  it("reads the base's approval marker file beside the snapshot, and none when the base has none", () => {
    const root = repository();
    writeFileSync(join(root, PATH), ROWS);
    writeFileSync(join(root, MARKERS), "[]\n");
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, MARKERS), "[1]\n");
    commit(root, "edit the markers");

    expect(readBaseSnapshot({ root, path: PATH, markers: MARKERS })?.markers).toBe("[]");
    expect(readBaseSnapshot({ root, path: PATH, markers: "apps/example/elsewhere.json" })?.markers).toBeUndefined();
  });
});

/**
 * `CAP-14`. The delta gate as the template wires it: the merge base's snapshot
 * against the regenerated one committed on the branch, each loosening held to
 * a marker the branch introduces.
 */
describe("auditBaseRegistryDelta", () => {
  /** One serialized capability; the fields not moved stay equal on both sides. */
  function capability(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: "post_ledger_entry",
      required_scope: "ledger:entry.read",
      side_effects: ["write"],
      surfaces: ["rest", "ui"],
      confirmed_by: "app",
      compat_level: 1,
      ...overrides,
    };
  }

  /** A branch off main whose snapshot was regenerated with `overrides` moved, the marker file as given. */
  function regenerated(overrides: Record<string, unknown>, markers?: unknown[]): string {
    const root = repository();
    writeFileSync(join(root, PATH), stableStringify([capability()]));
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, PATH), stableStringify([capability(overrides)]));
    if (markers !== undefined) writeFileSync(join(root, MARKERS), stableStringify(markers));
    commit(root, "regenerate");
    return root;
  }

  /** The marker a reviewer pastes for the one delta `overrides` makes. */
  function approval(overrides: Record<string, unknown>): ApprovalMarker {
    const [finding] = classifyRegistryDelta([capability()], [capability(overrides)]);
    if (finding === undefined) throw new Error("expected the move to be a delta");
    return markerFor(finding, { approved_on: "2026-01-15", note: "Approved by the ledger owner for month-end posting." });
  }

  const WIDENED = { required_scope: "ledger:write" };

  it("fails a scope moved from a read scope to a write scope, snapshot regenerated, with no marker", () => {
    const verdict = auditBaseRegistryDelta({ root: regenerated(WIDENED), path: PATH, markers: MARKERS });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => [finding.kind, finding.from, finding.to])).toEqual([
      ["scope_widened", "ledger:entry.read", "ledger:write"],
    ]);
    expect(verdict.report).toContain("approved_on");
  });

  it("reads a base snapshot over 1 MiB and fails its regenerated widening", () => {
    const others = Array.from({ length: 6000 }, (_, index) => capability({ name: `list_ledger_entries_${index}` }));
    const root = repository();
    writeFileSync(join(root, PATH), stableStringify([capability(), ...others]));
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, PATH), stableStringify([capability(WIDENED), ...others]));
    commit(root, "regenerate");
    expect(statSync(join(root, PATH)).size).toBeGreaterThan(1024 * 1024);

    const verdict = auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS });
    expect(verdict.base?.entries).toHaveLength(6001);
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => [finding.capability, finding.kind])).toEqual([["post_ledger_entry", "scope_widened"]]);
  });

  it("throws when git cannot run, never reading that as no base", () => {
    const root = regenerated(WIDENED);
    vi.stubEnv("PATH", "");
    try {
      expect(() => auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS, ci: "true" })).toThrow(/could not be read/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the same widening once the branch commits its approval marker", () => {
    const root = regenerated(WIDENED, [approval(WIDENED)]);
    const verdict = auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(["scope_widened"]);
  });

  it("holds a marker the base already carried as inert, so it cannot approve a later widening", () => {
    const root = repository();
    writeFileSync(join(root, PATH), stableStringify([capability()]));
    writeFileSync(join(root, MARKERS), stableStringify([approval(WIDENED)]));
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, PATH), stableStringify([capability(WIDENED)]));
    commit(root, "regenerate");

    const verdict = auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => finding.kind)).toEqual(["scope_widened"]);
  });

  it("fails a confirmation dropped, snapshot regenerated, with no marker", () => {
    const verdict = auditBaseRegistryDelta({ root: regenerated({ confirmed_by: "none" }), path: PATH, markers: MARKERS });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => [finding.kind, finding.from, finding.to])).toEqual([
      ["confirmation_changed", "app", "none"],
    ]);
  });

  /** A first commit on a branch other than main: there is no merge base to find. */
  function firstCommit(): string {
    const root = repository("feature");
    writeFileSync(join(root, PATH), stableStringify([capability(WIDENED)]));
    commit(root, "first");
    return root;
  }

  it("outside CI, passes with no merge base and says so, comparing nothing", () => {
    const verdict = auditBaseRegistryDelta({ root: firstCommit(), path: PATH, markers: MARKERS, ci: "" });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.reason).toBe("no_merge_base");
    expect(verdict.base).toBeUndefined();
    expect(verdict.findings).toEqual([]);
    expect(verdict.report).toContain("no merge base");
  });

  it("in CI, fails with no merge base, naming the base it tried and how to give one", () => {
    const verdict = auditBaseRegistryDelta({ root: firstCommit(), path: PATH, markers: MARKERS, ci: "true" });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe("no_merge_base");
    expect(verdict.report).toContain("origin/main or main");
    expect(verdict.report).toContain("commit sha");
  });

  it("in CI, passes when the base predates the snapshot, saying it is the first to carry one", () => {
    const root = repository();
    writeFileSync(join(root, "README.md"), "ledger\n");
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, PATH), stableStringify([capability(WIDENED)]));
    commit(root, "add the snapshot");

    const verdict = auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS, ci: "true" });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.reason).toBe("no_base_snapshot");
    expect(verdict.report).toContain("first commit to carry the snapshot");
  });

  it("compares against a base given as a commit sha in a repository with no main branch", () => {
    const root = repository("trunk");
    writeFileSync(join(root, PATH), stableStringify([capability()]));
    commit(root, "base");
    const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    writeFileSync(join(root, PATH), stableStringify([capability(WIDENED)]));
    commit(root, "regenerate");

    const verdict = auditBaseRegistryDelta({ root, path: PATH, markers: MARKERS, base: sha, ci: "true" });
    expect(verdict.base?.commit).toBe(sha);
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => finding.kind)).toEqual(["scope_widened"]);
  });
});

describe("checkRepository reads the same base (auditRegistryDeltaReach)", () => {
  const scoped = [{ name: "list_invoices", required_scope: "example:invoice.read", input: { type: "object" } }];
  const open = [{ ...scoped[0], required_scope: null }];
  const reach = async (root: string, options: { snapshotBase?: string } = {}): Promise<string[]> => {
    const verdict = await checkRepository(readRepository(root, options), options);
    return [...verdict.findings, ...verdict.warnings].filter((finding) => finding.message.includes("scope_dropped")).map((finding) => finding.message);
  };

  it("reports a loosening regenerated into the branch's snapshot until the branch adds its marker", async () => {
    const root = repository();
    writeFileSync(join(root, PATH), JSON.stringify(scoped));
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    expect(await reach(root)).toEqual([]);

    writeFileSync(join(root, PATH), JSON.stringify(open));
    commit(root, "regenerate");
    expect(await reach(root)).toEqual([expect.stringContaining("apps/example/capability-snapshot.json: unapproved [scope_dropped]")]);

    const marker = classifyRegistryReach(scoped, open).map((finding) => markerFor(finding, { approved_on: "2026-01-05", note: "approved in the change's review" }));
    writeFileSync(join(root, MARKERS), stableStringify(marker));
    expect(await reach(root)).toEqual([]);
  });

  it("compares with the base snapshotBase names, and with none where git gives none", async () => {
    const root = repository("trunk");
    writeFileSync(join(root, PATH), JSON.stringify(scoped));
    commit(root, "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, PATH), JSON.stringify(open));

    expect(readRepository(root).bases?.size).toBe(0);
    expect(await reach(root, { snapshotBase: "trunk" })).toHaveLength(1);
  });
});
